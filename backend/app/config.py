import json
import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    gps_device_tokens: dict[str, str]
    gps_max_active_streams: int
    vision_source: str = ""
    vision_rotate: str = "auto"
    vision_target_fps: float = 15.0
    vision_jpeg_quality: int = 80
    vision_prewarm_idle_ttl_s: float = 15.0
    vision_ocr_auto_enter_m: float = 150.0
    vision_ocr_auto_exit_m: float = 200.0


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
    return Settings(
        gps_device_tokens=_load_gps_device_tokens(os.getenv("GPS_DEVICE_TOKENS_JSON")),
        gps_max_active_streams=int(os.getenv("GPS_MAX_ACTIVE_STREAMS", "100")),
        vision_source=os.getenv("VISION_SOURCE", "").strip(),
        vision_rotate=os.getenv("VISION_ROTATE", "auto").strip() or "auto",
        vision_target_fps=float(os.getenv("VISION_TARGET_FPS", "15.0")),
        vision_jpeg_quality=int(os.getenv("VISION_JPEG_QUALITY", "80")),
        vision_prewarm_idle_ttl_s=float(os.getenv("VISION_PREWARM_IDLE_TTL_S", "15.0")),
        vision_ocr_auto_enter_m=float(os.getenv("VISION_OCR_AUTO_ENTER_M", "150.0")),
        vision_ocr_auto_exit_m=float(os.getenv("VISION_OCR_AUTO_EXIT_M", "200.0")),
    )
