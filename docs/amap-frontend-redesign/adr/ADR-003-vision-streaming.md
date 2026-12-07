# ADR-003: Ubuntu Camera Capture and Browser Vision Streaming Architecture

- **Status:** Proposed (Phase 0 Architecture Gate — not yet implemented)
- **Date:** 2026-12-05
- **Related UX Decisions:** UI-08, UI-09, UI-11, UI-15, UI-16, UI-17, UI-18, UI-20, UI-24, UI-25, UI-26, UI-27, UI-28, UI-29, UI-30, UI-31, UI-39, UI-40, UI-43, UI-52
- **Audited Codebase Baseline (`main` @ `d422fac`):**
  - `backend/app/vision/stream_runner.py`
  - `backend/app/vision/models.py`
  - `backend/app/vision/pipeline.py`

---

## 1. Context

`backend/app/vision/stream_runner.py` currently operates as a **standalone CLI process** supporting local video files, Ubuntu V4L2 USB cameras (`/dev/video*`), and RTSP streams (`cv2.CAP_FFMPEG`). It already provides:

- Rotation normalization before OCR (`--rotate auto|0|90|180|270` with `CAP_PROP_ORIENTATION_AUTO = 0`).
- Resolution-independent normalized bounding boxes (`NormalizedBBox` in `[0.0, 1.0]`: `x1, y1, x2, y2`).
- Targeted-POI tracking & confirmation (`TargetPoiVisionPipeline`) emitting `VisionFrameEvent` with `state` (`idle` / `searching` / `locked` / `lost`) and `frame_available: bool`.
- Live capture reconnection loop on consecutive read failures.

However, **no browser media stream, HTTP/WebSocket Vision gateway, or multi-consumer camera lifecycle manager exists yet**. Running `stream_runner.py` directly per HTTP request would fail immediately on V4L2 exclusive device locks (`/dev/video0` can only be opened by one process) and would leak OCR workers on browser refresh.

---

## 2. Camera Lifecycle & Single-Owner Architecture

### Single-Owner Capture Manager (`VisionStreamManager`)

Decouple camera ownership completely from HTTP/WebSocket request lifetimes by running **one process-managed `VisionStreamManager` singleton** (in the single-worker FastAPI process or a dedicated local sidecar worker):

```text
[off]
  │  Real route preview entered (UI-24; Demo NEVER triggers)
  ▼
[prewarming] ──(open V4L2/RTSP failed)──► [unavailable] (auto-retry backoff)
  │  First valid frame decoded; latest JPEG frame buffered; OCR OFF
  │  Real navigation Started (UI-08/24)
  ▼
[streaming] ◄──► [unavailable] (capture drop -> emit frame_available=false, retry)
  │  Browser attaches video + WS /ws/vision/events; OCR runs per AUTO/ON/OFF
  │  Confirmed End (UI-31) or Preview cancelled (no active session)
  ▼
[off] (release cv2.VideoCapture, stop OCR worker, clear frame buffer)
```

### Key Lifecycle Guarantees

1. **Single capture source → multiple browser consumers (fan-out):** Only `VisionStreamManager` opens `/dev/video*` or RTSP. Connected browser clients (including refreshes or secondary tabs) read from a bounded latest-frame ring buffer and subscribe to an async event fan-out queue (same pattern as `GpsIngressService.subscribe()`).
2. **Preventing duplicate camera/OCR workers:** All state transitions (`prewarm`, `activate`, `update_target`, `set_ocr_mode`, `release`) are serialized behind a single async lock and keyed by `session_id` + `target_revision`. Browser refresh (UI-52) re-attaches to the already-running stream without reopening the camera.
3. **Preview prewarm (UI-24):** Entering real-time route preview calls `prewarm` to eliminate camera cold-start latency, without displaying video or running OCR. If the user cancels preview without starting navigation, a short idle grace timer (e.g., 10–15 s) releases the camera back to `off`. Demo mode **never** calls `prewarm`.
4. **Video fullscreen (UI-39):** Pure CSS/layout presentation state in the browser; never restarts capture, reconnects stream, or resets OCR state.
5. **Confirmed End cleanup (UI-31):** Releasing the active session stops OCR, clears cached frames, emits a terminal status, and calls `capture.release()`.

---

## 3. OCR Mode Control & Stale Event Fencing (UI-20, UI-25, UI-26, UI-27, UI-28)

- **OCR control modes (`auto` / `on` / `off`):**
  - Default on every new real navigation session: `auto` (distance-triggered geofence; exact enter/exit hysteresis thresholds TBD).
  - Manual `on`: forces OCR active immediately while destination is valid (even if GPS is degraded/unavailable, per UI-29).
  - Manual `off`: immediately suspends OCR inference, clears bbox on client and server, and prevents GPS distance updates from re-enabling OCR until user switches back or starts a new session.
  - Under `auto` when GPS is `unavailable` (UI-29): never trigger OCR from stale GPS coordinates.
- **Atomic target switch (UI-20) & stale lock rejection (UI-27):**
  - Every confirmed destination carries a monotonically increasing `target_revision` within `session_id`.
  - When destination switches `A -> B`, backend calls `pipeline.set_target(target_B)`, increments `target_revision`, and flushes queued events for the previous revision.
  - Frontend **must drop** any `VisionFrameEvent` if:
    - `event.session_id !== activeSession.sessionId`, OR
    - `event.target_revision !== activeSession.targetRevision`, OR
    - `ocrControl === "off"`, OR
    - `event.state !== "locked"` OR `event.frame_available === false`.
  - First-lock text-only notice (UI-28) is keyed by `(session_id, target_revision)` so transient `lost -> locked` transitions on the same target do not repeat the notice, while a new confirmed target resets it.

---

## 4. Browser Video Transport Comparison

Evaluating protocols for a **local Ubuntu in-vehicle experimental system**, single camera first, browser frontend, low latency, and manageable engineering complexity:

| Criterion | Option 1: MJPEG over HTTP (`multipart/x-mixed-replace`) | Option 2: WebRTC (e.g., `aiortc` or `MediaMTX` + WHEP) | Option 3: WebSocket Binary JPEG Frames |
| --- | --- | --- | --- |
| **Local LAN/localhost latency** | Very low (~40–100 ms) | Very low (~40–120 ms) | Low (~50–120 ms) |
| **Browser native rendering** | Native `<img>` tag, `object-fit: contain` works directly | Native `<video>` tag, `object-fit: contain` works directly | Requires `<canvas>` or `URL.createObjectURL` + manual GC |
| **Implementation & ops complexity** | **Very low** — reuse OpenCV JPEG encode, zero signaling/ICE/STUN | **High** — SDP signaling, ICE candidates, native codec libs or external MediaMTX daemon | Medium — custom framing, backpressure handling in JS |
| **Bandwidth (720p @ 15–20 fps)** | ~8–20 Mbps (acceptable on localhost / wired LAN; heavier on Wi-Fi) | ~1–4 Mbps (H.264/VP8 inter-frame compression) | ~8–20 Mbps |
| **Frame-to-bbox synchronization** | Best-effort low-latency (~1–2 frames lag); no native per-frame DOM timestamp | Better via RTP timestamps / `requestVideoFrameCallback` + DataChannel | Exact (`frame_id` bundled with JPEG in same message) |
| **Future multi-camera / remote scaling** | Limited by bandwidth | Strong | Limited by bandwidth |

### Recommendation

**Adopt Option 1 (MJPEG over HTTP) for Phase 3 MVP**, behind an explicit frontend `VideoViewport` abstraction that supports swapping to **Option 2 (WebRTC / WHEP via MediaMTX)** in a later phase if road testing shows Wi-Fi bandwidth bottlenecks or unacceptable bbox-to-video lag.

**Why MJPEG first:**
1. Matches the current local Ubuntu experimental deployment without adding `aiortc`/WebRTC native build dependencies or a separate media server process.
2. Reuses `stream_runner.py`'s existing OpenCV capture and rotation pipeline directly.
3. Native `<img>` element supports `object-fit: contain` (UI-16) and deterministic layout resizing (UI-13, UI-39) with minimal browser code.
4. Keep `WS /ws/vision/events` separate from the video stream so OCR status, camera faults, and target revision fencing stay independent of media transport.

---

## 5. Frame Orientation, Timestamp & `object-fit: contain` Coordinate Mapping (UI-16)

1. **Single post-rotation coordinate space:** `stream_runner.py` already applies `rotate_deg` to each captured frame before invoking `pipeline.process_frame()`. The MJPEG encoder **must encode that exact post-rotated frame** so video pixels and `NormalizedBBox` share identical orientation and aspect ratio.
2. **Event metadata requirements:** Every Vision event over `WS /ws/vision/events` carries:
   - `session_id: string`, `target_revision: number`
   - `frame_index: number`, `timestamp_ms: number`, `captured_at: string`
   - `frame_width: number`, `frame_height: number`, `rotation_applied_deg: 0 | 90 | 180 | 270`
   - `frame_available: boolean`, `state: "idle" | "searching" | "locked" | "lost"`
   - `bbox: { x1: number, y1: number, x2: number, y2: number } | null` (normalized `[0.0, 1.0]` in post-rotation frame space)
3. **Browser `object-fit: contain` projection (letterbox/pillarbox excluded):**
   Given container dimensions `(Cw, Ch)` and video frame dimensions `(Fw, Fh)`:

   ```text
   scale         = min(Cw / Fw, Ch / Fh)
   displayWidth  = Fw * scale
   displayHeight = Fh * scale
   xOffset       = (Cw - displayWidth) / 2
   yOffset       = (Ch - displayHeight) / 2

   screenBox.x      = xOffset + bbox.x1 * displayWidth
   screenBox.y      = yOffset + bbox.y1 * displayHeight
   screenBox.width  = (bbox.x2 - bbox.x1) * displayWidth
   screenBox.height = (bbox.y2 - bbox.y1) * displayHeight
   ```

   Note: `UI-18` fixed navigation HUD overlays (top-left maneuver, bottom-left destination/remaining) are positioned against the **video-pane container** `(Cw, Ch)`, **not** inside the letterbox-excluded bbox rect, and perform no bbox avoidance.

---

## 6. Fault Isolation & Reconnection (UI-15, UI-40)

- **Camera missing / capture drop:** Backend emits `VisionFrameEvent(state="lost", frame_available=False)` and runs bounded reconnect backoff. Frontend keeps the split layout, displays right-pane camera unavailable status, clears any bbox, and keeps navigation + left map + video HUD running uninterrupted.
- **OCR worker failure while camera is online:** Video stream continues uninterrupted; OCR status indicator shows fault/unavailable; bbox clears; navigation HUD remains active.
- **Automatic recovery:** Once capture or OCR recovers, `VisionStreamManager` resumes pushing frames/events automatically and status indicators return to healthy without requiring user restart.

---

## 7. Major Risks & Open Questions

- **Risk — MJPEG connection teardown in browsers:** Some browsers keep an `<img>` MJPEG connection open if the element is merely hidden (`display: none`). Mitigation: explicitly clear `img.src = ""` on navigation End or mode exit, and enforce server-side client disconnect detection.
- **Risk — Bbox visual lag during fast vehicle turns:** Because MJPEG and `WS /ws/vision/events` are separate channels, rapid panning may show 1–2 frames of bbox lag. Mitigation: measure actual Ubuntu latency in Phase 3; if lag exceeds visual tolerance, evaluate Option 3 (bundled WS frames) or Option 2 (WebRTC).
- **Open Question 1:** What target camera resolution and FPS (e.g., 720p @ 15 fps vs 1080p @ 10 fps) will be standardized on the Ubuntu in-vehicle host?
- **Open Question 2:** What exact distance thresholds and hysteresis should govern OCR `AUTO` activation/deactivation (UI-25)?
- **Open Question 3:** Should `VisionStreamManager` run inside the single-worker FastAPI process (thread/process pool for RapidOCR so asyncio event loop is never blocked) or as a managed local subprocess?
- **Open Question 4:** What LAN authentication/origin policy should protect the future `/api/vision/*` and `/video/*` endpoints when `GPS_LAN_BIND_ADDRESS` is exposed?
