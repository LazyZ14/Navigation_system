# ADR-001: Navigation State Ownership and Session Recovery Architecture

- **Status:** Proposed (Phase 0 Architecture Gate — not yet implemented)
- **Date:** 2026-12-05
- **Related UX Decisions:** UI-20, UI-29, UI-30, UI-31, UI-43, UI-44, UI-47, UI-49, UI-50, UI-51, UI-52, UI-53
- **Audited Codebase Baseline (`main` @ `d422fac`):**
  - `frontend/src/amap-main.ts`
  - `frontend/src/amap-live-controller.ts`
  - `backend/app/main.py`
  - `backend/app/api/gps.py`
  - `backend/app/gps/models.py`
  - `backend/app/gps/service.py`

---

## 1. Context

In the current repository baseline:

- **Backend** is a single-worker FastAPI service exposing `GET /api/health`, device-agnostic GPS bus endpoints (`POST /api/gps/fixes`, `GET /api/gps/latest`, `WS /ws/gps/live`), and optional voice transcription (`backend/app/api/voice.py`). `GpsIngressService` holds only the latest accepted WGS-84 fix in process memory (`live_timeout = 10s`) and has zero awareness of routes, destinations, or navigation sessions.
- **Frontend** holds all navigation state in browser memory: `AmapLiveController` tracks `activeRoute`, `match`, `offRouteCount`, `recalculating`, and `arrived`; `amap-main.ts` holds `originLngLat`, `destLngLat`, `currentRoutePath`, `isLiveRouteActive`, and Demo cruise state inside closure variables.

Approved UX requirements **UI-51** (backend reconnect resync), **UI-52** (authoritative recovery on browser refresh for both live and Demo sessions), and **UI-53** (startup map skeleton until active session discovery completes) cannot be satisfied by browser-only memory, because a page reload destroys `AmapLiveController` and all closure state.

---

## 2. State Ownership Boundaries

| Category | Concrete State | Authoritative Owner | Survives Page Reload? | Notes |
| --- | --- | --- | --- | --- |
| **Ephemeral Frontend UI State** | Search input text/mode (UI-06), POI search results list, staged destination draft before confirmation (UI-20), route preview alternatives before Start (UI-21/22), drawer expanded/collapsed, End confirmation modal open, map viewport mode (`following`/`overview`/`free_explore`), current 2D/3D toggle (UI-35), video fullscreen toggle (UI-39), transient error banners | Frontend memory | No | Re-derived cleanly on reload (e.g., active live session reloads into saved split + collapsed drawer). |
| **Local User Preferences** | Saved split ratio (UI-37), voice guidance ON/OFF (UI-41/42), browser-configured Amap Key/Security code | Browser `localStorage` | Yes (per browser) | Preference only; never treated as an authoritative active navigation session. |
| **Live Navigation Runtime (High-Frequency)** | Raw GPS stream subscription, 3-tier GPS quality evaluation (UI-50), road-snapped pose (`AmapRouteMatcher`), heading smoothing, turn-by-turn distance countdown, off-route strike counter & cooldown (UI-47), Demo synthetic tick progression (UI-45) | Frontend runtime (fed by `/ws/gps/live` or Demo stepper) | Re-hydrated from session + latest GPS | High-frequency (1–10 Hz) matching stays in the browser alongside Amap JS API v2 route geometry. |
| **Authoritative Navigation Session** | `session_id`, `revision`, `target_revision`, `mode` (`live` \| `demo`), `lifecycle_state` (`navigating` \| `arrived_nearby` \| `paused_demo` \| `ended`), `destination` (WGS-84 + `poi_id` + `name`), `route_id` + route polyline/steps summary, `ocr_control` (`auto` \| `on` \| `off`), `started_at`, `updated_at`, `ended_at`, `demo_progress` (for Demo) | **New backend Navigation Session module** (`backend/app/navigation/`, strictly separate from `backend/app/gps/`) | Yes (for browser reload; see Open Questions for server restart) | Single source of truth for UI-52 recovery, UI-51 resync, and Phase 3 Vision target binding. |
| **Device-Agnostic GPS Bus** | Latest WGS-84 fix, device auth tokens, stream sequence deduplication, live WebSocket broadcast | Existing `backend/app/gps/` | Process-local | **Must remain 100% hardware- and map-vendor-agnostic** (`AGENTS.md`). No navigation session logic enters `/api/gps/*`. |

---

## 3. Candidate Architectures Compared

### Option A: Frontend Computes Navigation Progress + Backend Authoritative Lightweight Session Store (Recommended)

- **How it works:**
  - Frontend continues to use Amap JS API v2 (`AMap.PlaceSearch`, `AMap.Driving`) for search, route preview, multi-route selection, and real-time road-snapping via `AmapRouteMatcher` / `AmapLiveController`.
  - Backend adds an isolated `backend/app/navigation/` service (not mixed into `backend/app/gps/`) that stores and validates the authoritative active session record (create, atomic target/route replace, heartbeat/progress snapshot update, Demo pause/resume/restart state, confirmed end).
  - On reload or reconnect, the browser queries `GET /api/navigation/sessions/active`, restores the authoritative mode/destination/route/state, and immediately re-attaches `/ws/gps/live` (and Vision in Phase 3).
- **Pros:**
  - Preserves 100% of existing tested `AmapRouteMatcher` and `AmapLiveController` logic.
  - Zero Amap Web Service REST keys or road-graph logic in Python backend (`AGENTS.md` compliant).
  - Low implementation cost and low operational risk for a single-vehicle local Ubuntu system.
  - Gives Phase 3 Vision service a clean backend-authoritative `session_id`, `target_revision`, and `TargetPoi` without trusting ad-hoc browser messages alone.
- **Cons:**
  - Progress numbers (`remaining_distance_m`, `eta_seconds`) in backend snapshots are only as fresh as the frontend's periodic snapshot push (acceptable because live GPS re-attaches and recomputes immediately upon reload).
  - Requires explicit optimistic concurrency (`revision`) to prevent stale tabs from overwriting newer state.

### Option B: Migrate Route Planning and Core Navigation Progress Engine to Backend

- **How it works:**
  - Backend calls Amap Web Service REST APIs for routing, converts/indexes routes in Python, consumes `GpsIngressService` internally, runs Python route matching + off-route recalculation, and pushes `NavigationSnapshot` frames over `/ws/navigation/sessions/{id}`.
- **Pros:**
  - Single server-side computation loop; multi-tab clients are purely thin viewers.
  - Progress continues updating even while zero browser tabs are open.
- **Cons:**
  - High implementation cost: requires porting `amap-route-matcher.ts` and `AmapLiveController` to Python, introducing a second Amap credential type (Web Service REST Key), and maintaining dual route schemas between Amap JS SDK preview and backend REST routing.
  - Risks violating `ARCHITECTURE.md` ("后端无高德私有坐标逻辑，也不维护道路图").
  - Delays Phase 1/2/3 delivery without solving any user requirement that Option A cannot satisfy.

---

## 4. Decision

**Adopt Option A** (Frontend retains Amap routing and high-frequency route matching; Backend introduces a decoupled, lightweight authoritative Navigation Session service in Phase 4).

Key architectural guardrails:
1. The session service lives under a dedicated backend package (`backend/app/navigation/`) and router (`/api/navigation/sessions/*`). It **must not** modify `/api/gps/*` or `/ws/gps/live` contracts.
2. All coordinates persisted in the session service use **WGS-84** (`{ lat, lon }`) per ADR-002.
3. This ADR is a **design contract only** — no backend navigation endpoints exist yet on `main`.

---

## 5. Session Recovery & Failure Semantics (UI-51, UI-52, UI-53)

1. **Browser refresh discovery (UI-52, UI-53):**
   - On page load, render the **map skeleton + recovery status** immediately (UI-53) and call `GET /api/navigation/sessions/active`.
   - If `200 OK` with an active session (`navigating`, `arrived_nearby`, or `paused_demo`) that passes freshness validation: transition once into the matching layout (`live_split` with collapsed drawer for `live`, or `single_map` with playback bar for `demo`), reconstruct the route polyline in Amap, and reattach GPS/Vision asynchronously (camera delay never blocks layout restore).
   - If `204 No Content` / `active: false`: transition once to `idle` single-map search mode.
2. **Backend unavailable on load or reconnect (UI-51):**
   - If `GET /api/navigation/sessions/active` fails (network error / 5xx / timeout), **do not** falsely assume `idle`. Keep the recovery/current layout, label data stale, run single-flight exponential backoff retry, and expose a manual Retry button.
   - Transport reconnect (`WS open`) is insufficient on its own; the client must fetch the authoritative session snapshot and verify `session_id` and `revision` before resuming event processing.
3. **Preventing stale data from restoring as active navigation:**
   - Every active session carries `updated_at` and a server-side staleness TTL (exact duration TBD in Open Questions). If a live session has exceeded its staleness window (e.g., vehicle powered off hours ago without clicking End), the backend transitions it to `expired` and returns no active session on reload.
   - Restored live sessions immediately mark positional HUD as **stale/re-syncing** until a fresh, acceptable GPS fix arrives from `/ws/gps/live` (UI-29).
4. **Preventing duplicate sessions:**
   - Backend enforces **at most one active session** at a time (single-vehicle invariant).
   - `POST /api/navigation/sessions` accepts a client-generated `client_request_id` (idempotency key). Retrying the same request returns the existing session; attempting to create a different session while one is active returns `409 Conflict` with the current active session summary.
5. **Preventing resurrection after confirmed End (UI-31):**
   - `POST /api/navigation/sessions/{id}/end` transitions `lifecycle_state -> ended`, records `ended_at`, increments `revision`, and triggers backend Vision/camera release (Phase 3).
   - Any subsequent snapshot push or reload query sees `ended` (terminal state; cannot transition back to `navigating`) and rejects late mutations with `409 Conflict`.
6. **Multiple browser tabs open simultaneously:**
   - All mutating endpoints (`PUT .../route`, `PATCH .../state`, `POST .../end`) require `expected_revision`. A stale tab receives `409 Conflict` and must re-fetch the authoritative snapshot rather than silently overwriting the active tab.
   - A secondary tab opening the app discovers the same active session via `GET /api/navigation/sessions/active`. (Whether a secondary tab is read-only mirror or allowed to take over active control is tracked in Open Questions.)

---

## 6. Trade-offs, Risks, and Downstream Impact

- **Trade-off:** Live progress updates pause if all browser tabs are closed (until a tab reopens and re-attaches GPS). Acceptable for an interactive in-vehicle Web UI.
- **Risk — Route serialization size:** Storing full Amap route polylines in session snapshots could grow large on long cross-city trips. Mitigation: cap/downsample stored preview geometry or store waypoints + compressed polyline while keeping Amap replan as fallback.
- **Risk — Clock skew:** Server `updated_at` must always be stamped using backend UTC monotonic/wall clock, never browser `Date.now()`.
- **Impact on Phase 1A/1B:** Phase 1A/1B can be implemented cleanly against a `NavigationSessionRepository` interface with an in-memory/no-op adapter first, avoiding rework when Phase 4 introduces the real backend endpoints.

---

## 7. Open Questions

1. **Backend process restart survival:** Must an active session survive a **backend process restart** (requiring local SQLite/JSON persistence excluded from Git per `DATA_POLICY.md`), or is survival across **browser refresh only** (single-worker in-memory store, matching `GpsIngressService`) sufficient for v1?
2. **Stale session TTL:** What exact inactivity timeout (e.g., 15 min vs 60 min without GPS or browser heartbeat) should auto-expire an un-ended live session?
3. **Multi-tab control policy:** When two browser tabs view the same active session, should the second tab be read-only (mirror mode) or use an explicit "Take Control" lease?
4. **Demo recovery granularity:** On browser reload during Demo (UI-52), is restoring route + `paused_demo` at the last synced `progress_index` sufficient, or must Demo resume playing automatically?
