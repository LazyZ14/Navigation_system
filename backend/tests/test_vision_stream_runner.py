from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

from app.vision import stream_runner
from app.vision.models import NormalizedBBox, OcrDetection, TargetPoi, VisionConfig, VisionFrameEvent, VisionState
from app.vision.stream_runner import is_live_source, parse_source, run_stream, sanitize_fps
from app.vision.tracker import SingleTargetTracker


@dataclass
class _FakeFrame:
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


class _FakeCapture:
    def __init__(
        self,
        reads: list[tuple[bool, Any]],
        *,
        opened: bool = True,
        fps: float = 30.0,
        orientation: int = 0,
        raise_on_read_index: int | None = None,
    ) -> None:
        self._reads = list(reads)
        self._opened = opened
        self._fps = fps
        self._orientation = orientation
        self._raise_on_read_index = raise_on_read_index
        self._idx = 0
        self.released = False
        self.set_calls: list[tuple[int, Any]] = []

    def isOpened(self) -> bool:
        return self._opened

    def get(self, prop_id: int) -> float:
        if prop_id == 5:  # CAP_PROP_FPS
            return self._fps
        if prop_id == 48:  # CAP_PROP_ORIENTATION_META
            return float(self._orientation)
        return 0.0

    def set(self, prop_id: int, value: Any) -> bool:
        self.set_calls.append((prop_id, value))
        return True

    def read(self) -> tuple[bool, Any]:
        if self._raise_on_read_index is not None and self._idx == self._raise_on_read_index:
            self._idx += 1
            raise KeyboardInterrupt()
        if self._idx >= len(self._reads):
            return False, None
        item = self._reads[self._idx]
        self._idx += 1
        return item

    def release(self) -> None:
        self.released = True


class _FakeWriter:
    def __init__(self, path: Path, fps: float, size_wh: tuple[int, int], opened: bool = True) -> None:
        self.path = path
        self.fps = fps
        self.size_wh = size_wh
        self._opened = opened
        self.written_shapes: list[tuple[int, int]] = []
        self.released = False

    def isOpened(self) -> bool:
        return self._opened

    def write(self, frame: _FakeFrame) -> None:
        self.written_shapes.append((frame.width, frame.height))

    def release(self) -> None:
        self.released = True


class _ScriptedDetector:
    def __init__(self, script: dict[int, list[OcrDetection]]) -> None:
        self._script = script

    def detect(self, frame: object, frame_index: int) -> list[OcrDetection]:
        del frame
        return list(self._script.get(frame_index, []))


class _StepClock:
    def __init__(self, step_sec: float = 0.05) -> None:
        self._now = 100.0
        self._step = step_sec

    def __call__(self) -> float:
        val = self._now
        self._now += self._step
        return val


def test_source_parsing_and_fps_sanitization() -> None:
    assert parse_source("0") == 0
    assert parse_source("/dev/video0") == "/dev/video0"
    assert is_live_source(0) is True
    assert is_live_source("/dev/video0") is True
    assert is_live_source("rtsp://192.168.1.10:8554/cam") is True
    assert is_live_source("/tmp/demo.mp4") is False

    assert sanitize_fps(0.0) == 30.0
    assert sanitize_fps(-5.0) == 30.0
    assert sanitize_fps(float("nan")) == 30.0
    assert sanitize_fps(float("inf")) == 30.0
    assert sanitize_fps(180000.0) == 30.0
    assert sanitize_fps(60.0) == 60.0


def test_tracker_stops_extrapolating_when_exiting_frame() -> None:
    tracker = SingleTargetTracker(ema_alpha=1.0)
    tracker.update(NormalizedBBox(x1=0.70, y1=0.40, x2=0.80, y2=0.50), frame_index=0)
    tracker.update(NormalizedBBox(x1=0.85, y1=0.40, x2=0.95, y2=0.50), frame_index=1)
    # Velocity is +0.15/frame -> by frame 3 center_x = 0.90 + 0.30 = 1.20 (off-screen)
    assert tracker.predict(frame_index=3) is None


def test_unopened_camera_or_rtsp_raises_cleanly() -> None:
    cap = _FakeCapture([], opened=False)
    with pytest.raises(RuntimeError, match="Failed to open video source"):
        run_stream(
            capture=cap,
            source_label="rtsp://127.0.0.1:8554/missing",
            live=True,
            target=TargetPoi(poi_id="p1", name="芙蓉餐馆"),
            detector=_ScriptedDetector({}),
            config=VisionConfig(),
        )


def test_live_stream_uses_monotonic_timestamps_and_tolerates_corrupted_frames() -> None:
    reads = [
        (True, _FakeFrame(720, 1280)),
        (True, None),  # corrupted frame
        (False, None),  # transient read drop
        (True, _FakeFrame(720, 1280)),
        (True, _FakeFrame(1080, 1920)),  # mid-stream resolution change!
    ]
    cap = _FakeCapture(reads, fps=float("nan"))
    events: list[VisionFrameEvent] = []
    clock = _StepClock(step_sec=0.1)  # 100ms per clock call

    summary = run_stream(
        capture=cap,
        source_label="rtsp://cam/live",
        live=True,
        target=TargetPoi(poi_id="p1", name="芙蓉餐馆"),
        detector=_ScriptedDetector({}),
        config=VisionConfig(ocr_every_n_frames=2),
        max_read_failures=5,
        clock=clock,
        on_event=events.append,
    )

    assert cap.released is True
    assert summary["effective_fps"] == 30.0
    assert summary["frames_processed"] == 3
    assert summary["corrupted_frames"] == 1
    assert summary["resolution_changes"] == 1
    assert cap.set_calls == []  # never calls seek on live stream
    # Monotonic timestamps strictly increase and reflect clock (not 33ms offline math)
    assert len(events) == 4
    assert events[-1].frame_available is False
    assert events[0].timestamp_ms < events[1].timestamp_ms < events[2].timestamp_ms
    assert events[1].timestamp_ms - events[0].timestamp_ms >= 100


def test_offline_video_timestamps_and_resolution_change_resize(tmp_path: Path) -> None:
    reads = [
        (True, _FakeFrame(720, 1280)),
        (True, _FakeFrame(720, 1280)),
        (True, _FakeFrame(1080, 1920)),  # mid-stream resolution change
    ]
    cap = _FakeCapture(reads, fps=60.0)
    writers: list[_FakeWriter] = []
    events: list[VisionFrameEvent] = []

    def make_writer(path: Path, fps: float, size_wh: tuple[int, int]) -> _FakeWriter:
        w = _FakeWriter(path, fps, size_wh)
        writers.append(w)
        return w

    def fake_resize(frame: _FakeFrame, size_wh: tuple[int, int]) -> _FakeFrame:
        return _FakeFrame(height=size_wh[1], width=size_wh[0])

    def fake_overlay(frame: _FakeFrame, event: VisionFrameEvent, font: Any, fps_text: str) -> _FakeFrame:
        del event, font, fps_text
        return frame

    out_path = tmp_path / "out.mp4"
    summary = run_stream(
        capture=cap,
        source_label="demo.mp4",
        live=False,
        target=TargetPoi(poi_id="p1", name="芙蓉餐馆"),
        detector=_ScriptedDetector(
            {
                0: [OcrDetection(text="芙蓉餐馆", conf=0.95, bbox=NormalizedBBox(x1=0.2, y1=0.2, x2=0.4, y2=0.3))],
                1: [OcrDetection(text="芙蓉餐馆", conf=0.96, bbox=NormalizedBBox(x1=0.22, y1=0.2, x2=0.42, y2=0.3))],
            }
        ),
        config=VisionConfig(ocr_every_n_frames=1, confirm_hits=2),
        start_frame=600,
        output_path=out_path,
        output_scale=0.5,
        writer_factory=make_writer,
        resize_fn=fake_resize,
        overlay_fn=fake_overlay,
        on_event=events.append,
    )

    assert cap.released is True
    assert len(writers) == 1
    assert writers[0].released is True
    # All written frames matched the locked writer output dimensions (640x360) even after input resized to 1920x1080
    assert writers[0].written_shapes == [(640, 360), (640, 360), (640, 360)]
    # Offline timestamps include start_frame=600 @ 60fps -> 10000ms
    assert events[0].timestamp_ms == 10000
    assert events[1].timestamp_ms == 10016
    assert summary["locked_frames"] >= 1


def test_keyboard_interrupt_still_releases_resources(tmp_path: Path) -> None:
    reads = [
        (True, _FakeFrame(480, 640)),
        (True, _FakeFrame(480, 640)),
    ]
    cap = _FakeCapture(reads, fps=30.0, raise_on_read_index=1)
    writers: list[_FakeWriter] = []

    def make_writer(path: Path, fps: float, size_wh: tuple[int, int]) -> _FakeWriter:
        w = _FakeWriter(path, fps, size_wh)
        writers.append(w)
        return w

    summary = run_stream(
        capture=cap,
        source_label="0",
        live=True,
        target=TargetPoi(poi_id="p1", name="芙蓉餐馆"),
        detector=_ScriptedDetector({}),
        config=VisionConfig(),
        output_path=tmp_path / "interrupted.mp4",
        writer_factory=make_writer,
        overlay_fn=lambda f, e, font, txt: f,
    )

    assert cap.released is True
    assert len(writers) == 1 and writers[0].released is True
    assert summary["frames_processed"] == 1


@pytest.mark.parametrize("recovery", ["slow", "none", "closed", "disabled"])
def test_stream_loss_clears_locked_box_before_recovery(recovery: str) -> None:
    frame = _FakeFrame(480, 640)
    first = _FakeCapture([(True, frame)] * 2)
    second = _FakeCapture([(True, frame)] * 3, opened=recovery != "closed")
    detection = OcrDetection(
        text="芙蓉餐馆", conf=0.95, bbox=NormalizedBBox(x1=0.2, y1=0.2, x2=0.4, y2=0.3)
    )
    events: list[VisionFrameEvent] = []
    clock = _StepClock()

    def reconnect() -> _FakeCapture | None:
        assert first.released
        assert events[-2].state == VisionState.LOCKED and events[-2].bbox is not None
        assert events[-1].state == VisionState.LOST and events[-1].bbox is None
        if recovery == "slow":
            for _ in range(100):
                clock()
        return None if recovery == "none" else second

    summary = run_stream(
        capture=first,
        source_label="camera",
        live=True,
        target=TargetPoi(poi_id="p1", name="芙蓉餐馆"),
        detector=_ScriptedDetector(dict.fromkeys([0, 1, 3, 4], [detection])),
        config=VisionConfig(ocr_every_n_frames=1, confirm_hits=2),
        max_frames=5,
        reconnect=None if recovery == "disabled" else reconnect,
        on_event=events.append,
        clock=clock,
    )

    lost = events[2]
    assert lost.state == VisionState.LOST and lost.bbox is None and lost.matched_text is None
    assert lost.frame_index == 2 and not lost.frame_available and not lost.ocr_ran
    assert lost.timestamp_ms >= events[1].timestamp_ms
    assert first.released
    assert summary["read_failed"] is (recovery != "slow")
    if recovery == "slow":
        assert [event.frame_index for event in events] == [0, 1, 2, 2, 3, 4]
        assert [event.state for event in events[3:]] == [
            VisionState.SEARCHING, VisionState.SEARCHING, VisionState.LOCKED
        ]
        assert events[3].frame_available and events[3].bbox is None and events[3].matched_text is None
        assert events[4].bbox is None
        assert summary["frames_processed"] == 5
        assert len(summary["locked_segments"]) == 2
    else:
        assert events[-1] is lost
        assert summary["frames_processed"] == 2
    assert second.released is (recovery in ("slow", "closed"))


def test_cli_reconnect_budget_exhaustion_flushes_clear_event(monkeypatch, capsys) -> None:
    frame = _FakeFrame(480, 640)
    detection = OcrDetection(
        text="芙蓉餐馆", conf=0.95, bbox=NormalizedBBox(x1=0.2, y1=0.2, x2=0.4, y2=0.3)
    )
    first = _FakeCapture([(True, frame)])
    closed = _FakeCapture([], opened=False)
    second = _FakeCapture([(True, frame)])
    captures = iter([first, closed, second])
    output: list[str] = []

    def check_before_wait(seconds: float) -> None:
        output.extend(capsys.readouterr().out.splitlines())
        last_event = json.loads(output[-1])
        assert last_event["state"] == "lost" and last_event["bbox"] is None

    monkeypatch.setattr(stream_runner.sys, "argv", [
        "stream_runner", "--source", "0", "--target-name", "芙蓉餐馆", "--events",
        "--ocr-every", "1", "--confirm-hits", "1", "--reconnect-attempts", "2",
    ])
    monkeypatch.setattr(stream_runner, "open_capture", lambda *_: next(captures))
    monkeypatch.setattr(stream_runner.time, "sleep", check_before_wait)
    monkeypatch.setattr(
        stream_runner, "RapidOcrTextDetector",
        lambda **_: _ScriptedDetector({0: [detection], 1: [detection]}),
    )

    with pytest.raises(SystemExit) as exc:
        stream_runner.main()

    assert exc.value.code == 1
    tail = capsys.readouterr()
    output.extend(tail.out.splitlines())
    events = [json.loads(line) for line in output]
    assert [event["state"] for event in events] == ["locked", "lost", "locked", "lost"]
    assert [event["frame_index"] for event in events] == [0, 1, 1, 2]
    assert all(event["bbox"] is None and not event["frame_available"] for event in events[1::2])
    assert first.released and closed.released and second.released
    assert '"reconnections": 1' in tail.err and '"read_failed": true' in tail.err


@pytest.mark.parametrize(
    ("rotate", "fps", "expected_fps", "rotations"),
    [("auto", 60.0, 60.0, [90]), ("auto", math.nan, 30.0, [90]), ("180", 60.0, 60.0, [180, 180])],
)
def test_reconnect_refreshes_metadata_but_keeps_writer_format(
    tmp_path: Path, rotate: str, fps: float, expected_fps: float, rotations: list[int],
) -> None:
    frame = _FakeFrame(480, 640)
    first = _FakeCapture([(True, frame)], fps=24.0)
    second = _FakeCapture([(True, frame)], fps=fps, orientation=90)
    actual_rotations: list[int] = []
    writers: list[_FakeWriter] = []

    def rotate_frame(image: _FakeFrame, degrees: int) -> _FakeFrame:
        actual_rotations.append(degrees)
        return _FakeFrame(image.width, image.height) if degrees == 90 else image

    def make_writer(path: Path, output_fps: float, size: tuple[int, int]) -> _FakeWriter:
        writer = _FakeWriter(path, output_fps, size)
        writers.append(writer)
        return writer

    summary = run_stream(
        capture=first,
        source_label="camera",
        live=True,
        target=TargetPoi(poi_id="p1", name="芙蓉餐馆"),
        detector=_ScriptedDetector({}),
        config=VisionConfig(),
        max_frames=2,
        rotate=rotate,
        rotate_fn=rotate_frame,
        reconnect=lambda: second,
        output_path=tmp_path / "recording.mp4",
        writer_factory=make_writer,
        overlay_fn=lambda frame, *_: frame,
        resize_fn=lambda frame, size: _FakeFrame(size[1], size[0]),
    )

    assert actual_rotations == rotations
    assert summary["effective_fps"] == expected_fps
    assert len(writers) == 1 and writers[0].fps == 24.0
    assert writers[0].written_shapes == [(640, 480)] * 2
