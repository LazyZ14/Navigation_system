from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.vision.matcher import match_target_poi
from app.vision.models import (
    GeoPoint,
    NormalizedBBox,
    OcrDetection,
    TargetPoi,
    VisionConfig,
    VisionState,
)
from app.vision.pipeline import TargetPoiVisionPipeline


class FakeTextDetector:
    """Deterministic fake OCR detector keyed by frame index."""

    def __init__(self, script: dict[int, list[OcrDetection]]) -> None:
        self._script = script
        self.called_frames: list[int] = []

    def detect(self, frame: object, frame_index: int) -> list[OcrDetection]:
        self.called_frames.append(frame_index)
        return list(self._script.get(frame_index, []))


def _make_target() -> TargetPoi:
    return TargetPoi(
        poi_id="poi-baijin",
        name="百津汤包",
        aliases=["百津"],
        location=GeoPoint(lat=22.5431, lon=114.0579),
    )


def test_models_validate_coordinates_and_bbox() -> None:
    box = NormalizedBBox(x1=0.1, y1=0.2, x2=0.5, y2=0.6)
    assert box.width == pytest.approx(0.4)
    assert box.height == pytest.approx(0.4)

    with pytest.raises(ValidationError):
        NormalizedBBox(x1=0.6, y1=0.2, x2=0.5, y2=0.6)

    with pytest.raises(ValidationError):
        NormalizedBBox(x1=-0.1, y1=0.2, x2=0.5, y2=0.6)

    with pytest.raises(ValidationError):
        GeoPoint(lat=95.0, lon=114.0)


def test_matcher_handles_exact_typo_alias_and_filters_noise() -> None:
    target = _make_target()

    exact = match_target_poi("百津汤包", target)
    assert exact >= 0.95

    typo = match_target_poi("古津汤包", target)
    assert typo >= 0.65

    brand_target = TargetPoi(
        poi_id="poi-sbux",
        name="星巴克臻选(海岸城店)",
        aliases=["星巴克", "STARBUCKS"],
    )
    assert match_target_poi("星巴克咖啡", brand_target) >= 0.70

    for noise in [
        "出租",
        "二楼一房一厅",
        "行车道路",
        "禁止占用",
        "13532229320",
        "宽带报装",
        "包",
        "汤包",
        "金龙汤包",
        "老王汤包",
    ]:
        assert match_target_poi(noise, target) < 0.60, f"noise '{noise}' should not match"

    furong = TargetPoi(poi_id="poi-furong", name="芙蓉餐馆")
    assert match_target_poi("芙蓉餐馆", furong) == 1.0
    assert match_target_poi("欢迎光临 芙蓉餐馆", furong) >= 0.80
    for rival in ["餐馆", "老王餐馆", "川味餐馆", "芙蓉", "沙县小吃"]:
        assert match_target_poi(rival, furong) < 0.60, f"rival '{rival}' should not match 芙蓉餐馆"


def test_pipeline_normal_approach_lock_and_skip_frame_extrapolation() -> None:
    target = _make_target()
    # Frame 0 and Frame 5 detect target moving rightwards as vehicle approaches
    script = {
        0: [
            OcrDetection(text="出租", conf=0.98, bbox=NormalizedBBox(x1=0.01, y1=0.10, x2=0.12, y2=0.18)),
            OcrDetection(text="古津汤包", conf=0.88, bbox=NormalizedBBox(x1=0.40, y1=0.40, x2=0.50, y2=0.46)),
        ],
        5: [
            OcrDetection(text="百津汤包", conf=0.95, bbox=NormalizedBBox(x1=0.45, y1=0.40, x2=0.56, y2=0.47)),
        ],
        10: [
            OcrDetection(text="百津汤包", conf=0.96, bbox=NormalizedBBox(x1=0.50, y1=0.40, x2=0.62, y2=0.48)),
        ],
    }
    detector = FakeTextDetector(script)
    config = VisionConfig(ocr_every_n_frames=5, confirm_hits=2, max_extrapolate_frames=10)
    pipeline = TargetPoiVisionPipeline(detector=detector, config=config)
    pipeline.set_target(target)

    events = [pipeline.process_frame(frame=None, frame_index=i, timestamp_ms=i * 33) for i in range(12)]

    # OCR only ran on frames 0, 5, 10
    assert detector.called_frames == [0, 5, 10]

    # Frame 0: first hit only -> still searching (anti-flicker)
    assert events[0].state == VisionState.SEARCHING
    assert events[0].ocr_ran is True
    assert events[0].bbox is None

    # Frame 5: second hit -> locked with real OCR bbox
    assert events[5].state == VisionState.LOCKED
    assert events[5].target_name == "百津汤包"
    assert events[5].matched_text == "百津汤包"
    assert events[5].ocr_ran is True
    assert events[5].is_extrapolated is False
    assert events[5].bbox is not None

    # Frames 6..9: extrapolated smoothly rightward without OCR
    assert events[6].state == VisionState.LOCKED
    assert events[6].ocr_ran is False
    assert events[6].is_extrapolated is True
    assert events[6].bbox is not None
    assert events[8].bbox is not None
    assert events[8].bbox.center_x > events[5].bbox.center_x


def test_pipeline_filters_pure_noise_frames() -> None:
    target = _make_target()
    noise_dets = [
        OcrDetection(text="出租", conf=0.99, bbox=NormalizedBBox(x1=0.02, y1=0.1, x2=0.12, y2=0.18)),
        OcrDetection(text="禁止占用", conf=0.95, bbox=NormalizedBBox(x1=0.20, y1=0.3, x2=0.35, y2=0.36)),
        OcrDetection(text="宽带报装", conf=0.92, bbox=NormalizedBBox(x1=0.15, y1=0.4, x2=0.28, y2=0.45)),
    ]
    detector = FakeTextDetector({0: noise_dets, 5: noise_dets, 10: noise_dets})
    pipeline = TargetPoiVisionPipeline(detector=detector, config=VisionConfig(ocr_every_n_frames=5))
    pipeline.set_target(target)

    events = [pipeline.process_frame(frame=None, frame_index=i, timestamp_ms=i * 33) for i in range(12)]
    assert all(e.state == VisionState.SEARCHING for e in events)
    assert all(e.bbox is None for e in events)


def test_pipeline_anti_flicker_single_hit_does_not_lock() -> None:
    target = _make_target()
    script = {
        0: [OcrDetection(text="古津汤包", conf=0.82, bbox=NormalizedBBox(x1=0.4, y1=0.4, x2=0.5, y2=0.46))],
        5: [],
        10: [],
    }
    detector = FakeTextDetector(script)
    pipeline = TargetPoiVisionPipeline(
        detector=detector,
        config=VisionConfig(ocr_every_n_frames=5, confirm_hits=2),
    )
    pipeline.set_target(target)

    events = [pipeline.process_frame(frame=None, frame_index=i, timestamp_ms=i * 33) for i in range(11)]
    assert all(e.state == VisionState.SEARCHING for e in events)
    assert all(e.bbox is None for e in events)


def test_pipeline_target_lost_and_midstream_switch_or_clear() -> None:
    target = _make_target()
    script = {
        0: [OcrDetection(text="百津汤包", conf=0.95, bbox=NormalizedBBox(x1=0.40, y1=0.40, x2=0.50, y2=0.46))],
        5: [OcrDetection(text="百津汤包", conf=0.95, bbox=NormalizedBBox(x1=0.44, y1=0.40, x2=0.54, y2=0.46))],
        10: [],  # miss 1
        15: [],  # miss 2 -> transitions to LOST
    }
    detector = FakeTextDetector(script)
    pipeline = TargetPoiVisionPipeline(
        detector=detector,
        config=VisionConfig(
            ocr_every_n_frames=5,
            confirm_hits=2,
            max_missed_ocr_cycles=2,
            max_extrapolate_frames=12,
        ),
    )
    pipeline.set_target(target)

    events = [pipeline.process_frame(frame=None, frame_index=i, timestamp_ms=i * 33) for i in range(16)]
    assert events[5].state == VisionState.LOCKED
    assert events[15].state == VisionState.LOST
    assert events[15].bbox is None

    # Switch to a new target -> immediately resets to SEARCHING with no stale bbox
    pipeline.set_target(TargetPoi(poi_id="poi-new", name="瑞幸咖啡"))
    ev_switched = pipeline.process_frame(frame=None, frame_index=16, timestamp_ms=16 * 33)
    assert ev_switched.state == VisionState.SEARCHING
    assert ev_switched.target_name == "瑞幸咖啡"
    assert ev_switched.bbox is None

    # Clear target -> IDLE and OCR stops running
    called_before = len(detector.called_frames)
    pipeline.clear_target()
    ev_idle = pipeline.process_frame(frame=None, frame_index=20, timestamp_ms=20 * 33)
    assert ev_idle.state == VisionState.IDLE
    assert ev_idle.bbox is None
    assert len(detector.called_frames) == called_before


def test_pipeline_is_deterministic() -> None:
    target = _make_target()
    script = {
        0: [OcrDetection(text="古津汤包", conf=0.9, bbox=NormalizedBBox(x1=0.4, y1=0.4, x2=0.5, y2=0.46))],
        5: [OcrDetection(text="百津汤包", conf=0.95, bbox=NormalizedBBox(x1=0.45, y1=0.4, x2=0.55, y2=0.46))],
    }

    def run_once() -> list[dict]:
        p = TargetPoiVisionPipeline(detector=FakeTextDetector(script), config=VisionConfig(ocr_every_n_frames=5))
        p.set_target(target)
        return [
            p.process_frame(frame=None, frame_index=i, timestamp_ms=i * 33).model_dump()
            for i in range(10)
        ]

    assert run_once() == run_once()
