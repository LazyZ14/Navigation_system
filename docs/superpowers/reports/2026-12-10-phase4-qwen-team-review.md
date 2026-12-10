# Phase 4 Team Review and Fix

Generated: 2026-12-10. Target: PR #11, `origin/main...2177150`, on `feature/amap-frontend-phase4`.

## Team and method

Three independent read-only `code-reviewer` agents were launched through Claude Code with the user's configured `qwen3.7-max[1m]` model, following the team skill. The user explicitly approved Qwen after the configured provider rejected a direct Claude model request. No Claude-model review is claimed. Codex precheck was not enabled (three requested reviewers only); the coordinating agent verified the findings and implemented the fix.

| Agent | Focus | Result | Runtime |
| --- | --- | --- | --- |
| qwen-1 | SQLite transactions, lifecycle, API/security and deployment | No reproducible BLOCKER/MAJOR; two MINOR/NIT observations | 213.7 s |
| qwen-2 | HTTP repository, mutation queues, startup/reload/conflicts | No BLOCKER/MAJOR; two MINOR observations | 272.2 s |
| qwen-3 | GPS/map/Vision, coordinates and recovery integration | No reproducible findings | 121.5 s |

The agents had Read/Glob/Grep tools only and did not edit source. Raw review outputs, prompts and the pinned diff remain under ignored `.superpowers/team-phase4-2026-12-10/`. Local `scripts/vision_spike/` was excluded and remained untouched.

## Findings and dispositions

| Source | Observation | Verification and disposition |
| --- | --- | --- |
| qwen-1, MINOR | A future refactor could nest schema migration and transaction BEGIN calls | Not a current defect: `_ensure_initialized` finishes migration before the outer BEGIN. No speculative transaction abstraction added. |
| qwen-1, NIT | Cache-Control appears twice for empty active-session discovery | The typed 200 response and explicit 204 Response are different objects; both need no-store. Removing either header assignment would weaken one response path. No change. |
| qwen-2, MINOR | Demo can roll back up to five seconds after a failed progress sync and authoritative resync | Matches the approved last-successfully-synchronized recovery policy; restoring unacknowledged browser progress could overwrite another tab's authority. Accepted design tradeoff, not changed. |
| qwen-2, MINOR | A timer might run between clearing sessionBusy and synchronous end cleanup | Not reproducible: JavaScript timers cannot interleave a synchronous continuation. The retained terminal repository snapshot also prevents resurrection, and a new create replaces it. No change. |
| Coordinator, MAJOR | Reloading an arrived live session resets the controller's arrived state and restarts off-route checks | Reproduced with synthetic GPS: after restoring arrived_nearby, three distant fixes caused an extra route search. Fixed by passing the authoritative arrived flag when restoring the active route. New routes keep the existing false default. |

## Fix evidence

The new page regression `preserves arrived live navigation across reload without restarting off-route checks` failed before the fix (two route searches instead of one). After the controller and restoration-call changes, the same test and both navigation page/controller suites passed (60 tests). The test also verifies that the arrival notice remains visible.

No new dependencies, raw GPS persistence, GPS API changes, navigation modes, or unrelated refactoring were introduced.

## Validation

Baseline: backend 124 tests and frontend 138 tests passed before fixes.

Final verification:
- `backend/.venv/bin/python -m pytest -q` (from `backend`, using `.venv/bin/python`) — 124 passed; two existing dependency deprecation warnings.
- `npm --prefix frontend test` — 139 passed across 16 files.
- `npm --prefix frontend run build` — passed (TypeScript and Vite).
- `docker compose config --quiet` — passed.
- `git diff --check` — passed.

Only the coordinator's confirmed arrival-state regression required a production fix. All three reviewer runs completed successfully with no permission denials.

## Limits

These are code reviews with synthetic tests, not real-world driving acceptance. iPhone GPS, Ubuntu camera hardware and online Amap behavior still require manual validation. Recovery deliberately uses acknowledged progress and may lose up to roughly five seconds of unsynchronized Demo progress.
