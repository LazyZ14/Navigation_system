from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import logging
import math
import re
import threading
import time
from typing import Any, AsyncIterator, Callable, Literal, Optional

from app.vision.models import (
    CameraLifecycleState,
    GpsHealthLevel,
    OcrControlMode,
    TargetPoi,
    TextDetector,
    VisionConfig,
    VisionState,
    VisionStatusResponse,
    VisionStreamEvent,
)
from app.vision.ocr_adapter import RapidOcrTextDetector
from app.vision.pipeline import TargetPoiVisionPipeline
from app.vision.stream_runner import _capture_metadata, _is_valid_frame, open_capture, parse_source

logger = logging.getLogger(__name__)

_VALID_ROTATIONS = (0, 90, 180, 270)
_VALID_ROTATE_SETTINGS = frozenset({"auto", "0", "90", "180", "270"})
_CREDENTIAL_URL_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^\s/@]+@)?([^\s/]+)")


class VisionCapacityError(RuntimeError):
    """Raised when active MJPEG or WebSocket vision client limit is reached."""


def _scrub_error_detail(detail: object) -> str:
    text = str(detail)
    return _CREDENTIAL_URL_RE.sub(r"\1[redacted]", text)


def _require_finite(name: str, value: float) -> float:
    parsed = float(value)
    if not math.isfinite(parsed):
        raise ValueError(f"{name} must be a finite number")
    return parsed


def _default_utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _default_rotate(img: Any, deg: int) -> Any:
    if deg == 0:
        return img
    import cv2  # type: ignore

    code = {
        90: cv2.ROTATE_90_CLOCKWISE,
        180: cv2.ROTATE_180,
        270: cv2.ROTATE_90_COUNTERCLOCKWISE,
    }.get(deg)
    return cv2.rotate(img, code) if code is not None else img


def _default_jpeg_encoder(frame: Any, quality: int) -> bytes | None:
    import cv2  # type: ignore

    ok, encoded = cv2.imencode(
        ".jpg",
        frame,
        [int(cv2.IMWRITE_JPEG_QUALITY), max(10, min(100, int(quality)))],
    )
    if not ok:
        return None
    return encoded.tobytes()


class VisionStreamManager:
    """Single-owner camera capture, JPEG ring buffer, and OCR event fan-out manager."""

    def __init__(
        self,
        *,
        source: int | str = "",
        rotate: str = "auto",
        target_fps: float = 15.0,
        jpeg_quality: int = 80,
        prewarm_idle_ttl_s: float = 15.0,
        ocr_auto_enter_m: float = 150.0,
        ocr_auto_exit_m: float = 200.0,
        max_read_failures: int = 3,
        reconnect_base_delay_s: float = 0.5,
        reconnect_max_delay_s: float = 5.0,
        ocr_retry_base_delay_s: float = 0.2,
        ocr_retry_max_delay_s: float = 5.0,
        max_mjpeg_clients: int = 4,
        max_ws_subscribers: int = 8,
        timeout_ms: int = 5000,
        vision_config: VisionConfig | None = None,
        capture_factory: Callable[[int | str], Any] | None = None,
        detector_factory: Callable[[], TextDetector] | None = None,
        rotate_fn: Callable[[Any, int], Any] | None = None,
        jpeg_encoder: Callable[[Any, int], bytes | None] | None = None,
        clock: Callable[[], float] = time.monotonic,
        utc_now: Callable[[], str] = _default_utc_now,
    ) -> None:
        normalized_rotate = str(rotate).strip().lower()
        if normalized_rotate not in _VALID_ROTATE_SETTINGS:
            raise ValueError(f"Unsupported rotate value: {rotate!r}")

        self._raw_source = source
        self._rotate = normalized_rotate
        self._target_fps = max(1.0, min(60.0, _require_finite("target_fps", target_fps)))
        self._jpeg_quality = max(10, min(100, int(jpeg_quality)))
        self._prewarm_idle_ttl_s = max(0.01, _require_finite("prewarm_idle_ttl_s", prewarm_idle_ttl_s))
        self._ocr_auto_enter_m = max(0.0, _require_finite("ocr_auto_enter_m", ocr_auto_enter_m))
        self._ocr_auto_exit_m = max(self._ocr_auto_enter_m, _require_finite("ocr_auto_exit_m", ocr_auto_exit_m))
        self._max_read_failures = max(1, int(max_read_failures))
        self._reconnect_base_delay_s = max(0.01, _require_finite("reconnect_base_delay_s", reconnect_base_delay_s))
        self._reconnect_max_delay_s = max(
            self._reconnect_base_delay_s,
            _require_finite("reconnect_max_delay_s", reconnect_max_delay_s),
        )
        self._ocr_retry_base_delay_s = max(0.01, _require_finite("ocr_retry_base_delay_s", ocr_retry_base_delay_s))
        self._ocr_retry_max_delay_s = max(
            self._ocr_retry_base_delay_s,
            _require_finite("ocr_retry_max_delay_s", ocr_retry_max_delay_s),
        )
        self._max_mjpeg_clients = max(1, int(max_mjpeg_clients))
        self._max_ws_subscribers = max(1, int(max_ws_subscribers))
        self._timeout_ms = max(100, int(timeout_ms))
        self._vision_config = vision_config or VisionConfig()

        self._capture_factory = capture_factory or (lambda s: open_capture(s, self._timeout_ms))
        self._detector_factory = detector_factory or (lambda: RapidOcrTextDetector())
        self._rotate_fn = rotate_fn or _default_rotate
        self._jpeg_encoder = jpeg_encoder or _default_jpeg_encoder
        self._clock = clock
        self._utc_now = utc_now

        self._lock = threading.RLock()
        self._op_lock = asyncio.Lock()
        self._worker_stop_event: threading.Event | None = None
        self._worker_thread: threading.Thread | None = None
        self._previous_workers: list[threading.Thread] = []

        # Exclusively owned by worker thread (never touched on event loop).
        self._worker_detector: TextDetector | None = None
        self._worker_pipeline: TargetPoiVisionPipeline | None = None

        self._camera_state: CameraLifecycleState = CameraLifecycleState.OFF
        self._ocr_control: OcrControlMode = OcrControlMode.AUTO
        self._ocr_active: bool = False
        self._ocr_healthy: bool = True
        self._vision_state: VisionState = VisionState.IDLE
        self._session_id: str | None = None
        self._target_revision: int = 0
        self._target: TargetPoi | None = None
        self._pipeline_generation: int = 0
        self._event_epoch: int = 0
        self._last_remaining_distance_m: float | None = None
        self._last_gps_health: GpsHealthLevel = GpsHealthLevel.UNAVAILABLE

        self._frame_index: int = 0
        self._frame_width: int = 0
        self._frame_height: int = 0
        self._rotation_applied_deg: Literal[0, 90, 180, 270] = 0
        self._error: str | None = None
        self._ocr_error: str | None = None
        self._prewarm_started_at: float | None = None
        self._stream_started_at: float = 0.0

        self._latest_jpeg: bytes | None = None
        self._latest_jpeg_seq: int = 0
        self._latest_event: VisionStreamEvent | None = None

        self._subscribers: dict[asyncio.Queue[VisionStreamEvent], asyncio.AbstractEventLoop] = {}
        self._frame_waiters: dict[asyncio.Event, asyncio.AbstractEventLoop] = {}

    def _resolved_source(self) -> int | str | None:
        if isinstance(self._raw_source, int):
            return self._raw_source
        raw = str(self._raw_source).strip()
        if not raw:
            return None
        return parse_source(raw)

    def _ensure_worker_pipeline(self) -> TargetPoiVisionPipeline:
        if self._worker_detector is None:
            self._worker_detector = self._detector_factory()
        if self._worker_pipeline is None:
            self._worker_pipeline = TargetPoiVisionPipeline(
                detector=self._worker_detector,
                config=self._vision_config,
            )
        return self._worker_pipeline

    def _compute_ocr_active_locked(
        self,
        remaining_distance_m: float | None,
        gps_health: GpsHealthLevel,
    ) -> bool:
        if self._target is None or self._ocr_control == OcrControlMode.OFF:
            return False
        if self._ocr_control == OcrControlMode.ON:
            return True
        if gps_health == GpsHealthLevel.UNAVAILABLE:
            return False
        if remaining_distance_m is None or not math.isfinite(remaining_distance_m):
            return False
        if gps_health == GpsHealthLevel.LOW_ACCURACY:
            if remaining_distance_m >= self._ocr_auto_exit_m:
                return False
            return self._ocr_active
        if remaining_distance_m <= self._ocr_auto_enter_m:
            return True
        if remaining_distance_m >= self._ocr_auto_exit_m:
            return False
        return self._ocr_active

    def _build_status_locked(self) -> VisionStatusResponse:
        return VisionStatusResponse(
            camera_state=self._camera_state,
            ocr_control=self._ocr_control,
            ocr_active=self._ocr_active,
            ocr_healthy=self._ocr_healthy,
            vision_state=self._vision_state,
            session_id=self._session_id,
            target_revision=self._target_revision,
            target_name=self._target.name if self._target else None,
            frame_width=self._frame_width,
            frame_height=self._frame_height,
            rotation_applied_deg=self._rotation_applied_deg,
            error=self._error,
            ocr_error=self._ocr_error,
        )

    def status(self) -> VisionStatusResponse:
        with self._lock:
            return self._build_status_locked()

    def latest_jpeg_frame(self) -> bytes | None:
        with self._lock:
            return self._latest_jpeg

    def latest_event(self) -> VisionStreamEvent | None:
        with self._lock:
            return self._latest_event

    def subscribe_events(self) -> asyncio.Queue[VisionStreamEvent]:
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[VisionStreamEvent] = asyncio.Queue(maxsize=32)
        with self._lock:
            if len(self._subscribers) >= self._max_ws_subscribers:
                raise VisionCapacityError("WebSocket vision subscriber limit reached")
            self._subscribers[queue] = loop
        return queue

    def unsubscribe_events(self, queue: asyncio.Queue[VisionStreamEvent]) -> None:
        with self._lock:
            self._subscribers.pop(queue, None)

    def acquire_mjpeg_waiter(self) -> asyncio.Event:
        loop = asyncio.get_running_loop()
        wake_event = asyncio.Event()
        with self._lock:
            if len(self._frame_waiters) >= self._max_mjpeg_clients:
                raise VisionCapacityError("MJPEG client limit reached")
            self._frame_waiters[wake_event] = loop
        return wake_event

    def release_mjpeg_waiter(self, wake_event: asyncio.Event) -> None:
        with self._lock:
            self._frame_waiters.pop(wake_event, None)

    @staticmethod
    def _enqueue_drop_oldest(queue: asyncio.Queue[VisionStreamEvent], event: VisionStreamEvent) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            queue.put_nowait(event)
        except asyncio.QueueFull:
            pass

    def _enqueue_if_current(
        self,
        epoch: int,
        queue: asyncio.Queue[VisionStreamEvent],
        event: VisionStreamEvent,
    ) -> None:
        with self._lock:
            if epoch != self._event_epoch or queue not in self._subscribers:
                return
        self._enqueue_drop_oldest(queue, event)

    @staticmethod
    def _drain_queue(queue: asyncio.Queue[VisionStreamEvent]) -> None:
        while True:
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                break

    def _flush_subscribers_locked(self) -> None:
        self._event_epoch += 1
        items = list(self._subscribers.items())
        for queue, loop in items:
            if loop.is_closed():
                continue
            try:
                running = asyncio.get_running_loop()
            except RuntimeError:
                running = None
            if running is loop:
                self._drain_queue(queue)
            else:
                loop.call_soon_threadsafe(self._drain_queue, queue)

    def _publish_event_locked(self, event: VisionStreamEvent) -> None:
        self._latest_event = event
        epoch = self._event_epoch
        items = list(self._subscribers.items())
        for queue, loop in items:
            if loop.is_closed():
                continue
            try:
                running = asyncio.get_running_loop()
            except RuntimeError:
                running = None
            if running is loop:
                self._enqueue_drop_oldest(queue, event)
            else:
                loop.call_soon_threadsafe(self._enqueue_if_current, epoch, queue, event)

    def _notify_frame_waiters_locked(self) -> None:
        for ev, loop in list(self._frame_waiters.items()):
            if loop.is_closed():
                continue
            try:
                running = asyncio.get_running_loop()
            except RuntimeError:
                running = None
            if running is loop:
                ev.set()
            else:
                loop.call_soon_threadsafe(ev.set)

    def _has_active_worker_locked(self) -> bool:
        return (
            self._worker_thread is not None
            and self._worker_thread.is_alive()
            and self._worker_stop_event is not None
            and not self._worker_stop_event.is_set()
        )

    def _start_worker_locked(self) -> None:
        self._previous_workers = [t for t in self._previous_workers if t.is_alive()]
        if self._has_active_worker_locked():
            return
        if self._worker_thread is not None and self._worker_thread.is_alive():
            if self._worker_stop_event is not None:
                self._worker_stop_event.set()
            self._previous_workers.append(self._worker_thread)

        stop_event = threading.Event()
        self._worker_stop_event = stop_event
        self._stream_started_at = self._clock()
        thread = threading.Thread(
            target=self._capture_loop,
            args=(stop_event,),
            name="vision-stream-worker",
            daemon=True,
        )
        self._worker_thread = thread
        thread.start()

    def _stop_worker(self) -> None:
        with self._lock:
            stop_event = self._worker_stop_event
            thread = self._worker_thread
            prev_workers = list(self._previous_workers)
            if stop_event is not None:
                stop_event.set()
            self._worker_thread = None
            self._worker_stop_event = None
            self._notify_frame_waiters_locked()

        current = threading.current_thread()
        if thread is not None and thread is not current and thread.is_alive():
            thread.join(timeout=2.0)
            if thread.is_alive():
                with self._lock:
                    self._previous_workers.append(thread)

        for prev in prev_workers:
            if prev is not current and prev.is_alive():
                prev.join(timeout=0.5)

        with self._lock:
            self._previous_workers = [t for t in self._previous_workers if t.is_alive()]

    def _emit_synthetic_state_event_locked(
        self,
        *,
        state: VisionState,
        frame_available: bool | None = None,
    ) -> None:
        if not self._session_id:
            return
        resolved_available = (
            frame_available
            if frame_available is not None
            else (self._camera_state == CameraLifecycleState.STREAMING)
        )
        ts_ms = max(0, int((self._clock() - self._stream_started_at) * 1000.0)) if self._stream_started_at else 0
        event = VisionStreamEvent(
            session_id=self._session_id,
            target_revision=self._target_revision,
            frame_index=self._frame_index,
            timestamp_ms=ts_ms,
            captured_at=self._utc_now(),
            state=state,
            target_poi_id=self._target.poi_id if self._target else None,
            target_name=self._target.name if self._target else None,
            bbox=None,
            frame_width=self._frame_width,
            frame_height=self._frame_height,
            rotation_applied_deg=self._rotation_applied_deg,
            frame_available=resolved_available,
            camera_state=self._camera_state,
            ocr_control=self._ocr_control,
            ocr_active=self._ocr_active,
            ocr_healthy=self._ocr_healthy,
        )
        self._publish_event_locked(event)

    async def prewarm(self) -> VisionStatusResponse:
        async with self._op_lock:
            with self._lock:
                if self._session_id is not None:
                    return self._build_status_locked()

                if self._resolved_source() is None:
                    self._camera_state = CameraLifecycleState.UNAVAILABLE
                    self._error = "VISION_SOURCE not configured"
                    return self._build_status_locked()

                self._error = None
                if self._has_active_worker_locked():
                    self._prewarm_started_at = self._clock()
                    return self._build_status_locked()

                self._camera_state = CameraLifecycleState.PREWARMING
                self._prewarm_started_at = self._clock()
                self._ocr_active = False
                self._start_worker_locked()
                return self._build_status_locked()

    async def activate(
        self,
        session_id: str,
        target_revision: int,
        target: TargetPoi,
        ocr_control: OcrControlMode = OcrControlMode.AUTO,
    ) -> VisionStatusResponse:
        async with self._op_lock:
            with self._lock:
                if self._resolved_source() is None:
                    self._camera_state = CameraLifecycleState.UNAVAILABLE
                    self._error = "VISION_SOURCE not configured"
                    return self._build_status_locked()

                self._error = None
                self._prewarm_started_at = None
                self._session_id = session_id
                self._target_revision = target_revision
                self._target = target
                self._ocr_control = ocr_control
                self._ocr_healthy = True
                self._ocr_error = None
                self._last_remaining_distance_m = None
                self._last_gps_health = GpsHealthLevel.UNAVAILABLE
                self._pipeline_generation += 1

                self._ocr_active = ocr_control == OcrControlMode.ON
                self._vision_state = VisionState.SEARCHING if self._ocr_active else VisionState.IDLE

                if self._has_active_worker_locked():
                    if self._camera_state != CameraLifecycleState.UNAVAILABLE:
                        self._camera_state = CameraLifecycleState.STREAMING
                else:
                    self._camera_state = CameraLifecycleState.STREAMING
                    self._start_worker_locked()

                self._flush_subscribers_locked()
                self._emit_synthetic_state_event_locked(state=self._vision_state)
                return self._build_status_locked()

    async def update_target(
        self,
        session_id: str,
        target_revision: int,
        target: TargetPoi,
    ) -> VisionStatusResponse:
        async with self._op_lock:
            with self._lock:
                if self._session_id != session_id:
                    return self._build_status_locked()
                if target_revision <= self._target_revision:
                    return self._build_status_locked()

                self._target_revision = target_revision
                self._target = target
                self._last_remaining_distance_m = None
                self._pipeline_generation += 1
                self._ocr_active = self._ocr_control == OcrControlMode.ON
                self._vision_state = VisionState.SEARCHING if self._ocr_active else VisionState.IDLE
                self._flush_subscribers_locked()
                self._emit_synthetic_state_event_locked(state=self._vision_state)
                return self._build_status_locked()

    async def set_ocr_control(
        self,
        control: OcrControlMode,
        *,
        session_id: str | None = None,
        remaining_distance_m: float | None = None,
        gps_health: GpsHealthLevel | None = None,
    ) -> VisionStatusResponse:
        async with self._op_lock:
            with self._lock:
                if session_id is not None and self._session_id != session_id:
                    return self._build_status_locked()

                if remaining_distance_m is not None and math.isfinite(remaining_distance_m):
                    self._last_remaining_distance_m = max(0.0, float(remaining_distance_m))
                if gps_health is not None:
                    self._last_gps_health = gps_health

                prev_active = self._ocr_active
                self._ocr_control = control
                next_active = self._compute_ocr_active_locked(
                    self._last_remaining_distance_m,
                    self._last_gps_health,
                )
                self._ocr_active = next_active

                if control == OcrControlMode.OFF or (prev_active and not next_active):
                    self._pipeline_generation += 1
                    self._vision_state = VisionState.IDLE
                    self._flush_subscribers_locked()
                    self._emit_synthetic_state_event_locked(state=VisionState.IDLE)
                elif next_active and self._target is not None:
                    if not prev_active:
                        self._pipeline_generation += 1
                    self._vision_state = VisionState.SEARCHING
                    if not prev_active:
                        self._emit_synthetic_state_event_locked(state=VisionState.SEARCHING)
                else:
                    self._vision_state = VisionState.IDLE
                return self._build_status_locked()

    async def update_nav_context(
        self,
        session_id: str,
        remaining_distance_m: float | None,
        gps_health: GpsHealthLevel = GpsHealthLevel.NORMAL,
    ) -> VisionStatusResponse:
        async with self._op_lock:
            with self._lock:
                if self._session_id != session_id:
                    return self._build_status_locked()

                self._last_gps_health = gps_health
                self._last_remaining_distance_m = (
                    max(0.0, float(remaining_distance_m))
                    if remaining_distance_m is not None and math.isfinite(remaining_distance_m)
                    else None
                )

                prev_active = self._ocr_active
                next_active = self._compute_ocr_active_locked(
                    self._last_remaining_distance_m,
                    self._last_gps_health,
                )
                self._ocr_active = next_active

                if prev_active and not next_active:
                    self._pipeline_generation += 1
                    self._vision_state = VisionState.IDLE
                    self._flush_subscribers_locked()
                    self._emit_synthetic_state_event_locked(state=VisionState.IDLE)
                elif not prev_active and next_active and self._target is not None:
                    self._pipeline_generation += 1
                    self._vision_state = VisionState.SEARCHING
                    self._emit_synthetic_state_event_locked(state=VisionState.SEARCHING)
                return self._build_status_locked()

    async def release(self, session_id: str | None = None) -> VisionStatusResponse:
        async with self._op_lock:
            with self._lock:
                if session_id is not None and self._session_id != session_id:
                    return self._build_status_locked()
            await asyncio.to_thread(self._stop_worker)
            with self._lock:
                self._reset_session_locked(emit_terminal=True)
                return self._build_status_locked()

    def _reset_session_locked(self, *, emit_terminal: bool = False) -> None:
        had_session = self._session_id is not None
        self._camera_state = CameraLifecycleState.OFF
        self._ocr_control = OcrControlMode.AUTO
        self._ocr_active = False
        self._ocr_healthy = True
        self._vision_state = VisionState.IDLE
        self._pipeline_generation += 1
        self._flush_subscribers_locked()
        if emit_terminal and had_session:
            self._emit_synthetic_state_event_locked(state=VisionState.IDLE, frame_available=False)

        self._session_id = None
        self._target_revision = 0
        self._target = None
        self._last_remaining_distance_m = None
        self._last_gps_health = GpsHealthLevel.UNAVAILABLE
        self._frame_index = 0
        self._frame_width = 0
        self._frame_height = 0
        self._rotation_applied_deg = 0
        self._error = None
        self._ocr_error = None
        self._prewarm_started_at = None
        self._latest_jpeg = None
        self._latest_event = None
        self._notify_frame_waiters_locked()

    def _open_capture_safe(self, source: int | str) -> tuple[Any | None, float, int]:
        capture: Any | None = None
        try:
            capture = self._capture_factory(source)
            if capture is None or not capture.isOpened():
                if capture is not None:
                    try:
                        capture.release()
                    except Exception:
                        pass
                return None, self._target_fps, 0
            fps, rotate_deg = _capture_metadata(capture, self._rotate)
        except Exception as exc:
            logger.warning("Vision capture open failed: %s", _scrub_error_detail(exc))
            if capture is not None:
                try:
                    capture.release()
                except Exception:
                    pass
            with self._lock:
                self._error = "无法打开摄像头视频源"
            return None, self._target_fps, 0

        if rotate_deg not in _VALID_ROTATIONS:
            rotate_deg = 0
        return capture, fps, rotate_deg

    def _wait_previous_workers(self, stop_event: threading.Event) -> None:
        with self._lock:
            prev = list(self._previous_workers)
        for thread in prev:
            while thread.is_alive() and not stop_event.is_set():
                thread.join(timeout=0.05)

    def _capture_loop(self, stop_event: threading.Event) -> None:
        source = self._resolved_source()
        if source is None:
            with self._lock:
                if not stop_event.is_set():
                    self._camera_state = CameraLifecycleState.UNAVAILABLE
                    self._error = "VISION_SOURCE not configured"
                    self._notify_frame_waiters_locked()
            return

        self._wait_previous_workers(stop_event)

        capture: Any | None = None
        rotate_deg = 0
        reconnect_delay = self._reconnect_base_delay_s
        consecutive_failures = 0
        frame_interval = 1.0 / self._target_fps
        local_pipeline_gen = -1
        ocr_retry_delay = self._ocr_retry_base_delay_s
        ocr_next_retry_at = 0.0

        try:
            while not stop_event.is_set():
                with self._lock:
                    if stop_event.is_set():
                        break
                    if (
                        self._session_id is None
                        and self._prewarm_started_at is not None
                        and (self._clock() - self._prewarm_started_at) >= self._prewarm_idle_ttl_s
                    ):
                        stop_event.set()
                        if self._worker_thread is threading.current_thread():
                            self._worker_thread = None
                            self._worker_stop_event = None
                        self._reset_session_locked(emit_terminal=False)
                        break

                if capture is None:
                    capture, _fps, rotate_deg = self._open_capture_safe(source)
                    if stop_event.is_set():
                        break
                    if capture is None:
                        with self._lock:
                            if stop_event.is_set():
                                break
                            self._camera_state = CameraLifecycleState.UNAVAILABLE
                            self._error = self._error or "无法打开摄像头视频源"
                            self._latest_jpeg = None
                            self._emit_synthetic_state_event_locked(state=VisionState.LOST, frame_available=False)
                            self._notify_frame_waiters_locked()
                        stop_event.wait(reconnect_delay)
                        reconnect_delay = min(self._reconnect_max_delay_s, reconnect_delay * 2.0)
                        continue
                    reconnect_delay = self._reconnect_base_delay_s
                    consecutive_failures = 0

                loop_t0 = self._clock()
                try:
                    ok, frame = capture.read()
                except Exception:
                    ok, frame = False, None

                if stop_event.is_set():
                    break

                if not ok or not _is_valid_frame(frame):
                    consecutive_failures += 1
                    if consecutive_failures >= self._max_read_failures:
                        try:
                            capture.release()
                        except Exception:
                            pass
                        capture = None
                        with self._lock:
                            if stop_event.is_set():
                                break
                            self._camera_state = CameraLifecycleState.UNAVAILABLE
                            self._error = "摄像头读取中断，正在重连..."
                            self._latest_jpeg = None
                            self._emit_synthetic_state_event_locked(state=VisionState.LOST, frame_available=False)
                            self._notify_frame_waiters_locked()
                        stop_event.wait(reconnect_delay)
                        reconnect_delay = min(self._reconnect_max_delay_s, reconnect_delay * 2.0)
                    continue

                consecutive_failures = 0
                try:
                    if rotate_deg != 0:
                        frame = self._rotate_fn(frame, rotate_deg)
                    fh, fw = int(frame.shape[0]), int(frame.shape[1])
                    jpeg = self._jpeg_encoder(frame, self._jpeg_quality)
                except Exception as exc:
                    logger.warning("Vision frame processing error: %s", _scrub_error_detail(exc))
                    consecutive_failures += 1
                    continue

                with self._lock:
                    if stop_event.is_set():
                        break
                    self._error = None
                    was_unavailable = self._camera_state == CameraLifecycleState.UNAVAILABLE
                    if self._session_id is not None:
                        self._camera_state = CameraLifecycleState.STREAMING
                    elif was_unavailable:
                        self._camera_state = CameraLifecycleState.PREWARMING

                    self._frame_width = fw
                    self._frame_height = fh
                    self._rotation_applied_deg = rotate_deg  # type: ignore[assignment]
                    if jpeg is not None:
                        self._latest_jpeg = jpeg
                        self._latest_jpeg_seq += 1
                        self._notify_frame_waiters_locked()

                    session_id = self._session_id
                    target_rev = self._target_revision
                    target = self._target
                    ocr_control = self._ocr_control
                    ocr_active = self._ocr_active
                    pipeline_gen = self._pipeline_generation
                    idx = self._frame_index
                    self._frame_index += 1
                    if (
                        was_unavailable
                        and session_id is not None
                        and not (target is not None and ocr_active and ocr_control != OcrControlMode.OFF)
                    ):
                        self._emit_synthetic_state_event_locked(state=self._vision_state, frame_available=True)

                if session_id is not None and target is not None and ocr_active and ocr_control != OcrControlMode.OFF:
                    now = self._clock()
                    if local_pipeline_gen != pipeline_gen:
                        pipeline = self._ensure_worker_pipeline()
                        pipeline.set_target(target)
                        local_pipeline_gen = pipeline_gen
                        ocr_retry_delay = self._ocr_retry_base_delay_s
                        ocr_next_retry_at = 0.0

                    if now >= ocr_next_retry_at:
                        ts_ms = max(0, int((now - self._stream_started_at) * 1000.0))
                        try:
                            pipeline = self._ensure_worker_pipeline()
                            frame_event = pipeline.process_frame(frame=frame, frame_index=idx, timestamp_ms=ts_ms)
                            if frame_event.ocr_ran:
                                ocr_retry_delay = self._ocr_retry_base_delay_s
                                ocr_next_retry_at = 0.0
                            with self._lock:
                                if (
                                    stop_event.is_set()
                                    or self._session_id != session_id
                                    or self._target_revision != target_rev
                                    or self._pipeline_generation != pipeline_gen
                                    or not self._ocr_active
                                    or self._ocr_control == OcrControlMode.OFF
                                ):
                                    continue
                                if frame_event.ocr_ran:
                                    self._ocr_healthy = True
                                    self._ocr_error = None
                                self._vision_state = frame_event.state
                                stream_event = VisionStreamEvent(
                                    session_id=session_id,
                                    target_revision=target_rev,
                                    frame_index=idx,
                                    timestamp_ms=ts_ms,
                                    captured_at=self._utc_now(),
                                    state=frame_event.state,
                                    target_poi_id=frame_event.target_poi_id,
                                    target_name=frame_event.target_name,
                                    bbox=frame_event.bbox,
                                    frame_width=fw,
                                    frame_height=fh,
                                    rotation_applied_deg=rotate_deg,  # type: ignore[arg-type]
                                    frame_available=True,
                                    camera_state=self._camera_state,
                                    ocr_control=self._ocr_control,
                                    ocr_active=self._ocr_active,
                                    ocr_healthy=self._ocr_healthy,
                                )
                                self._publish_event_locked(stream_event)
                        except Exception as exc:
                            logger.warning("Vision OCR execution failed: %s", _scrub_error_detail(exc))
                            ocr_next_retry_at = self._clock() + ocr_retry_delay
                            ocr_retry_delay = min(self._ocr_retry_max_delay_s, ocr_retry_delay * 2.0)
                            if self._worker_pipeline is not None:
                                self._worker_pipeline.set_target(target)
                            with self._lock:
                                if (
                                    not stop_event.is_set()
                                    and self._session_id == session_id
                                    and self._target_revision == target_rev
                                    and self._pipeline_generation == pipeline_gen
                                    and self._ocr_active
                                    and self._ocr_control != OcrControlMode.OFF
                                ):
                                    self._ocr_healthy = False
                                    self._ocr_error = "OCR 推理服务异常"
                                    self._vision_state = VisionState.LOST
                                    self._emit_synthetic_state_event_locked(
                                        state=VisionState.LOST,
                                        frame_available=True,
                                    )

                elapsed = self._clock() - loop_t0
                sleep_s = frame_interval - elapsed
                if sleep_s > 0:
                    stop_event.wait(sleep_s)
        finally:
            if capture is not None:
                try:
                    capture.release()
                except Exception:
                    pass
            with self._lock:
                if self._worker_thread is threading.current_thread():
                    self._worker_thread = None
                    self._worker_stop_event = None
                if not stop_event.is_set() and self._camera_state != CameraLifecycleState.OFF:
                    self._camera_state = CameraLifecycleState.UNAVAILABLE
                    self._error = self._error or "摄像头采集异常停止"
                    self._latest_jpeg = None
                    self._emit_synthetic_state_event_locked(state=VisionState.LOST, frame_available=False)
                self._notify_frame_waiters_locked()

    async def iter_mjpeg_chunks(
        self,
        pre_registered_waiter: asyncio.Event | None = None,
    ) -> AsyncIterator[bytes]:
        wake_event = pre_registered_waiter if pre_registered_waiter is not None else self.acquire_mjpeg_waiter()
        last_seq = -1
        try:
            while True:
                wake_event.clear()
                with self._lock:
                    state = self._camera_state
                    jpeg = self._latest_jpeg
                    seq = self._latest_jpeg_seq
                if state in (CameraLifecycleState.OFF, CameraLifecycleState.UNAVAILABLE):
                    break
                if jpeg is not None and seq != last_seq:
                    last_seq = seq
                    header = (
                        b"--frame\r\n"
                        b"Content-Type: image/jpeg\r\n"
                        + f"Content-Length: {len(jpeg)}\r\n\r\n".encode("ascii")
                    )
                    yield header + jpeg + b"\r\n"
                    continue
                await wake_event.wait()
        finally:
            self.release_mjpeg_waiter(wake_event)
