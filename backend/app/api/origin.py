from __future__ import annotations

from urllib.parse import urlparse

from app.config import Settings


def is_allowed_origin(origin: str | None, host_header: str | None, settings: Settings) -> bool:
    if not origin:
        return True
    normalized = origin.strip()
    if normalized in settings.vision_allowed_origins:
        return True
    parsed = urlparse(normalized)
    if parsed.scheme in ("http", "https") and parsed.netloc and host_header:
        return parsed.netloc.lower() == host_header.strip().lower()
    return False
