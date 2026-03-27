from __future__ import annotations

import argparse
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from groq import Groq
from imageio_ffmpeg import get_ffmpeg_exe

VIDEO_EXTENSIONS = {
    ".avi",
    ".m4v",
    ".mkv",
    ".mov",
    ".mp4",
    ".mpeg",
    ".mpg",
    ".webm",
}
DEFAULT_VIDEOS_DIR = Path("/home/west/projects/marketing/videos")
DEFAULT_OUTPUT = Path("transcriptions.json")
DEFAULT_AUDIO_DIR = Path("transcriptions_audio")
DEFAULT_MODEL = "whisper-large-v3-turbo"
DEFAULT_MAX_UPLOAD_MB = 24.0
DEFAULT_CHUNK_SECONDS = 600


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Percorre a pasta de videos, extrai o audio, envia para o "
            "Whisper da Groq e salva as transcricoes em JSON agrupadas por criador."
        )
    )
    parser.add_argument(
        "--videos-dir",
        type=Path,
        default=DEFAULT_VIDEOS_DIR,
        help=f"Pasta raiz dos videos. Padrao: {DEFAULT_VIDEOS_DIR}",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT,
        help=f"Arquivo JSON de saida. Padrao: {DEFAULT_OUTPUT}",
    )
    parser.add_argument(
        "--audio-dir",
        type=Path,
        default=DEFAULT_AUDIO_DIR,
        help=(
            "Pasta onde os audios extraidos serao salvos quando --keep-audio "
            f"estiver ativo. Padrao: {DEFAULT_AUDIO_DIR}"
        ),
    )
    parser.add_argument(
        "--model",
        default=DEFAULT_MODEL,
        help=f"Modelo de transcricao da Groq. Padrao: {DEFAULT_MODEL}",
    )
    parser.add_argument(
        "--language",
        default=None,
        help="Idioma esperado no audio, ex.: en, pt, es. Se omitido, a Groq detecta.",
    )
    parser.add_argument(
        "--prompt",
        default=None,
        help="Prompt opcional enviado para a transcricao.",
    )
    parser.add_argument(
        "--max-upload-mb",
        type=float,
        default=DEFAULT_MAX_UPLOAD_MB,
        help=(
            "Tamanho maximo por upload. Se o audio passar disso, ele sera "
            f"quebrado em partes. Padrao: {DEFAULT_MAX_UPLOAD_MB} MB"
        ),
    )
    parser.add_argument(
        "--chunk-seconds",
        type=int,
        default=DEFAULT_CHUNK_SECONDS,
        help=(
            "Duracao inicial das partes quando o audio precisar ser quebrado. "
            f"Padrao: {DEFAULT_CHUNK_SECONDS} segundos"
        ),
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Processa apenas os primeiros N videos encontrados.",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Reprocessa videos que ja existem no JSON de saida.",
    )
    parser.add_argument(
        "--keep-audio",
        action="store_true",
        help="Mantem os audios extraidos em disco.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Apenas lista os videos e os criadores, sem extrair nem transcrever.",
    )
    return parser.parse_args()


def configure_logging() -> None:
    logging.basicConfig(level=logging.INFO, format="%(message)s")


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def sanitize_name(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", value)


def is_video_file(path: Path) -> bool:
    return path.is_file() and ":" not in path.name and path.suffix.lower() in VIDEO_EXTENSIONS


def discover_videos(videos_dir: Path) -> list[Path]:
    videos: list[Path] = []
    for path in videos_dir.rglob("*"):
        if not is_video_file(path):
            continue
        relative_path = path.relative_to(videos_dir)
        if len(relative_path.parts) < 2:
            logging.warning(
                "Ignorando %s porque nao foi possivel inferir o criador pela pasta.",
                path,
            )
            continue
        videos.append(path)
    return sorted(videos, key=lambda item: item.as_posix().lower())


def creator_from_path(video_path: Path, videos_dir: Path) -> str:
    relative_path = video_path.relative_to(videos_dir)
    if len(relative_path.parts) < 2:
        raise ValueError(
            f"Nao foi possivel inferir o criador do arquivo {video_path}"
        )
    return relative_path.parts[0]


def build_output_skeleton(args: argparse.Namespace, videos_dir: Path) -> dict[str, Any]:
    return {
        "_meta": {
            "schema_version": 1,
            "videos_dir": str(videos_dir),
            "default_model": args.model,
            "language": args.language,
            "updated_at": now_iso(),
        },
        "creators": {},
    }


def load_output(output_path: Path, args: argparse.Namespace, videos_dir: Path) -> dict[str, Any]:
    if not output_path.exists():
        return build_output_skeleton(args, videos_dir)

    with output_path.open("r", encoding="utf-8") as file_handle:
        data = json.load(file_handle)

    if not isinstance(data, dict) or "creators" not in data:
        raise ValueError(
            f"O arquivo {output_path} nao tem o formato esperado. "
            "Apague-o ou informe outro --output."
        )

    data.setdefault("_meta", {})
    data["_meta"]["schema_version"] = 1
    data["_meta"]["videos_dir"] = str(videos_dir)
    data["_meta"]["default_model"] = args.model
    data["_meta"]["language"] = args.language
    data["_meta"]["updated_at"] = now_iso()
    data.setdefault("creators", {})
    return data


def write_output(output_path: Path, data: dict[str, Any]) -> None:
    ordered_creators: dict[str, list[dict[str, Any]]] = {}
    for creator in sorted(data["creators"]):
        items = data["creators"][creator]
        ordered_creators[creator] = sorted(
            items,
            key=lambda item: item["relative_video_path"].lower(),
        )

    payload = {
        "_meta": data["_meta"],
        "creators": ordered_creators,
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", encoding="utf-8") as file_handle:
        json.dump(payload, file_handle, ensure_ascii=False, indent=2)


def build_processed_index(data: dict[str, Any]) -> set[str]:
    processed: set[str] = set()
    for items in data.get("creators", {}).values():
        for item in items:
            relative_path = item.get("relative_video_path")
            if relative_path:
                processed.add(relative_path)
    return processed


def upsert_item(data: dict[str, Any], creator: str, item: dict[str, Any]) -> None:
    bucket = data["creators"].setdefault(creator, [])
    for index, existing_item in enumerate(bucket):
        if existing_item.get("relative_video_path") == item["relative_video_path"]:
            bucket[index] = item
            return
    bucket.append(item)


def run_ffmpeg(command: list[str]) -> None:
    try:
        subprocess.run(command, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as error:
        stderr = (error.stderr or "").strip()
        raise RuntimeError(stderr or f"Falha ao executar ffmpeg: {' '.join(command)}") from error


def extract_audio(ffmpeg_executable: str, video_path: Path, audio_path: Path) -> None:
    audio_path.parent.mkdir(parents=True, exist_ok=True)
    command = [
        ffmpeg_executable,
        "-y",
        "-i",
        str(video_path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "flac",
        str(audio_path),
    ]
    run_ffmpeg(command)


def split_audio(
    ffmpeg_executable: str,
    audio_path: Path,
    chunk_dir: Path,
    chunk_seconds: int,
) -> list[Path]:
    if chunk_dir.exists():
        shutil.rmtree(chunk_dir)
    chunk_dir.mkdir(parents=True, exist_ok=True)
    command = [
        ffmpeg_executable,
        "-y",
        "-i",
        str(audio_path),
        "-f",
        "segment",
        "-segment_time",
        str(chunk_seconds),
        "-reset_timestamps",
        "1",
        "-c",
        "copy",
        str(chunk_dir / "chunk_%04d.flac"),
    ]
    run_ffmpeg(command)
    return sorted(chunk_dir.glob("chunk_*.flac"))


def fit_audio_into_upload_limit(
    ffmpeg_executable: str,
    audio_path: Path,
    chunk_seconds: int,
    max_upload_bytes: int,
    working_dir: Path,
) -> tuple[list[Path], int]:
    current_chunk_seconds = max(60, chunk_seconds)
    while True:
        chunk_dir = working_dir / f"chunks_{current_chunk_seconds}s"
        chunks = split_audio(
            ffmpeg_executable=ffmpeg_executable,
            audio_path=audio_path,
            chunk_dir=chunk_dir,
            chunk_seconds=current_chunk_seconds,
        )
        if not chunks:
            raise RuntimeError(f"Nenhuma parte foi gerada para {audio_path}")

        largest_chunk = max(chunk.stat().st_size for chunk in chunks)
        if largest_chunk <= max_upload_bytes:
            return chunks, current_chunk_seconds

        if current_chunk_seconds <= 60:
            raise RuntimeError(
                f"As partes de {audio_path.name} continuam acima do limite de upload "
                f"mesmo com chunks de 60 segundos."
            )

        current_chunk_seconds = max(60, current_chunk_seconds // 2)


def normalize_transcription(response: Any) -> dict[str, Any]:
    if hasattr(response, "to_dict"):
        return response.to_dict()
    if isinstance(response, dict):
        return response
    if hasattr(response, "model_dump"):
        return response.model_dump()
    raise TypeError(f"Resposta de transcricao nao suportada: {type(response)!r}")


def request_transcription(
    client: Groq,
    audio_path: Path,
    model: str,
    language: str | None,
    prompt: str | None,
) -> dict[str, Any]:
    request_kwargs: dict[str, Any] = {
        "file": audio_path,
        "model": model,
        "response_format": "verbose_json",
        "temperature": 0,
    }
    if language:
        request_kwargs["language"] = language
    if prompt:
        request_kwargs["prompt"] = prompt

    response = client.audio.transcriptions.create(**request_kwargs)
    return normalize_transcription(response)


def combine_text(parts: list[str]) -> str:
    cleaned_parts = [part.strip() for part in parts if part and part.strip()]
    return "\n\n".join(cleaned_parts)


def transcribe_audio(
    client: Groq,
    audio_path: Path,
    ffmpeg_executable: str,
    model: str,
    language: str | None,
    prompt: str | None,
    max_upload_bytes: int,
    chunk_seconds: int,
    working_dir: Path,
) -> dict[str, Any]:
    audio_size = audio_path.stat().st_size
    if audio_size <= max_upload_bytes:
        payload = request_transcription(
            client=client,
            audio_path=audio_path,
            model=model,
            language=language,
            prompt=prompt,
        )
        return {
            "transcript": (payload.get("text") or "").strip(),
            "detected_language": payload.get("language"),
            "duration_seconds": payload.get("duration"),
            "chunk_count": 1,
            "chunked": False,
        }

    chunks, actual_chunk_seconds = fit_audio_into_upload_limit(
        ffmpeg_executable=ffmpeg_executable,
        audio_path=audio_path,
        chunk_seconds=chunk_seconds,
        max_upload_bytes=max_upload_bytes,
        working_dir=working_dir,
    )

    parts: list[str] = []
    detected_languages: list[str] = []
    duration_seconds = 0.0
    for chunk in chunks:
        payload = request_transcription(
            client=client,
            audio_path=chunk,
            model=model,
            language=language,
            prompt=prompt,
        )
        text = (payload.get("text") or "").strip()
        if text:
            parts.append(text)
        detected_language = payload.get("language")
        if detected_language:
            detected_languages.append(detected_language)
        chunk_duration = payload.get("duration")
        if isinstance(chunk_duration, (int, float)):
            duration_seconds += float(chunk_duration)

    most_common_language = None
    if detected_languages:
        most_common_language = Counter(detected_languages).most_common(1)[0][0]

    return {
        "transcript": combine_text(parts),
        "detected_language": most_common_language,
        "duration_seconds": round(duration_seconds, 3) if duration_seconds else None,
        "chunk_count": len(chunks),
        "chunk_seconds": actual_chunk_seconds,
        "chunked": True,
    }


def ensure_groq_api_key(dry_run: bool) -> str | None:
    load_dotenv()
    api_key = os.getenv("GROQ_API_KEY")
    if api_key or dry_run:
        return api_key
    raise RuntimeError(
        "A variavel GROQ_API_KEY nao foi encontrada. Defina-a no ambiente "
        "ou em um arquivo .env."
    )


def save_audio_copy(audio_path: Path, audio_dir: Path, relative_video_path: Path) -> Path:
    destination = audio_dir / relative_video_path.with_suffix(".flac")
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(audio_path, destination)
    return destination


def main() -> int:
    configure_logging()
    args = parse_args()

    videos_dir = args.videos_dir.expanduser().resolve()
    output_path = args.output.expanduser().resolve()
    audio_dir = args.audio_dir.expanduser().resolve()

    if not videos_dir.exists():
        raise FileNotFoundError(f"A pasta de videos nao existe: {videos_dir}")

    data = load_output(output_path=output_path, args=args, videos_dir=videos_dir)
    processed_index = build_processed_index(data)

    videos = discover_videos(videos_dir)
    if args.limit is not None:
        videos = videos[: args.limit]

    if not videos:
        logging.info("Nenhum video encontrado em %s", videos_dir)
        return 0

    logging.info("Videos encontrados: %s", len(videos))
    for video_path in videos:
        relative_video_path = video_path.relative_to(videos_dir)
        creator = creator_from_path(video_path, videos_dir)
        logging.info(" - %s -> %s", relative_video_path.as_posix(), creator)

    if args.dry_run:
        logging.info("Dry run finalizado. Nenhum audio foi extraido ou transcrito.")
        return 0

    api_key = ensure_groq_api_key(dry_run=args.dry_run)
    client = Groq(api_key=api_key, timeout=300.0)
    ffmpeg_executable = get_ffmpeg_exe()
    max_upload_bytes = int(args.max_upload_mb * 1024 * 1024)

    processed_count = 0
    skipped_count = 0
    failed_count = 0

    with tempfile.TemporaryDirectory(prefix="groq-transcriber-") as temp_dir_name:
        temp_dir = Path(temp_dir_name)

        for index, video_path in enumerate(videos, start=1):
            relative_video_path = video_path.relative_to(videos_dir)
            relative_video_string = relative_video_path.as_posix()

            if relative_video_string in processed_index and not args.overwrite:
                skipped_count += 1
                logging.info("[%s/%s] Pulando %s porque ja existe no JSON.", index, len(videos), relative_video_string)
                continue

            creator = creator_from_path(video_path, videos_dir)
            working_dir = temp_dir / f"{index:04d}_{sanitize_name(relative_video_string)}"
            audio_path = working_dir / "audio.flac"

            logging.info("[%s/%s] Processando %s", index, len(videos), relative_video_string)
            try:
                extract_audio(
                    ffmpeg_executable=ffmpeg_executable,
                    video_path=video_path,
                    audio_path=audio_path,
                )

                transcription = transcribe_audio(
                    client=client,
                    audio_path=audio_path,
                    ffmpeg_executable=ffmpeg_executable,
                    model=args.model,
                    language=args.language,
                    prompt=args.prompt,
                    max_upload_bytes=max_upload_bytes,
                    chunk_seconds=args.chunk_seconds,
                    working_dir=working_dir,
                )

                saved_audio_path = None
                if args.keep_audio:
                    saved_audio_path = save_audio_copy(
                        audio_path=audio_path,
                        audio_dir=audio_dir,
                        relative_video_path=relative_video_path,
                    )

                item = {
                    "creator": creator,
                    "video_name": video_path.name,
                    "video_path": str(video_path),
                    "relative_video_path": relative_video_string,
                    "audio_path": str(saved_audio_path) if saved_audio_path else None,
                    "video_size_bytes": video_path.stat().st_size,
                    "audio_size_bytes": audio_path.stat().st_size,
                    "model": args.model,
                    "requested_language": args.language,
                    "detected_language": transcription.get("detected_language"),
                    "duration_seconds": transcription.get("duration_seconds"),
                    "chunked": transcription.get("chunked"),
                    "chunk_count": transcription.get("chunk_count"),
                    "chunk_seconds": transcription.get("chunk_seconds"),
                    "transcript": transcription.get("transcript"),
                    "transcribed_at": now_iso(),
                }
                upsert_item(data, creator, item)
                data["_meta"]["updated_at"] = now_iso()
                write_output(output_path, data)
                processed_index.add(relative_video_string)
                processed_count += 1
            except Exception as error:
                failed_count += 1
                logging.error(
                    "[%s/%s] Falha ao processar %s: %s",
                    index,
                    len(videos),
                    relative_video_string,
                    error,
                )

    logging.info(
        "Resumo: %s processados, %s pulados, %s falhas.",
        processed_count,
        skipped_count,
        failed_count,
    )
    return 1 if failed_count else 0


if __name__ == "__main__":
    raise SystemExit(main())
