# Amap Web Frontend Redesign — Planning Index

Status: **Approved UX baseline; planning only**  
Target repository: `LazyZ14/Navigation_system`  
Target documentation branch: `docs/amap-frontend-redesign-plan`  
Implementation branch (proposed): `feature/amap-frontend-redesign`

## Scope

Keep the existing **Amap JS API v2 Web frontend**. Do not revive Qt/QML, MapLibre, OSM/OSRM, or the retired offline navigation stack. Real-time navigation uses real iPhone/GNSS GPS, the Amap map, and (after implementation) an Ubuntu camera/Vision AR pane. Demo uses synthetic navigation positions and a **single map**, without camera or OCR. The 59 confirmed decisions are consolidated in `UX_REQUIREMENTS.md`. UI-60 (POI search list/map marker linkage) remains **unconfirmed** and must not be treated as approved.

## Documents

- [`UX_REQUIREMENTS.md`](UX_REQUIREMENTS.md): product behavior and decisions UI-01 through UI-59, organized by feature and supported by a decision ledger.
- [`STATE_AND_INTERFACE_CONTRACTS.md`](STATE_AND_INTERFACE_CONTRACTS.md): state-machine expectations, failure paths, candidate interface contracts and module separation.
- [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md): actual repository baseline, gaps, phased engineering plan, risks, acceptance tests, and decision gates.

## Decision status

- Approved: UI-01–UI-59 (as recorded in the design conversation). This pack is a consolidation, **not an implemented feature**.
- Not approved: UI-60 POI search-result/list/map linkage; exact CSS, animations, pixel dimensions, GPS quality thresholds, OCR distance thresholds, arrival thresholds, and streaming transport.
- Proposed technical architecture and implementation phases are **recommendations pending engineering review**, not already-approved UX facts.

## Repo guardrails

Honor root `AGENTS.md`, `ARCHITECTURE.md`, `DEVELOPMENT.md`, `DATA_POLICY.md`, and existing tests. Avoid changes outside `docs/amap-frontend-redesign/` on the docs-only branch; do not touch user worktrees. Documentation should not contain real GPS recordings, API keys, device tokens, or user traces. Existing source documentation states that backend is a GPS bus, **not a persistent navigation session backend**; refresh restoration requires new work and must not be described as already available.

## Suggested execution

1. Review documents against actual current `main` and any repository instruction files.
2. Create/update the docs-only branch; commit **docs only** and request review before feature work.
3. Implement using separate small PRs in dependency order, tests first; do not attempt all UI-01–59 in one PR.
4. Do not push an implementation branch automatically without user approval.
