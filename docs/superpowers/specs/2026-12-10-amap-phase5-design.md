# Phase 5: visual refinement, accessibility and acceptance

Base: latest `origin/main` at `9f292e5` (Phase 4 merged). All work stays on `feature/amap-frontend-phase5`.

## Approved direction

The user selected preserving the existing light navigation card and dark video area, with consistent visual details. Retain the existing overlay drawer and its 340px nominal width, mode separation, split semantics, data contracts and factual copy. Use the incumbent blue/slate palette and platform Chinese system fonts; no new visual world, dark theme, online fonts or imagery. UI-60 remains out of scope.

## Deliverables and decisions

- Consolidate repeated surface/text/action colors into CSS tokens; consistent readable controls and disabled/loading/error/focus states. Text contrast target 4.5:1; semantic status remains text/icon plus color. Preserve green locked bbox. Touch controls at least 44px, larger transparent splitter hit area, narrow-screen wrapping, safe-area spacing and reduced-motion support. Drawer overlay never reanchors the map.
- End confirmation opens with focus on Continue navigation, traps Tab and Shift+Tab, makes background inert, handles Escape safely, and returns focus to a usable control. Apply the same focus protection to Key configuration. Hidden dialogs are explicitly hidden to assistive technology. Drawer collapse/expand moves keyboard focus to an available control; mode tabs support arrow/Home/End keys without bypassing navigation mode locks. Label inputs and controls explicitly.
- Add browser acceptance using a locally installed Chrome and `puppeteer-core` as a test-only driver (no browser download). Run the real Vite frontend and FastAPI/SQLite/GPS bus against a temporary database and synthetic token. Inject only the external Amap SDK fixture; deny non-loopback requests. Camera-unavailable behavior uses the real backend without hardware; bbox/camera success remains covered by existing synthetic unit/integration suites.
- Browser validation covers Demo start/pause/resume/restart/arrival/end, voice preference, authoritative reload and backend restart/outage, real-mode GPS gate, successful route progression, unreachable route, noisy GPS freeze, throttled deviation reroute, split controls/fullscreen, keyboard modal and responsive control reachability. Document every acceptance-matrix row and any hardware/online checks left manual.
- Screenshot inspection is bounded: one batched desktop/tablet/narrow review, one fix/confirmation pass. Screenshots and temporary databases stay ignored. Never load real GPS recordings, real credentials, models, or paid map APIs.

## Impact and validation

Production scope: frontend HTML/CSS, a small shared DOM focus adapter and page keyboard/focus integration. No backend business logic changes. Test scope: existing page fixture, browser acceptance runner/SDK fixture, dev-only browser driver and npm command. Reuse current matcher/reducer/controller tests for all four mandatory navigation scenarios.

Use TDD for behavior, then full backend pytest, frontend Vitest/build, browser acceptance, Docker config, mechanical UI detector and diff hygiene. Genuine Amap permissions/routing, iPhone positioning and Ubuntu camera performance require manual real-environment sign-off and will not be called verified by mocks.
