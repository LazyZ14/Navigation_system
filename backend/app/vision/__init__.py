"""Decoupled targeted-POI vision recognition package."""

from app.vision.matcher import match_target_poi, normalize_poi_text
from app.vision.models import (
    GeoPoint,
    NormalizedBBox,
    OcrDetection,
    TargetPoi,
    TextDetector,
    VisionConfig,
    VisionFrameEvent,
    VisionState,
)
from app.vision.pipeline import TargetPoiVisionPipeline

__all__ = [
    "GeoPoint",
    "NormalizedBBox",
    "OcrDetection",
    "TargetPoi",
    "TargetPoiVisionPipeline",
    "TextDetector",
    "VisionConfig",
    "VisionFrameEvent",
    "VisionState",
    "match_target_poi",
    "normalize_poi_text",
]
