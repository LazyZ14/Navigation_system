import json
import math
import os
from dataclasses import dataclass

_DEFAULT_VISION_ALLOWED_ORIGINS = (
    "http://localhost:15173",
    "http://127.0.0.1:15173",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:8000",
    "http://127.0.0.1:8000",
    "http://localhost",
    "http://127.0.0.1",
)
_VALID_VISION_ROTATIONS = frozenset({"auto", "0", "90", "180", "270"})


@dataclass(frozen=True)
class Settings:
    gps_device_tokens: dict[str, str]
    gps_max_active_streams: int
    navigation_db_path: str = "data/navigation/sessions.sqlite3"
    navigation_session_ttl_s: float = 3600.0
    vision_source: str = ""
    vision_rotate: str = "auto"
    vision_target_fps: float = 15.0
    vision_jpeg_quality: int = 80
    vision_prewarm_idle_ttl_s: float = 15.0
    vision_ocr_auto_enter_m: float = 150.0
    vision_ocr_auto_exit_m: float = 200.0
    vision_allowed_origins: tuple[str, ...] = _DEFAULT_VISION_ALLOWED_ORIGINS
    vision_access_token: str | None = None
    vision_max_mjpeg_clients: int = 4
    vision_max_ws_subscribers: int = 8


def _parse_vision_rotate(raw_value: str | None) -> str:
    val = (raw_value or "auto").strip().lower()
    return val if val in _VALID_VISION_ROTATIONS else "auto"


def _parse_finite_float(
    raw_value: str | None,
    default: float,
    *,
    min_value: float,
    max_value: float | None = None,
) -> float:
    if raw_value is None or not raw_value.strip():
        return default
    try:
        parsed = float(raw_value.strip())
    except ValueError:
        return default
    if not math.isfinite(parsed) or parsed < min_value:
        return default
    if max_value is not None and parsed > max_value:
        return max_value
    return parsed


def _parse_bounded_int(
    raw_value: str | None,
    default: int,
    *,
    min_value: int,
    max_value: int | None = None,
) -> int:
    if raw_value is None or not raw_value.strip():
        return default
    try:
        parsed = int(raw_value.strip())
    except ValueError:
        return default
    if parsed < min_value:
        return min_value
    if max_value is not None and parsed > max_value:
        return max_value
    return parsed


def _load_vision_allowed_origins(raw_value: str | None) -> tuple[str, ...]:
    if raw_value is None or not raw_value.strip():
        return _DEFAULT_VISION_ALLOWED_ORIGINS
    origins = tuple(item.strip() for item in raw_value.split(",") if item.strip())
    return origins or _DEFAULT_VISION_ALLOWED_ORIGINS


def _load_gps_device_tokens(raw_value: str | None) -> dict[str, str]:
    if not raw_value:
        return {}
    try:
        tokens = json.loads(raw_value)
    except json.JSONDecodeError as error:
        raise ValueError("GPS_DEVICE_TOKENS_JSON must be a JSON object") from error
    if not isinstance(tokens, dict) or any(not isinstance(device_id, str) or not isinstance(token, str) or not token for device_id, token in tokens.items()):
        raise ValueError("GPS_DEVICE_TOKENS_JSON must map device IDs to non-empty tokens")
    return tokens


def get_settings() -> Settings:
    enter_m = _parse_finite_float(os.getenv("VISION_OCR_AUTO_ENTER_M"), 150.0, min_value=0.0)
    exit_m = _parse_finite_float(os.getenv("VISION_OCR_AUTO_EXIT_M"), 200.0, min_value=enter_m)
    token_raw = os.getenv("VISION_ACCESS_TOKEN", "").strip()
    return Settings(
        gps_device_tokens=_load_gps_device_tokens(os.getenv("GPS_DEVICE_TOKENS_JSON")),
        gps_max_active_streams=int(os.getenv("GPS_MAX_ACTIVE_STREAMS", "100")),
        navigation_db_path=os.getenv("NAVIGATION_DB_PATH", "").strip() or "data/navigation/sessions.sqlite3",
        navigation_session_ttl_s=_parse_finite_float(os.getenv("NAVIGATION_SESSION_TTL_S"), 3600.0, min_value=60.0),
        vision_source=os.getenv("VISION_SOURCE", "").strip(),
        vision_rotate=_parse_vision_rotate(os.getenv("VISION_ROTATE")),
        vision_target_fps=_parse_finite_float(os.getenv("VISION_TARGET_FPS"), 15.0, min_value=1.0, max_value=60.0),
        vision_jpeg_quality=_parse_bounded_int(os.getenv("VISION_JPEG_QUALITY"), 80, min_value=10, max_value=100),
        vision_prewarm_idle_ttl_s=_parse_finite_float(os.getenv("VISION_PREWARM_IDLE_TTL_S"), 15.0, min_value=0.1),
        vision_ocr_auto_enter_m=enter_m,
        vision_ocr_auto_exit_m=max(exit_m, enter_m),
        vision_allowed_origins=_load_vision_allowed_origins(os.getenv("VISION_ALLOWED_ORIGINS")),
        vision_access_token=token_raw or None,
        vision_max_mjpeg_clients=_parse_bounded_int(os.getenv("VISION_MAX_MJPEG_CLIENTS"), 4, min_value=1),
        vision_max_ws_subscribers=_parse_bounded_int(os.getenv("VISION_MAX_WS_SUBSCRIBERS"), 8, min_value=1),
    )
