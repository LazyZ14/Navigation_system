from typing import Annotated, Literal
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, model_validator

NonNegative = Annotated[float, Field(ge=0, allow_inf_nan=False)]
Identifier = Annotated[str, Field(min_length=1, max_length=200)]
Lifecycle = Literal['navigating', 'arrived_nearby', 'paused_demo', 'ended', 'expired']


class Model(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)


class Position(Model):
    lat: float = Field(ge=-90, le=90, examples=[22.3])
    lon: float = Field(ge=-180, le=180, examples=[113.5])


class Destination(Model):
    poi_id: Identifier
    name: str = Field(min_length=1, max_length=500)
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
        for i, step in enumerate(self.steps):
            if step.index != i or not previous <= step.start_distance_m <= step.end_distance_m <= self.total_distance_m + 1:
                raise ValueError('invalid route step ordering or distance')
            previous = step.end_distance_m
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
        'destination': {'poi_id': 'synthetic-poi', 'name': '测试终点', 'position': {'lat': 22.3, 'lon': 113.6}},
        'route_id': 'synthetic-route-1',
        'route': {'path': [{'lat': 22.3, 'lon': 113.5}, {'lat': 22.3, 'lon': 113.6}],
                  'steps': [{'index': 0, 'instruction': '直行', 'start_distance_m': 0, 'end_distance_m': 10000}],
                  'total_distance_m': 10000, 'total_duration_s': 1000},
    }]})
    client_request_id: Identifier
    mode: Literal['live', 'demo']
    destination: Destination
    route_id: Identifier
    route: Route


class Revision(Model):
    expected_revision: int = Field(ge=1)


class ReplaceRoute(Revision):
    destination: Destination
    route_id: Identifier
    route: Route


class UpdateState(Revision):
    lifecycle_state: Literal['navigating', 'arrived_nearby', 'paused_demo'] | None = None
    progress: Progress | None = None
    demo_distance_m: NonNegative | None = None
    ocr_control: Literal['auto', 'on', 'off'] | None = None


class Session(Model):
    session_id: str
    client_request_id: str
    revision: int
    target_revision: int
    mode: Literal['live', 'demo']
    lifecycle_state: Lifecycle
    destination: Destination
    route_id: str
    route: Route
    progress: Progress = Field(default_factory=Progress)
    demo_distance_m: NonNegative = 0
    ocr_control: Literal['auto', 'on', 'off'] = 'auto'
    started_at: datetime
    updated_at: datetime
    ended_at: datetime | None = None
