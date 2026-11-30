from __future__ import annotations

from difflib import SequenceMatcher

from app.vision.models import OcrDetection, TargetPoi


def normalize_poi_text(text: str) -> str:
    """Keep CJK characters and ASCII alphanumerics in lowercase for robust matching."""
    return "".join(
        ch for ch in text.lower() if ch.isalnum() or "\u4e00" <= ch <= "\u9fff"
    )


def _pair_similarity(ocr_norm: str, candidate_norm: str) -> float:
    if len(ocr_norm) < 2 or len(candidate_norm) < 2:
        return 0.0
    if ocr_norm == candidate_norm:
        return 1.0

    # Full candidate name/alias appears inside OCR text (e.g., "星巴克" in "星巴克咖啡")
    if candidate_norm in ocr_norm:
        ratio = len(candidate_norm) / len(ocr_norm)
        return max(0.80, 0.75 + 0.25 * ratio)

    # OCR text is only a substring of candidate (e.g., "餐馆" in "芙蓉餐馆"):
    # score strictly by coverage so generic 2-char suffixes don't falsely lock.
    if ocr_norm in candidate_norm:
        return len(ocr_norm) / len(candidate_norm)

    seq_ratio = SequenceMatcher(None, ocr_norm, candidate_norm).ratio()
    set_ocr = set(ocr_norm)
    set_cand = set(candidate_norm)
    overlap_ratio = len(set_ocr & set_cand) / max(len(set_cand), len(set_ocr))

    return 0.65 * seq_ratio + 0.35 * overlap_ratio


def match_target_poi(ocr_text: str, target: TargetPoi) -> float:
    """Compute fuzzy match score in [0.0, 1.0] between OCR text and a target POI."""
    ocr_norm = normalize_poi_text(ocr_text)
    if len(ocr_norm) < 2:
        return 0.0

    candidates = [target.name, *target.aliases]
    best = 0.0
    for cand in candidates:
        cand_norm = normalize_poi_text(cand)
        score = _pair_similarity(ocr_norm, cand_norm)
        if score > best:
            best = score
    return round(min(max(best, 0.0), 1.0), 4)


def select_best_detection(
    detections: list[OcrDetection],
    target: TargetPoi,
    min_ocr_conf: float,
    min_match_score: float,
) -> tuple[OcrDetection | None, float]:
    """Return the highest-scoring OCR detection matching the target POI."""
    best_det: OcrDetection | None = None
    best_score = 0.0

    for det in detections:
        if det.conf < min_ocr_conf:
            continue
        score = match_target_poi(det.text, target)
        if score >= min_match_score and score > best_score:
            best_score = score
            best_det = det

    return best_det, best_score
