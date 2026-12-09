from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from fastapi.testclient import TestClient

from app.api.vision import get_vision_stream_manager
from app.main import app
from app.vision.models import (
    CameraLifecycleState,
    NormalizedBBox,
    OcrControlMode,
    OcrDetection,
    VisionConfig,
    VisionState,
)
from app.vision.stream_manager import VisionStreamManager


@dataclass
class _Frame:
    height: int = 48
    width: int = 64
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


class _StaticCapture:
    def __init__(self, opened: bool = True) -> None:
        self._opened = opened
        self.released = False

    def isOpened(self) -> bool:
        return self._opened and not self.released

    def get(self, prop_id: int) -> float:
        return 30.0 if prop_id == 5 else 0.0

    def set(self, prop_id: int, value: float) -> bool:
        return True

    def read(self) -> tuple[bool, Any]:
        if not self.isOpened():
            return False, None
        return True, _Frame()

    def release(self) -> None:
        self.released = True


class _FixedDetector:
    def detect(self, frame: object, frame_index: int) -> list[OcrDetection]:
        return [
            OcrDetection(
                text="百津汤包",
                conf=0.95,
                bbox=NormalizedBBox(x1=0.25, y1=0.30, x2=0.55, y2=0.45),
            )
        ]


def _make_test_manager(source: str = "/dev/video0") -> VisionStreamManager:
    return VisionStreamManager(
        source=source,
        target_fps=60.0,
        vision_config=VisionConfig(ocr_every_n_frames=1, confirm_hits=1),
        capture_factory=lambda _s: _StaticCapture(opened=bool(source)),
        detector_factory=lambda: _FixedDetector(),
        jpeg_encoder=lambda _f, _q: b"\xff\xd8\xff\xe0FAKEJPEG\xff\xd9",
    )


def test_vision_endpoints_lifecycle_and_ocr_control() -> None:
    manager = _make_test_manager()
    app.dependency_overrides[get_vision_stream_manager] = lambda: manager
    client = TestClient(app)
    try:
        r_status = client.get("/api/vision/status")
        assert r_status.status_code == 200
        assert r_status.json()["camera_state"] == CameraLifecycleState.OFF.value

        r_prewarm = client.post("/api/vision/prewarm")
        assert r_prewarm.status_code == 200
        assert r_prewarm.json()["camera_state"] in (
            CameraLifecycleState.PREWARMING.value,
            CameraLifecycleState.STREAMING.value,
        )

        r_act = client.post(
            "/api/vision/activate",
            json={
                "session_id": "sess-api-1",
                "target_revision": 1,
                "target": {"poi_id": "poi-1", "name": "百津汤包"},
                "ocr_control": "on",
            },
        )
        assert r_act.status_code == 200
        body = r_act.json()
        assert body["camera_state"] == CameraLifecycleState.STREAMING.value
        assert body["session_id"] == "sess-api-1"
        assert body["ocr_active"] is True

        r_target = client.put(
            "/api/vision/target",
            json={
                "session_id": "sess-api-1",
                "target_revision": 2,
                "target": {"poi_id": "poi-2", "name": "芙蓉餐馆"},
            },
        )
        assert r_target.status_code == 200
        assert r_target.json()["target_revision"] == 2
        assert r_target.json()["target_name"] == "芙蓉餐馆"

        r_ocr = client.put(
            "/api/vision/ocr-control",
            json={"control": OcrControlMode.OFF.value, "session_id": "sess-api-1"},
        )
        assert r_ocr.status_code == 200
        assert r_ocr.json()["ocr_control"] == "off"
        assert r_ocr.json()["ocr_active"] is False

        r_ctx = client.put(
            "/api/vision/nav-context",
            json={
                "session_id": "sess-api-1",
                "remaining_distance_m": 80.0,
                "gps_health": "normal",
            },
        )
        assert r_ctx.status_code == 200
        assert r_ctx.json()["ocr_active"] is False  # Manual OFF preserved

        r_rel = client.post("/api/vision/release", json={"session_id": "sess-api-1"})
        assert r_rel.status_code == 200
        assert r_rel.json()["camera_state"] == CameraLifecycleState.OFF.value
    finally:
        app.dependency_overrides.clear()


async def test_mjpeg_endpoint_returns_503_when_off_and_streams_boundary_when_active() -> None:
    from app.api.vision import stream_live_mjpeg
    from app.vision.models import TargetPoi

    manager = _make_test_manager()
    app.dependency_overrides[get_vision_stream_manager] = lambda: manager
    client = TestClient(app)
    try:
        r_off = client.get("/video/live.mjpeg")
        assert r_off.status_code == 503

        await manager.activate(
            session_id="sess-mjpeg-1",
            target_revision=1,
            target=TargetPoi(poi_id="poi-1", name="百津汤包"),
        )
        resp = await stream_live_mjpeg(manager=manager)
        assert resp.media_type == "multipart/x-mixed-replace; boundary=frame"
        assert resp.headers.get("cache-control") == "no-store"
        chunk = await anext(resp.body_iterator)
        assert isinstance(chunk, bytes)
        assert b"--frame" in chunk
        assert b"Content-Type: image/jpeg" in chunk
        assert b"FAKEJPEG" in chunk
        await resp.body_iterator.aclose()
    finally:
        await manager.release()
        app.dependency_overrides.clear()


def test_vision_websocket_streams_locked_events_and_fences_session() -> None:
    manager = _make_test_manager()
    app.dependency_overrides[get_vision_stream_manager] = lambda: manager
    client = TestClient(app)
    try:
        client.post(
            "/api/vision/activate",
            json={
                "session_id": "sess-ws-1",
                "target_revision": 1,
                "target": {"poi_id": "poi-1", "name": "百津汤包"},
                "ocr_control": "on",
            },
        )
        with client.websocket_connect("/ws/vision/events") as ws:
            locked_ev = None
            for _ in range(10):
                msg = ws.receive_json()
                if msg["state"] == VisionState.LOCKED.value:
                    locked_ev = msg
                    break
            assert locked_ev is not None
            assert locked_ev["session_id"] == "sess-ws-1"
            assert locked_ev["target_revision"] == 1
            assert locked_ev["bbox"] is not None
            assert locked_ev["frame_width"] == 64
            assert locked_ev["frame_height"] == 48
    finally:
        client.post("/api/vision/release", json={"session_id": "sess-ws-1"})
        app.dependency_overrides.clear()
