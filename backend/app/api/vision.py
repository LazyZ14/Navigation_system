from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect, status
from fastapi.responses import StreamingResponse

from app.config import get_settings
from app.vision.models import (
    CameraLifecycleState,
    VisionActivateRequest,
    VisionNavContextRequest,
    VisionOcrControlRequest,
    VisionReleaseRequest,
    VisionStatusResponse,
    VisionTargetUpdateRequest,
)
from app.vision.stream_manager import VisionStreamManager

router = APIRouter(prefix="/api/vision", tags=["vision"])
vision_stream_router = APIRouter(tags=["vision"])

_vision_manager: VisionStreamManager | None = None


def get_vision_stream_manager() -> VisionStreamManager:
    global _vision_manager
    if _vision_manager is None:
        settings = get_settings()
        _vision_manager = VisionStreamManager(
            source=settings.vision_source,
            rotate=settings.vision_rotate,
            target_fps=settings.vision_target_fps,
            jpeg_quality=settings.vision_jpeg_quality,
            prewarm_idle_ttl_s=settings.vision_prewarm_idle_ttl_s,
            ocr_auto_enter_m=settings.vision_ocr_auto_enter_m,
            ocr_auto_exit_m=settings.vision_ocr_auto_exit_m,
        )
    return _vision_manager


@router.get("/status", response_model=VisionStatusResponse)
async def get_vision_status(
    manager: VisionStreamManager = Depends(get_vision_stream_manager),
) -> VisionStatusResponse:
    return manager.status()


@router.post("/prewarm", response_model=VisionStatusResponse)
async def prewarm_vision_camera(
    manager: VisionStreamManager = Depends(get_vision_stream_manager),
) -> VisionStatusResponse:
    return await manager.prewarm()


@router.post("/activate", response_model=VisionStatusResponse)
async def activate_vision_stream(
    req: VisionActivateRequest,
    manager: VisionStreamManager = Depends(get_vision_stream_manager),
) -> VisionStatusResponse:
    return await manager.activate(
        session_id=req.session_id,
        target_revision=req.target_revision,
        target=req.target,
        ocr_control=req.ocr_control,
    )


@router.put("/target", response_model=VisionStatusResponse)
async def update_vision_target(
    req: VisionTargetUpdateRequest,
    manager: VisionStreamManager = Depends(get_vision_stream_manager),
) -> VisionStatusResponse:
    return await manager.update_target(
        session_id=req.session_id,
        target_revision=req.target_revision,
        target=req.target,
    )


@router.put("/ocr-control", response_model=VisionStatusResponse)
async def set_vision_ocr_control(
    req: VisionOcrControlRequest,
    manager: VisionStreamManager = Depends(get_vision_stream_manager),
) -> VisionStatusResponse:
    return await manager.set_ocr_control(
        req.control,
        session_id=req.session_id,
        remaining_distance_m=req.remaining_distance_m,
        gps_health=req.gps_health,
    )


@router.put("/nav-context", response_model=VisionStatusResponse)
async def update_vision_nav_context(
    req: VisionNavContextRequest,
    manager: VisionStreamManager = Depends(get_vision_stream_manager),
) -> VisionStatusResponse:
    return await manager.update_nav_context(
        session_id=req.session_id,
        remaining_distance_m=req.remaining_distance_m,
        gps_health=req.gps_health,
    )


@router.post("/release", response_model=VisionStatusResponse)
async def release_vision_stream(
    req: VisionReleaseRequest | None = None,
    manager: VisionStreamManager = Depends(get_vision_stream_manager),
) -> VisionStatusResponse:
    return await manager.release(session_id=req.session_id if req else None)


@vision_stream_router.get("/video/live.mjpeg")
async def stream_live_mjpeg(
    manager: VisionStreamManager = Depends(get_vision_stream_manager),
) -> StreamingResponse:
    snap = manager.status()
    if snap.camera_state in (CameraLifecycleState.OFF, CameraLifecycleState.UNAVAILABLE):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={"code": "camera_unavailable", "camera_state": snap.camera_state.value},
        )
    return StreamingResponse(
        manager.iter_mjpeg_chunks(),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={"Cache-Control": "no-store"},
    )


@vision_stream_router.websocket("/ws/vision/events")
async def live_vision_events(
    websocket: WebSocket,
    manager: VisionStreamManager = Depends(get_vision_stream_manager),
) -> None:
    await websocket.accept()
    queue = manager.subscribe_events()
    try:
        latest = manager.latest_event()
        if latest is not None:
            await websocket.send_json(latest.model_dump(mode="json"))
        while True:
            event = await queue.get()
            await websocket.send_json(event.model_dump(mode="json"))
    except WebSocketDisconnect:
        return
    finally:
        manager.unsubscribe_events(queue)
