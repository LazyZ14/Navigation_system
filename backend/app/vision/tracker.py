from __future__ import annotations

from dataclasses import dataclass

from app.vision.models import NormalizedBBox


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _clamp_bbox(x1: float, y1: float, x2: float, y2: float) -> NormalizedBBox | None:
    min_size = 1e-4
    x1 = _clamp(x1, 0.0, 1.0 - min_size)
    y1 = _clamp(y1, 0.0, 1.0 - min_size)
    x2 = _clamp(x2, x1 + min_size, 1.0)
    y2 = _clamp(y2, y1 + min_size, 1.0)
    if x2 - x1 <= min_size or y2 - y1 <= min_size:
        return None
    return NormalizedBBox(
        x1=round(x1, 6),
        y1=round(y1, 6),
        x2=round(x2, 6),
        y2=round(y2, 6),
    )


@dataclass
class TrackSnapshot:
    bbox: NormalizedBBox
    frame_index: int
    vx: float = 0.0
    vy: float = 0.0
    vw: float = 0.0
    vh: float = 0.0


class SingleTargetTracker:
    """Deterministic EMA + linear-velocity extrapolator for a single POI bbox."""

    def __init__(self, ema_alpha: float = 0.45) -> None:
        self._ema_alpha = ema_alpha
        self._snapshot: TrackSnapshot | None = None

    def reset(self) -> None:
        self._snapshot = None

    @property
    def last_frame_index(self) -> int | None:
        return self._snapshot.frame_index if self._snapshot else None

    def update(self, measured: NormalizedBBox, frame_index: int) -> NormalizedBBox:
        if self._snapshot is None:
            self._snapshot = TrackSnapshot(bbox=measured, frame_index=frame_index)
            return measured

        dt = max(1, frame_index - self._snapshot.frame_index)
        prev = self._snapshot.bbox
        alpha = self._ema_alpha

        # Raw velocity per frame
        raw_vx = (measured.center_x - prev.center_x) / dt
        raw_vy = (measured.center_y - prev.center_y) / dt
        raw_vw = (measured.width - prev.width) / dt
        raw_vh = (measured.height - prev.height) / dt

        vx = alpha * raw_vx + (1.0 - alpha) * self._snapshot.vx
        vy = alpha * raw_vy + (1.0 - alpha) * self._snapshot.vy
        vw = alpha * raw_vw + (1.0 - alpha) * self._snapshot.vw
        vh = alpha * raw_vh + (1.0 - alpha) * self._snapshot.vh

        # EMA smooth the measured box against the previous box
        sx1 = alpha * measured.x1 + (1.0 - alpha) * prev.x1
        sy1 = alpha * measured.y1 + (1.0 - alpha) * prev.y1
        sx2 = alpha * measured.x2 + (1.0 - alpha) * prev.x2
        sy2 = alpha * measured.y2 + (1.0 - alpha) * prev.y2

        smoothed = _clamp_bbox(sx1, sy1, sx2, sy2) or measured
        self._snapshot = TrackSnapshot(
            bbox=smoothed,
            frame_index=frame_index,
            vx=vx,
            vy=vy,
            vw=vw,
            vh=vh,
        )
        return smoothed

    def predict(self, frame_index: int) -> NormalizedBBox | None:
        if self._snapshot is None:
            return None
        dt = max(0, frame_index - self._snapshot.frame_index)
        if dt == 0:
            return self._snapshot.bbox

        b = self._snapshot.bbox
        cx = b.center_x + self._snapshot.vx * dt
        cy = b.center_y + self._snapshot.vy * dt
        # If the predicted center has exited the frame, stop extrapolating instead of sticking to edges
        if cx < 0.0 or cx > 1.0 or cy < 0.0 or cy > 1.0:
            return None
        w = max(0.01, b.width + self._snapshot.vw * dt)
        h = max(0.01, b.height + self._snapshot.vh * dt)
        return _clamp_bbox(cx - w * 0.5, cy - h * 0.5, cx + w * 0.5, cy + h * 0.5)
