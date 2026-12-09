from fastapi import APIRouter, Depends, HTTPException, Request, Response
from starlette.concurrency import run_in_threadpool

from app.api.vision import _is_allowed_origin, get_vision_stream_manager
from app.config import get_settings
from app.navigation.models import CreateSession, ReplaceRoute, Revision, Session, UpdateState
from app.navigation.service import NavigationSessionService, SessionError

def verify_navigation_origin(request: Request) -> None:
    settings = get_settings()
    if not _is_allowed_origin(request.headers.get('origin'), request.headers.get('host'), settings):
        raise HTTPException(403, detail={'code': 'origin_not_allowed'})


router = APIRouter(prefix='/api/navigation/sessions', tags=['navigation'], dependencies=[Depends(verify_navigation_origin)])


def get_navigation_service() -> NavigationSessionService:
    settings = get_settings()
    return NavigationSessionService(settings.navigation_db_path, settings.navigation_session_ttl_s)


def call(operation, *args):
    try:
        return operation(*args)
    except SessionError as exc:
        raise HTTPException(exc.status, detail={'code': exc.code}) from exc


@router.post('', response_model=Session)
def create_session(req: CreateSession, service=Depends(get_navigation_service)):
    return call(service.create, req)


@router.get('/active', response_model=Session | None)
def active_session(response: Response, service=Depends(get_navigation_service)):
    session = call(service.active)
    response.headers['Cache-Control'] = 'no-store'
    if session is None:
        return Response(status_code=204, headers={'Cache-Control': 'no-store'})
    return session


@router.get('/{session_id}', response_model=Session)
def session_snapshot(session_id: str, response: Response, service=Depends(get_navigation_service)):
    response.headers['Cache-Control'] = 'no-store'
    return call(service.get, session_id)


@router.put('/{session_id}/route', response_model=Session)
def replace_route(session_id: str, req: ReplaceRoute, service=Depends(get_navigation_service)):
    return call(service.mutate, session_id, req.expected_revision, 'route', req)


@router.patch('/{session_id}/state', response_model=Session)
def update_state(session_id: str, req: UpdateState, service=Depends(get_navigation_service)):
    return call(service.mutate, session_id, req.expected_revision, 'state', req)


@router.post('/{session_id}/end', response_model=Session)
async def end_session(session_id: str, req: Revision, service=Depends(get_navigation_service)):
    session = await run_in_threadpool(call, service.mutate, session_id, req.expected_revision, 'end')
    await get_vision_stream_manager().release(session_id=session_id)
    return session
