from __future__ import annotations

from enum import Enum
from typing import Literal, Optional, Protocol

from pydantic import BaseModel, Field, field_validator, model_validator


def _strip_non_empty(value: str, field_name: str, *, max_len: int = 128) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(f"{field_name} must not be blank")
    if len(cleaned) > max_len:
        raise ValueError(f"{field_name} exceeds maximum length of {max_len}")
    return cleaned


class GeoPoint(BaseModel):
    """WGS-84 geographic coordinate."""

    lat: float = Field(..., ge=-90.0, le=90.0, allow_inf_nan=False, examples=[22.5431])
    lon: float = Field(..., ge=-180.0, le=180.0, allow_inf_nan=False, examples=[114.0579])


class NormalizedBBox(BaseModel):
    """Resolution-independent bounding box normalized to [0.0, 1.0]."""

    x1: float = Field(..., ge=0.0, le=1.0, examples=[0.40])
    y1: float = Field(..., ge=0.0, le=1.0, examples=[0.40])
    x2: float = Field(..., ge=0.0, le=1.0, examples=[0.52])
    y2: float = Field(..., ge=0.0, le=1.0, examples=[0.48])

    @model_validator(mode="after")
    def _validate_order(self) -> NormalizedBBox:
        if self.x1 >= self.x2 or self.y1 >= self.y2:
            raise ValueError("Bounding box must satisfy x1 < x2 and y1 < y2")
        return self

    @property
    def width(self) -> float:
        return self.x2 - self.x1

    @property
    def height(self) -> float:
        return self.y2 - self.y1

    @property
    def center_x(self) -> float:
        return (self.x1 + self.x2) * 0.5

    @property
    def center_y(self) -> float:
        return (self.y1 + self.y2) * 0.5


class TargetPoi(BaseModel):
    """User-confirmed destination POI to lock onto during arrival."""

    poi_id: str = Field(..., min_length=1, max_length=128, examples=["poi-baijin"])
    name: str = Field(..., min_length=1, max_length=128, examples=["百津汤包"])
    aliases: list[str] = Field(default_factory=list, max_length=20, examples=[["百津"]])
    location: Optional[GeoPoint] = None

    @field_validator("poi_id", "name")
    @classmethod
    def _validate_non_blank(cls, value: str, info: object) -> str:
        field_name = getattr(info, "field_name", None) or "value"
        return _strip_non_empty(value, field_name, max_len=128)

    @field_validator("aliases")
    @classmethod
    def _validate_aliases(cls, aliases: list[str]) -> list[str]:
        if len(aliases) > 20:
            raise ValueError("aliases exceeds maximum count of 20")
        cleaned: list[str] = []
        for item in aliases:
            trimmed = item.strip()
            if not trimmed:
                continue
            if len(trimmed) > 128:
                raise ValueError("alias exceeds maximum length of 128")
            cleaned.append(trimmed)
        return cleaned


class OcrDetection(BaseModel):
    """Single OCR text detection in normalized frame coordinates."""

    text: str = Field(..., min_length=1, examples=["古津汤包"])
    conf: float = Field(..., ge=0.0, le=1.0, examples=[0.92])
    bbox: NormalizedBBox


class VisionState(str, Enum):
    IDLE = "idle"
    SEARCHING = "searching"
    LOCKED = "locked"
    LOST = "lost"


class VisionConfig(BaseModel):
    """Deterministic configuration for the targeted POI vision pipeline."""

    ocr_every_n_frames: int = Field(default=5, ge=1, le=60)
    min_ocr_conf: float = Field(default=0.50, ge=0.0, le=1.0)
    min_match_score: float = Field(default=0.60, ge=0.0, le=1.0)
    confirm_hits: int = Field(default=2, ge=1, le=10)
    max_missed_ocr_cycles: int = Field(default=2, ge=1, le=20)
    max_extrapolate_frames: int = Field(default=15, ge=0, le=120)
    ema_alpha: float = Field(default=0.45, gt=0.0, le=1.0)


class VisionFrameEvent(BaseModel):
    """Recognition result or live capture status notification."""

    frame_index: int = Field(..., ge=0, examples=[120])
    timestamp_ms: int = Field(..., ge=0, examples=[4000])
    state: VisionState = Field(..., examples=[VisionState.LOCKED])
    target_poi_id: Optional[str] = Field(default=None, examples=["poi-baijin"])
    target_name: Optional[str] = Field(default=None, examples=["百津汤包"])
    bbox: Optional[NormalizedBBox] = None
    matched_text: Optional[str] = Field(default=None, examples=["古津汤包"])
    match_score: float = Field(default=0.0, ge=0.0, le=1.0, examples=[0.75])
    is_extrapolated: bool = Field(default=False)
    ocr_ran: bool = Field(default=False)
    frame_available: bool = Field(
        default=True,
        description="False for a stream loss notification using the next frame index without consuming it.",
        examples=[False],
    )


class TextDetector(Protocol):
    """Pluggable OCR detector interface for decoupling CV runtime from core logic."""

    def detect(self, frame: object, frame_index: int) -> list[OcrDetection]:
        ...


class OcrControlMode(str, Enum):
    AUTO = "auto"
    ON = "on"
    OFF = "off"


class CameraLifecycleState(str, Enum):
    OFF = "off"
    PREWARMING = "prewarming"
    CONNECTING = "connecting"
    STREAMING = "streaming"
    UNAVAILABLE = "unavailable"


class GpsHealthLevel(str, Enum):
    NORMAL = "normal"
    LOW_ACCURACY = "low_accuracy"
    UNAVAILABLE = "unavailable"


class VisionStreamEvent(BaseModel):
    """Target-revision-fenced WebSocket event sent to browser Vision overlays."""

    session_id: str = Field(..., min_length=1, examples=["nav-live-1"])
    target_revision: int = Field(..., ge=0, examples=[1])
    frame_index: int = Field(..., ge=0, examples=[120])
    timestamp_ms: int = Field(..., ge=0, examples=[4000])
    captured_at: str = Field(..., min_length=1, examples=["2026-12-09T04:00:00Z"])
    state: VisionState = Field(..., examples=[VisionState.LOCKED])
    target_poi_id: Optional[str] = Field(default=None, examples=["poi-baijin"])
    target_name: Optional[str] = Field(default=None, examples=["百津汤包"])
    bbox: Optional[NormalizedBBox] = None
    frame_width: int = Field(default=0, ge=0, examples=[1280])
    frame_height: int = Field(default=0, ge=0, examples=[720])
    rotation_applied_deg: Literal[0, 90, 180, 270] = Field(default=0, examples=[0])
    frame_available: bool = Field(default=True, examples=[True])
    camera_state: CameraLifecycleState = Field(default=CameraLifecycleState.STREAMING, examples=[CameraLifecycleState.STREAMING])
    ocr_control: OcrControlMode = Field(default=OcrControlMode.AUTO, examples=[OcrControlMode.AUTO])
    ocr_active: bool = Field(default=False, examples=[True])
    ocr_healthy: bool = Field(default=True, examples=[True])


class VisionActivateRequest(BaseModel):
    """Activate single-owner camera stream and bind a live navigation target."""

    session_id: str = Field(..., min_length=1, max_length=128, examples=["nav-live-1"])
    target_revision: int = Field(..., ge=1, examples=[1])
    target: TargetPoi
    ocr_control: OcrControlMode = Field(default=OcrControlMode.AUTO, examples=[OcrControlMode.AUTO])

    @field_validator("session_id")
    @classmethod
    def _validate_session_id(cls, value: str) -> str:
        return _strip_non_empty(value, "session_id", max_len=128)


class VisionTargetUpdateRequest(BaseModel):
    """Atomically switch Vision recognition target on confirmed destination change."""

    session_id: str = Field(..., min_length=1, max_length=128, examples=["nav-live-1"])
    target_revision: int = Field(..., ge=1, examples=[2])
    target: TargetPoi

    @field_validator("session_id")
    @classmethod
    def _validate_session_id(cls, value: str) -> str:
        return _strip_non_empty(value, "session_id", max_len=128)


class VisionOcrControlRequest(BaseModel):
    """Manual OCR mode override (AUTO / ON / OFF)."""

    control: OcrControlMode = Field(..., examples=[OcrControlMode.ON])
    session_id: Optional[str] = Field(default=None, min_length=1, max_length=128, examples=["nav-live-1"])
    remaining_distance_m: Optional[float] = Field(default=None, ge=0.0, allow_inf_nan=False, examples=[120.0])
    gps_health: Optional[GpsHealthLevel] = Field(default=None, examples=[GpsHealthLevel.NORMAL])

    @field_validator("session_id")
    @classmethod
    def _validate_session_id(cls, value: Optional[str]) -> Optional[str]:
        return _strip_non_empty(value, "session_id", max_len=128) if value is not None else None


class VisionNavContextRequest(BaseModel):
    """Navigation distance & GPS health context used for OCR AUTO geofence hysteresis."""

    session_id: str = Field(..., min_length=1, max_length=128, examples=["nav-live-1"])
    remaining_distance_m: Optional[float] = Field(default=None, ge=0.0, allow_inf_nan=False, examples=[120.0])
    gps_health: GpsHealthLevel = Field(default=GpsHealthLevel.NORMAL, examples=[GpsHealthLevel.NORMAL])

    @field_validator("session_id")
    @classmethod
    def _validate_session_id(cls, value: str) -> str:
        return _strip_non_empty(value, "session_id", max_len=128)


class VisionReleaseRequest(BaseModel):
    """Release active camera and OCR resources."""

    session_id: Optional[str] = Field(default=None, min_length=1, max_length=128, examples=["nav-live-1"])

    @field_validator("session_id")
    @classmethod
    def _validate_session_id(cls, value: Optional[str]) -> Optional[str]:
        return _strip_non_empty(value, "session_id", max_len=128) if value is not None else None


class VisionStatusResponse(BaseModel):
    """Current camera capture and OCR worker status snapshot."""

    camera_state: CameraLifecycleState = Field(..., examples=[CameraLifecycleState.STREAMING])
    ocr_control: OcrControlMode = Field(..., examples=[OcrControlMode.AUTO])
    ocr_active: bool = Field(..., examples=[False])
    ocr_healthy: bool = Field(..., examples=[True])
    vision_state: VisionState = Field(..., examples=[VisionState.SEARCHING])
    session_id: Optional[str] = Field(default=None, examples=["nav-live-1"])
    target_revision: int = Field(default=0, ge=0, examples=[1])
    target_name: Optional[str] = Field(default=None, examples=["百津汤包"])
    frame_width: int = Field(default=0, ge=0, examples=[1280])
    frame_height: int = Field(default=0, ge=0, examples=[720])
    rotation_applied_deg: Literal[0, 90, 180, 270] = Field(default=0, examples=[0])
    error: Optional[str] = Field(default=None, examples=[None])
    ocr_error: Optional[str] = Field(default=None, examples=[None])
