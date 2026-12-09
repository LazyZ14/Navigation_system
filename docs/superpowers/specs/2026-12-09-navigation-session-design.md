# Phase 4: authoritative navigation sessions

User-approved direction: browser reload and backend process restart recovery using lightweight local SQLite. All work stays on `feature/amap-frontend-phase4`, based on `a79e31d`.

## Architecture and alternatives
Use Python stdlib sqlite3, a dedicated navigation service/router, and a frontend HTTP repository. In-memory storage cannot survive backend restarts; an external SQL server adds unnecessary deployment/dependency costs. GPS contracts and Amap matching stay unchanged. Navigation coordinates are typed WGS-84 objects; adapter conversion occurs at save/restore boundaries.

## Builder decisions
- One active session per vehicle. SQLite transactions enforce create idempotency and optimistic revisions for route/state/end. Ended/expired sessions cannot be resurrected.
- Persist full planned route path and indexed maneuver summaries, not raw GPS history. Cap path at 50,000 vertices and instructions at 5,000 steps. Persist destination, mode, lifecycle, OCR mode, latest progress, and Demo distance.
- Inactivity TTL is 60 minutes, measured with backend UTC. Active browser sync every 5 seconds keeps paused Demo alive. TTL can be configured by environment.
- Demo reload restores its last synchronized distance paused, or arrived if already complete; never auto-plays on reload. Live restore waits for fresh acceptable GPS before positional guidance.
- Tabs may control the same session with optimistic revision checks; conflicts trigger authoritative resync and discard queued stale mutations. No control lease UI.
- Session create/route/end must succeed before corresponding UI commits. Network failure retains current UI and presents retry; progress transport failure freezes unreliable guidance and resyncs before accepting more GPS frames.
- Startup shows skeleton/recovery state until discovery; backend errors never mean idle. Map init and session discovery retry independently with bounded exponential backoff/manual retry. Invalid/missing credentials require explicit retry/configuration.
- Store is a local file excluded from Git; Docker mounts a dedicated persistent volume. No new package or paid service.

## Validation
Use synthetic coordinates and temporary SQLite files. Verify create retry, atomic route replacement, concurrent stale revisions, terminal end, expiration, process recreation, outage/retry, reload races, live/Demo isolation, paused Demo restore, map failure, and the existing normal/unreachable/noisy GPS/throttled deviation suites. Run backend pytest, frontend vitest/build, and diff hygiene. Real hardware and live Amap network checks remain manual.
