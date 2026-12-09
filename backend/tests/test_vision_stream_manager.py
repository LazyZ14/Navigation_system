from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from typing import Any

import pytest

from app.vision.models import (
    CameraLifecycleState,
    GpsHealthLevel,
    NormalizedBBox,
    OcrControlMode,
    OcrDetection,
    TargetPoi,
    VisionConfig,
    VisionState,
)
from app.vision.stream_manager import VisionStreamManager


class FakeCapture:
    def __init__(
        self,
        frames: list[tuple[bool, Any]],
        *,
        fps: float = 30.0,
        meta_rot: int = 0,
        loop_last: bool = True,
    ) -> None:
        self._frames = list(frames)
        self._index = 0
        self._fps = fps
        self._meta_rot = meta_rot
        self._loop_last = loop_last
        self.opened = True
        self.released = False

    def isOpened(self) -> bool:
        return self.opened and not self.released

    def get(self, prop_id: int) -> float:
        if prop_id == 5:
            return self._fps
        if prop_id == 48:
            return float(self._meta_rot)
        return 0.0

    def set(self, prop_id: int, value: float) -> bool:
        return True

    def read(self) -> tuple[bool, Any]:
        if not self.isOpened() or not self._frames:
            return False, None
        if self._index < len(self._frames):
            item = self._frames[self._index]
            self._index += 1
            return item
        if self._loop_last:
            return self._frames[-1]
        return False, None

    def release(self) -> None:
        self.released = True
        self.opened = False


class ScriptedDetector:
    def __init__(self, script: dict[int, list[OcrDetection]] | None = None, *, fail_until_call: int = 0) -> None:
        self._script = script or {}
        self._fail_until_call = fail_until_call
        self.calls: list[int] = []

    def detect(self, frame: object, frame_index: int) -> list[OcrDetection]:
        self.calls.append(frame_index)
        if len(self.calls) <= self._fail_until_call:
            raise RuntimeError("OCR runtime fault")
        if frame_index in self._script:
            return list(self._script[frame_index])
        return list(self._script.get(-1, []))


@dataclass
class FakeFrame:
    height: int
    width: int
    channels: int = 3

    @property
    def shape(self) -> tuple[int, int, int]:
        return (self.height, self.width, self.channels)

    @property
    def ndim(self) -> int:
        return 3

    @property
    def size(self) -> int:
        return self.height * self.width * self.channels


def _make_frame(h: int = 60, w: int = 80) -> FakeFrame:
    return FakeFrame(height=h, width=w)


def _dummy_jpeg_encoder(frame: Any, quality: int) -> bytes | None:
    h, w = frame.shape[:2]
    return f"JPEG:{w}x{h}:q{quality}".encode("ascii")


def _rotate_90_fn(frame: Any, deg: int) -> Any:
    if deg in (90, 270):
        return FakeFrame(height=frame.width, width=frame.height)
    return frame


async def _wait_until(predicate, timeout_s: float = 2.0) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("Timed out waiting for condition")


async def test_prewarm_opens_capture_once_and_activate_reuses_it() -> None:
    open_calls: list[int | str] = []
    frame = _make_frame(60, 80)

    def capture_factory(source: int | str) -> FakeCapture:
        open_calls.append(source)
        return FakeCapture([(True, frame)])

    detector = ScriptedDetector({-1: []})
    manager = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        capture_factory=capture_factory,
        detector_factory=lambda: detector,
        jpeg_encoder=_dummy_jpeg_encoder,
        rotate_fn=_rotate_90_fn,
    )
    try:
        st_pre = await manager.prewarm()
        assert st_pre.camera_state in (CameraLifecycleState.PREWARMING, CameraLifecycleState.STREAMING)
        await _wait_until(lambda: manager.latest_jpeg_frame() is not None)
        assert len(open_calls) == 1
        assert len(detector.calls) == 0  # OCR stays off during prewarm

        st_act = await manager.activate(
            session_id="sess-1",
            target_revision=1,
            target=TargetPoi(poi_id="poi-1", name="百津汤包"),
            ocr_control=OcrControlMode.AUTO,
        )
        assert st_act.camera_state == CameraLifecycleState.STREAMING
        assert st_act.session_id == "sess-1"
        assert st_act.target_revision == 1
        assert len(open_calls) == 1  # Reused prewarmed capture!
    finally:
        await manager.release()


async def test_prewarm_idle_ttl_auto_releases_capture() -> None:
    cap = FakeCapture([(True, _make_frame())])
    manager = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        prewarm_idle_ttl_s=0.08,
        capture_factory=lambda _s: cap,
        detector_factory=lambda: ScriptedDetector(),
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    try:
        await manager.prewarm()
        await _wait_until(lambda: manager.status().camera_state == CameraLifecycleState.OFF, timeout_s=2.0)
        assert cap.released is True
        assert manager.latest_jpeg_frame() is None
    finally:
        await manager.release()


async def test_missing_vision_source_marks_unavailable_cleanly() -> None:
    manager = VisionStreamManager(
        source="",
        detector_factory=lambda: ScriptedDetector(),
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    status = await manager.prewarm()
    assert status.camera_state == CameraLifecycleState.UNAVAILABLE
    assert status.error is not None
    status2 = await manager.activate("sess-1", 1, TargetPoi(poi_id="poi-1", name="百津汤包"))
    assert status2.camera_state == CameraLifecycleState.UNAVAILABLE


async def test_update_target_increments_revision_clears_bbox_and_flushes_old_events() -> None:
    frame = _make_frame()
    det = OcrDetection(text="百津汤包", conf=0.95, bbox=NormalizedBBox(x1=0.2, y1=0.2, x2=0.4, y2=0.4))
    detector = ScriptedDetector({-1: [det]})
    manager = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        vision_config=VisionConfig(ocr_every_n_frames=1, confirm_hits=1),
        capture_factory=lambda _s: FakeCapture([(True, frame)]),
        detector_factory=lambda: detector,
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    queue = manager.subscribe_events()
    try:
        await manager.activate(
            session_id="sess-1",
            target_revision=1,
            target=TargetPoi(poi_id="poi-1", name="百津汤包"),
            ocr_control=OcrControlMode.ON,
        )
        await _wait_until(lambda: manager.status().vision_state == VisionState.LOCKED)

        # Switch target atomically
        st = await manager.update_target(
            session_id="sess-1",
            target_revision=2,
            target=TargetPoi(poi_id="poi-2", name="芙蓉餐馆"),
        )
        assert st.target_revision == 2
        assert st.target_name == "芙蓉餐馆"
        assert st.vision_state == VisionState.SEARCHING

        # Any remaining queued events after flush must belong to revision 2, and first event has bbox=None
        drained = []
        while not queue.empty():
            drained.append(queue.get_nowait())
        assert drained, "Expected immediate target-switch event in queue"
        assert all(ev.target_revision == 2 for ev in drained)
        assert drained[0].bbox is None
    finally:
        manager.unsubscribe_events(queue)
        await manager.release()


async def test_ocr_auto_hysteresis_and_gps_unavailable_guard() -> None:
    manager = VisionStreamManager(
        source="/dev/video0",
        target_fps=30.0,
        ocr_auto_enter_m=150.0,
        ocr_auto_exit_m=200.0,
        capture_factory=lambda _s: FakeCapture([(True, _make_frame())]),
        detector_factory=lambda: ScriptedDetector(),
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    try:
        await manager.activate("sess-1", 1, TargetPoi(poi_id="poi-1", name="百津汤包"), OcrControlMode.AUTO)
        assert manager.status().ocr_active is False

        # Stale/unavailable GPS must NOT activate AUTO
        st = await manager.update_nav_context("sess-1", 80.0, GpsHealthLevel.UNAVAILABLE)
        assert st.ocr_active is False

        # Normal GPS within enter threshold -> activates OCR
        st = await manager.update_nav_context("sess-1", 140.0, GpsHealthLevel.NORMAL)
        assert st.ocr_active is True

        # Hysteresis band (170m) stays active
        st = await manager.update_nav_context("sess-1", 170.0, GpsHealthLevel.NORMAL)
        assert st.ocr_active is True

        # Beyond exit threshold -> deactivates OCR
        st = await manager.update_nav_context("sess-1", 210.0, GpsHealthLevel.NORMAL)
        assert st.ocr_active is False

        # Manual ON forces active even when GPS is unavailable (UI-29)
        st = await manager.set_ocr_control(
            OcrControlMode.ON,
            session_id="sess-1",
            remaining_distance_m=500.0,
            gps_health=GpsHealthLevel.UNAVAILABLE,
        )
        assert st.ocr_active is True

        # Manual OFF clears immediately and blocks distance updates from re-enabling
        st = await manager.set_ocr_control(OcrControlMode.OFF, session_id="sess-1")
        assert st.ocr_active is False
        assert st.vision_state == VisionState.IDLE
        st = await manager.update_nav_context("sess-1", 50.0, GpsHealthLevel.NORMAL)
        assert st.ocr_active is False
    finally:
        await manager.release()


async def test_capture_drop_emits_frame_unavailable_and_recovers() -> None:
    frame = _make_frame()
    attempts = 0

    def capture_factory(_s: int | str) -> FakeCapture:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return FakeCapture([(True, frame), (False, None)], loop_last=False)
        return FakeCapture([(True, frame)], loop_last=True)

    manager = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        max_read_failures=1,
        reconnect_base_delay_s=0.02,
        reconnect_max_delay_s=0.05,
        capture_factory=capture_factory,
        detector_factory=lambda: ScriptedDetector(),
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    queue = manager.subscribe_events()
    try:
        await manager.activate("sess-1", 1, TargetPoi(poi_id="poi-1", name="百津汤包"))
        saw_unavailable = False
        saw_recovered = False
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and not (saw_unavailable and saw_recovered):
            try:
                ev = await asyncio.wait_for(queue.get(), timeout=0.2)
            except asyncio.TimeoutError:
                continue
            if not ev.frame_available and ev.camera_state == CameraLifecycleState.UNAVAILABLE:
                saw_unavailable = True
            if saw_unavailable and ev.frame_available and ev.camera_state == CameraLifecycleState.STREAMING:
                saw_recovered = True
        assert saw_unavailable is True
        assert saw_recovered is True
        assert attempts >= 2
    finally:
        manager.unsubscribe_events(queue)
        await manager.release()


async def test_ocr_exception_keeps_video_streaming_and_auto_recovers() -> None:
    frame = _make_frame()
    detector = ScriptedDetector(
        script={-1: [OcrDetection(text="百津汤包", conf=0.95, bbox=NormalizedBBox(x1=0.2, y1=0.2, x2=0.4, y2=0.4))]},
        fail_until_call=1,
    )
    manager = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        vision_config=VisionConfig(ocr_every_n_frames=1, confirm_hits=1),
        capture_factory=lambda _s: FakeCapture([(True, frame)]),
        detector_factory=lambda: detector,
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    queue = manager.subscribe_events()
    try:
        await manager.activate("sess-1", 1, TargetPoi(poi_id="poi-1", name="百津汤包"), OcrControlMode.ON)
        saw_ocr_unhealthy = False
        saw_ocr_recovered = False
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and not (saw_ocr_unhealthy and saw_ocr_recovered):
            ev = await asyncio.wait_for(queue.get(), timeout=0.5)
            if not ev.ocr_healthy and ev.frame_available:
                saw_ocr_unhealthy = True
                assert manager.latest_jpeg_frame() is not None
            if saw_ocr_unhealthy and ev.ocr_healthy and ev.state == VisionState.LOCKED:
                saw_ocr_recovered = True
        assert saw_ocr_unhealthy is True
        assert saw_ocr_recovered is True
    finally:
        manager.unsubscribe_events(queue)
        await manager.release()


async def test_rotation_applies_consistently_to_jpeg_and_event_dimensions() -> None:
    frame = _make_frame(60, 80)  # height=60, width=80 before 90-deg clockwise rotation -> 80x60
    manager = VisionStreamManager(
        source="/dev/video0",
        rotate="90",
        target_fps=60.0,
        capture_factory=lambda _s: FakeCapture([(True, frame)]),
        detector_factory=lambda: ScriptedDetector(),
        jpeg_encoder=_dummy_jpeg_encoder,
        rotate_fn=_rotate_90_fn,
    )
    try:
        await manager.activate("sess-1", 1, TargetPoi(poi_id="poi-1", name="百津汤包"))
        await _wait_until(lambda: manager.status().frame_width == 60 and manager.status().frame_height == 80)
        st = manager.status()
        assert st.rotation_applied_deg == 90
        jpeg = manager.latest_jpeg_frame()
        assert jpeg == b"JPEG:60x80:q80"
    finally:
        await manager.release()
