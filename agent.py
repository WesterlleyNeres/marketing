from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import uvicorn
from dotenv import load_dotenv
from fastapi.responses import RedirectResponse

from agno.memory.v2.memory import Memory
from agno.memory.v2.db.sqlite import SqliteMemoryDb

from agno.agent import Agent
from agno.models.openai import OpenAIChat
from agno.playground import Playground, serve_playground_app
from agno.storage.sqlite import SqliteStorage
from agno.tools.tavily import TavilyTools
from agno.utils.log import logger
from tools.datetime_tools import get_current_datetime_context
from tools.transcription_tools import (
    get_available_creator_names,
    get_creator_transcripts,
    list_creators,
)

BASE_DIR = Path(__file__).resolve().parent
COPYWRITER_PROMPT_PATH = BASE_DIR / "prompts" / "copywriter.md"
STORYTELLING_PROMPT_PATH = BASE_DIR / "prompts" / "Storytelling.md"
STORAGE_DIR = BASE_DIR / "tmp"
STORAGE_FILE = STORAGE_DIR / "storage.db"

load_dotenv(BASE_DIR / ".env")
STORAGE_DIR.mkdir(parents=True, exist_ok=True)

OPENAI_MODEL_ID = os.getenv("OPENAI_MODEL_ID", "gpt-4.1-mini")
OPENAI_TIMEOUT_SECONDS = float(os.getenv("OPENAI_TIMEOUT_SECONDS", "180"))
OPENAI_MAX_RETRIES = int(os.getenv("OPENAI_MAX_RETRIES", "3"))
AGENT_RUN_RETRIES = int(os.getenv("AGENT_RUN_RETRIES", "1"))
AGENT_TIMEZONE = os.getenv("AGENT_TIMEZONE", "America/Sao_Paulo")


def load_copywriter_instructions() -> str:
    base_instructions = COPYWRITER_PROMPT_PATH.read_text(encoding="utf-8").strip()
    try:
        creator_names = get_available_creator_names()
    except Exception as error:
        logger.warning("Could not load creator catalog for prompt context: %s", error)
        return base_instructions

    if not creator_names:
        return base_instructions

    creators_markdown = "\n".join(f"- {creator}" for creator in creator_names)
    runtime_instructions = (
        "\n\n# CURRENT CREATOR CATALOG\n"
        "At server startup, the creators available in the database were:\n"
        f"{creators_markdown}\n\n"
        "# TOOL USAGE RULES\n"
        "- When the user asks to list available creators, call `list_creators` immediately.\n"
        "- Return the result of `list_creators` completely, without filtering, summarizing, or relying on memory.\n"
        "- Never answer creator availability from prior chat context alone.\n"
        "- When you need creator examples or style references, call `get_creator_transcripts` for the selected creator.\n"
    )
    return f"{base_instructions}{runtime_instructions}"


def load_storytelling_instructions() -> str:
    return STORYTELLING_PROMPT_PATH.read_text(encoding="utf-8").strip()


def build_tools() -> list[Any]:
    tools: list[Any] = [get_current_datetime_context, list_creators, get_creator_transcripts]
    if not os.getenv("TAVILY_API_KEY"):
        logger.warning("TAVILY_API_KEY not found. Starting without TavilyTools.")
        return tools
    tools.append(TavilyTools())
    return tools


def build_openai_model() -> OpenAIChat:
    return OpenAIChat(
        id=OPENAI_MODEL_ID,
        timeout=OPENAI_TIMEOUT_SECONDS,
        max_retries=OPENAI_MAX_RETRIES,
    )


def attach_playground_serve(playground: Playground) -> Playground:
    if hasattr(playground, "serve"):
        return playground

    def serve(
        *,
        app: str,
        host: str = "localhost",
        port: int = 7777,
        reload: bool = False,
        **kwargs: Any,
    ) -> None:
        uvicorn.run(app=app, host=host, port=port, reload=reload, **kwargs)

    playground.serve = serve  # type: ignore[attr-defined]
    return playground

memory = Memory(
    model=build_openai_model(),
    db=SqliteMemoryDb(table_name="user_memories", db_file="tmp/agent.db"),
)

storage = SqliteStorage(
    table_name="agent_sessions",
    db_file=str(STORAGE_FILE),
)

copyright = Agent(
    model=build_openai_model(),
    name="Copyright Agent",
    add_history_to_messages=True,
    num_history_runs=10,
    storage=storage,
    tools=build_tools(),
    show_tool_calls=True,
    instructions=load_copywriter_instructions(),
    memory=memory,
    enable_agentic_memory=True,
    retries=AGENT_RUN_RETRIES,
    exponential_backoff=True,
    add_datetime_to_instructions=True,
    timezone_identifier=AGENT_TIMEZONE,
)

storytelling = Agent(
    model=build_openai_model(),
    name="Storytelling Agent",
    add_history_to_messages=True,
    num_history_runs=10,
    storage=storage,
    tools=build_tools(),
    show_tool_calls=True,
    instructions=load_storytelling_instructions(),
    memory=memory,
    enable_agentic_memory=True,
    retries=AGENT_RUN_RETRIES,
    exponential_backoff=True,
    add_datetime_to_instructions=True,
    timezone_identifier=AGENT_TIMEZONE,
)

playground = attach_playground_serve(
    Playground(
        agents=[copyright, storytelling],
    )
)
app = playground.get_app()


@app.get("/", include_in_schema=False)
async def root() -> RedirectResponse:
    return RedirectResponse(url="/docs", status_code=307)


if __name__ == "__main__":
    serve_playground_app(app="agent:app", reload=True)
