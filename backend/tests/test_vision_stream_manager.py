from __future__ import annotations

import asyncio
import math
import threading
import time
from dataclasses import dataclass
from typing import Any

import pytest
from pydantic import ValidationError

from app.vision.models import (
    CameraLifecycleState,
    GpsHealthLevel,
    NormalizedBBox,
    OcrControlMode,
    OcrDetection,
    TargetPoi,
    VisionActivateRequest,
    VisionConfig,
    VisionNavContextRequest,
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


async def test_event_loop_remains_responsive_during_slow_ocr_and_release() -> None:
    ocr_started = threading.Event()
    ocr_release = threading.Event()

    class SlowDetector:
        def detect(self, frame: object, frame_index: int) -> list[OcrDetection]:
            ocr_started.set()
            ocr_release.wait(timeout=3.0)
            return [
                OcrDetection(
                    text="百津汤包",
                    conf=0.95,
                    bbox=NormalizedBBox(x1=0.2, y1=0.2, x2=0.4, y2=0.4),
                )
            ]

    manager = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        vision_config=VisionConfig(ocr_every_n_frames=1, confirm_hits=1),
        capture_factory=lambda _s: FakeCapture([(True, _make_frame())]),
        detector_factory=lambda: SlowDetector(),
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    queue = manager.subscribe_events()
    try:
        await manager.activate("sess-slow", 1, TargetPoi(poi_id="poi-1", name="百津汤包"), OcrControlMode.ON)
        await asyncio.to_thread(ocr_started.wait, 2.0)
        assert ocr_started.is_set()

        # While OCR is blocked inside detect(), control methods & status() must NOT deadlock on _lock.
        st_off = await asyncio.wait_for(
            manager.set_ocr_control(OcrControlMode.OFF, session_id="sess-slow"),
            timeout=0.25,
        )
        assert st_off.ocr_control == OcrControlMode.OFF
        assert st_off.vision_state == VisionState.IDLE

        # Drain current queue, then let slow detect() finish: stale LOCKED must NOT overwrite IDLE/OFF!
        while not queue.empty():
            queue.get_nowait()
        ocr_release.set()
        await asyncio.sleep(0.08)
        assert manager.status().vision_state == VisionState.IDLE
        while not queue.empty():
            ev = queue.get_nowait()
            assert ev.state != VisionState.LOCKED
    finally:
        ocr_release.set()
        manager.unsubscribe_events(queue)
        await manager.release()


async def test_release_does_not_block_event_loop_and_zombie_worker_cannot_corrupt_off_state() -> None:
    read_entered = threading.Event()
    allow_read_finish = threading.Event()

    class SlowReadCapture(FakeCapture):
        def read(self) -> tuple[bool, Any]:
            read_entered.set()
            allow_read_finish.wait(timeout=3.0)
            return True, _make_frame()

    manager = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        capture_factory=lambda _s: SlowReadCapture([(True, _make_frame())]),
        detector_factory=lambda: ScriptedDetector(),
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    await manager.activate("sess-z", 1, TargetPoi(poi_id="poi-1", name="百津汤包"))
    await asyncio.to_thread(read_entered.wait, 2.0)

    # Event loop stays responsive while release() waits in worker threadpool
    async def heartbeat() -> float:
        t0 = time.monotonic()
        await asyncio.sleep(0.05)
        return time.monotonic() - t0

    rel_task = asyncio.create_task(manager.release())
    hb_dt = await asyncio.wait_for(heartbeat(), timeout=0.3)
    assert hb_dt < 0.25

    allow_read_finish.set()
    st = await asyncio.wait_for(rel_task, timeout=3.0)
    assert st.camera_state == CameraLifecycleState.OFF
    assert manager.latest_jpeg_frame() is None


async def test_failed_prewarm_ttl_expires_and_frame_encode_error_does_not_crash_worker() -> None:
    # 1. Failed prewarm still honors prewarm_idle_ttl_s
    open_count = 0

    def failing_factory(_s: int | str) -> FakeCapture:
        nonlocal open_count
        open_count += 1
        return FakeCapture([], opened=False)

    mgr1 = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        prewarm_idle_ttl_s=0.06,
        reconnect_base_delay_s=0.02,
        reconnect_max_delay_s=0.03,
        capture_factory=failing_factory,
        detector_factory=lambda: ScriptedDetector(),
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    try:
        await mgr1.prewarm()
        await _wait_until(lambda: mgr1.status().camera_state == CameraLifecycleState.OFF, timeout_s=2.0)
        count_at_off = open_count
        await asyncio.sleep(0.06)
        assert open_count == count_at_off
    finally:
        await mgr1.release()

    # 2. Bad frame during rotate_fn recovers on next frame without crashing thread
    rotate_calls = 0

    def flaky_rotate(frame: Any, deg: int) -> Any:
        nonlocal rotate_calls
        rotate_calls += 1
        if rotate_calls == 1:
            raise RuntimeError("corrupt frame")
        return frame

    mgr2 = VisionStreamManager(
        source="/dev/video0",
        rotate="90",
        target_fps=60.0,
        capture_factory=lambda _s: FakeCapture([(True, _make_frame())]),
        detector_factory=lambda: ScriptedDetector(),
        jpeg_encoder=_dummy_jpeg_encoder,
        rotate_fn=flaky_rotate,
    )
    try:
        await mgr2.activate("sess-rot", 1, TargetPoi(poi_id="poi-1", name="百津汤包"))
        await _wait_until(lambda: mgr2.latest_jpeg_frame() is not None, timeout_s=2.0)
        assert mgr2.status().camera_state == CameraLifecycleState.STREAMING
    finally:
        await mgr2.release()


async def test_stale_event_epoch_drops_pending_threadsafe_callbacks() -> None:
    frame = _make_frame()
    det = OcrDetection(text="百津汤包", conf=0.95, bbox=NormalizedBBox(x1=0.2, y1=0.2, x2=0.4, y2=0.4))
    manager = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        vision_config=VisionConfig(ocr_every_n_frames=1, confirm_hits=1),
        capture_factory=lambda _s: FakeCapture([(True, frame)]),
        detector_factory=lambda: ScriptedDetector({-1: [det]}),
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    queue = manager.subscribe_events()
    try:
        await manager.activate("sess-epoch", 1, TargetPoi(poi_id="poi-1", name="百津汤包"), OcrControlMode.ON)
        await _wait_until(lambda: manager.status().vision_state == VisionState.LOCKED)
        stale_locked = manager.latest_event()
        assert stale_locked is not None

        # Simulate a pending loop.call_soon_threadsafe callback from worker before target switch
        loop = asyncio.get_running_loop()
        stale_epoch = manager._event_epoch
        loop.call_soon_threadsafe(manager._enqueue_if_current, stale_epoch, queue, stale_locked)

        await manager.update_target("sess-epoch", 2, TargetPoi(poi_id="poi-2", name="芙蓉餐馆"))
        await asyncio.sleep(0)  # Let scheduled loop callbacks execute

        drained = []
        while not queue.empty():
            drained.append(queue.get_nowait())
        assert all(ev.target_revision == 2 for ev in drained)
    finally:
        manager.unsubscribe_events(queue)
        await manager.release()


async def test_ocr_on_to_auto_clears_bbox_and_respects_stored_nav_context_and_low_accuracy() -> None:
    frame = _make_frame()
    det = OcrDetection(text="百津汤包", conf=0.95, bbox=NormalizedBBox(x1=0.2, y1=0.2, x2=0.4, y2=0.4))
    manager = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        ocr_auto_enter_m=150.0,
        ocr_auto_exit_m=200.0,
        vision_config=VisionConfig(ocr_every_n_frames=1, confirm_hits=1),
        capture_factory=lambda _s: FakeCapture([(True, frame)]),
        detector_factory=lambda: ScriptedDetector({-1: [det]}),
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    queue = manager.subscribe_events()
    try:
        # Unknown nav context defaults to GPS UNAVAILABLE -> AUTO stays inactive
        await manager.activate("sess-auto", 1, TargetPoi(poi_id="poi-1", name="百津汤包"), OcrControlMode.AUTO)
        assert manager.status().ocr_active is False

        # Low accuracy GPS must NOT activate AUTO even within 150m
        st_low = await manager.update_nav_context("sess-auto", 80.0, GpsHealthLevel.LOW_ACCURACY)
        assert st_low.ocr_active is False

        # Manual ON locks target, while nav context records outside geofence (400m)
        await manager.update_nav_context("sess-auto", 400.0, GpsHealthLevel.NORMAL)
        await manager.set_ocr_control(OcrControlMode.ON, session_id="sess-auto")
        await _wait_until(lambda: manager.status().vision_state == VisionState.LOCKED)

        while not queue.empty():
            queue.get_nowait()

        # Switch ON -> AUTO without re-sending distance -> uses stored 400m -> clears bbox & emits IDLE
        st_auto = await manager.set_ocr_control(OcrControlMode.AUTO, session_id="sess-auto")
        assert st_auto.ocr_active is False
        assert st_auto.vision_state == VisionState.IDLE

        drained = []
        while not queue.empty():
            drained.append(queue.get_nowait())
        assert drained and drained[-1].state == VisionState.IDLE and drained[-1].bbox is None
    finally:
        manager.unsubscribe_events(queue)
        await manager.release()


async def test_update_target_fences_revision_resets_auto_and_release_emits_terminal_event() -> None:
    frame = _make_frame()
    manager = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        capture_factory=lambda _s: FakeCapture([(True, frame)]),
        detector_factory=lambda: ScriptedDetector(),
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    queue = manager.subscribe_events()
    try:
        await manager.prewarm()
        # Stale session_id release must NOT kill active prewarm
        st_ignored = await manager.release(session_id="old-sess")
        assert st_ignored.camera_state in (CameraLifecycleState.PREWARMING, CameraLifecycleState.STREAMING)

        await manager.activate("sess-rev", 1, TargetPoi(poi_id="poi-1", name="百津汤包"), OcrControlMode.AUTO)
        await manager.update_nav_context("sess-rev", 80.0, GpsHealthLevel.NORMAL)
        assert manager.status().ocr_active is True

        # Non-increasing revision is ignored
        st_dup = await manager.update_target("sess-rev", 1, TargetPoi(poi_id="poi-x", name="误覆盖"))
        assert st_dup.target_name == "百津汤包"

        # Increasing revision resets AUTO ocr_active to False until new target receives nav-context
        st_next = await manager.update_target("sess-rev", 2, TargetPoi(poi_id="poi-2", name="芙蓉餐馆"))
        assert st_next.target_revision == 2
        assert st_next.ocr_active is False
        assert st_next.vision_state == VisionState.IDLE

        while not queue.empty():
            queue.get_nowait()

        # Release emits terminal OFF/IDLE/frame_available=False event
        st_rel = await manager.release(session_id="sess-rev")
        assert st_rel.camera_state == CameraLifecycleState.OFF
        drained = []
        while not queue.empty():
            drained.append(queue.get_nowait())
        assert any(
            ev.camera_state == CameraLifecycleState.OFF
            and ev.state == VisionState.IDLE
            and ev.frame_available is False
            and ev.bbox is None
            for ev in drained
        )
    finally:
        manager.unsubscribe_events(queue)
        await manager.release()


async def test_validation_error_sanitization_and_ocr_backoff(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(ValueError):
        VisionStreamManager(source="/dev/video0", rotate="45")
    with pytest.raises(ValueError):
        VisionStreamManager(source="/dev/video0", target_fps=math.nan)
    with pytest.raises(ValidationError):
        TargetPoi(poi_id="   ", name="百津汤包")
    with pytest.raises(ValidationError):
        VisionActivateRequest(
            session_id="sess",
            target_revision=1,
            target=TargetPoi(poi_id="p1", name="百津", aliases=[f"a{i}" for i in range(25)]),
        )
    with pytest.raises(ValidationError):
        VisionNavContextRequest(session_id="sess", remaining_distance_m=math.inf)

    # Error sanitization + capture release on metadata error
    cap = FakeCapture([(True, _make_frame())])

    def broken_meta(_capture: Any, _rotate: str) -> tuple[float, int]:
        raise RuntimeError("rtsp://admin:supersecret@10.0.0.99/ch1 failed")

    with monkeypatch.context() as mp:
        mp.setattr("app.vision.stream_manager._capture_metadata", broken_meta)
        mgr_meta = VisionStreamManager(
            source="rtsp://admin:supersecret@10.0.0.99/ch1",
            rotate="auto",
            target_fps=60.0,
            reconnect_base_delay_s=0.05,
            capture_factory=lambda _s: cap,
            detector_factory=lambda: ScriptedDetector(),
            jpeg_encoder=_dummy_jpeg_encoder,
        )
        try:
            await mgr_meta.prewarm()
            await _wait_until(lambda: mgr_meta.status().camera_state == CameraLifecycleState.UNAVAILABLE, timeout_s=1.0)
            assert cap.released is True
            err = mgr_meta.status().error or ""
            assert "supersecret" not in err and "10.0.0.99" not in err
        finally:
            await mgr_meta.release()

    # Persistent OCR failures back off instead of hammering detector every frame
    detector = ScriptedDetector(fail_until_call=999)
    mgr_ocr = VisionStreamManager(
        source="/dev/video0",
        target_fps=60.0,
        ocr_retry_base_delay_s=0.15,
        ocr_retry_max_delay_s=0.5,
        vision_config=VisionConfig(ocr_every_n_frames=1, confirm_hits=1),
        capture_factory=lambda _s: FakeCapture([(True, _make_frame())]),
        detector_factory=lambda: detector,
        jpeg_encoder=_dummy_jpeg_encoder,
    )
    try:
        await mgr_ocr.activate("sess-backoff", 1, TargetPoi(poi_id="p1", name="百津汤包"), OcrControlMode.ON)
        await asyncio.sleep(0.22)
        # At 60fps for 0.22s (~13 frames), backoff 0.15s allows only ~2 OCR probes while video keeps encoding
        assert 1 <= len(detector.calls) <= 3
        assert mgr_ocr.status().camera_state == CameraLifecycleState.STREAMING
        assert mgr_ocr.status().ocr_healthy is False
        assert mgr_ocr.latest_jpeg_frame() is not None
    finally:
        await mgr_ocr.release()
