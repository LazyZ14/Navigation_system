from __future__ import annotations

import asyncio
import hmac
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect, status
from fastapi.responses import StreamingResponse

from app.config import Settings, get_settings
from app.vision.models import (
    CameraLifecycleState,
    VisionActivateRequest,
    VisionNavContextRequest,
    VisionOcrControlRequest,
    VisionReleaseRequest,
    VisionStatusResponse,
    VisionTargetUpdateRequest,
)
from app.vision.stream_manager import VisionCapacityError, VisionStreamManager


def _is_allowed_origin(origin: str | None, host_header: str | None, settings: Settings) -> bool:
    if not origin:
        return True
    normalized = origin.strip()
    if normalized in settings.vision_allowed_origins:
        return True
    parsed = urlparse(normalized)
    if parsed.scheme in ("http", "https") and parsed.netloc and host_header:
        return parsed.netloc.lower() == host_header.strip().lower()
    return False


def _has_valid_token(authorization: str | None, query_token: str | None, settings: Settings) -> bool:
    expected = settings.vision_access_token
    if not expected:
        return True
    presented: str | None = None
    if authorization and authorization.startswith("Bearer "):
        presented = authorization.removeprefix("Bearer ").strip()
    elif query_token:
        presented = query_token.strip()
    return presented is not None and hmac.compare_digest(expected, presented)


async def _verify_vision_http_access(
    request: Request,
    settings: Settings = Depends(get_settings),
) -> None:
    if not _is_allowed_origin(request.headers.get("origin"), request.headers.get("host"), settings):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail={"code": "origin_not_allowed"})
    if not _has_valid_token(
        request.headers.get("authorization"),
        request.query_params.get("token"),
        settings,
    ):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail={"code": "unauthorized"})


router = APIRouter(
    prefix="/api/vision",
    tags=["vision"],
    dependencies=[Depends(_verify_vision_http_access)],
)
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
            max_mjpeg_clients=settings.vision_max_mjpeg_clients,
            max_ws_subscribers=settings.vision_max_ws_subscribers,
        )
    return _vision_manager


async def shutdown_vision_stream_manager() -> None:
    global _vision_manager
    manager = _vision_manager
    _vision_manager = None
    if manager is not None:
        await manager.release()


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


class _ManagedMjpegStream:
    """Ensures pre-reserved MJPEG waiter slots are released even if closed before first chunk."""

    def __init__(self, manager: VisionStreamManager, waiter: asyncio.Event) -> None:
        self._manager = manager
        self._waiter = waiter
        self._gen = manager.iter_mjpeg_chunks(waiter)
        self._closed = False

    def __aiter__(self) -> _ManagedMjpegStream:
        return self

    async def __anext__(self) -> bytes:
        try:
            return await self._gen.__anext__()
        except BaseException:
            await self.aclose()
            raise

    async def aclose(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            await self._gen.aclose()
        finally:
            self._manager.release_mjpeg_waiter(self._waiter)


@vision_stream_router.get("/video/live.mjpeg")
async def stream_live_mjpeg(
    _: None = Depends(_verify_vision_http_access),
    manager: VisionStreamManager = Depends(get_vision_stream_manager),
) -> StreamingResponse:
    snap = manager.status()
    if snap.camera_state in (CameraLifecycleState.OFF, CameraLifecycleState.UNAVAILABLE):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={"code": "camera_unavailable", "camera_state": snap.camera_state.value},
        )
    try:
        waiter = manager.acquire_mjpeg_waiter()
    except VisionCapacityError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail={"code": "too_many_streams"},
        ) from exc

    try:
        return StreamingResponse(
            _ManagedMjpegStream(manager, waiter),
            media_type="multipart/x-mixed-replace; boundary=frame",
            headers={
                "Cache-Control": "no-store, no-cache, must-revalidate, private",
                "Pragma": "no-cache",
                "X-Accel-Buffering": "no",
            },
        )
    except Exception:
        manager.release_mjpeg_waiter(waiter)
        raise


def _consume_task_exception(task: asyncio.Task[Any]) -> None:
    if not task.cancelled():
        try:
            task.exception()
        except BaseException:
            pass


@vision_stream_router.websocket("/ws/vision/events")
async def live_vision_events(
    websocket: WebSocket,
    manager: VisionStreamManager = Depends(get_vision_stream_manager),
    settings: Settings = Depends(get_settings),
) -> None:
    if not _is_allowed_origin(websocket.headers.get("origin"), websocket.headers.get("host"), settings):
        await websocket.close(code=1008)
        return
    if not _has_valid_token(
        websocket.headers.get("authorization"),
        websocket.query_params.get("token"),
        settings,
    ):
        await websocket.close(code=1008)
        return

    try:
        queue = manager.subscribe_events()
    except VisionCapacityError:
        await websocket.close(code=1013)
        return

    await websocket.accept()
    queue_task: asyncio.Task[Any] | None = None
    recv_task: asyncio.Task[Any] | None = None
    try:
        latest = manager.latest_event()
        if latest is not None:
            await websocket.send_json(latest.model_dump(mode="json"))

        queue_task = asyncio.create_task(queue.get())
        queue_task.add_done_callback(_consume_task_exception)
        recv_task = asyncio.create_task(websocket.receive())
        recv_task.add_done_callback(_consume_task_exception)
        while True:
            done, _ = await asyncio.wait(
                {queue_task, recv_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            if recv_task in done:
                message = recv_task.result()
                if message.get("type") == "websocket.disconnect":
                    break
                recv_task = asyncio.create_task(websocket.receive())
                recv_task.add_done_callback(_consume_task_exception)
            if queue_task in done:
                event = queue_task.result()
                await websocket.send_json(event.model_dump(mode="json"))
                queue_task = asyncio.create_task(queue.get())
                queue_task.add_done_callback(_consume_task_exception)
    except (WebSocketDisconnect, RuntimeError, OSError):
        return
    finally:
        for task in (queue_task, recv_task):
            if task is not None and not task.done():
                task.cancel()
        manager.unsubscribe_events(queue)
