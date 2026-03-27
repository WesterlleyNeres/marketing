from __future__ import annotations

import json
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
TRANSCRIPTIONS_PATH = BASE_DIR / "transcriptions.json"


def _load_transcriptions_data() -> dict[str, Any]:
    if not TRANSCRIPTIONS_PATH.exists():
        raise FileNotFoundError(f"Transcriptions file not found: {TRANSCRIPTIONS_PATH}")

    with TRANSCRIPTIONS_PATH.open("r", encoding="utf-8") as file_handle:
        data = json.load(file_handle)

    creators = data.get("creators")
    if not isinstance(data, dict) or not isinstance(creators, dict):
        raise ValueError(
            "Invalid transcriptions file format. Expected a JSON object with a 'creators' mapping."
        )

    return data


def _available_creators_markdown(creators: list[str]) -> str:
    if not creators:
        return "No creators available."
    creators_list = "\n".join(f"- {creator}" for creator in creators)
    return f"Available creators:\n{creators_list}"


def get_available_creator_names() -> list[str]:
    data = _load_transcriptions_data()
    return sorted(data["creators"])


def _resolve_creator_name(creator_name: str, creators: dict[str, Any]) -> str | None:
    normalized_name = creator_name.strip().casefold()
    if not normalized_name:
        return None

    by_casefold = {creator.casefold(): creator for creator in creators}
    return by_casefold.get(normalized_name)


def list_creators() -> str:
    """
    List all creators available in the transcriptions database.

    Returns:
        str: Markdown list of available creators.
    """
    try:
        data = _load_transcriptions_data()
    except (FileNotFoundError, ValueError, json.JSONDecodeError) as error:
        return str(error)

    creators = sorted(data["creators"])
    return _available_creators_markdown(creators)


def get_creator_transcripts(creator_name: str) -> str:
    """
    Return all transcripts for a creator as a single markdown string.

    Args:
        creator_name (str): Creator name to look up.

    Returns:
        str: Concatenated transcripts in markdown format.
    """
    try:
        data = _load_transcriptions_data()
    except (FileNotFoundError, ValueError, json.JSONDecodeError) as error:
        return str(error)

    creators = data["creators"]
    canonical_name = _resolve_creator_name(creator_name, creators)
    if canonical_name is None:
        return (
            f"Creator '{creator_name}' not found. "
            f"{_available_creators_markdown(sorted(creators))}"
        )

    transcripts = [
        item.get("transcript", "").strip()
        for item in creators.get(canonical_name, [])
        if isinstance(item, dict) and item.get("transcript", "").strip()
    ]

    if not transcripts:
        return f"No transcripts found for creator '{canonical_name}'."

    transcript_blocks = [
        f"Transcript {index}\n{text}"
        for index, text in enumerate(transcripts, start=1)
    ]
    return "\n\n".join(transcript_blocks)
