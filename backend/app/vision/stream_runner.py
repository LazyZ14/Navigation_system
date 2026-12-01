#!/usr/bin/env python3
"""Standalone CLI runner for targeted-POI vision recognition on video files or live streams.

Supports:
- Local video files (e.g. dashcam.mp4)
- USB cameras (e.g. --source 0 or --source /dev/video0)
- Live RTSP streams (e.g. --source rtsp://...)
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable, Optional

from app.vision.models import (
    TargetPoi,
    TextDetector,
    VisionConfig,
    VisionFrameEvent,
    VisionState,
)
from app.vision.ocr_adapter import RapidOcrTextDetector
from app.vision.pipeline import TargetPoiVisionPipeline

_NETWORK_SCHEMES = ("rtsp://", "rtsps://", "rtmp://", "http://", "https://")
_DEVICE_PREFIXES = ("/dev/video", "/dev/v4l/")


def open_capture(source: int | str, timeout_ms: int) -> Any:
    import cv2

    if isinstance(source, str) and source.lower().startswith(_NETWORK_SCHEMES):
        capture = cv2.VideoCapture(source, cv2.CAP_FFMPEG, [
            cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, timeout_ms,
            cv2.CAP_PROP_READ_TIMEOUT_MSEC, timeout_ms,
        ])
    elif sys.platform.startswith("linux") and is_live_source(source):
        return cv2.VideoCapture(source, cv2.CAP_V4L2)
    else:
        capture = cv2.VideoCapture(source)

    if capture.isOpened():
        # The runner applies both metadata-based and explicit rotation.
        capture.set(cv2.CAP_PROP_ORIENTATION_AUTO, 0)
    return capture



def parse_source(raw_source: str) -> int | str:
    return int(raw_source) if raw_source.isdigit() else raw_source


def is_live_source(source: int | str) -> bool:
    if isinstance(source, int):
        return True
    lower = source.strip().lower()
    return lower.startswith(_NETWORK_SCHEMES + _DEVICE_PREFIXES)


def sanitize_fps(raw_fps: float | None, default_fps: float = 30.0) -> float:
    if raw_fps is None or not isinstance(raw_fps, (int, float)):
        return default_fps
    if not math.isfinite(raw_fps) or raw_fps <= 0.0 or raw_fps > 240.0:
        return default_fps
    return float(raw_fps)


def _is_valid_frame(frame: Any) -> bool:
    if frame is None:
        return False
    size = getattr(frame, "size", 0)
    ndim = getattr(frame, "ndim", 0)
    shape = getattr(frame, "shape", ())
    return bool(size > 0 and ndim in (2, 3) and len(shape) >= 2 and shape[0] > 0 and shape[1] > 0)


def _load_cjk_font(font_path: str | None, size: int = 24) -> Any:
    from PIL import ImageFont  # type: ignore

    candidates = [font_path] if font_path else []
    candidates.extend(
        [
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
            "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
            "/System/Library/Fonts/PingFang.ttc",
            "/System/Library/Fonts/STHeiti Medium.ttc",
        ]
    )
    for path in candidates:
        if path and os.path.exists(path):
            try:
                return ImageFont.truetype(path, size=size)
            except OSError:
                continue
    return ImageFont.load_default()


def _render_overlay(
    frame_bgr: Any,
    event: VisionFrameEvent,
    font: Any,
    fps_text: str,
) -> Any:
    import cv2  # type: ignore
    import numpy as np  # type: ignore
    from PIL import Image, ImageDraw  # type: ignore

    height, width = frame_bgr.shape[:2]
    out = frame_bgr.copy()

    if event.state == VisionState.LOCKED and event.bbox is not None:
        img = Image.fromarray(cv2.cvtColor(out, cv2.COLOR_BGR2RGB))
        draw = ImageDraw.Draw(img)
        x1 = int(event.bbox.x1 * width)
        y1 = int(event.bbox.y1 * height)
        x2 = int(event.bbox.x2 * width)
        y2 = int(event.bbox.y2 * height)

        color = (0, 230, 118)  # Bright green highlight for locked target POI
        draw.rectangle([x1, y1, x2, y2], outline=color, width=5)

        tag = f"目标: {event.target_name} ({event.match_score:.2f})"
        if event.is_extrapolated:
            tag += " [跟踪]"
        tb = draw.textbbox((x1, max(0, y1 - 34)), tag, font=font)
        pad = 6
        draw.rectangle([tb[0] - pad, tb[1] - pad, tb[2] + pad, tb[3] + pad], fill=color)
        draw.text((tb[0], tb[1]), tag, fill=(10, 10, 10), font=font)
        out = cv2.cvtColor(np.array(img), cv2.COLOR_RGB2BGR)

    # Fast OpenCV ASCII HUD (avoids PIL conversion on every non-locked frame)
    hud_lines = [
        f"State: {event.state.value.upper()} | {fps_text} | t={event.timestamp_ms / 1000.0:.1f}s",
        f"Frame: {event.frame_index} | OCR: {'YES' if event.ocr_ran else 'skip'}",
    ]
    y_cursor = 30
    for line in hud_lines:
        cv2.rectangle(out, (10, y_cursor - 22), (min(width - 10, 560), y_cursor + 8), (0, 0, 0), -1)
        cv2.putText(
            out,
            line,
            (16, y_cursor),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.7,
            (245, 245, 245),
            2,
            cv2.LINE_AA,
        )
        y_cursor += 34

    return out


def _transcode_h264(raw_path: Path, final_path: Path) -> bool:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return False
    cmd = [
        ffmpeg,
        "-y",
        "-i",
        str(raw_path),
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        str(final_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    return proc.returncode == 0


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return float(ordered[idx])


def _capture_metadata(capture: Any, rotate: str) -> tuple[float, int]:
    raw_fps = None
    try:
        # CAP_PROP_FPS == 5 in OpenCV
        raw_fps = capture.get(5)
    except Exception:
        raw_fps = None
    fps = sanitize_fps(raw_fps, default_fps=30.0)

    if rotate == "auto":
        try:
            # CAP_PROP_ORIENTATION_META == 48 in OpenCV
            meta_rot = int(capture.get(48)) % 360
        except Exception:
            meta_rot = 0
        rotate_deg = meta_rot if meta_rot in (0, 90, 180, 270) else 0
    else:
        rotate_deg = int(rotate)
    return fps, rotate_deg


def run_stream(
    *,
    capture: Any,
    source_label: str,
    live: bool,
    target: TargetPoi,
    detector: TextDetector,
    config: VisionConfig,
    rotate: str = "auto",
    start_frame: int = 0,
    max_frames: int = 0,
    max_read_failures: int = 1,
    output_path: Optional[Path] = None,
    output_scale: float = 1.0,
    output_stride: int = 1,
    font_path: Optional[str] = None,
    clock: Callable[[], float] = time.monotonic,
    writer_factory: Optional[Callable[[Path, float, tuple[int, int]], Any]] = None,
    overlay_fn: Optional[Callable[[Any, VisionFrameEvent, Any, str], Any]] = None,
    resize_fn: Optional[Callable[[Any, tuple[int, int]], Any]] = None,
    rotate_fn: Optional[Callable[[Any, int], Any]] = None,
    on_event: Optional[Callable[[VisionFrameEvent], None]] = None,
    reconnect: Optional[Callable[[], Any]] = None,
) -> dict[str, Any]:
    """Run targeted POI recognition over any VideoCapture-compatible stream safely."""
    if not capture.isOpened():
        capture.release()
        raise RuntimeError(f"Failed to open video source: {source_label}")

    fps, rotate_deg = _capture_metadata(capture, rotate)

    if start_frame > 0 and not live:
        try:
            # CAP_PROP_POS_FRAMES == 1 in OpenCV
            capture.set(1, start_frame)
        except Exception:
            pass

    out_stride = max(1, output_stride)
    out_scale = max(0.1, min(4.0, output_scale))
    failure_limit = max(1, max_read_failures)

    pipeline = TargetPoiVisionPipeline(detector=detector, config=config)
    pipeline.set_target(target)

    writer: Any = None
    raw_out_path: Optional[Path] = None
    out_size: Optional[tuple[int, int]] = None
    font: Any = None
    written_frames = 0

    frame_times_ms: list[float] = []
    ocr_frame_times_ms: list[float] = []
    locked_frames = 0
    ocr_runs = 0
    corrupted_frames = 0
    consecutive_read_failures = 0
    resolution_changes = 0
    last_frame_hw: Optional[tuple[int, int]] = None
    best_match_text = ""
    best_match_score = 0.0
    locked_segments: list[dict[str, Any]] = []
    active_seg: Optional[dict[str, Any]] = None
    frame_idx = 0
    reconnections = 0
    read_failed = False
    start_mono = clock()

    def _default_rotate(img: Any, deg: int) -> Any:
        if deg == 0:
            return img
        import cv2  # type: ignore

        code = {
            90: cv2.ROTATE_90_CLOCKWISE,
            180: cv2.ROTATE_180,
            270: cv2.ROTATE_90_COUNTERCLOCKWISE,
        }.get(deg)
        return cv2.rotate(img, code) if code is not None else img

    def _default_resize(img: Any, size_wh: tuple[int, int]) -> Any:
        import cv2  # type: ignore

        return cv2.resize(img, size_wh, interpolation=cv2.INTER_AREA)

    def _default_writer_factory(path: Path, out_fps: float, size_wh: tuple[int, int]) -> Any:
        import cv2  # type: ignore

        return cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), out_fps, size_wh)

    rotator = rotate_fn or _default_rotate
    resizer = resize_fn or _default_resize
    make_writer = writer_factory or _default_writer_factory
    drawer = overlay_fn or _render_overlay

    try:
        while True:
            ok, frame = capture.read()
            if not ok or not _is_valid_frame(frame):
                if ok and not _is_valid_frame(frame):
                    corrupted_frames += 1
                consecutive_read_failures += 1
                if consecutive_read_failures >= failure_limit:
                    if not live:
                        break
                    if on_event is not None:
                        on_event(VisionFrameEvent(
                            frame_index=frame_idx,
                            timestamp_ms=max(0, int((clock() - start_mono) * 1000.0)),
                            state=VisionState.LOST,
                            target_poi_id=target.poi_id,
                            target_name=target.name,
                            frame_available=False,
                        ))
                    if reconnect is None:
                        read_failed = True
                        break
                    if active_seg is not None:
                        locked_segments.append(active_seg)
                        active_seg = None
                    capture.release()
                    capture = None
                    capture = reconnect()
                    if capture is None or not capture.isOpened():
                        read_failed = True
                        break
                    reconnections += 1
                    fps, rotate_deg = _capture_metadata(capture, rotate)
                    pipeline.set_target(target)
                    consecutive_read_failures = 0
                continue
            consecutive_read_failures = 0

            if rotate_deg != 0:
                frame = rotator(frame, rotate_deg)

            fh, fw = int(frame.shape[0]), int(frame.shape[1])
            if last_frame_hw is not None and (fh, fw) != last_frame_hw:
                resolution_changes += 1
            last_frame_hw = (fh, fw)

            if output_path is not None and writer is None:
                output_path.parent.mkdir(parents=True, exist_ok=True)
                raw_out_path = output_path.with_suffix(".raw.mp4")
                out_w = max(2, int(round(fw * out_scale)) // 2 * 2)
                out_h = max(2, int(round(fh * out_scale)) // 2 * 2)
                out_size = (out_w, out_h)
                # Keep the initial format for the lifetime of this output file.
                candidate_writer = make_writer(raw_out_path, fps / out_stride, out_size)
                if hasattr(candidate_writer, "isOpened") and not candidate_writer.isOpened():
                    raise RuntimeError(f"Failed to open video writer: {raw_out_path}")
                writer = candidate_writer
                if overlay_fn is None:
                    font = _load_cjk_font(font_path, size=max(18, int(min(out_w, out_h) * 0.03)))

            t0 = clock()
            if live:
                ts_ms = max(0, int((t0 - start_mono) * 1000.0))
            else:
                ts_ms = max(0, int((start_frame + frame_idx) * (1000.0 / fps)))

            event = pipeline.process_frame(frame=frame, frame_index=frame_idx, timestamp_ms=ts_ms)
            dt_ms = max(0.0, (clock() - t0) * 1000.0)

            if on_event is not None:
                on_event(event)

            frame_times_ms.append(dt_ms)
            if event.ocr_ran:
                ocr_runs += 1
                ocr_frame_times_ms.append(dt_ms)
            if event.state == VisionState.LOCKED:
                locked_frames += 1
                if event.match_score > best_match_score and event.matched_text:
                    best_match_score = event.match_score
                    best_match_text = event.matched_text
                if active_seg is None:
                    active_seg = {
                        "start_frame": frame_idx,
                        "end_frame": frame_idx,
                        "start_sec": round(ts_ms / 1000.0, 2),
                        "end_sec": round(ts_ms / 1000.0, 2),
                        "best_text": event.matched_text or "",
                        "best_score": event.match_score,
                    }
                else:
                    active_seg["end_frame"] = frame_idx
                    active_seg["end_sec"] = round(ts_ms / 1000.0, 2)
                    if event.match_score >= active_seg["best_score"] and event.matched_text:
                        active_seg["best_score"] = event.match_score
                        active_seg["best_text"] = event.matched_text
            elif active_seg is not None:
                locked_segments.append(active_seg)
                active_seg = None

            if writer is not None and out_size is not None and (frame_idx % out_stride == 0):
                out_w, out_h = out_size
                out_frame = resizer(frame, (out_w, out_h)) if (fw != out_w or fh != out_h) else frame
                recent = frame_times_ms[-120:]
                avg_fps = 1000.0 / max(sum(recent) / len(recent), 1e-3)
                annotated = drawer(out_frame, event, font, f"{avg_fps:.1f} FPS")
                writer.write(annotated)
                written_frames += 1

            frame_idx += 1
            if frame_idx % 3000 == 0:
                print(
                    f"[Progress] frame={frame_idx} t={ts_ms / 1000.0:.1f}s "
                    f"locked_frames={locked_frames} segments={len(locked_segments) + (1 if active_seg else 0)}",
                    file=sys.stderr,
                    flush=True,
                )
            if max_frames > 0 and frame_idx >= max_frames:
                break
    except KeyboardInterrupt:
        pass
    finally:
        if active_seg is not None:
            locked_segments.append(active_seg)
        if capture is not None:
            capture.release()
        if writer is not None:
            writer.release()

    final_output_str = ""
    if raw_out_path is not None and output_path is not None:
        if written_frames == 0 or not raw_out_path.exists():
            raw_out_path.unlink(missing_ok=True)
        elif _transcode_h264(raw_out_path, output_path):
            raw_out_path.unlink(missing_ok=True)
            final_output_str = str(output_path)
        else:
            raw_out_path.replace(output_path)
            final_output_str = str(output_path)

    avg_ms = sum(frame_times_ms) / max(len(frame_times_ms), 1)
    return {
        "source": source_label,
        "is_live": live,
        "effective_fps": round(fps, 2),
        "target_name": target.name,
        "frames_processed": frame_idx,
        "written_frames": written_frames,
        "corrupted_frames": corrupted_frames,
        "resolution_changes": resolution_changes,
        "ocr_runs": ocr_runs,
        "reconnections": reconnections,
        "read_failed": read_failed,
        "locked_frames": locked_frames,
        "locked_segments": locked_segments,
        "best_matched_text": best_match_text,
        "best_match_score": round(best_match_score, 4),
        "avg_fps": round(1000.0 / max(avg_ms, 1e-3), 2) if frame_times_ms else 0.0,
        "avg_frame_ms": round(avg_ms, 2) if frame_times_ms else 0.0,
        "p95_frame_ms": round(_percentile(frame_times_ms, 95.0), 2),
        "avg_ocr_frame_ms": round(sum(ocr_frame_times_ms) / max(len(ocr_frame_times_ms), 1), 2),
        "output": final_output_str,
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Targeted-POI vision recognition runner (video file / USB / RTSP)"
    )
    parser.add_argument(
        "--source",
        default=os.getenv("VISION_SOURCE"),
        help="Video file, RTSP URL, or V4L2 device (defaults to VISION_SOURCE)",
    )
    parser.add_argument("--target-name", required=True, help="Confirmed destination POI name (e.g. 芙蓉餐馆)")
    parser.add_argument("--target-id", default="poi-cli", help="Target POI identifier")
    parser.add_argument("--aliases", default="", help="Comma-separated optional target aliases")
    parser.add_argument("--output", default="", help="Optional annotated MP4 output path")
    parser.add_argument("--summary-json", default="", help="Optional summary JSON output path")
    parser.add_argument("--ocr-every", type=int, default=5, help="Run OCR every N frames (default: 5)")
    parser.add_argument("--confirm-hits", type=int, default=2, help="Consecutive OCR hits required to lock")
    parser.add_argument("--min-match-score", type=float, default=0.60, help="Minimum fuzzy match score")
    parser.add_argument("--resize-max-side", type=int, default=1280, help="Resize long side before OCR (0=disable)")
    parser.add_argument("--output-scale", type=float, default=1.0, help="Scale factor for output video (e.g. 0.67)")
    parser.add_argument("--output-stride", type=int, default=1, help="Write 1 of every N frames to output video")
    parser.add_argument("--start-frame", type=int, default=0, help="Start frame for offline video files")
    parser.add_argument("--max-frames", type=int, default=0, help="Max frames to process (0=all)")
    parser.add_argument(
        "--max-read-failures",
        type=int,
        default=0,
        help="Max consecutive read failures before stopping (0=auto: 1)",
    )
    parser.add_argument(
        "--rotate",
        choices=["auto", "0", "90", "180", "270"],
        default="auto",
        help="Clockwise rotation degrees (auto reads container metadata)",
    )
    parser.add_argument("--font-path", default=None, help="Optional CJK font path")
    parser.add_argument("--events", action="store_true", help="Emit recognition and stream loss events as JSON lines on stdout")
    parser.add_argument("--timeout-ms", type=int, default=5000, help="Network open/read timeout in milliseconds")
    parser.add_argument("--reconnect-attempts", type=int, default=3, help="Total reopen attempts (0 disables)")
    args = parser.parse_args()
    if not args.source or not args.source.strip():
        parser.error("provide --source or set VISION_SOURCE")
    if args.timeout_ms <= 0 or args.reconnect_attempts < 0:
        parser.error("timeout must be positive and reconnect attempts must be nonnegative")
    return args


def main() -> None:
    args = parse_args()
    source = parse_source(args.source.strip())
    live = is_live_source(source)
    source_label = str(source)
    if isinstance(source, str) and source.lower().startswith(_NETWORK_SCHEMES):
        source_label = source.split("://", 1)[0] + " stream"

    aliases = [a.strip() for a in args.aliases.split(",") if a.strip()]
    target = TargetPoi(poi_id=args.target_id, name=args.target_name, aliases=aliases)
    config = VisionConfig(
        ocr_every_n_frames=args.ocr_every,
        confirm_hits=args.confirm_hits,
        min_match_score=args.min_match_score,
        max_extrapolate_frames=max(15, args.ocr_every * 2),
    )
    detector = RapidOcrTextDetector(resize_max_side=args.resize_max_side)
    max_failures = args.max_read_failures if args.max_read_failures > 0 else 1
    attempts_left = args.reconnect_attempts

    def reopen() -> Any:
        nonlocal attempts_left
        while attempts_left:
            attempts_left -= 1
            print(f"Reopening {source_label}", file=sys.stderr, flush=True)
            time.sleep(1)
            candidate = open_capture(source, args.timeout_ms)
            if candidate.isOpened() or attempts_left == 0:
                return candidate
            candidate.release()
        return None

    def emit_event(event: VisionFrameEvent) -> None:
        print(event.model_dump_json(), flush=True)

    try:
        summary = run_stream(
            capture=open_capture(source, args.timeout_ms),
            source_label=source_label,
            live=live,
            target=target,
            detector=detector,
            config=config,
            rotate=args.rotate,
            start_frame=args.start_frame,
            max_frames=args.max_frames,
            max_read_failures=max_failures,
            output_path=Path(args.output) if args.output else None,
            output_scale=args.output_scale,
            output_stride=args.output_stride,
            font_path=args.font_path,
            reconnect=reopen if live and attempts_left else None,
            on_event=emit_event if args.events else None,
        )
    except RuntimeError as exc:
        raise SystemExit(str(exc)) from exc

    if args.summary_json:
        Path(args.summary_json).parent.mkdir(parents=True, exist_ok=True)
        Path(args.summary_json).write_text(
            json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    print(json.dumps(summary, ensure_ascii=False, indent=2), file=sys.stderr if args.events else sys.stdout)
    if live and summary["read_failed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
