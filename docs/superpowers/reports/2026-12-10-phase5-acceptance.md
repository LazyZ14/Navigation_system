# Phase 5 Acceptance Report

Date: 2026-12-10. Branch: `feature/amap-frontend-phase5`, created from latest main `9f292e5` after Phase 4 PR #11 merged.

## Approved visual direction and implementation

The user chose preserving the existing light navigation card and dark video area. The implementation retains the 340px nominal overlay drawer, blue/slate palette, platform Chinese fonts and Live/Demo structure. Repeated colors/type/radii use CSS tokens; controls have at least 44px touch dimensions, keyboard focus, readable action contrast and reduced-motion support. Compact map panes reserve space for Key, guidance and map/playback controls. Short landscape viewports scroll the whole drawer instead of clipping header/footer controls; normal viewports retain fixed header/footer and a scrolling middle.

A shared DOM focus adapter handles End and Key dialogs: safe initial focus, focus containment during async state updates, inert background, Escape/cancel and usable focus return. Failed End is announced inside the dialog, rather than only inside its inert background. Mode tabs support arrows/Home/End without clearing a same-mode preview or bypassing active-navigation locks. Voice and staged-destination drawers focus a visible appropriate control when reopened.

## Browser environment

`npm --prefix frontend run test:e2e` runs installed Chrome through pinned development-only puppeteer-core, real Vite, real FastAPI/SQLite/GPS ingress, temporary storage and synthetic credentials/positions. The external Amap SDK alone is replaced by `frontend/e2e/amap-fixture.js`. Requests outside the two local test ports are blocked; no paid APIs or real traces are used. Server/browser processes and temporary databases are cleaned up.

Eight acceptance groups:
1. Responsive controls, primary-action contrast, reduced motion and optional screenshots.
2. Demo start/pause/resume/restart, mode lock, modal keyboard handling and terminal End.
3. Keyboard tabs, voice-drawer focus, input labels, Key dialog and Escape menu close.
4. Drawer gestures, route alternatives, staged cancel/commit, staged-drawer focus, arrival/restart and authoritative conflict recovery.
5. Demo/voice preference reload, backend process restart and startup outage recovery.
6. Pending/failed End focus containment, accessible error and recovery without premature cleanup.
7. Unreachable routing disables Start without creating a session.
8. Live fresh-GPS gate, normal progression, low accuracy/unavailable freeze, throttled deviation reroute, camera failure isolation, split/fullscreen, and short-landscape End reachability.

## Acceptance matrix

| Planning matrix requirement | Evidence | Boundary |
| --- | --- | --- |
| Voice default OFF / preference saved (UI-41/42) | Existing reducer/UI tests; browser group 5 persists ON through reload | Speech engine/audio quality manual |
| Fresh GPS + valid route before Start (UI-49) | Browser groups 7/8 and controller tests | Real hardware accuracy manual |
| Preview / alternatives (UI-21/22) | Browser group 4 starts selected alternative | Mock SDK supplies synthetic routes |
| Demo single-map / playback (UI-43–46) | Browser groups 2/4/5 and existing deterministic stepper tests | No camera/OCR activation in Demo |
| Drawer dismiss vs drag / overlay (UI-56–59) | Browser groups 1/4, existing page/map-camera tests | Narrow and short-landscape reachability checked |
| Arrival retained / End confirmation (UI-30/31) | Browser groups 2/4/6; live arrived-reload regression retained | Arrival is set by synthetic engine/API data |
| Mode locks / stream separation (UI-44) | Browser group 2; existing reducer/controller/page tests | No true device stream needed |
| Real split, divider and fullscreen (UI-08/13/14/37/39) | Browser group 8 plus existing ratio persistence/clamping tests | Touch hardware gestures manual; synthetic pointer events covered |
| Heading/zoom/anchor and user exploration (UI-23/32–36/38) | Existing pure camera/controller and adapter tests; browser keyboard split/fullscreen | Actual Amap renderer projection/animation manual |
| Camera/OCR, locked bbox, first-lock notice (UI-15–18/24–28/40) | Real backend unavailable-camera path in browser group 8; existing synthetic Vision API/page/bbox tests | Physical capture, real video frames and OCR accuracy manual |
| GPS quality and reroute (UI-29/47/50) | Browser group 8 covers normal, noise, off-road and cooldown; controller tests cover unreachable reroute | Online Amap rerouting manual |
| Backend reconnect, refresh and map failure (UI-51–54) | Browser groups 5/6; existing SDK/repository/page failure tests | Real SDK credentials/network behavior manual |
| Accessibility and visual refinement | Browser groups 1/2/3/6/8; keyboard focus, actual DOM bounds, hit targets and contrast assertions | VoiceOver/TalkBack and physical touch sign-off manual |

## TDD and review evidence

| Finding | Failing evidence | Fix |
| --- | --- | --- |
| Native fetch called with repository receiver, causing Illegal invocation on browser startup | Browser could not recover session; native-compatible receiver unit test failed | Call the stored fetch function without binding the repository as `this` |
| Missing initial/trapped modal focus | Browser End focus stayed on background End button | Shared focus controller and inert background |
| Touch targets below 44px and narrow control collisions | Browser reported 12 undersized controls; initial screenshot showed drawer over Key entry and map/playback overlap | CSS touch targets and compact-pane positioning/wrapping |
| Demo map stayed labeled loading after initialization | Browser ready-state assertion failed | Initialize idle-mode status after map/session readiness |
| Home/End on selected tab cleared preview | Page regression could no longer start the previewed route | Ignore same-mode switch before cleanup |
| Reopen focused hidden text or destination-change controls | Voice/staged focus regressions failed | Choose visible input/control using current drawer context |
| Landscape drawer content escaped a 30px container | 844×390 browser containment assertion failed | Short-height whole-card scrolling; 844×390 and 780×360 hit testing |
| Pending/failed End lost focus and inaccessible recovery alert | Real Chrome pending-focus assertion failed; failure focus was body | Revalidate same-dialog focus and announce failure inside dialog |

A fresh independent whole-branch reviewer reported the final four important issues above; each was reproduced before repair. The minor temporary-directory prerequisite-order issue was also removed. No unresolved important review finding remains.

## Visual inspection and mechanical check

One initial desktop/tablet/narrow screenshot batch identified compact-pane collisions. One confirmation pass checked corrected layouts. Screenshot capture now waits for CSS transitions to settle; artifacts are local/ignored, not product assets. Sizes include 1280×850, 1024×768 and 390×844, with 844×390 and 780×360 tested for landscape interaction.

The requested mechanical detector was run once over HTML/CSS/page code. It reported one nonblocking flat-type-hierarchy heuristic based on incumbent inline 12/13/15/16px sizes. Compact Operate-mode navigation UI intentionally uses modest text sizes and weight/spacing contrast; no marketing-scale heading was introduced to satisfy that heuristic.

## Final verification

- Backend, from `backend/`: `.venv/bin/python -m pytest -q` — **124 passed**, two existing dependency deprecation warnings.
- `npm --prefix frontend test` — **143 passed**, 16 test files.
- `npm --prefix frontend run build` — passed (TypeScript and Vite).
- `npm --prefix frontend run test:e2e` — **8 acceptance groups passed**, including the four review regressions.
- `docker compose config --quiet` — passed.
- `git diff --check` — passed.

No real-driving, online-map, camera hardware or screen-reader claim is made from these synthetic tests.
