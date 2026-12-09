from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
import sqlite3
from uuid import uuid4

from app.navigation.models import CreateSession, ReplaceRoute, Session, UpdateState


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class SessionError(Exception):
    def __init__(self, status: int, code: str):
        self.status = status
        self.code = code


class NavigationSessionService:
    """Each operation opens a connection; SQLite serializes revisions across tabs/workers."""

    def __init__(self, path: str, ttl_s: float = 3600):
        self.path = path
        self.ttl_s = ttl_s

    @contextmanager
    def transaction(self):
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=5)) as db:
            db.execute('CREATE TABLE IF NOT EXISTS navigation_sessions (id TEXT PRIMARY KEY, request_id TEXT UNIQUE NOT NULL, active INTEGER NOT NULL, snapshot TEXT NOT NULL)')
            db.execute('CREATE UNIQUE INDEX IF NOT EXISTS one_active_navigation_session ON navigation_sessions(active) WHERE active = 1')
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT snapshot FROM navigation_sessions WHERE active = 1').fetchone()
            if row:
                session = Session.model_validate_json(row[0])
                if (utcnow() - session.updated_at).total_seconds() >= self.ttl_s:
                    session.lifecycle_state = 'expired'
                    session.revision += 1
                    session.ended_at = utcnow()
                    self.save(db, session)
            try:
                yield db
                db.commit()
            except SessionError:
                db.commit()  # Preserve expiration even when rejecting the requested mutation.
                raise
            except BaseException:
                db.rollback()
                raise

    def save(self, db, session: Session):
        active = session.lifecycle_state not in ('ended', 'expired')
        db.execute('INSERT INTO navigation_sessions VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET active=excluded.active, snapshot=excluded.snapshot',
                   (session.session_id, session.client_request_id, int(active), session.model_dump_json()))

    def active(self) -> Session | None:
        with self.transaction() as db:
            row = db.execute('SELECT snapshot FROM navigation_sessions WHERE active=1').fetchone()
            return Session.model_validate_json(row[0]) if row else None

    def load(self, db, session_id: str) -> Session:
        row = db.execute('SELECT snapshot FROM navigation_sessions WHERE id=?', (session_id,)).fetchone()
        if not row:
            raise SessionError(404, 'session_not_found')
        return Session.model_validate_json(row[0])

    def get(self, session_id: str) -> Session:
        with self.transaction() as db:
            return self.load(db, session_id)

    def create(self, req: CreateSession) -> Session:
        with self.transaction() as db:
            row = db.execute('SELECT snapshot FROM navigation_sessions WHERE request_id=?', (req.client_request_id,)).fetchone()
            if row:
                return Session.model_validate_json(row[0])
            if db.execute('SELECT 1 FROM navigation_sessions WHERE active=1').fetchone():
                raise SessionError(409, 'active_session_exists')
            now = utcnow()
            session = Session(**req.model_dump(), session_id=str(uuid4()), revision=1, target_revision=1,
                              lifecycle_state='navigating', started_at=now, updated_at=now)
            self.save(db, session)
            return session

    def mutate(self, session_id: str, revision: int, operation: str, req=None) -> Session:
        with self.transaction() as db:
            session = self.load(db, session_id)
            if operation == 'end' and session.lifecycle_state == 'ended':
                return session  # Lost end responses are safe to retry.
            if session.lifecycle_state in ('ended', 'expired') or session.revision != revision:
                raise SessionError(409, 'revision_conflict')
            if operation == 'route':
                assert isinstance(req, ReplaceRoute)
                if req.destination != session.destination:
                    session.target_revision += 1
                session.destination, session.route_id, session.route = req.destination, req.route_id, req.route
                session.progress = type(session.progress)()
                session.demo_distance_m = 0
                session.lifecycle_state = 'navigating'
            elif operation == 'state':
                assert isinstance(req, UpdateState)
                if session.mode == 'live' and (req.lifecycle_state == 'paused_demo' or req.demo_distance_m is not None):
                    raise SessionError(422, 'demo_state_on_live_session')
                if req.demo_distance_m is not None and req.demo_distance_m > session.route.total_distance_m + 1:
                    raise SessionError(422, 'demo_distance_out_of_route')
                for key, value in req.model_dump(exclude_none=True, exclude={'expected_revision'}).items():
                    setattr(session, key, getattr(req, key))
            elif operation == 'end':
                session.lifecycle_state = 'ended'
                session.ended_at = utcnow()
            session.revision += 1
            session.updated_at = utcnow()
            self.save(db, session)
            return session
