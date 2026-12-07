# ADR-004: Frontend State Machine and Module Boundaries

- **Status:** Proposed (Phase 0 Architecture Gate — guides Phase 1A/1B incremental refactoring)
- **Date:** 2026-12-05
- **Related UX Decisions:** UI-04, UI-06, UI-08, UI-10–14, UI-19–23, UI-29–49, UI-55–59
- **Audited Codebase Baseline (`main` @ `d422fac`):**
  - `frontend/amap.html`
  - `frontend/src/amap-main.ts` (983 lines)
  - `frontend/src/amap-live-controller.ts` (319 lines)
  - `frontend/src/amap-route-matcher.ts`
  - `frontend/src/coord-transform.ts`
  - `frontend/src/intent-parser.ts`
  - `frontend/src/__tests__/` (5 existing Vitest suites)

---

## 1. Context

`frontend/src/amap-main.ts` currently combines DOM binding, Amap JS API v2 initialization, map markers, POI search, route planning, Demo `moveAlong` cruise, Web Speech API, and live GPS rendering inside a single 983-line `bootstrapAmapPage()` closure.

While `amap-live-controller.ts`, `amap-route-matcher.ts`, `coord-transform.ts`, `DrivingSearchGuard`, and `LiveGpsStreamClient` are already cleanly testable, adding UI-01–UI-59 (multi-route preview, staged destination switch, 3-tier GPS quality, collapsible overlay drawer, split view, Demo playback bar, camera/OCR indicators) directly into `bootstrapAmapPage()` would create untestable state entanglement and high risk of Live/Demo crosstalk.

At the same time, we **must not rewrite the application from scratch** or introduce heavy frontend frameworks (React/Vue) unless separately approved. We will refactor incrementally in TypeScript using pure state modules + thin adapters.

---

## 2. Orthogonal State Model

Replace ad-hoc closure booleans (`isLiveRouteActive`, `hasCenteredLiveVehicle`, `hasStickyStatusAlert`) with a single typed `AppState` composed of **orthogonal slices** (never collapsed into one `isNavigating` boolean):

| Slice | Fields / States | Key Invariants |
| --- | --- | --- |
| `appMode` | `"live" \| "demo"` | Locked whenever `lifecycle !== "idle" && lifecycle !== "searching" && lifecycle !== "preview"` (UI-44). Switching modes resets mode-specific drafts and invalidates async tokens. |
| `lifecycle` | `"idle" \| "searching" \| "preview" \| "starting" \| "navigating" \| "arrived_nearby" \| "ending"` | `starting -> navigating` requires valid selected route + (for `live`) `gpsHealth === "normal"` (UI-49). `arrived_nearby` stays active until confirmed End (UI-30/31). |
| `search` | `{ inputMode: "text" \| "voice", query, status, results, requestToken }` | Switchable input mode (UI-06); stale search callbacks rejected via `requestToken`. |
| `routePreview` | `{ originWgs84, destination, alternatives[], selectedIndex, status, error, requestToken }` | Auto-planned on POI selection in single-map view (UI-21/22); Start uses `alternatives[selectedIndex]`. |
| `stagedChange` | `{ active: boolean, query, results, draftDestination, draftRoutes[], selectedIndex, status, requestToken }` | **UI-20 isolation:** active navigation, video, and Vision target remain untouched while `stagedChange.active === true`. |
| `activeSession` | `{ sessionId, targetRevision, destination, routeId, remainingDistanceM, etaSeconds, maneuver, arrivedNoticeVisible, rerouting, rerouteError }` | Authoritative active navigation view model; shared source for map turn bar (UI-48), control card (UI-19), and video HUD (UI-17). |
| `demoPlayback` | `{ status: "idle" \| "playing" \| "paused" \| "arrived", stepIndex, distanceAlongM }` | Exists only in `demo`; pause stops synthetic position ticks without blocking map pan/zoom (UI-45). |
| `mapCamera` | `{ viewportMode: "following" \| "overview" \| "free_explore", perspective: "3d" \| "2d" }` | User drag/zoom -> `free_explore`; explicit Recenter -> `following` preserving `perspective`; new navigation resets `perspective -> "3d"` (UI-23, UI-32–36). |
| `layout` | `{ viewMode: "single_map" \| "live_split" \| "live_video_fullscreen", splitRatio, drawer: "expanded" \| "collapsed", endConfirmOpen: boolean }` | `demo` never leaves `single_map` (UI-43). `drawer` is a fixed-width overlay that never triggers map camera resize/re-anchor (UI-56). |
| `gpsHealth` | `{ level: "normal" \| "low_accuracy" \| "unavailable", accuracyM, ageMs, backendConnected }` | Three-tier model (UI-50); separates transport connectivity from GPS freshness (UI-51). |
| `camera` | `{ state: "off" \| "prewarming" \| "connecting" \| "streaming" \| "unavailable", error }` | `demo` always `"off"`. Placeholder/no-op adapter in Phase 1A/1B; wired in Phase 3. |
| `ocr` | `{ control: "auto" \| "on" \| "off", visionState: "idle" \| "searching" \| "locked" \| "lost" \| "unavailable", firstLockNotifiedRevision: number \| null }` | `control` resets to `"auto"` on new navigation; `"off"` clears bbox immediately (UI-25–28). |
| `voiceGuidance` | `{ enabled: boolean }` | Default `false` for first-time users; persisted in `localStorage` (UI-41/42). |

---

## 3. Pure State vs. Side-Effect Module Boundaries

Keep the file structure compact and incremental (no unnecessary abstraction layers):

```text
frontend/src/
├── state/
│   ├── navigation-types.ts      # Pure types: AppState, Action, Wgs84Position, Gcj02Position
│   ├── navigation-reducer.ts    # Pure deterministic state transitions + selectors (zero DOM/SDK)
│   └── navigation-store.ts      # Minimal observable store (getState, dispatch, subscribe)
├── adapters/
│   ├── amap-map-adapter.ts      # Impure Amap JS API v2 wrapper + single WGS-84/GCJ-02 boundary
│   └── demo-playback-engine.ts  # Deterministic synthetic GPS stepper (pause/resume/restart)
├── amap-live-controller.ts      # EXISTING — retained & extended for 3-tier GPS health (UI-50)
├── amap-route-matcher.ts        # EXISTING — retained as-is (pure road-snapping & jitter filter)
├── coord-transform.ts           # EXISTING — retained as-is (single conversion utility)
├── intent-parser.ts             # EXISTING — retained as-is
├── amap-config.ts               # EXISTING — retained as-is (Key modal & env config)
└── amap-main.ts                 # EXISTING — slimmed down to composition root & DOM renderer
```

### What Existing Code Is Preserved

- **`amap-route-matcher.ts`** (`buildIndexedAmapRoute`, `matchPointToAmapRoute`, `UnroutedJitterFilter`): kept intact; all existing unit tests remain valid.
- **`AmapLiveController`**: kept as the live GPS ingestion, snapping, and off-route cooldown engine; incrementally extended to emit explicit 3-tier `gpsHealth` (`normal` / `low_accuracy` / `unavailable`) instead of only `online` + `weakSignal` booleans.
- **`DrivingSearchGuard` & `LiveGpsStreamClient`**: retained; `DrivingSearchGuard` semantics generalized into request-token fencing for search, preview, and staged destination replanning.
- **`coord-transform.ts`**, **`intent-parser.ts`**, **`amap-config.ts`**: retained without breaking existing exports.

---

## 4. Verification of Critical Flows in the State Machine

### 4.1 Live vs. Demo Isolation (UI-04, UI-43, UI-44)

- `SET_APP_MODE` is a no-op (rejected by reducer) when `lifecycle` is `"starting" | "navigating" | "arrived_nearby" | "ending"`.
- `LIVE_GPS_FIX_RECEIVED` is ignored by reducer when `appMode !== "live"`.
- `DEMO_TICK` is ignored by reducer when `appMode !== "demo"` or `demoPlayback.status !== "playing"`.
- `CAMERA_*` and `VISION_*` actions are ignored when `appMode !== "live"`; `layout.viewMode` is forced to `"single_map"` in Demo.

### 4.2 Atomic Staged Destination Change (UI-20)

1. `BEGIN_STAGED_CHANGE`: sets `stagedChange.active = true` while `lifecycle` stays `"navigating"` (or `"arrived_nearby"`). `activeSession`, map route, camera, and Vision target are untouched.
2. `STAGED_ROUTE_READY(token, routes)`: accepted only if `token === stagedChange.requestToken`. Previews candidate route without replacing `activeSession`.
3. `CANCEL_STAGED_CHANGE`: clears `stagedChange` and increments its `requestToken` to drop any in-flight callbacks. Original navigation continues seamlessly.
4. `COMMIT_STAGED_CHANGE`: requires a valid selected `draftRoute`. Atomically in one reducer transition:
   - Replaces `activeSession.destination` and `activeSession.routeId`,
   - Increments `activeSession.targetRevision += 1`,
   - Resets `activeSession.arrivedNoticeVisible = false` and `ocr.firstLockNotifiedRevision = null`,
   - Clears `stagedChange` and triggers a single side-effect command to swap the map route, clear old Vision bbox, and bind the new Vision target (without ever entering `ending` or `idle`).

### 4.3 Arrival & Two-Step Confirmed End (UI-30, UI-31)

1. `NAVIGATION_ARRIVED`: transitions `lifecycle: "navigating" -> "arrived_nearby"`, sets `activeSession.arrivedNoticeVisible = true`. Does **not** close video, does **not** collapse/change split, does **not** require Vision `locked`, and does **not** auto-exit.
2. `OPEN_END_CONFIRM`: sets `layout.endConfirmOpen = true` (non-destructive).
3. `CANCEL_END_CONFIRM` (or Escape): sets `layout.endConfirmOpen = false`; navigation and media continue uninterrupted.
4. `CONFIRM_END_NAVIGATION`: transitions `lifecycle -> "ending" -> "idle"`, sets `layout.endConfirmOpen = false`, `layout.viewMode = "single_map"`, `layout.drawer = "expanded"`, resets `ocr.control = "auto"`, resets `mapCamera.perspective = "3d"` for the next session, clears `activeSession` / `stagedChange` / `demoPlayback`, and emits cleanup commands for map overlays, camera/OCR, and (in Phase 4) backend session termination.

---

## 5. Testing Strategy for Async Callbacks, Stale Requests & State Transitions

1. **Pure Reducer Unit Tests (Vitest, zero DOM/SDK):**
   - Test every state transition table cell deterministically: Start gating (UI-49), mode lock during active navigation (UI-44), UI-20 staged commit & cancel, UI-30 arrival persistence, UI-31 cancel vs confirm, UI-56/57 drawer overlay & outside-tap vs drag/pinch guard.
   - Test stale async fencing: dispatch `ROUTE_SEARCH_STARTED(t1)`, `ROUTE_SEARCH_STARTED(t2)`, then deliver `ROUTE_SEARCH_RESOLVED(t1)` — assert `t1` is discarded and cannot overwrite `t2` or mutate active navigation after End/Mode-switch.
2. **Deterministic Demo Stepper Tests:**
   - Replace opaque `carMarker.moveAlong` progression with `demo-playback-engine.ts` driven by injected clock/ticks so Start → Pause → Resume → Restart → Arrival produces identical state sequences every run (`AGENTS.md` §3.5).
3. **Preserved Live Controller Tests:**
   - Keep all 4 mandatory `AGENTS.md` scenarios passing in `amap-live-controller.test.ts` (normal progress, unreachable route, off-road/low-accuracy noise, throttled off-route recalculation) and extend for 3-tier GPS quality (`normal` / `low_accuracy` / `unavailable`).

---

## 6. Trade-offs & Open Questions

- **Trade-off:** Introducing a small custom reducer/store (~200–300 lines of plain TypeScript) avoids adding React/Redux/XState dependencies while achieving full Vitest testability.
- **Open Question 1:** What exact accuracy and age thresholds separate `normal`, `low_accuracy`, and `unavailable` GPS quality (UI-50)? (Existing code uses `accuracy <= 50m` for recalc, `accuracy <= 100m` for display, and `10s` heartbeat timeout — Phase 1A should keep these thresholds configurable via constants until road-tested.)
- **Open Question 2:** For Demo synthetic GPS (UI-43/45), confirm the default synthetic speed (e.g., 40–60 km/h) and tick interval (e.g., 250 ms) for smooth map playback without scrubbing/rate controls.
