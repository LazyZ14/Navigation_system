from __future__ import annotations

from contextlib import closing, contextmanager
from datetime import datetime, timezone
import os
from pathlib import Path
import sqlite3
import threading
from uuid import uuid4

from app.navigation.models import (
    CreateSession,
    ReplaceRoute,
    Session,
    SessionContextPayload,
    SessionStateAck,
    UpdateState,
)

_SCHEMA_LOCK = threading.Lock()
_INITIALIZED_DBS: set[tuple[str, int, int]] = set()


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _to_ack(session: Session) -> SessionStateAck:
    return SessionStateAck(**{field: getattr(session, field) for field in SessionStateAck.model_fields})


def _to_context(session: Session) -> SessionContextPayload:
    return SessionContextPayload(destination=session.destination, route=session.route)


def _build_session(meta_json: str, context_json: str) -> Session:
    ack = SessionStateAck.model_validate_json(meta_json)
    ctx = SessionContextPayload.model_validate_json(context_json)
    return Session(
        **{field: getattr(ack, field) for field in SessionStateAck.model_fields},
        destination=ctx.destination,
        route=ctx.route,
    )


class SessionError(Exception):
    def __init__(self, status: int, code: str, session: Session | SessionStateAck | None = None):
        self.status = status
        self.code = code
        self.session = session


class NavigationSessionService:
    """Each operation opens a connection; SQLite serializes revisions across tabs/workers."""

    def __init__(self, path: str, ttl_s: float = 3600):
        normalized = path.strip() if isinstance(path, str) else ''
        if not normalized or normalized.lower() == ':memory:':
            raise ValueError('navigation database path must be a non-empty filesystem path')
        self.path = normalized
        self.ttl_s = ttl_s

    def _ensure_initialized(self, db: sqlite3.Connection) -> None:
        resolved = str(Path(self.path).resolve())
        try:
            st = os.stat(self.path)
            cache_key = (resolved, st.st_dev, st.st_ino)
        except OSError:
            cache_key = None

        with _SCHEMA_LOCK:
            if cache_key is not None and cache_key in _INITIALIZED_DBS:
                return
            db.execute('PRAGMA journal_mode=WAL')
            db.execute('PRAGMA synchronous=NORMAL')
            cols = {row[1] for row in db.execute('PRAGMA table_info(navigation_sessions)').fetchall()}
            if not cols:
                db.execute(
                    'CREATE TABLE IF NOT EXISTS navigation_sessions ('
                    'id TEXT PRIMARY KEY, '
                    'request_id TEXT UNIQUE NOT NULL, '
                    'active INTEGER NOT NULL, '
                    'mode TEXT NOT NULL, '
                    'updated_at TEXT NOT NULL, '
                    'route_total_distance_m REAL NOT NULL, '
                    'route_step_count INTEGER NOT NULL, '
                    'meta_json TEXT NOT NULL, '
                    'context_json TEXT NOT NULL)'
                )
                db.execute(
                    'CREATE UNIQUE INDEX IF NOT EXISTS one_active_navigation_session '
                    'ON navigation_sessions(active) WHERE active = 1'
                )
            elif 'snapshot' in cols and 'meta_json' not in cols:
                db.execute('BEGIN IMMEDIATE')
                legacy_rows = db.execute('SELECT snapshot FROM navigation_sessions').fetchall()
                db.execute('DROP INDEX IF EXISTS one_active_navigation_session')
                db.execute('ALTER TABLE navigation_sessions RENAME TO navigation_sessions_legacy')
                db.execute(
                    'CREATE TABLE navigation_sessions ('
                    'id TEXT PRIMARY KEY, '
                    'request_id TEXT UNIQUE NOT NULL, '
                    'active INTEGER NOT NULL, '
                    'mode TEXT NOT NULL, '
                    'updated_at TEXT NOT NULL, '
                    'route_total_distance_m REAL NOT NULL, '
                    'route_step_count INTEGER NOT NULL, '
                    'meta_json TEXT NOT NULL, '
                    'context_json TEXT NOT NULL)'
                )
                db.execute(
                    'CREATE UNIQUE INDEX one_active_navigation_session '
                    'ON navigation_sessions(active) WHERE active = 1'
                )
                for (snap_json,) in legacy_rows:
                    session = Session.model_validate_json(snap_json)
                    self.save_full(db, session)
                db.execute('DROP TABLE navigation_sessions_legacy')
                db.commit()

            st_after = os.stat(self.path)
            _INITIALIZED_DBS.add((resolved, st_after.st_dev, st_after.st_ino))

    @contextmanager
    def transaction(self, expired_live_ids: list[str] | None = None):
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=5)) as db:
            self._ensure_initialized(db)
            db.execute('BEGIN IMMEDIATE')
            now = utcnow()
            row = db.execute(
                'SELECT id, mode, updated_at, meta_json FROM navigation_sessions WHERE active = 1'
            ).fetchone()
            if row:
                row_id, row_mode, updated_at_raw, meta_json = row
                updated_at = datetime.fromisoformat(updated_at_raw)
                if (now - updated_at).total_seconds() >= self.ttl_s:
                    ack = SessionStateAck.model_validate_json(meta_json)
                    ack.lifecycle_state = 'expired'
                    ack.revision += 1
                    ack.ended_at = now
                    ack.updated_at = now
                    self.save_meta(db, ack)
                    if row_mode == 'live' and expired_live_ids is not None:
                        expired_live_ids.append(row_id)
            try:
                yield db, now
                db.commit()
            except SessionError:
                db.commit()  # Preserve expiration even when rejecting the requested mutation.
                raise
            except BaseException:
                db.rollback()
                raise

    def save_full(self, db: sqlite3.Connection, session: Session) -> None:
        ack = _to_ack(session)
        ctx = _to_context(session)
        active = int(session.lifecycle_state not in ('ended', 'expired'))
        db.execute(
            'INSERT INTO navigation_sessions '
            '(id, request_id, active, mode, updated_at, route_total_distance_m, route_step_count, meta_json, context_json) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) '
            'ON CONFLICT(id) DO UPDATE SET '
            'active=excluded.active, '
            'updated_at=excluded.updated_at, '
            'route_total_distance_m=excluded.route_total_distance_m, '
            'route_step_count=excluded.route_step_count, '
            'meta_json=excluded.meta_json, '
            'context_json=excluded.context_json',
            (
                session.session_id,
                session.client_request_id,
                active,
                session.mode,
                session.updated_at.isoformat(),
                session.route.total_distance_m,
                len(session.route.steps),
                ack.model_dump_json(),
                ctx.model_dump_json(),
            ),
        )

    def save_meta(self, db: sqlite3.Connection, ack: SessionStateAck) -> None:
        active = int(ack.lifecycle_state not in ('ended', 'expired'))
        db.execute(
            'UPDATE navigation_sessions SET active = ?, updated_at = ?, meta_json = ? WHERE id = ?',
            (active, ack.updated_at.isoformat(), ack.model_dump_json(), ack.session_id),
        )

    def active(self, expired_live_ids: list[str] | None = None) -> Session | None:
        with self.transaction(expired_live_ids=expired_live_ids) as (db, _now):
            row = db.execute(
                'SELECT meta_json, context_json FROM navigation_sessions WHERE active = 1'
            ).fetchone()
            return _build_session(row[0], row[1]) if row else None

    def _load_full(self, db: sqlite3.Connection, session_id: str) -> Session:
        row = db.execute(
            'SELECT meta_json, context_json FROM navigation_sessions WHERE id = ?',
            (session_id,),
        ).fetchone()
        if not row:
            raise SessionError(404, 'session_not_found')
        return _build_session(row[0], row[1])

    def _load_meta(self, db: sqlite3.Connection, session_id: str) -> tuple[SessionStateAck, float, int]:
        row = db.execute(
            'SELECT meta_json, route_total_distance_m, route_step_count '
            'FROM navigation_sessions WHERE id = ?',
            (session_id,),
        ).fetchone()
        if not row:
            raise SessionError(404, 'session_not_found')
        return SessionStateAck.model_validate_json(row[0]), float(row[1]), int(row[2])

    def get(self, session_id: str, expired_live_ids: list[str] | None = None) -> Session:
        with self.transaction(expired_live_ids=expired_live_ids) as (db, _now):
            return self._load_full(db, session_id)

    def create(self, req: CreateSession, expired_live_ids: list[str] | None = None) -> Session:
        with self.transaction(expired_live_ids=expired_live_ids) as (db, now):
            row = db.execute(
                'SELECT meta_json, context_json FROM navigation_sessions WHERE request_id = ?',
                (req.client_request_id,),
            ).fetchone()
            if row:
                existing = _build_session(row[0], row[1])
                if existing.mode != req.mode:
                    raise SessionError(409, 'idempotency_key_conflict', existing)
                return existing
            active_row = db.execute(
                'SELECT meta_json, context_json FROM navigation_sessions WHERE active = 1'
            ).fetchone()
            if active_row:
                raise SessionError(409, 'active_session_exists', _build_session(active_row[0], active_row[1]))
            session = Session(
                **req.model_dump(),
                session_id=str(uuid4()),
                revision=1,
                target_revision=1,
                lifecycle_state='navigating',
                started_at=now,
                updated_at=now,
            )
            self.save_full(db, session)
            return session

    def _ensure_mutable(self, current: Session | SessionStateAck, expected_revision: int) -> None:
        if current.lifecycle_state == 'ended':
            raise SessionError(409, 'session_ended', current)
        if current.lifecycle_state == 'expired':
            raise SessionError(409, 'session_expired', current)
        if current.revision != expected_revision:
            raise SessionError(409, 'revision_conflict', current)

    def replace_route(
        self,
        session_id: str,
        revision: int,
        req: ReplaceRoute,
        expired_live_ids: list[str] | None = None,
    ) -> Session:
        with self.transaction(expired_live_ids=expired_live_ids) as (db, now):
            session = self._load_full(db, session_id)
            self._ensure_mutable(session, revision)
            if req.destination != session.destination:
                session.target_revision += 1
            session.destination = req.destination
            session.route_id = req.route_id
            session.route = req.route
            session.progress = type(session.progress)()
            session.demo_distance_m = 0
            session.lifecycle_state = 'navigating'
            session.revision += 1
            session.updated_at = now
            self.save_full(db, session)
            return session

    def update_state(
        self,
        session_id: str,
        revision: int,
        req: UpdateState,
        expired_live_ids: list[str] | None = None,
    ) -> SessionStateAck:
        with self.transaction(expired_live_ids=expired_live_ids) as (db, now):
            ack, total_distance_m, step_count = self._load_meta(db, session_id)
            self._ensure_mutable(ack, revision)
            if ack.mode == 'live' and (req.lifecycle_state == 'paused_demo' or req.demo_distance_m is not None):
                raise SessionError(422, 'demo_state_on_live_session')
            if ack.mode == 'demo' and req.ocr_control in ('on', 'off'):
                raise SessionError(422, 'ocr_control_on_demo_session')
            if req.demo_distance_m is not None and req.demo_distance_m > total_distance_m + 1:
                raise SessionError(422, 'demo_distance_out_of_route')
            if req.progress is not None and req.progress.maneuver is not None:
                step_index = req.progress.maneuver.step_index
                if step_index is not None and step_index >= step_count:
                    raise SessionError(422, 'invalid_step_index')
            if req.lifecycle_state is not None:
                ack.lifecycle_state = req.lifecycle_state
            if req.progress is not None:
                ack.progress = req.progress
            if req.demo_distance_m is not None:
                ack.demo_distance_m = req.demo_distance_m
            if req.ocr_control is not None:
                ack.ocr_control = req.ocr_control
            ack.revision += 1
            ack.updated_at = now
            self.save_meta(db, ack)
            return ack

    def end(
        self,
        session_id: str,
        revision: int,
        expired_live_ids: list[str] | None = None,
    ) -> SessionStateAck:
        with self.transaction(expired_live_ids=expired_live_ids) as (db, now):
            ack, _total_distance_m, _step_count = self._load_meta(db, session_id)
            if ack.lifecycle_state == 'ended':
                return ack  # Lost end responses are safe to retry.
            self._ensure_mutable(ack, revision)
            ack.lifecycle_state = 'ended'
            ack.ended_at = now
            ack.revision += 1
            ack.updated_at = now
            self.save_meta(db, ack)
            return ack
