from __future__ import annotations

from enum import Enum
from typing import Optional, Protocol

from pydantic import BaseModel, Field, model_validator


class GeoPoint(BaseModel):
    """WGS-84 geographic coordinate."""

    lat: float = Field(..., ge=-90.0, le=90.0, examples=[22.5431])
    lon: float = Field(..., ge=-180.0, le=180.0, examples=[114.0579])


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

    poi_id: str = Field(..., min_length=1, examples=["poi-baijin"])
    name: str = Field(..., min_length=1, examples=["百津汤包"])
    aliases: list[str] = Field(default_factory=list, examples=[["百津"]])
    location: Optional[GeoPoint] = None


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
