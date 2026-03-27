from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

DEFAULT_TIMEZONE = os.getenv("AGENT_TIMEZONE", "America/Sao_Paulo")


def _resolve_timezone() -> ZoneInfo | timezone:
    try:
        return ZoneInfo(DEFAULT_TIMEZONE)
    except ZoneInfoNotFoundError:
        return timezone.utc


def get_current_datetime_context() -> str:
    """
    Return current date/time context for the agent to anchor relative time windows.

    Returns:
        str: Markdown-friendly datetime context with local and UTC references.
    """
    tz = _resolve_timezone()
    now_utc = datetime.now(timezone.utc)
    now_local = now_utc.astimezone(tz)
    window_start = now_local - timedelta(hours=24)

    return (
        "Current datetime context:\n"
        f"- date: {now_local:%Y-%m-%d}\n"
        f"- time: {now_local:%H:%M:%S}\n"
        f"- day: {now_local.day:02d}\n"
        f"- month: {now_local.month:02d}\n"
        f"- year: {now_local.year}\n"
        f"- hour: {now_local.hour:02d}\n"
        f"- timezone: {now_local.tzname()}\n"
        f"- iso_local: {now_local.isoformat()}\n"
        f"- iso_utc: {now_utc.isoformat()}\n"
        f"- last_24h_start_local: {window_start.isoformat()}\n"
    )
