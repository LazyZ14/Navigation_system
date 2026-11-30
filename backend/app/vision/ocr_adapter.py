from __future__ import annotations

from typing import Any

from app.vision.models import NormalizedBBox, OcrDetection


class RapidOcrTextDetector:
    """RapidOCR (PP-OCRv4) implementation of TextDetector with lazy runtime import."""

    def __init__(self, resize_max_side: int = 1280) -> None:
        self._resize_max_side = resize_max_side
        self._engine: Any = None

    def _ensure_engine(self) -> Any:
        if self._engine is None:
            try:
                from rapidocr_onnxruntime import RapidOCR  # type: ignore
            except ImportError as exc:
                raise RuntimeError(
                    "RapidOCR is not installed. Install optional dependencies with: "
                    "pip install '.[vision]'"
                ) from exc
            self._engine = RapidOCR()
        return self._engine

    def detect(self, frame: object, frame_index: int) -> list[OcrDetection]:
        del frame_index
        import cv2  # type: ignore
        import numpy as np  # type: ignore

        if not isinstance(frame, np.ndarray) or frame.size == 0 or frame.ndim not in (2, 3):
            return []

        height, width = frame.shape[:2]
        if height <= 0 or width <= 0:
            return []

        scale = 1.0
        img_for_ocr = frame
        max_side = max(height, width)
        if self._resize_max_side > 0 and max_side > self._resize_max_side:
            scale = self._resize_max_side / float(max_side)
            new_w = max(1, int(round(width * scale)))
            new_h = max(1, int(round(height * scale)))
            img_for_ocr = cv2.resize(frame, (new_w, new_h), interpolation=cv2.INTER_AREA)

        engine = self._ensure_engine()
        result, _ = engine(img_for_ocr)
        if not result:
            return []

        ocr_h, ocr_w = img_for_ocr.shape[:2]
        detections: list[OcrDetection] = []
        for item in result:
            poly = item[0]
            text = str(item[1]).strip()
            conf = float(item[2])
            if not text:
                continue

            xs = [float(pt[0]) / ocr_w for pt in poly]
            ys = [float(pt[1]) / ocr_h for pt in poly]
            rx1 = round(max(0.0, min(1.0, min(xs))), 6)
            ry1 = round(max(0.0, min(1.0, min(ys))), 6)
            rx2 = round(max(0.0, min(1.0, max(xs))), 6)
            ry2 = round(max(0.0, min(1.0, max(ys))), 6)
            if rx2 <= rx1 or ry2 <= ry1:
                continue

            detections.append(
                OcrDetection(
                    text=text,
                    conf=max(0.0, min(1.0, conf)),
                    bbox=NormalizedBBox(x1=rx1, y1=ry1, x2=rx2, y2=ry2),
                )
            )
        return detections
