# Amap Web Frontend Redesign — Planning Index

- **Status:** UI-01–UI-59 approved; Phases 1–4 implemented and merged. Phase 5 visual/accessibility/acceptance work is on `feature/amap-frontend-phase5`.
- **Target repository:** `LazyZ14/Navigation_system`
- **Target documentation branch:** `docs/amap-frontend-redesign-plan`
- **Current implementation branch:** `feature/amap-frontend-phase5`

## Scope

Keep the existing **Amap JS API v2 Web frontend**. Do not revive Qt/QML, MapLibre, OSM/OSRM, or the retired offline navigation stack. Real-time navigation uses real iPhone/GNSS GPS, the Amap map, and (after Phase 3 implementation) an Ubuntu camera/Vision AR pane. Demo uses synthetic navigation positions and a **single map**, without camera or OCR. The 59 confirmed decisions are consolidated in `UX_REQUIREMENTS.md`. **UI-60** (POI search list/map marker linkage) remains **unconfirmed** and must not be treated as approved.

## Documents

### Core Planning Pack
- [`UX_REQUIREMENTS.md`](UX_REQUIREMENTS.md): approved product behavior and decisions UI-01 through UI-59, organized by feature with a complete decision ledger (read-only baseline).
- [`STATE_AND_INTERFACE_CONTRACTS.md`](STATE_AND_INTERFACE_CONTRACTS.md): state-machine expectations, failure paths, revised WGS-84 coordinate contracts, and candidate API/event schemas (not yet implemented).
- [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md): verified `main` baseline, dependency gaps, Phase 1A / Phase 1B split and Phase 2–5 roadmap, acceptance matrix, and decision gates.

### Phase 0 Architecture Decision Records (ADRs)
- [`adr/ADR-001-navigation-session.md`](adr/ADR-001-navigation-session.md): navigation state ownership, lightweight backend authoritative session store (Option A), and refresh/reconnect recovery (UI-51–53).
- [`adr/ADR-002-coordinate-contract.md`](adr/ADR-002-coordinate-contract.md): strict WGS-84 backend/internal standard vs. single frontend GCJ-02 Amap boundary; supersedes draft `position_gcj02`.
- [`adr/ADR-003-vision-streaming.md`](adr/ADR-003-vision-streaming.md): single-owner Ubuntu camera lifecycle, MJPEG MVP (with WebRTC upgrade path), OCR mode control, and `object-fit: contain` bbox alignment.
- [`adr/ADR-004-frontend-state-boundaries.md`](adr/ADR-004-frontend-state-boundaries.md): incremental TypeScript state machine, orthogonal slices, Amap SDK adapter boundary, and deterministic testing strategy.

## Decision Status

- **Approved UX facts:** UI-01–UI-59 (as recorded in `UX_REQUIREMENTS.md`). This pack preserves the original planning baseline; current implementation evidence is in the phase-specific reports.
- **Phase 0 architecture proposals:** ADR-001 through ADR-004 are **proposed engineering contracts** ready for docs-PR review before Phase 1A implementation begins. Phases 1–4 subsequently implemented the state modules, video/Vision services and SQLite navigation sessions on `main`.
- **Still unapproved:** UI-60 (POI search list/map marker linkage). Phase 5 preserves the user-approved light card/dark video direction and existing 340px nominal drawer. Current thresholds/session policy live in implementation/configuration and phase-specific design documents.

## Repo Guardrails

Honor root `AGENTS.md`, `ARCHITECTURE.md`, `DEVELOPMENT.md`, `DATA_POLICY.md`, and existing tests. Keep this docs branch strictly scoped to `docs/amap-frontend-redesign/`; do not touch other worktrees. Documentation must never contain real GPS recordings, API keys, device tokens, or user traces. The backend now includes the independent GPS bus, optional voice, Vision gateway and SQLite navigation sessions. The original docs-only branch constraints above are historical, not instructions to undo those implementations.

## Suggested Execution

1. Review this docs pack and ADR-001–ADR-004 against `main` via a docs-only PR.
2. After PR approval, begin **Phase 1A** (pure state machine & module decoupling, zero visual redesign) in a separate small PR using TDD.
3. Follow with **Phase 1B** (single-map UI interaction refactor and Demo playback bar), then Phase 2 (responsive split + 3D vehicle camera), Phase 3 (camera/Vision streaming), Phase 4 (authoritative backend session recovery), and Phase 5 (visual skin + E2E acceptance).
4. Do not push or open PRs without explicit user approval.

## Phase 5 implementation

- [Design](../superpowers/specs/2026-12-10-amap-phase5-design.md)
- [Implementation plan](../superpowers/plans/2026-12-10-amap-phase5.md)
- [Acceptance matrix and limits](../superpowers/reports/2026-12-10-phase5-acceptance.md)
