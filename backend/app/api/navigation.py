from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from starlette.concurrency import run_in_threadpool

from app.api.origin import is_allowed_origin
from app.api.vision import get_vision_stream_manager
from app.config import Settings, get_settings
from app.navigation.models import (
    CreateSession,
    ReplaceRoute,
    Revision,
    Session,
    SessionStateAck,
    UpdateState,
)
from app.navigation.service import NavigationSessionService, SessionError
from app.vision.stream_manager import VisionStreamManager

MAX_NAVIGATION_BODY_BYTES = 6 * 1024 * 1024


class _BoundedBodyRoute(APIRoute):
    def get_route_handler(self):
        original_handler = super().get_route_handler()

        async def route_handler(request: Request) -> Response:
            if request.method in ('POST', 'PUT', 'PATCH'):
                content_length = request.headers.get('content-length')
                if content_length is not None:
                    try:
                        if int(content_length) > MAX_NAVIGATION_BODY_BYTES:
                            return JSONResponse(
                                status_code=413,
                                content={'detail': {'code': 'payload_too_large'}},
                            )
                    except ValueError:
                        return JSONResponse(
                            status_code=400,
                            content={'detail': {'code': 'invalid_content_length'}},
                        )
                buf = bytearray()
                async for chunk in request.stream():
                    if len(buf) + len(chunk) > MAX_NAVIGATION_BODY_BYTES:
                        return JSONResponse(
                            status_code=413,
                            content={'detail': {'code': 'payload_too_large'}},
                        )
                    buf.extend(chunk)
                request._body = bytes(buf)
            return await original_handler(request)

        return route_handler


def verify_navigation_origin(
    request: Request,
    settings: Settings = Depends(get_settings),
) -> None:
    if not is_allowed_origin(request.headers.get('origin'), request.headers.get('host'), settings):
        raise HTTPException(403, detail={'code': 'origin_not_allowed'})


router = APIRouter(
    prefix='/api/navigation/sessions',
    tags=['navigation'],
    dependencies=[Depends(verify_navigation_origin)],
    route_class=_BoundedBodyRoute,
)


def get_navigation_service(
    settings: Settings = Depends(get_settings),
) -> NavigationSessionService:
    return NavigationSessionService(settings.navigation_db_path, settings.navigation_session_ttl_s)


async def _run_service(
    operation,
    *args,
    vision_manager: VisionStreamManager | None = None,
):
    expired_live_ids: list[str] = []
    try:
        result = await run_in_threadpool(operation, *args, expired_live_ids=expired_live_ids)
    except SessionError as exc:
        if vision_manager is not None:
            for expired_id in expired_live_ids:
                await vision_manager.release(session_id=expired_id)
        detail: dict[str, Any] = {'code': exc.code}
        if exc.session is not None:
            detail['session'] = exc.session.model_dump(mode='json')
        raise HTTPException(exc.status, detail=detail) from exc
    if vision_manager is not None:
        for expired_id in expired_live_ids:
            await vision_manager.release(session_id=expired_id)
    return result


@router.post('', response_model=Session)
async def create_session(
    req: CreateSession,
    service: NavigationSessionService = Depends(get_navigation_service),
    vision_manager: VisionStreamManager = Depends(get_vision_stream_manager),
):
    return await _run_service(service.create, req, vision_manager=vision_manager)


@router.get('/active', response_model=Session | None)
async def active_session(
    response: Response,
    service: NavigationSessionService = Depends(get_navigation_service),
    vision_manager: VisionStreamManager = Depends(get_vision_stream_manager),
):
    session = await _run_service(service.active, vision_manager=vision_manager)
    response.headers['Cache-Control'] = 'no-store'
    if session is None:
        return Response(status_code=204, headers={'Cache-Control': 'no-store'})
    return session


@router.get('/{session_id}', response_model=Session)
async def session_snapshot(
    session_id: str,
    response: Response,
    service: NavigationSessionService = Depends(get_navigation_service),
    vision_manager: VisionStreamManager = Depends(get_vision_stream_manager),
):
    response.headers['Cache-Control'] = 'no-store'
    return await _run_service(service.get, session_id, vision_manager=vision_manager)


@router.put('/{session_id}/route', response_model=Session)
async def replace_route(
    session_id: str,
    req: ReplaceRoute,
    service: NavigationSessionService = Depends(get_navigation_service),
    vision_manager: VisionStreamManager = Depends(get_vision_stream_manager),
):
    return await _run_service(
        service.replace_route,
        session_id,
        req.expected_revision,
        req,
        vision_manager=vision_manager,
    )


@router.patch('/{session_id}/state', response_model=SessionStateAck)
async def update_state(
    session_id: str,
    req: UpdateState,
    service: NavigationSessionService = Depends(get_navigation_service),
    vision_manager: VisionStreamManager = Depends(get_vision_stream_manager),
):
    return await _run_service(
        service.update_state,
        session_id,
        req.expected_revision,
        req,
        vision_manager=vision_manager,
    )


@router.post('/{session_id}/end', response_model=SessionStateAck)
async def end_session(
    session_id: str,
    req: Revision,
    service: NavigationSessionService = Depends(get_navigation_service),
    vision_manager: VisionStreamManager = Depends(get_vision_stream_manager),
):
    ack = await _run_service(
        service.end,
        session_id,
        req.expected_revision,
        vision_manager=vision_manager,
    )
    if ack.mode == 'live':
        await vision_manager.release(session_id=session_id)
    return ack
