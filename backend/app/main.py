from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.api.navigation import router as navigation_router
from app.api.gps import gps_websocket_router, router as gps_router
from app.api.vision import (
    router as vision_router,
    shutdown_vision_stream_manager,
    vision_stream_router,
)
from app.api.voice import router as voice_router


@asynccontextmanager
async def lifespan(_app: FastAPI):
    yield
    await shutdown_vision_stream_manager()


app = FastAPI(title="Navigation GPS API", version="0.1.0", lifespan=lifespan)
app.include_router(navigation_router)
app.include_router(voice_router)
app.include_router(gps_router)
app.include_router(gps_websocket_router)
app.include_router(vision_router)
app.include_router(vision_stream_router)


@app.get('/api/health')
async def health() -> dict[str, str]:
    return {'status': 'ok'}
