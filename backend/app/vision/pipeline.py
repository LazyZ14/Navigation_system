from __future__ import annotations

from app.vision.matcher import select_best_detection
from app.vision.models import (
    TargetPoi,
    TextDetector,
    VisionConfig,
    VisionFrameEvent,
    VisionState,
)
from app.vision.tracker import SingleTargetTracker


class TargetPoiVisionPipeline:
    """Deterministic skip-frame OCR + single-target tracking pipeline."""

    def __init__(
        self,
        detector: TextDetector,
        config: VisionConfig | None = None,
    ) -> None:
        self._detector = detector
        self._config = config or VisionConfig()
        self._tracker = SingleTargetTracker(ema_alpha=self._config.ema_alpha)
        self._target: TargetPoi | None = None
        self._state: VisionState = VisionState.IDLE
        self._consecutive_hits: int = 0
        self._missed_ocr_cycles: int = 0
        self._last_matched_text: str | None = None
        self._last_match_score: float = 0.0
        self._last_ocr_frame: int | None = None

    @property
    def state(self) -> VisionState:
        return self._state

    @property
    def target(self) -> TargetPoi | None:
        return self._target

    def set_target(self, target: TargetPoi) -> None:
        self._target = target
        self._state = VisionState.SEARCHING
        self._reset_tracking_state()

    def clear_target(self) -> None:
        self._target = None
        self._state = VisionState.IDLE
        self._reset_tracking_state()

    def _reset_tracking_state(self) -> None:
        self._tracker.reset()
        self._consecutive_hits = 0
        self._missed_ocr_cycles = 0
        self._last_matched_text = None
        self._last_match_score = 0.0
        self._last_ocr_frame = None

    def _should_run_ocr(self, frame_index: int) -> bool:
        if self._last_ocr_frame is None or frame_index < self._last_ocr_frame:
            return True
        return (frame_index - self._last_ocr_frame) >= self._config.ocr_every_n_frames

    def process_frame(
        self,
        frame: object,
        frame_index: int,
        timestamp_ms: int,
    ) -> VisionFrameEvent:
        if self._target is None:
            return VisionFrameEvent(
                frame_index=frame_index,
                timestamp_ms=timestamp_ms,
                state=VisionState.IDLE,
            )

        run_ocr = self._should_run_ocr(frame_index)
        if run_ocr:
            self._last_ocr_frame = frame_index
            detections = self._detector.detect(frame, frame_index)
            best_det, best_score = select_best_detection(
                detections=detections,
                target=self._target,
                min_ocr_conf=self._config.min_ocr_conf,
                min_match_score=self._config.min_match_score,
            )

            if best_det is not None:
                self._consecutive_hits += 1
                self._missed_ocr_cycles = 0
                self._last_matched_text = best_det.text
                self._last_match_score = best_score
                smoothed_bbox = self._tracker.update(best_det.bbox, frame_index)

                if self._consecutive_hits >= self._config.confirm_hits:
                    self._state = VisionState.LOCKED
                    return VisionFrameEvent(
                        frame_index=frame_index,
                        timestamp_ms=timestamp_ms,
                        state=VisionState.LOCKED,
                        target_poi_id=self._target.poi_id,
                        target_name=self._target.name,
                        bbox=smoothed_bbox,
                        matched_text=self._last_matched_text,
                        match_score=self._last_match_score,
                        is_extrapolated=False,
                        ocr_ran=True,
                    )

                # Hit recorded but waiting for confirm_hits (anti-flicker)
                return VisionFrameEvent(
                    frame_index=frame_index,
                    timestamp_ms=timestamp_ms,
                    state=VisionState.SEARCHING,
                    target_poi_id=self._target.poi_id,
                    target_name=self._target.name,
                    bbox=None,
                    matched_text=self._last_matched_text,
                    match_score=self._last_match_score,
                    is_extrapolated=False,
                    ocr_ran=True,
                )

            # OCR ran and did not find the target
            if self._state == VisionState.LOCKED:
                self._missed_ocr_cycles += 1
                if self._missed_ocr_cycles >= self._config.max_missed_ocr_cycles:
                    self._state = VisionState.LOST
                    self._tracker.reset()
                    self._consecutive_hits = 0
                    self._last_matched_text = None
                    self._last_match_score = 0.0
                    return VisionFrameEvent(
                        frame_index=frame_index,
                        timestamp_ms=timestamp_ms,
                        state=VisionState.LOST,
                        target_poi_id=self._target.poi_id,
                        target_name=self._target.name,
                        bbox=None,
                        ocr_ran=True,
                    )
            else:
                self._consecutive_hits = 0
                self._tracker.reset()
                self._last_matched_text = None
                self._last_match_score = 0.0

        # Non-OCR frame (or locked frame within missed-cycle tolerance): extrapolate if locked
        if self._state == VisionState.LOCKED and self._tracker.last_frame_index is not None:
            age = frame_index - self._tracker.last_frame_index
            if age <= self._config.max_extrapolate_frames:
                predicted = self._tracker.predict(frame_index)
                if predicted is not None:
                    return VisionFrameEvent(
                        frame_index=frame_index,
                        timestamp_ms=timestamp_ms,
                        state=VisionState.LOCKED,
                        target_poi_id=self._target.poi_id,
                        target_name=self._target.name,
                        bbox=predicted,
                        matched_text=self._last_matched_text,
                        match_score=self._last_match_score,
                        is_extrapolated=True,
                        ocr_ran=run_ocr,
                    )
            # Exceeded extrapolation window -> LOST
            self._state = VisionState.LOST
            self._tracker.reset()
            self._consecutive_hits = 0
            self._last_matched_text = None
            self._last_match_score = 0.0

        return VisionFrameEvent(
            frame_index=frame_index,
            timestamp_ms=timestamp_ms,
            state=self._state,
            target_poi_id=self._target.poi_id,
            target_name=self._target.name,
            bbox=None,
            ocr_ran=run_ocr,
        )
