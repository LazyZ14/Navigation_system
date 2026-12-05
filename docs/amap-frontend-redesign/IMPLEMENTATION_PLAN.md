# Amap Frontend Redesign — Engineering Plan

**Status:** proposal for review. Docs-only branch should contain no production code modifications.

## 1. Verified baseline (current `main` read during planning)

- `README.md` / `ARCHITECTURE.md`: Amap JS API v2 with `frontend/amap.html`, `frontend/src/amap-main.ts`, `frontend/src/amap-live-controller.ts` and `amap-route-matcher.ts`; backend FastAPI **device-agnostic GPS bus** and real-time WebSocket. Backend does not currently own Amap navigation sessions or route progress.
- `frontend/amap.html`: currently one `#amap-container` plus a `#control-panel`, mode tabs, independent voice/text controls, shortcut tags, route planning and Demo cruise. Title and label still mention 高德导航.
- `frontend/src/amap-main.ts`: page bootstrap, Amap SDK, GPS WebSocket client with reconnect delays, frontend route state, GPS snapping, turn banner, Demo logic. Existing `DrivingSearchGuard` for stale search results; preserve and extend semantics rather than inventing duplicate state handling.
- `README.md`: Ubuntu `backend/app/vision/stream_runner.py` supports local V4L2 and RTSP, target text recognition, JSONL `--events`; its current `lost`/`frame_available=false` semantics are important. **No integrated browser media stream or frontend Vision WebSocket is documented**.
- `AGENTS.md`: test-first; maintain coordinate conversions WGS-84/internal, GCJ-02/Amap boundary; never introduce back-end Amap-specific coupling into GPS bus; protect tokens, keys, location data; avoid reintroducing legacy MapLibre/OSRM.
- `DEVELOPMENT.md`: commands for backend pytest, frontend tests/build, compose validation and local smoke. Actual outputs are **not run in this docs-only effort**.

## 2. Dependency map and likely gaps

| Requirement area | Present baseline | Required review or new work |
| --- | --- | --- |
| Amap map/search/planning | Existing JS page/controller | Refactor UI/state, route preview, alternatives, map control UX, remove shortcuts |
| Real GPS and rerouting | GPS bus + live frontend matching | Quality levels, start guards, status, stale-state fences, tested reroute indicator |
| Demo | Existing manual/demo cruise | Playback state, pause/resume/restart, bottom bar, strict no-camera boundary |
| Live split/drawer | Not current page structure | New layout, resizable persistent split, fixed overlay drawer, fullscreen |
| Vehicle map viewport | Current map operations | Heading-up pitch, anchored follow, intelligent zoom, overview/free browse |
| Camera | Host V4L2/RTSP Vision runner | Shared capture ownership, preview prewarm, browser video delivery, failure recovery |
| Vision | JSONL stdout metadata | Event gateway, client data contract, frame orientation/sync, bbox coordinates, OCR control |
| Navigation persistence | Backend only tracks GPS (no nav session) | Authoritative session service or equivalent; reconnect/reload snapshot restoration |
| Voice | Browser input; optional backend transcription | Separate navigation instruction speech toggle, persisted default-off preference; verify TTS |

**High-risk mismatch:** UX UI-52 requires active navigation after browser reload, but existing live route state appears to be held in frontend memory. This is **not** a small layout fix. Design/test backend session ownership and persistence before promising refresh restoration in production.

## 3. Proposed implementation phases (small reviewable PRs)

### Phase 0 — Architecture and contract gate

- Audit exact current `main` code and test surfaces for `amap-main`, live controller, Demo, map SDK version, Vision runner and FastAPI startup.
- Specify navigation session ownership (server/alternate robust authoritative architecture), session ID/revision and read-after-reconnect contracts, including browser refresh vs backend restart guarantees.
- Select video transport using Ubuntu measured latency/frame alignment and operating requirements; define camera single-owner lifecycle.
- Define navigation-vs-GPS-vs-Vision state boundaries and error priority.
- Output an interface spec, decision record, migration/testing strategy **before** implementing media/session changes.

### Phase 1 — UI state and map-only navigation shell

- TDD: mode isolation, search/preview/start gates, route results, staged replacement, end confirmation, arrival dialog.
- Split monolithic page bootstrap into testable pure state selectors and component/controller modules without replacing Amap JS or corrupting existing behavior.
- Implement single map with fixed-width collapsible overlay drawer, header/footer plus scroll area; card click/drag outside-dismiss semantics.
- Hide shortcut POI tags, remove 高德 label/title suffix, adjust input switch, labels and control card while keeping actual Key configuration accessible.
- Implement Demo map-only, basic playback and fixed bottom control; do not mount video in Demo.

### Phase 2 — Real-time map camera and responsive split

- Build draggable divider with mouse/touch/keyboard accessibility, persistent ratio and explicit reset. Guard narrow widths; call Amap resize hooks as documented.
- Map follow vs overview vs free explore; heading-up smoothing and 65–70% anchor, smooth zoom/pitch with 2D/3D toggle and map HUD; preserve current choice in each session.
- TDD view mode transitions, route overview/recenter, no unintended recenter on drawer toggle, no drag accidental close.
- Add right-pane **placeholder state first** with video fullscreen layout preserving split ratio.

### Phase 3 — Camera streaming and Vision integration

- Implement one Ubuntu capture service (local USB/RTSP) and browser media protocol, with reconnect and preload lifecycle; avoid duplicate camera access on refresh.
- Carry timestamp/frame size/orientation/source ID with bbox metadata. Add contain-safe overlay transform + tests for portrait/landscape, letterboxing, resizing and fullscreen.
- Add Vision target revision checks, locked-only green overlay, one-time text notice, OCR AUTO/ON/OFF and manual override semantics.
- Status indicators and fallback camera/OCR states; camera failure must not kill navigation. Keep navigation HUD and media overlays independent.

### Phase 4 — Authoritative sessions, recovery and failure hardening

- Add backend-owned authoritative navigation session/snapshot or thoroughly justified equivalent, including session reconciliation with existing Amap frontend route matching and GPS bus boundaries.
- Add reload initial skeleton, session discovery/restore, transport reconnect/resync, map retry, no stale instructions, GPS quality levels and deliberate resource disposal.
- Real navigation Start guards and app-level end confirmation must coordinate session transitions atomically.
- Validate long-running operations, backend reboots, browser refreshes, reconnect races and late Vision results.

### Phase 5 — Visual skin and end-to-end acceptance

- Apply user-supplied CSS/visual direction **later**, after behavior is testable; no premature color/spacing lock-in.
- Review accessibility: keyboard controls, focus trapping for End confirmation, touch target, readable status, contrast and non-color-only failures.
- Full regression across browser/window sizes, camera disconnection, GPS drift, network outage, Amap SDK failure, route failure, OCR target change.
- Ship only after user-visible real-world smoke tests with synthetic test data and safe environment settings.

*Phases are dependency-oriented suggestions, not an approval to deploy or push unreviewed production code.*

## 4. Acceptance matrix

| Test | Expected outcome |
| --- | --- |
| First-ever voice user | Speech OFF; user enables; reload retains ON |
| Initial navigation | No fresh real GPS or valid route means Start disabled |
| Route preview | Single map, recommended selected; optional alternatives; no video until Start |
| Real Start | Saved split, auto-collapsed drawer; camera status displayed, even when unavailable |
| Demo Start | No video/prewarm/OCR; bottom playback bar; pause/resume/restart deterministic |
| Live map interactions | Follow heading-up 3D + fixed low anchor; user pan stops following; recenter resumes |
| Route overview | Remaining route fit, nav data continues, explicit recenter to return |
| Drawer | Fixed width overlay; clicking map blank closes; drag/pinch does not close; underlying camera unchanged |
| Split/video fullscreen | Saved ratio across navigation/reload; return restores; bbox contain math correct |
| OCR AUTO/ON/OFF | Distance trigger, manual OFF override, locked-only bbox, clear on lost/target change |
| Vision notifications | One text notice on first stable lock per target; no voice, no repeat after brief loss |
| GPS quality | Low-accuracy guard, unavailable freeze; camera remains; no stale distance reported as live |
| Reroute | Backend-confirmed deviation -> status -> successful replacement or retry; no duplicate requests |
| Arrival | Shows arrival-nearby but keeps media until user confirms End |
| End | Confirmation required, cancel is non-destructive; confirm cleans all resources |
| WebSocket drop | Layout preserved; auto/manual retry; no update from stale snapshot |
| Map failure | Map-specific error and retry; camera/session remains where possible |
| Browser refresh | Skeleton -> authoritative session -> correct mode/layout; invalid session -> search |
| Mode switching | Disabled while any navigation active; no Demo/live GPS bleed |

Test coordinates must be synthetic or anonymized. Cover normal route, inaccessible route, off-road/low-accuracy fixes and cooldown-limited deviation per `AGENTS.md`.

## 5. Docs-only branch completion checklist

- [ ] Branch created from verified `main` in local checkout without disturbing existing worktrees.
- [ ] Contents of this folder reviewed against latest root instructions and code.
- [ ] 59 UI entries checked once each; UI-60 remains unconfirmed.
- [ ] Only documentation files changed in this branch.
- [ ] Markdown links/formatting checked; no secrets, GPS traces, large artifacts.
- [ ] Commit with an English message, e.g. `docs(amap): capture approved frontend redesign and implementation gates`.
- [ ] Do not claim tests were run unless executed; avoid production push/PR until requested.

## 6. Explicitly out of scope for documentation branch

Code changes, replacing Amap with Qt/OSM, production camera streaming, backend session endpoints, credential changes, real positioning data, repo-wide cleanup, and closing/deleting PR #6 (a separate action requiring repository privileges).
