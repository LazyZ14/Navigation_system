from datetime import datetime
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator


def _require_non_blank(value: str) -> str:
    if not value.strip():
        raise ValueError('must not be blank')
    return value


NonNegative = Annotated[float, Field(ge=0, allow_inf_nan=False)]
Identifier = Annotated[str, Field(min_length=1, max_length=200), AfterValidator(_require_non_blank)]
NonBlankName = Annotated[str, Field(min_length=1, max_length=500), AfterValidator(_require_non_blank)]
Lifecycle = Literal['navigating', 'arrived_nearby', 'paused_demo', 'ended', 'expired']
MAX_ROUTE_STEPS_TOTAL_CHARS = 200_000

_SYNTHETIC_POS_A = {'lat': 22.3, 'lon': 113.5}
_SYNTHETIC_POS_B = {'lat': 22.3, 'lon': 113.6}
_SYNTHETIC_DEST = {'poi_id': 'synthetic-poi', 'name': '测试终点', 'position': _SYNTHETIC_POS_B}
_SYNTHETIC_ROUTE = {
    'path': [_SYNTHETIC_POS_A, _SYNTHETIC_POS_B],
    'steps': [{'index': 0, 'instruction': '直行', 'start_distance_m': 0, 'end_distance_m': 10000}],
    'total_distance_m': 10000,
    'total_duration_s': 1000,
}


class Model(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)


class Position(Model):
    lat: float = Field(ge=-90, le=90, examples=[22.3])
    lon: float = Field(ge=-180, le=180, examples=[113.5])


class Destination(Model):
    poi_id: Identifier
    name: NonBlankName
    address: str | None = Field(default=None, max_length=1000)
    aliases: list[Annotated[str, Field(max_length=500)]] = Field(default_factory=list, max_length=50)
    position: Position


class RouteStep(Model):
    index: int = Field(ge=0)
    instruction: str = Field(max_length=2000)
    start_distance_m: NonNegative
    end_distance_m: NonNegative


class Route(Model):
    path: list[Position] = Field(min_length=2, max_length=50_000)
    steps: list[RouteStep] = Field(min_length=1, max_length=5000)
    total_distance_m: float = Field(gt=0)
    total_duration_s: NonNegative

    @model_validator(mode='after')
    def valid_steps(self):
        previous = 0.0
        total_chars = 0
        for i, step in enumerate(self.steps):
            if step.index != i or not previous <= step.start_distance_m <= step.end_distance_m <= self.total_distance_m + 1:
                raise ValueError('invalid route step ordering or distance')
            previous = step.end_distance_m
            total_chars += len(step.instruction)
            if total_chars > MAX_ROUTE_STEPS_TOTAL_CHARS:
                raise ValueError('route step instructions exceed total character budget')
        if all(point == self.path[0] for point in self.path):
            raise ValueError('route must have usable geometry')
        return self


class Maneuver(Model):
    instruction: str = Field(max_length=2000)
    next_instruction: str | None = Field(default=None, max_length=2000)
    distance_m: NonNegative | None = None
    road_name: str | None = Field(default=None, max_length=500)
    step_index: int | None = Field(default=None, ge=0)


class Progress(Model):
    remaining_distance_m: NonNegative | None = None
    eta_seconds: NonNegative | None = None
    maneuver: Maneuver | None = None


class CreateSession(Model):
    model_config = ConfigDict(json_schema_extra={'examples': [{
        'client_request_id': 'synthetic-request-1', 'mode': 'demo',
        'destination': _SYNTHETIC_DEST,
        'route_id': 'synthetic-route-1',
        'route': _SYNTHETIC_ROUTE,
    }]})
    client_request_id: Identifier
    mode: Literal['live', 'demo']
    destination: Destination
    route_id: Identifier
    route: Route


class Revision(Model):
    model_config = ConfigDict(json_schema_extra={'examples': [{'expected_revision': 1}]})
    expected_revision: int = Field(ge=1)


class ReplaceRoute(Revision):
    model_config = ConfigDict(json_schema_extra={'examples': [{
        'expected_revision': 1,
        'destination': _SYNTHETIC_DEST,
        'route_id': 'synthetic-route-2',
        'route': _SYNTHETIC_ROUTE,
    }]})
    destination: Destination
    route_id: Identifier
    route: Route


class UpdateState(Revision):
    model_config = ConfigDict(json_schema_extra={'examples': [{
        'expected_revision': 1,
        'lifecycle_state': 'paused_demo',
        'demo_distance_m': 200,
        'ocr_control': 'auto',
        'progress': {'remaining_distance_m': 9800, 'eta_seconds': 980, 'maneuver': None},
    }]})
    lifecycle_state: Literal['navigating', 'arrived_nearby', 'paused_demo'] | None = None
    progress: Progress | None = None
    demo_distance_m: NonNegative | None = None
    ocr_control: Literal['auto', 'on', 'off'] | None = None


class SessionContextPayload(Model):
    destination: Destination
    route: Route


class SessionStateAck(Model):
    model_config = ConfigDict(json_schema_extra={'examples': [{
        'session_id': 'synthetic-session-1',
        'client_request_id': 'synthetic-request-1',
        'revision': 2,
        'target_revision': 1,
        'mode': 'demo',
        'lifecycle_state': 'paused_demo',
        'route_id': 'synthetic-route-1',
        'progress': {'remaining_distance_m': 9800, 'eta_seconds': 980, 'maneuver': None},
        'demo_distance_m': 200,
        'ocr_control': 'auto',
        'started_at': '2026-12-09T08:00:00Z',
        'updated_at': '2026-12-09T08:01:00Z',
        'ended_at': None,
    }]})
    session_id: str
    client_request_id: str
    revision: int
    target_revision: int
    mode: Literal['live', 'demo']
    lifecycle_state: Lifecycle
    route_id: str
    progress: Progress = Field(default_factory=Progress)
    demo_distance_m: NonNegative = 0
    ocr_control: Literal['auto', 'on', 'off'] = 'auto'
    started_at: datetime
    updated_at: datetime
    ended_at: datetime | None = None


class Session(SessionStateAck):
    model_config = ConfigDict(json_schema_extra={'examples': [{
        'session_id': 'synthetic-session-1',
        'client_request_id': 'synthetic-request-1',
        'revision': 1,
        'target_revision': 1,
        'mode': 'demo',
        'lifecycle_state': 'navigating',
        'destination': _SYNTHETIC_DEST,
        'route_id': 'synthetic-route-1',
        'route': _SYNTHETIC_ROUTE,
        'progress': {'remaining_distance_m': None, 'eta_seconds': None, 'maneuver': None},
        'demo_distance_m': 0,
        'ocr_control': 'auto',
        'started_at': '2026-12-09T08:00:00Z',
        'updated_at': '2026-12-09T08:00:00Z',
        'ended_at': None,
    }]})
    destination: Destination
    route: Route
