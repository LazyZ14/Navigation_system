# Navigation State and Interface Contracts (Phase 0 Baseline)

**Status:** Phase 0 architecture contract draft aligned with [ADR-001](adr/ADR-001-navigation-session.md)–[ADR-004](adr/ADR-004-frontend-state-boundaries.md). Approved UX behavior lives in [`UX_REQUIREMENTS.md`](UX_REQUIREMENTS.md). Historical Phase 0 proposals below are superseded for Phase 3/4 by the current implementation and [Phase 4 design](../superpowers/specs/2026-12-09-navigation-session-design.md).

## A. State Separation

Do not combine all behavior into a single `isNavigating` flag. Maintain orthogonal state slices (detailed in [ADR-004](adr/ADR-004-frontend-state-boundaries.md)):

| Dimension | Candidate states / source of truth | Required constraints |
| --- | --- | --- |
| Navigation lifecycle | `idle -> searching -> preview -> starting -> navigating -> arrived_nearby -> ending -> idle` | Start only with valid selected route and (for `live`) acceptable fresh GPS (UI-49). `arrived_nearby` stays active until explicit confirmed end (UI-30/31). |
| Navigation mode | `live`, `demo` | Mode change permitted only before active navigation; locked during live/Demo navigation (UI-44). |
| Staged destination change | `inactive` \| `{ active, draftDestination, draftRoutes, selectedIndex, requestToken }` | Active navigation, video, and Vision target remain untouched until explicit commit (UI-20). |
| Map viewport | `following`, `overview`, `free_explore` | Free explore / overview never stop GPS or navigation. Explicit Recenter alone returns to `following` (UI-23, UI-36). |
| Map perspective | `2d`, `3d` | Default `3d` on new navigation; preserve user's chosen mode across Recenter (UI-35). |
| Camera | `off`, `prewarming`, `connecting`, `streaming`, `unavailable` | Live only. Demo always `off`. Camera failure must not end navigation. Single capture owner per source (ADR-003). |
| OCR control | `auto`, `on`, `off` | Default `auto` each new navigation; manual `on`/`off` overrides geofence; `off` clears bbox immediately (UI-25/26). |
| Vision observation | `idle`, `searching`, `locked`, `lost`, `unavailable` | Only current `(session_id, target_revision)` with `state === "locked"` and `frame_available === true` may render green bbox (UI-27). |
| GPS health | `normal`, `low_accuracy`, `unavailable` | Low accuracy guards unreliable updates; unavailable freezes last credible pose and labels HUD stale (UI-29, UI-50). |
| Backend connectivity | `connected`, `reconnecting`, `offline`, `resyncing` | Transport reconnect (`WS open`) != state synchronized (UI-51). |
| Map engine | `loading`, `ready`, `retrying`, `failed` | Retries safely and independently without duplicating Amap instances (UI-54). |
| UI layout | `single_map`, `live_split`, `live_video_fullscreen` | Demo never enters split (UI-43). Saved split ratio is a local preference only (UI-37). |
| Drawer | `collapsed`, `expanded` | Fixed-width overlay; opening must not resize, pan, or re-anchor map camera (UI-56–59). |

## B. Core Flows and Failure Semantics

### Live: search → route preview → start
1. Check GPS latest fix for recency and 3-tier quality (`normal` / `low_accuracy` / `unavailable`); explain disabled Start states (UI-49, UI-50).
2. User picks POI. Auto-plan one or more Amap route alternatives, select recommended route, and preview on **single map** (UI-21, UI-22).
3. Entering valid live preview triggers **camera prewarm** in background without showing video or running OCR (UI-24, ADR-003). Prewarm failure must not block navigation.
4. Enable `开始导航` only with fresh acceptable GPS (`normal`) and a valid selected route.
5. Start the authoritative session first (in-memory in Phase 1/2; backend-backed in Phase 4); then transition to `live_split` with saved ratio, auto-collapse drawer, attach camera stream, HUD, and OCR target. If camera is unavailable, keep split and show right-pane status while navigation continues (UI-15).

### Change destination while live (UI-20)
`activeSession` (`target A`) remains authoritative while `stagedChange` searches and previews candidate `B`. Cancel leaves `A` untouched. On confirmation with a valid planned route for `B`, atomically replace `destination` and `route_id`, increment `target_revision`, clear old Vision bbox, and bind `B` without passing through `End` or `idle`.

### GPS quality and backend failure (UI-29, UI-50, UI-51)
- On `low_accuracy`, warn clearly and guard unreliable progress/maneuver/deviation updates.
- On `unavailable`, freeze last credible pose/heading, suspend derived distance/turn updates, label HUD stale, keep split/video alive, and resume only after validated recovery. Manual OCR `on` stays active; `auto` never triggers on stale GPS.
- On WebSocket disconnect, mark transport fault separately from GPS freshness, run single-flight backoff + manual Retry, and on reconnect fetch the authoritative snapshot and verify `session_id` and `revision` before resuming event handling.

### Map and camera fault (UI-15, UI-54)
Map init/runtime failures retry independently with throttled backoff + manual Retry without creating duplicate `AMap.Map` instances. Camera/OCR failures retry independently in `VisionStreamManager` without stopping navigation or removing the nav HUD.

### Demo (UI-43–UI-46)
Single full-width map only with deterministic synthetic position stepping (`demo-playback-engine.ts`). Supports Start, Pause, Resume, Restart, and End. Pause halts synthetic position progression without blocking map pan/zoom. Demo **never** invokes camera prewarm, video split, Vision, or live GPS binding.

### Arrival / confirmed end (UI-30, UI-31)
Arrival is a navigation-engine event (`navigating -> arrived_nearby`), independent of Vision lock. Display arrival notice while keeping navigation and video running. Explicit End opens a second confirmation dialog; Cancel/Escape is non-destructive; Confirm stops navigation/OCR, clears bbox, closes video, resets `ocrControl -> auto` and next-session `perspective -> 3d`, and returns to single-map expanded search.

### Browser reload (UI-52, UI-53, ADR-001)
Render startup map skeleton + recovery status → query `GET /api/navigation/sessions/active` → if valid non-expired session exists, transition once to `live_split` (live) or `single_map` (Demo) and reattach streams asynchronously; if none, show idle search; if backend unreachable, stay in recovery fault state with retry instead of falsely claiming `idle`. **Implemented on `feature/amap-frontend-phase4` using SQLite.**

## C. Existing vs. Proposed API / Event Contracts

### Already Implemented on `main` (Verified)
- `GET /api/health` — FastAPI liveness check.
- `POST /api/gps/fixes` — Device-agnostic WGS-84 GPS ingress (Bearer token per `device_id`, dedupe + sequence check).
- `GET /api/gps/latest` — Latest WGS-84 GPS status snapshot (`active`, `age_ms`, `fix`).
- `WS /ws/gps/live` — Live WGS-84 GPS broadcast stream.
- `backend/app/api/voice.py` — Optional Tencent ASR transcription router.
- `backend/app/vision/stream_runner.py` — Standalone CLI targeted-POI Vision runner (V4L2/RTSP/file, JSONL stdout; **not** a browser HTTP/WS service).

### Phase 3 & Phase 4 Endpoint Contracts
All new backend endpoints live in dedicated routers (`backend/app/navigation/`, `backend/app/vision/`) and **never** alter `/api/gps/*` or `/ws/gps/live`.

```text
# Phase 4 — Authoritative Navigation Session Service (ADR-001, ADR-002; WGS-84 only)
POST   /api/navigation/sessions            # create live/demo session (idempotent via client_request_id)
GET    /api/navigation/sessions/active     # authoritative refresh recovery (UI-52/53)
GET    /api/navigation/sessions/{id}       # snapshot for reconnect resync (UI-51)
PUT    /api/navigation/sessions/{id}/route # atomic destination/route switch with expected_revision (UI-20)
PATCH  /api/navigation/sessions/{id}/state # progress/arrival/demo-playback snapshot sync with expected_revision
POST   /api/navigation/sessions/{id}/end   # confirmed terminal end (UI-31)

# Phase 3 — Single-Owner Ubuntu Camera & Vision Gateway (ADR-003)
POST   /api/vision/prewarm                 # prewarm single V4L2/RTSP capture on real preview (UI-24)
PUT    /api/vision/ocr-control             # set OCR mode: auto | on | off (UI-25/26)
GET    /api/vision/status                  # camera + OCR worker health (UI-40)
GET    /video/live.mjpeg                   # Phase 3 MVP MJPEG stream (behind transport abstraction; WebRTC upgrade path)
WS     /ws/vision/events                   # target-revision-fenced VisionFrameEvent stream
```

### Revised Typed Data Shapes (Aligned with ADR-002 & ADR-003 — Proposed)

> **ADR-002 Revision:** Draft `destination.position_gcj02` is **removed**. Per root `AGENTS.md` and `DATA_POLICY.md`, all backend API payloads strictly use **WGS-84** with explicit `{ lat, lon }` fields. Conversion to/from GCJ-02 occurs exclusively in the frontend Amap boundary adapter (`frontend/src/coord-transform.ts`).

```ts
/** Internal & backend standard coordinate system: WGS-84 */
export type Wgs84Position = {
  lat: number; // WGS-84 latitude [-90, 90]
  lon: number; // WGS-84 longitude [-180, 180]
};

/** Strictly confined to frontend Amap adapter & amap-route-matcher.ts */
export type Gcj02Position = {
  crs: "GCJ-02";
  lat: number;
  lon: number;
};

export type NavigationSessionSnapshot = {
  session_id: string;
  revision: number;
  target_revision: number;
  mode: "live" | "demo";
  state: "navigating" | "arrived_nearby" | "paused_demo" | "ended";
  destination: {
    poi_id: string;
    name: string;
    aliases?: string[];
    /** WGS-84 destination coordinate (converted from Amap GCJ-02 at frontend boundary) */
    position: Wgs84Position;
  };
  route_id: string;
  /** Optional WGS-84 route summary/waypoints for reload restoration */
  origin_wgs84?: Wgs84Position;
  position_wgs84?: Wgs84Position | null;
  gps_quality?: "normal" | "low_accuracy" | "unavailable";
  ocr_control?: "auto" | "on" | "off";
  progress: {
    remaining_distance_m: number | null;
    eta_seconds: number | null;
  };
  maneuver?: {
    instruction: string;
    distance_m: number | null;
    road_name?: string;
  } | null;
  demo_progress?: {
    step_index: number;
    distance_along_m: number;
  } | null;
  started_at: string;   // UTC ISO-8601
  updated_at: string;   // UTC ISO-8601 (stamped by backend clock)
  ended_at?: string | null;
};

/** Aligned with backend/app/vision/models.py (NormalizedBBox in post-rotation [0.0, 1.0] space) */
export type NormalizedBBox = {
  x1: number; // [0.0, 1.0], x1 < x2
  y1: number; // [0.0, 1.0], y1 < y2
  x2: number; // [0.0, 1.0]
  y2: number; // [0.0, 1.0]
};

export type VisionStreamEvent = {
  session_id: string;
  target_revision: number;
  frame_index: number;
  timestamp_ms: number;
  captured_at: string; // UTC ISO-8601
  state: "idle" | "searching" | "locked" | "lost";
  target_poi_id: string | null;
  target_name: string | null;
  bbox: NormalizedBBox | null;
  frame_width: number;
  frame_height: number;
  rotation_applied_deg: 0 | 90 | 180 | 270;
  frame_available: boolean;
};
```

#### Minimal Synthetic JSON Example (`NavigationSessionSnapshot`, WGS-84)

```json
{
  "session_id": "nav-demo-0001",
  "revision": 3,
  "target_revision": 1,
  "mode": "live",
  "state": "navigating",
  "destination": {
    "poi_id": "poi-demo-001",
    "name": "示例目的地",
    "position": { "lat": 22.2816, "lon": 113.5824 }
  },
  "route_id": "route-001",
  "origin_wgs84": { "lat": 22.3734, "lon": 113.5786 },
  "position_wgs84": { "lat": 22.3510, "lon": 113.5801 },
  "gps_quality": "normal",
  "ocr_control": "auto",
  "progress": { "remaining_distance_m": 8420, "eta_seconds": 780 },
  "maneuver": { "instruction": "前方右转进入示例路", "distance_m": 320, "road_name": "示例路" },
  "started_at": "2026-12-05T04:00:00Z",
  "updated_at": "2026-12-05T04:02:15Z",
  "ended_at": null
}
```

## D. Vision / Video Alignment (`object-fit: contain`, UI-16, ADR-003)

`backend/app/vision/stream_runner.py` already rotates frames (`rotate_deg`) before OCR and outputs `NormalizedBBox` (`x1, y1, x2, y2` in `[0.0, 1.0]`). The browser media stream must encode the **same post-rotation frame**. In the browser video pane `(containerWidth, containerHeight)` displaying `(frameWidth, frameHeight)` with `object-fit: contain`:

```text
scale         = min(containerWidth / frameWidth, containerHeight / frameHeight)
displayWidth  = frameWidth * scale
displayHeight = frameHeight * scale
xOffset       = (containerWidth - displayWidth) / 2
yOffset       = (containerHeight - displayHeight) / 2

screenBox.x      = xOffset + bbox.x1 * displayWidth
screenBox.y      = yOffset + bbox.y1 * displayHeight
screenBox.width  = (bbox.x2 - bbox.x1) * displayWidth
screenBox.height = (bbox.y2 - bbox.y1) * displayHeight
```

Fixed video HUD panels (UI-18: top-left maneuver, bottom-left destination/remaining) are anchored to the video pane container, not the letterbox-excluded bbox coordinate system, and do not perform bbox avoidance. Never render bbox when `state !== "locked"`, `frame_available === false`, `ocrControl === "off"`, or `(session_id, target_revision)` mismatches.

## E. Cross-Feature Priority Rules

1. Safety of navigation data > smooth visual animation: never show obsolete distances as live.
2. Session mode, `session_id`, and `target_revision` > late asynchronous results.
3. Explicit user map exploration > automatic pan/zoom/rotation; Recenter restores automatic behavior.
4. Drawer overlay never changes underlying map camera anchor (UI-56 overrides earlier proposed adaptive avoidance).
5. Camera/OCR outages do not turn off valid nav HUD; GPS/backend outage suspends unreliable position-based HUD updates.
6. Voice default OFF only on first use; a prior explicit choice overrides it on later loads (UI-41/42).
7. Video fullscreen is presentation state, not a new camera capture or navigation session (UI-39).

## F. Historical Engineering Questions (Consolidated from ADR-001–ADR-004)

Phase 4 decisions: local SQLite survives browser/backend restarts; full WGS-84 routes are persisted; TTL is 3600 seconds without browser sync; multiple tabs use optimistic revisions; Demo resumes paused at its last synced distance. GET active returns 204 when absent and a typed session snapshot when present. See the current [design](../superpowers/specs/2026-12-09-navigation-session-design.md) for the implemented policy.

1. **Session restart durability (ADR-001):** Survive browser reload only (single-worker memory) vs. survive backend process restart (local SQLite/JSON excluded from Git)?
2. **Stale session TTL & multi-tab policy (ADR-001):** Exact inactivity expiry window and read-only vs. take-control lease for multiple tabs.
3. **Route reload restoration format (ADR-002):** Persist WGS-84 route vertices on backend vs. store origin/destination + summary and re-plan via Amap on reload?
4. **GPS 3-tier & OCR AUTO thresholds (ADR-003, ADR-004):** Exact accuracy/age cutoffs for `normal`/`low_accuracy`/`unavailable`, and distance + hysteresis cutoffs for OCR `auto`.
5. **Ubuntu camera streaming budget & worker model (ADR-003):** Standard resolution/FPS target, thread/process pool vs. sidecar worker for RapidOCR, and LAN auth/origin policy for `/video/*` and `/api/vision/*`.
6. **Amap JS v2 camera anchor capability:** Verify exact Amap JS v2 API mechanics for smooth 3D pitch + heading-up + 65–70% vertical vehicle anchor before Phase 2.
