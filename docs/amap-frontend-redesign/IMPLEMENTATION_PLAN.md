# Amap Frontend Redesign — Engineering Plan

**Status:** Phase 0 architecture contracts complete ([ADR-001](adr/ADR-001-navigation-session.md)–[ADR-004](adr/ADR-004-frontend-state-boundaries.md)); ready for docs-only PR review. **No production code or test changes are included in this branch.**

---

## 1. Verified Baseline (Current `main` @ `d422fac`)

- **Frontend (`frontend/amap.html`, `frontend/src/amap-main.ts`, `amap-live-controller.ts`, `amap-route-matcher.ts`, `coord-transform.ts`, `intent-parser.ts`, `amap-config.ts`):**
  - Single `#amap-container` + `#control-panel` with title/badge still containing "高德导航", independent text/voice search buttons, `.quick-tags` shortcut pills, `#btn-plan-route` ("🚗 调用高德规划驾车路线"), and Demo `#btn-start-cruise` (`carMarker.moveAlong`).
  - `amap-main.ts` (983 lines) holds DOM bindings, Amap SDK plugins, markers, route state, `DrivingSearchGuard`, and `LiveGpsStreamClient`.
  - `amap-live-controller.ts` (319 lines) tracks in-browser live GPS ingestion, 2-tier signal (`online` / `weakSignal`), road-snapping, off-route counter (`50m`, `3 strikes`, `10s cooldown`), and `epoch` guard.
  - Existing Vitest suites (`frontend/src/__tests__/`): `amap-live-controller.test.ts`, `amap-route-matcher.test.ts`, `amap-ui-modes.test.ts`, `coord-transform.test.ts`, `intent-parser.test.ts`.
- **Backend (`backend/app/main.py`, `api/gps.py`, `gps/`, `api/voice.py`, `vision/`):**
  - Exposes `GET /api/health`, `POST /api/gps/fixes`, `GET /api/gps/latest`, `WS /ws/gps/live`, and optional voice ASR (`api/voice.py`). Single-worker process-local GPS bus; **no navigation session API or persistence exists yet**.
  - `backend/app/vision/stream_runner.py` is a standalone CLI supporting files, Ubuntu V4L2 USB cameras, and RTSP streams with `NormalizedBBox` and `VisionFrameEvent` (`lost` / `frame_available=false`); **no browser video stream or Vision WebSocket gateway exists yet**.
- **Guardrails (`AGENTS.md`, `ARCHITECTURE.md`, `DEVELOPMENT.md`, `DATA_POLICY.md`):**
  - TDD first; WGS-84 internal/backend standard, GCJ-02 only at frontend Amap boundary; device-agnostic GPS bus; no MapLibre/OSRM revival; no real keys/tokens/GPS traces in Git.
  - Note: automated test suites were **not** executed in this docs-only branch because no production or test files were modified.

---

## 2. Dependency Map and Capability Classification

| Requirement area | Already Implemented on `main` | To Be Developed (Gaps) | Governing ADR |
| --- | --- | --- | --- |
| Amap map / search / planning | Single map, `PlaceSearch`, `Driving`, `DrivingSearchGuard` | Brand/copy cleanup, switchable text/voice input, remove shortcuts, auto route preview, multi-route alternatives, Start gate | ADR-004 |
| Live GPS & rerouting | Device-agnostic GPS bus + `AmapLiveController` (2-tier signal, 10s cooldown) | 3-tier GPS health (`normal`/`low_accuracy`/`unavailable`), stale HUD fences, start precondition gate, visible reroute status/retry | ADR-001, ADR-004 |
| Demo mode | Map click / Zhuhai preset + `carMarker.moveAlong` | Deterministic synthetic stepper (Start/Pause/Resume/Restart/End), bottom playback bar, strict no-camera boundary | ADR-004 |
| Layout & drawer | Static `#control-panel` on single map | Fixed-width collapsible overlay drawer (fixed header/footer + scroll middle, outside-click dismiss), top turn bar, later 40/60 draggable split + video fullscreen | ADR-004 |
| Vehicle map camera | Basic `setZoomAndCenter` / `panTo` | Heading-up smooth rotation, 3D pitch default + 2D toggle, 65–70% low anchor, speed+turn auto-zoom, route overview vs free explore | ADR-004 |
| Camera & Vision | Standalone CLI `stream_runner.py` + `TargetPoiVisionPipeline` | Single-owner `VisionStreamManager`, preview prewarm, MJPEG MVP stream, `WS /ws/vision/events`, `object-fit: contain` bbox mapping, OCR AUTO/ON/OFF | ADR-003 |
| Navigation session recovery | None (browser memory only) | Decoupled `backend/app/navigation/` session snapshot service, startup skeleton, reload/reconnect resync, stale/duplicate guards | ADR-001, ADR-002 |
| Coordinate boundary | `coord-transform.ts` (`wgs84ToGcj02` / `gcj02ToWgs84`) | Strict typed `Wgs84Position` vs `Gcj02Position` separation; eliminate `position_gcj02` from backend contracts | ADR-002 |
| Voice guidance | Browser speech search + optional backend ASR | Separate navigation TTS toggle in control card, default OFF for first-time users, `localStorage` persistence | ADR-004 |

---

## 3. Phased Implementation Plan (Small, Reviewable PRs)

### Phase 0 — Architecture & Contract Gate ✅ (Completed in This Docs Pack)

- Audited `main` (`d422fac`) across frontend, GPS bus, and Vision CLI.
- Delivered [ADR-001](adr/ADR-001-navigation-session.md) (navigation session & recovery), [ADR-002](adr/ADR-002-coordinate-contract.md) (WGS-84/GCJ-02 contract), [ADR-003](adr/ADR-003-vision-streaming.md) (Ubuntu camera & Vision streaming), and [ADR-004](adr/ADR-004-frontend-state-boundaries.md) (frontend state machine & module boundaries).
- **Gate to enter Phase 1A:** Docs PR reviewed and merged (or explicitly approved by owner).

---

### Phase 1A — Frontend State Machine & Responsibility Decoupling (PR #1)

**Goal:** Establish a pure, deterministic, unit-tested state management and adapter foundation **without visibly changing the existing UI**, so all subsequent UX work is safe, modular, and regression-tested.

- **Exact File Scope:**
  - **Add:**
    - `frontend/src/state/navigation-types.ts` (orthogonal `AppState`, `Action`, branded `Wgs84Position` / `Gcj02Position`)
    - `frontend/src/state/navigation-reducer.ts` (pure transitions + selectors; zero DOM/SDK imports)
    - `frontend/src/state/navigation-store.ts` (minimal observable store)
    - `frontend/src/adapters/amap-map-adapter.ts` (thin wrapper isolating Amap SDK calls & single WGS-84/GCJ-02 boundary)
    - `frontend/src/adapters/demo-playback-engine.ts` (deterministic synthetic Demo position stepper supporting Start/Pause/Resume/Restart/Arrival)
    - `frontend/src/__tests__/navigation-reducer.test.ts`
    - `frontend/src/__tests__/demo-playback-engine.test.ts`
  - **Modify (minimal, behavior-preserving):**
    - `frontend/src/amap-live-controller.ts` (add 3-tier `gpsHealth: "normal" | "low_accuracy" | "unavailable"` alongside existing fields; keep existing methods backward-compatible)
    - `frontend/src/amap-main.ts` (delegate state transitions & Amap SDK calls through store + adapter while keeping current DOM structure intact)
    - `frontend/src/__tests__/amap-live-controller.test.ts` (add 3-tier GPS health assertions while keeping all existing tests passing)
  - **Untouched:** `frontend/amap.html`, `frontend/src/amap-style.css`, all `backend/` files, all `ios/` files, `package.json`.
- **Preserved Existing Behaviors:**
  - Live and Demo modes behave identically to current `main` from a user perspective; Key modal, URL `?mode=live`, GPS WebSocket reconnect, and route planning remain intact.
- **New State Model Covered:**
  - All orthogonal slices from ADR-004 (`appMode`, `lifecycle`, `search`, `routePreview`, `stagedChange`, `activeSession`, `demoPlayback`, `mapCamera`, `layout`, `gpsHealth`, `camera`, `ocr`, `voiceGuidance`), plus stub/no-op ports for future `CameraPort` (Phase 3) and `SessionRepositoryPort` (Phase 4).
- **Test Coverage (TDD):**
  - Pure reducer tests covering: mode lock during active navigation (UI-44), Start preconditions (UI-49), stale async request token rejection, atomic UI-20 staged destination switch (cancel & commit), UI-30 arrival without auto-exit, UI-31 two-step End confirmation, UI-41/42 voice default-OFF preference logic, and `AGENTS.md` 4 mandatory navigation scenarios (normal progress, unreachable route, off-road/low-accuracy noise, throttled off-route recalc).
  - Deterministic Demo stepper tests (same route + tick sequence => identical pose/maneuver/arrival sequence).
  - Coordinate boundary tests verifying `Wgs84Position` <-> `Gcj02Position` single conversion.
- **Acceptance Criteria:**
  - `npm --prefix frontend test` and `npm --prefix frontend run build` pass with zero regressions.
  - `backend/` tests remain unaffected.
  - Zero new npm/Python dependencies.
- **Rollback Plan:**
  - Purely additive frontend refactor in one isolated PR; `git revert <phase-1a-commit>` cleanly restores `amap-main.ts` and `amap-live-controller.ts` with zero backend/schema migration risk.
- **Explicitly Excluded from Phase 1A:**
  - Any visual/layout redesign, drawer animation, split view, 3D vehicle camera changes, camera streaming, OCR UI, backend session endpoints, or UI-60.

---

### Phase 1B — Single-Map Main UI Interaction Refactor (PR #2, depends on Phase 1A)

**Goal:** Deliver the approved **single-map** navigation experience (UI-01–07, UI-10–12, UI-14, UI-19–22, UI-30–31, UI-41–46, UI-48–49, UI-56–59) on top of the Phase 1A state machine, with clean placeholder boundaries for Phase 2 (split/3D camera) and Phase 3 (camera/OCR).

- **Scope:**
  1. **Brand & entry cleanup (UI-01–07):** Remove "高德导航" top card label and document title suffix (keep Key config button accessible); keep Live/Demo top-level tabs (locked during active navigation per UI-44); rename primary action to **开始导航**; make text and voice search switchable input modes; remove `.quick-tags` shortcut buttons in both modes.
  2. **Search, automatic route preview & Start gate (UI-21, UI-22, UI-49):** Selecting a POI auto-plans and previews on single map; show recommended route plus expandable alternative routes when Amap returns multiple; disable **开始导航** with explicit reason unless route is valid and (in Live) GPS health is `normal`.
  3. **Fixed-width overlay drawer shell (UI-10, UI-12, UI-14, UI-19, UI-56–59):**
     - Fixed-width overlay drawer (do **not** freeze 320px as final; keep width CSS-variable driven and guard narrow viewports) that never resizes, pans, or re-anchors the underlying map.
     - Fixed top header, fixed bottom primary action area, independently scrollable middle body.
     - Auto-collapse on Start, expand on End; slide off left edge leaving a compact re-open handle; outside blank-map tap/click dismisses without triggering on map drag/pinch or dialog clicks.
     - Pre-navigation card = destination search/preview; active-navigation card = control card (destination, remaining distance/ETA, voice guidance ON/OFF toggle persisted with default OFF per UI-41/42, staged Change destination per UI-20, End navigation).
  4. **Top turn bar, arrival & two-step End (UI-30, UI-31, UI-48):**
     - Independent fixed top-turn instruction bar on both Live and Demo maps reading from `activeSession`.
     - Arrival notice (`arrived_nearby`) retains active session until explicit End confirmation dialog (Cancel / Escape non-destructive).
  5. **Demo single-map & bottom playback bar (UI-43–46):**
     - Wire `demo-playback-engine.ts` to Demo navigation: full-width single map only, minimal bottom playback bar (Pause/Resume/Restart + state), pause never blocks map pan/zoom, zero camera/OCR/prewarm calls.
- **Interface Boundaries Preserved for Phase 2 / 3 / 4 (Preventing Rework):**
  - **To Phase 2 (Split & 3D Camera):** Layout container mounts map inside a shell slot ready to accept a right-pane sibling and draggable divider without changing drawer overlay anchoring (UI-56) or top turn bar mounting.
  - **To Phase 3 (Camera & Vision):** Live preview calls `cameraPort.prewarm()` (no-op stub in Phase 1B) and confirmed destination switch/End calls `cameraPort.updateTarget()` / `cameraPort.release()` (no-op stubs), ensuring Demo never invokes `cameraPort`.
  - **To Phase 4 (Backend Session):** Start, staged route commit, progress sync, and End call `sessionRepo` (in-memory adapter in Phase 1B), avoiding UI rewrites when real HTTP persistence is wired.
- **Explicitly Excluded from Phase 1B:**
  - Split-screen divider/ratio persistence (Phase 2), 3D heading-up auto-zoom/anchor camera (Phase 2), live video/MJPEG/OCR rendering (Phase 3), backend session persistence & browser reload recovery (Phase 4), final visual skin/theme polish (Phase 5), and unapproved UI-60.
- **Acceptance Criteria:**
  - All Phase 1A + Phase 1B Vitest suites and `npm --prefix frontend run build` pass.
  - Manual smoke verification on single-map Live (with synthetic GPS fixes) and Demo flows confirming zero crosstalk, correct drawer dismiss vs drag behavior, and clean End reset.

---

### Phase 2 — Real-Time Map Camera & Responsive Split Shell (PR #3, depends on Phase 1B)

- Draggable split divider (initial 40/60, mouse/touch/keyboard, persistent ratio + explicit reset, UI-13/37/55) with right-pane **camera placeholder state** and video fullscreen toggle preserving saved ratio (UI-39).
- Map camera controller: heading-up smooth rotation (UI-32), speed+turn auto-zoom (UI-33), 65–70% low vertical vehicle anchor (UI-34), default 3D pitch with 2D toggle preserved through Recenter (UI-35), route overview vs free explore vs Recenter (UI-23/36/38), and compact map controls (Overview + Recenter visible; 2D/3D + zoom in More menu).
- Verify Amap JS v2 resize hooks on split drag and narrow viewport guards.

---

### Phase 3 — Ubuntu Camera Streaming & Vision Integration (PR #4, depends on Phase 2 + ADR-003 Open Questions)

- Implement single-owner `VisionStreamManager` wrapping `stream_runner.py` capture/pipeline (V4L2/RTSP), preview prewarm (UI-24), MJPEG MVP stream (`/video/live.mjpeg`), and `WS /ws/vision/events`.
- Frontend `VideoViewport` with `object-fit: contain` letterbox-excluded `NormalizedBBox` projection (UI-16) + unit tests for portrait/landscape, resizing, and fullscreen.
- Fixed top-left/bottom-left video HUD (UI-17/18, no bbox avoidance), top-right OCR AUTO/ON/OFF control (UI-25/26), locked-only green bbox with `(session_id, target_revision)` fencing (UI-27), one-time text first-lock notice (UI-28), and compact GPS/Camera/OCR status indicators (UI-40).
- Camera/OCR fault isolation & auto-recovery without interrupting navigation (UI-15).

---

### Phase 4 — Authoritative Navigation Sessions & Recovery Hardening (implemented on `feature/amap-frontend-phase4`)

- Implement decoupled `backend/app/navigation/` session service (strictly isolated from `/api/gps/*`, WGS-84 only per ADR-002) with `POST/GET/PUT/PATCH/end` endpoints and optimistic `revision` checks.
- Wire startup map skeleton + session discovery/restore on browser refresh (UI-52/53), transport reconnect snapshot resync (UI-51), Amap SDK init retry hardening (UI-54), and visible reroute status/retry indicator (UI-47).
- Validate reload races, multi-tab conflicts, stale session expiration, and backend outage recovery.
- SQLite persistence, 60-minute browser-heartbeat TTL, full WGS-84 route restoration, paused Demo recovery, and optimistic multi-tab writes are detailed in [Phase 4 design](../superpowers/specs/2026-12-09-navigation-session-design.md).

---

### Phase 5 — Visual Skin & End-to-End Acceptance (`feature/amap-frontend-phase5`)

- Apply user-approved visual design/CSS tokens (colors, typography, exact drawer width, motion) after behavior is fully tested.
- Accessibility audit (keyboard navigation, End-confirm focus trap, touch targets, non-color-only status indicators).
- Full end-to-end acceptance matrix verification with synthetic data and safe environment settings.
- Current implementation and remaining real-environment sign-off are recorded in the [Phase 5 acceptance report](../superpowers/reports/2026-12-10-phase5-acceptance.md); the user approved preserving the light navigation card and dark video area.

---

## 4. Acceptance Matrix (Target End-State Across Phases)

| Test | Target Phase | Expected outcome |
| --- | --- | --- |
| First-ever voice user (UI-41/42) | 1B | Speech OFF by default; user enables; reload retains ON |
| Initial navigation gate (UI-49) | 1A/1B | No fresh `normal` real GPS or valid route => Start disabled with reason |
| Route preview & alternatives (UI-21/22) | 1B | Single map, recommended selected; optional alternatives; no video until Start |
| Demo Start & playback (UI-43–46) | 1A/1B | Single map only, no video/prewarm/OCR; bottom bar Pause/Resume/Restart deterministic |
| Drawer overlay & dismiss (UI-56–59) | 1B | Fixed width overlay; blank-map click closes; drag/pinch does not close; camera unchanged |
| Arrival & End confirm (UI-30/31) | 1A/1B | Arrival keeps session active; End requires confirmation; Cancel non-destructive |
| Mode lock (UI-44) | 1A/1B | Disabled while any navigation active; zero Demo/Live GPS bleed |
| Real Start & split (UI-08/13/14/37/39) | 2 | Saved split ratio, auto-collapsed drawer, fullscreen restores saved ratio |
| Live map camera (UI-23/32–36/38) | 2 | Heading-up 3D + 65–70% low anchor; pan stops follow; overview & recenter behave per spec |
| Camera/OCR & bbox (UI-15–18/24–28/40) | 3 | Prewarm on live preview; `contain` bbox math exact; locked-only green bbox; one-time text notice; camera fault keeps nav alive |
| GPS quality & reroute (UI-29/47/50) | 1A/2/4 | 3-tier GPS health, unavailable freeze, throttled reroute with status/retry |
| WS drop, map fault & reload (UI-51–54) | 4 | Skeleton -> authoritative session restore -> correct mode/layout; reconnect resyncs snapshot; map retries independently |

All automated test coordinates must be synthetic or anonymized and cover the 4 mandatory `AGENTS.md` scenarios (normal route, unreachable route, off-road/low-accuracy noise, cooldown-limited deviation).

---

## 5. Docs-Only Branch Completion Checklist

- [x] Branch `docs/amap-frontend-redesign-plan` created from verified `main` (`d422fac`) in isolated worktree without disturbing other worktrees.
- [x] Contents audited against root `AGENTS.md`, `ARCHITECTURE.md`, `DEVELOPMENT.md`, `DATA_POLICY.md`, and actual `main` source code.
- [x] UI-01–UI-59 verified intact and unchanged; UI-60 remains explicitly unconfirmed.
- [x] Phase 0 ADRs (`ADR-001` through `ADR-004`) authored and cross-linked; draft `position_gcj02` conflict resolved to WGS-84.
- [x] Phase 1 split into independently deliverable Phase 1A (state machine decoupling) and Phase 1B (single-map UI interaction refactor).
- [x] Only documentation files under `docs/amap-frontend-redesign/` changed; zero production code, test, or dependency modifications.
- [x] Markdown links, `git diff --check`, and secret/trace checks verified; no remote push or PR created automatically.

---

## 6. Explicitly Out of Scope for This Documentation Branch

Production code changes, replacing Amap with Qt/OSM/MapLibre, implementing camera streaming or backend session endpoints, modifying dependencies or credentials, committing real positioning data, touching other worktrees, or pushing/creating PRs without explicit user instruction.
