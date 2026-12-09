# Phase 4 Navigation Session Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Recover authoritative navigation across browser reload and backend restart.
**Architecture:** stdlib SQLite session store plus isolated FastAPI router; HTTP repository and startup/reconnect coordinator in existing Amap page.
**Tech Stack:** Python sqlite3/Pydantic/FastAPI, TypeScript/Vitest.
**Spec:** docs/superpowers/specs/2026-12-09-navigation-session-design.md

## Global Constraints
Single branch `feature/amap-frontend-phase4`; WGS-84 typed coordinates; no GPS bus changes; no new dependencies; synthetic tests; no raw trajectory persistence.

## Review Focus
Lost responses must not duplicate create/end; stale queued writes must not overwrite another tab; recovery must not replay stale GPS; map retry must not duplicate handlers/instances; persisted route must convert exactly once.

### Task 1: SQLite session API
Files: backend/app/navigation/{models,service}.py, backend/app/api/navigation.py, backend/app/main.py, backend/app/config.py, backend/tests/test_navigation_api.py, backend/tests/test_api_scope.py, .gitignore, docker-compose.yml.
Interfaces: POST /api/navigation/sessions; GET /active and /{id}; PUT /{id}/route; PATCH /{id}/state; POST /{id}/end. Mutations use expected_revision; 409 requires resync. Backend timestamps and 60-minute TTL.
- [x] Write synthetic API tests covering empty discovery, restart recovery, idempotent create, revisions, terminal state, invalid coordinate/route and expiration.
- [x] Run `.venv/bin/pytest tests/test_navigation_api.py -q` from backend; expect missing API failure.
- [x] Implement bounded explicit models, sqlite transaction store and router; wire configuration/volume.
- [x] Run backend suite; expect all pass. Update retired endpoint expectation because navigation now exists.

### Task 2: HTTP repository and deterministic restoration
Files: frontend/src/adapters/navigation-session-repository.ts, frontend/src/adapters/amap-map-adapter.ts, frontend/src/adapters/demo-playback-engine.ts and associated tests.
Interfaces: authoritative session snapshots contain route path/steps, mode/lifecycle, OCR and Demo distance; serialize mutations; never retry stale revisions automatically. Repository errors surface for page recovery.
- [x] Write tests for WGS-84 route round trip, HTTP conflict/queue handling and paused Demo seek.
- [x] Run targeted vitest; expect missing behavior failures.
- [x] Implement minimal repository and route conversion, Demo restore method.
- [x] Run targeted tests and build; expect pass.

### Task 3: Page lifecycle and fault recovery
Files: frontend/src/amap-main.ts, frontend/src/state/navigation-{types,reducer}.ts, frontend/amap.html, frontend/src/amap-style.css, frontend/src/amap-config.ts, frontend/src/__tests__/amap-page.test.ts and SDK loader tests.
Interfaces: restore action rehydrates active session without Start GPS gate; HTTP commits precede local mutations; startup/reconnect single-flight discovery, bounded retry, manual retry. Persist every 5 seconds and on playback/OCR changes. Backend transport status distinct from GPS.
- [x] Extend integration tests with real HTTP fixture server behavior for startup, reload Demo/live, create/end outage, conflict, map failure and reconnect fencing; observe failures.
- [x] Integrate repository, restoration and independent retry UI; retain navigation algorithm/camera isolation.
- [x] Run frontend suite/build and backend suite; expect pass.

### Task 4: Documentation and review
Files: README.md, DEVELOPMENT.md, docs/amap-frontend-redesign/{IMPLEMENTATION_PLAN,STATE_AND_INTERFACE_CONTRACTS}.md.
- [x] Document persistence, TTL, Demo recovery and manual validation.
- [x] Review whole branch against spec, fix significant findings with regression tests, run full suites/build and git diff --check.


## Execution evidence
- All production work stayed in `feature/amap-frontend-phase4` from `origin/main` at `a79e31d`.
- Task 1: new API tests initially failed (missing endpoints), then passed; fresh Python subprocess reads the same SQLite session, and concurrent create/state writes yield one success/one conflict.
- Task 2: repository/route/Demo tests initially failed (missing adapter/restore), then passed; queued writes are fenced after conflicts and route changes.
- Task 3: startup/outage/reload tests initially failed, then passed. Fresh reviewer found seven Important issues; targeted failing tests reproduced delayed idle Live startup, partial map init, LAN crypto compatibility, late GPS response/age, cancel during route commit, and trailing OCR sync. Fixes include camera-token isolation and preserving resumed Demo during delayed map init.
- Final validation commands: backend pytest, frontend vitest/build, docker compose config --quiet, git diff --check. No external API or real trajectory used.
- Builder choices: 60-minute TTL, optimistic multi-tab control, paused Demo, full route storage. These narrow the ADR's open questions; changing them later affects recovery behavior, not GPS contracts.
- Existing untracked scripts/vision_spike/ remained untouched. No remote push or merge.

Final results (2026-12-09): backend `.venv/bin/python -m pytest -q` → 113 passed (two existing dependency deprecation warnings); frontend `npm --prefix frontend test` → 126 passed; `npm --prefix frontend run build` → passed; `docker compose config --quiet` → passed; `git diff --check` → passed. Fresh-process SQLite read test passed. Real Amap networking, iPhone GPS and Ubuntu camera acceptance were not run.
