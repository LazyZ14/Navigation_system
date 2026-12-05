# Navigation State and Interface Contracts (Design Draft)

**Status:** engineering proposal. Approved UX behavior lives in `UX_REQUIREMENTS.md`; contracts here require a repository/API review before implementation. No new endpoints are asserted to exist.

## A. State separation

Do not combine all behavior into a single `isNavigating` flag.

| Dimension | Candidate states / source of truth | Required constraints |
| --- | --- | --- |
| Navigation lifecycle | `idle -> searching -> preview -> starting -> navigating -> arrived_nearby -> ending -> idle` | Start only with valid route and (real) valid GPS. `arrived_nearby` stays active until explicit confirmed end. |
| Navigation mode | `live`, `demo` | Mode change only in `idle` / pre-navigation; cannot change active route mode. |
| Map viewport | `following`, `overview`, `free_explore` | Free/overview never stop GPS. Recenter alone returns to following. |
| Map perspective | `2d`, `3d` | Default 3d on new navigation; keep selected mode through recenter. |
| Camera | `off`, `prewarming`, `connecting`, `streaming`, `unavailable` | Live only. Camera failure must not end navigation. A single capture owner per source. |
| OCR control | `auto`, `on`, `off` | Default auto each navigation; manual mode overrides geofence. |
| Vision observation | `searching`, `locked`, `lost`, `unavailable` | Only current target/version `locked` may render bbox. |
| GPS health | `normal`, `low_accuracy`, `unavailable` | Freeze/fence invalid derived instructions. |
| Backend connectivity | `connected`, `reconnecting`, `offline`, `resyncing` | Transport reconnected != state synchronized. |
| Map engine | `loading`, `ready`, `retrying`, `failed` | Retry safely and independently. |
| UI layout | `single_map`, `live_split`, `live_video_fullscreen` | Demo never enters split. Saved ratio is a preference only. |
| Drawer | `collapsed`, `expanded` | Overlay; opening must not move map camera. |

`Navigation lifecycle` above is **conceptual**; the real backend/frontend may use distinct names. Keep event ordering transactional.

## B. Core flows and failure semantics

### Live: search → route preview → start

1. Check GPS latest fix for recency, accuracy and origin identity; waiting/low/unavailable must be explained.
2. User picks POI. Request one or more Amap route alternatives and show selected recommended route. Remain in single map.
3. When entering valid live preview, **prewarm video acquisition** without showing it or running OCR. Prewarming failures must not silently start invalid navigation.
4. Only enable `开始导航` when a fresh reliable GPS origin and a confirmed route are available. Revalidate after long delays in preview.
5. Start the authoritative navigation session first; after success render live split with saved ratio, auto-collapse drawer, attach camera stream, HUD and OCR target. If camera is unavailable, show right-pane failure while navigating.

### Change destination while live

`active_target=A` remains authoritative; search/preview candidate `B` as a separate draft. Cancel/reject leaves A unchanged. On confirmation and successful route allocation, atomically replace `route_id` and `target_id`, invalidate old pending calculations and old Vision locks, then start detection of B. Do not issue `End` as an intermediate operation.

### GPS quality and backend failure

- On unreliable GPS, keep last trusted position. Low accuracy may allow vetted fixes only if confidence gates pass; unavailable means no positional derived updates. Do not claim estimated values to be current.
- On WebSocket disconnect do not fabricate an alive GPS state; mark both transport failure and data freshness distinctly. Auto/backoff and manual retry share a one-flight connection manager.
- Reconnect must **fetch authoritative snapshot** and compare session identity and revision before resuming subscription events. A socket open alone is insufficient.

### Map and camera fault

Map rendering can retry independently of navigation/session and camera; video failure can retry independently of map and navigation. Both clear overlays that can no longer be accurately grounded. Avoid mounting multiple Amap instances and multiple capture workers on retries.

### Demo

Only one map with independent simulated location stream. Pause freezes progression; restart returns to synthetic origin and resets maneuver/arrival indicators. Demo never calls camera prewarm, Vision, or live GPS route binding.

### Arrival / end

Arrival is a navigation-engine event and is **not** the same as OCR lock. Show arrived-nearby prompt and continue session. Explicit end confirmation releases navigation activity, camera reference and OCR, clears bbox and switches to search/single map. The dismiss/cancel action must not end session.

### Browser reload

Startup skeleton → query **authoritative persisted session** → validate effective mode/revision → restore layout (live split or Demo single map) → reattach streams and current state. If no valid session, show regular search. Backend temporarily unavailable → recovery state with retry instead of falsely claiming idle. The current project does **not** yet expose the authoritative navigation session required for this.

## C. Proposed API/event contracts (not implemented)

The existing service has `POST /api/gps/fixes`, `GET /api/gps/latest`, `/ws/gps/live` and `/api/health`. The existing `AmapLiveController` tracks route progress **in the browser**, and `backend/app/vision/stream_runner.py` writes frame events to JSONL/stdout. The following are **possible future endpoints**, not actual project interfaces:

```text
POST   /api/navigation/sessions            # create live/demo navigation
GET    /api/navigation/sessions/active     # authoritative refresh recovery
POST   /api/navigation/sessions/{id}/route # transactional route replacement
POST   /api/navigation/sessions/{id}/end   # confirmed end
GET    /api/navigation/sessions/{id}       # snapshot after reconnect
WS     /ws/navigation/sessions/{id}        # session/progress/route events
GET    /api/vision/status                  # camera/worker/OCR health (proposal)
WS     /ws/vision/events                   # bounded Vision metadata (proposal)
...    /video/...                          # transport intentionally TBD
```

A sample **typed** shape to review:

```ts
type Wgs84Position = { lat: number; lon: number };
type Gcj02Position = { lat: number; lon: number };
type NavigationSnapshot = {
  session_id: string;
  revision: number;
  mode: 'live' | 'demo';
  state: 'navigating' | 'arrived_nearby' | 'paused_demo' | 'ending';
  destination: { id: string; name: string; position_gcj02: Gcj02Position };
  route_id: string;
  position_wgs84?: Wgs84Position;
  gps_quality?: 'normal' | 'low_accuracy' | 'unavailable';
  progress: { remaining_distance_m: number | null; eta_seconds: number | null };
  maneuver?: { instruction: string; distance_m: number | null; road_name?: string };
  updated_at: string;
};
type VisionLock = {
  session_id: string;
  target_revision: number;
  frame_id: number;
  state: 'searching' | 'locked' | 'lost';
  bbox?: { x: number; y: number; width: number; height: number } | null;
  frame_width: number;
  frame_height: number;
  frame_available: boolean;
  captured_at: string;
};
```

Decide whether route/progress ownership truly belongs on the server, or whether there is an equally robust session persistence architecture. Do not claim refresh recovery until a tested authoritative store exists. A single-worker in-memory registry will not recover an actual backend process restart; distinguish browser reload vs server restart.

## D. Vision/video alignment

Current `stream_runner` JSONL is **not** a browser video stream. A transport must be explicitly chosen and measured. Pair each bbox with frame dimensions, orientation, and a stable frame/timestamp reference. The browser video element using `contain` renders frames at:

```text
scale = min(containerWidth/frameWidth, containerHeight/frameHeight)
displayWidth  = frameWidth * scale
displayHeight = frameHeight * scale
xOffset = (containerWidth - displayWidth)/2
yOffset = (containerHeight - displayHeight)/2
screenBox.x = xOffset + bbox.x * scale
screenBox.y = yOffset + bbox.y * scale
screenBox.width  = bbox.width * scale
screenBox.height = bbox.height * scale
```

These equations assume pixels share orientation and frame identity. If the stream is rotated or mirrored, transform the bbox consistently **before** applying them. Never display stale bbox after disconnect, target change, OFF, or `lost`. Distinguish OCR-generated bounding boxes from detection on the actual displayed video frame to avoid latency-induced misalignment.

## E. Cross-feature priority rules

1. Safety of navigation data > smooth visual animation: never show obsolete distances as live.
2. Session mode and target revision > late asynchronous results.
3. Explicit user map exploration > automatic pan/zoom/rotation; recenter restores automatic behavior.
4. Drawer overlay never changes underlying map camera anchor (UI-56 overrides earlier proposed adaptive avoidance).
5. Camera/OCR outages do not turn off valid nav HUD; GPS/backend outage suspends unreliable position-based HUD updates.
6. Voice default OFF only on first use; a prior explicit choice overrides it on later loads.
7. Media fullscreen is presentation state, not a new camera capture or navigation session.

## F. Open engineering questions

- Can Amap JS v2 meet required map pitch, follow anchor, multi-route selection, and overlays in the existing rendering approach?
- Is the current GPS online/weak signal logic sufficient to support the requested three-level quality classification?
- Where should authoritative navigation session storage live? What is the server-restart persistence policy?
- How will video be encoded/transported (WebRTC, MJPEG, another measured approach), synchronized with bounding-box metadata, and secured on LAN?
- Is `stream_runner` process ownership safely separated from HTTP request lifecycle and shared across browser refreshes?
- How do we ensure synthetic Demo stream and live GPS never control the same session?
- How are route and Vision revisions correlated to prevent stale overlays?
