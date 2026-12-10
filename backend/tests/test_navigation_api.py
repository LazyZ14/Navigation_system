from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.main import app


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv('NAVIGATION_DB_PATH', str(tmp_path / 'sessions.sqlite3'))
    with TestClient(app) as client:
        yield client


def payload(key='request-1', mode='demo'):
    return {
        'client_request_id': key, 'mode': mode,
        'destination': {'poi_id': 'synthetic', 'name': '测试终点', 'position': {'lat': 22.3, 'lon': 113.6}},
        'route_id': 'route-1',
        'route': {
            'path': [{'lat': 22.3, 'lon': 113.5}, {'lat': 22.3, 'lon': 113.6}],
            'steps': [{'index': 0, 'instruction': '直行', 'start_distance_m': 0, 'end_distance_m': 1000}],
            'total_distance_m': 1000, 'total_duration_s': 100,
        },
    }


def test_create_is_idempotent_and_survives_service_recreation(client):
    assert client.get('/api/navigation/sessions/active').status_code == 204
    created = client.post('/api/navigation/sessions', json=payload())
    assert created.status_code == 200
    session = created.json()
    assert session['revision'] == 1
    assert client.post('/api/navigation/sessions', json=payload()).json() == session
    conflict = client.post('/api/navigation/sessions', json=payload('other'))
    assert conflict.status_code == 409
    assert conflict.json()['detail']['code'] == 'active_session_exists'
    assert conflict.json()['detail']['session']['session_id'] == session['session_id']
    # A new client/store connection reads the same on-disk authority.
    with TestClient(app) as restarted:
        assert restarted.get('/api/navigation/sessions/active').json() == session
    assert session['route']['path'][0] == {'lat': 22.3, 'lon': 113.5}


def test_revision_route_state_and_terminal_end(client):
    session = client.post('/api/navigation/sessions', json=payload()).json()
    url = '/api/navigation/sessions/' + session['session_id']
    update = {k: payload()[k] for k in ('destination', 'route_id', 'route')}
    update['expected_revision'] = 1
    update['destination']['name'] = '新终点'
    changed = client.put(url + '/route', json=update).json()
    assert changed['revision'] == 2
    assert changed['target_revision'] == 2
    stale_route = client.put(url + '/route', json=update)
    assert stale_route.status_code == 409
    assert stale_route.json()['detail']['code'] == 'revision_conflict'
    assert stale_route.json()['detail']['session']['revision'] == 2
    state = {'expected_revision': 2, 'lifecycle_state': 'paused_demo', 'demo_distance_m': 200, 'ocr_control': 'auto'}
    state_ack = client.patch(url + '/state', json=state).json()
    assert state_ack['revision'] == 3
    assert state_ack['demo_distance_m'] == 200
    assert 'route' not in state_ack
    assert client.post(url + '/end', json={'expected_revision': 2}).status_code == 409
    ended = client.post(url + '/end', json={'expected_revision': 3}).json()
    assert ended['lifecycle_state'] == 'ended'
    assert 'route' not in ended
    assert client.post(url + '/end', json={'expected_revision': 3}).status_code == 200
    post_end = client.patch(url + '/state', json=state)
    assert post_end.status_code == 409
    assert post_end.json()['detail']['code'] == 'session_ended'
    assert post_end.json()['detail']['session']['lifecycle_state'] == 'ended'
    assert client.get('/api/navigation/sessions/active').status_code == 204
    assert client.post('/api/navigation/sessions', json=payload()).json()['lifecycle_state'] == 'ended'
    assert client.post('/api/navigation/sessions', json=payload('new')).status_code == 200


def test_expiration_and_no_resurrection(client, monkeypatch):
    import app.navigation.service as service
    session = client.post('/api/navigation/sessions', json=payload(mode='live')).json()
    future = datetime.now(timezone.utc) + timedelta(hours=2)
    monkeypatch.setattr(service, 'utcnow', lambda: future)
    url = '/api/navigation/sessions/' + session['session_id']
    expired_patch = client.patch(url + '/state', json={'expected_revision': 1})
    assert expired_patch.status_code == 409
    assert expired_patch.json()['detail']['code'] == 'session_expired'
    assert expired_patch.json()['detail']['session']['lifecycle_state'] == 'expired'
    assert client.get('/api/navigation/sessions/active').status_code == 204
    assert client.get(url).json()['lifecycle_state'] == 'expired'
    assert client.patch(url + '/state', json={'expected_revision': 1}).status_code == 409


@pytest.mark.parametrize(
    'change',
    [
        'coordinate',
        'empty_route',
        'nonfinite',
        'extra',
        'gcj',
        'zero_route',
        'identical_path',
        'bad_step_index',
        'bad_step_order',
        'blank_request_id',
        'blank_dest_name',
        'oversized_steps',
    ],
)
def test_rejects_invalid_input(client, change):
    body = payload()
    if change == 'coordinate':
        body['destination']['position']['lat'] = 91
    elif change == 'empty_route':
        body['route']['path'] = []
    elif change == 'nonfinite':
        body['route']['total_distance_m'] = 'NaN'
    elif change == 'extra':
        body['device_token'] = 'unaccepted'
    elif change == 'gcj':
        body['destination']['position']['crs'] = 'GCJ-02'
    elif change == 'zero_route':
        body['route']['total_distance_m'] = 0
    elif change == 'identical_path':
        body['route']['path'] = [{'lat': 22.3, 'lon': 113.5}, {'lat': 22.3, 'lon': 113.5}]
    elif change == 'bad_step_index':
        body['route']['steps'] = [
            {'index': 0, 'instruction': '直行', 'start_distance_m': 0, 'end_distance_m': 500},
            {'index': 2, 'instruction': '右转', 'start_distance_m': 500, 'end_distance_m': 1000},
        ]
    elif change == 'bad_step_order':
        body['route']['steps'] = [
            {'index': 0, 'instruction': '直行', 'start_distance_m': 0, 'end_distance_m': 600},
            {'index': 1, 'instruction': '右转', 'start_distance_m': 500, 'end_distance_m': 1000},
        ]
    elif change == 'blank_request_id':
        body['client_request_id'] = '   '
    elif change == 'blank_dest_name':
        body['destination']['name'] = '   '
    elif change == 'oversized_steps':
        body['route']['steps'] = [
            {'index': i, 'instruction': '路' * 1900, 'start_distance_m': i * 5, 'end_distance_m': (i + 1) * 5}
            for i in range(110)
        ]
    assert client.post('/api/navigation/sessions', json=body).status_code == 422


def test_live_and_demo_isolation_and_bounds(client):
    live = client.post('/api/navigation/sessions', json=payload(key='live-req', mode='live')).json()
    live_url = '/api/navigation/sessions/' + live['session_id']
    assert client.patch(live_url + '/state', json={'expected_revision': 1, 'lifecycle_state': 'paused_demo'}).status_code == 422
    assert client.patch(live_url + '/state', json={'expected_revision': 1, 'demo_distance_m': 10}).status_code == 422
    assert client.patch(live_url + '/state', json={'expected_revision': 1, 'progress': {'maneuver': {'instruction': '直行', 'step_index': 2}}}).status_code == 422
    assert client.post(live_url + '/end', json={'expected_revision': 1}).status_code == 200

    demo = client.post('/api/navigation/sessions', json=payload(key='demo-req', mode='demo')).json()
    demo_url = '/api/navigation/sessions/' + demo['session_id']
    assert client.patch(demo_url + '/state', json={'expected_revision': 1, 'ocr_control': 'off'}).status_code == 422
    assert client.patch(demo_url + '/state', json={'expected_revision': 1, 'ocr_control': 'on'}).status_code == 422
    assert client.patch(demo_url + '/state', json={'expected_revision': 1, 'ocr_control': 'auto'}).status_code == 200
    assert client.patch(demo_url + '/state', json={'expected_revision': 2, 'demo_distance_m': 1005}).status_code == 422


def test_concurrent_create_and_stale_mutations_are_atomic(client):
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda key: client.post('/api/navigation/sessions', json=payload(key, mode='live')), ['one', 'two']))
    assert sorted(r.status_code for r in results) == [200, 409]
    session = next(r.json() for r in results if r.status_code == 200)
    url = '/api/navigation/sessions/' + session['session_id'] + '/state'
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda mode: client.patch(url, json={'expected_revision': 1, 'ocr_control': mode}), ['on', 'off']))
    assert sorted(r.status_code for r in results) == [200, 409]


def test_vision_token_does_not_block_navigation_but_cross_origin_is_rejected(client, monkeypatch):
    monkeypatch.setenv('VISION_ACCESS_TOKEN', 'synthetic-camera-only-token')
    assert client.get('/api/navigation/sessions/active').status_code == 204
    assert client.post('/api/navigation/sessions', json=payload(), headers={'Origin': 'https://untrusted.invalid'}).status_code == 403


def test_sqlite_session_is_readable_by_a_fresh_python_process(client):
    import os
    from pathlib import Path
    import subprocess
    import sys
    session = client.post('/api/navigation/sessions', json=payload()).json()
    result = subprocess.run(
        [sys.executable, '-c', 'from app.config import get_settings; from app.navigation.service import NavigationSessionService; print(NavigationSessionService(get_settings().navigation_db_path).active().session_id)'],
        cwd=Path(__file__).resolve().parents[1], env=os.environ.copy(), capture_output=True, text=True, check=True,
    )
    assert result.stdout.strip() == session['session_id']


def test_live_ttl_expiration_and_live_end_release_vision_manager(client, monkeypatch):
    from app.api.vision import get_vision_stream_manager
    import app.navigation.service as service

    released: list[str | None] = []

    class _StubVisionManager:
        async def release(self, session_id: str | None = None):
            released.append(session_id)

    app.dependency_overrides[get_vision_stream_manager] = lambda: _StubVisionManager()
    try:
        demo = client.post('/api/navigation/sessions', json=payload(key='demo-1', mode='demo')).json()
        assert client.post(f"/api/navigation/sessions/{demo['session_id']}/end", json={'expected_revision': 1}).status_code == 200
        assert released == []

        live = client.post('/api/navigation/sessions', json=payload(key='live-1', mode='live')).json()
        assert client.post(f"/api/navigation/sessions/{live['session_id']}/end", json={'expected_revision': 1}).status_code == 200
        assert released == [live['session_id']]

        released.clear()
        t0 = datetime(2026, 12, 9, 8, 0, tzinfo=timezone.utc)
        monkeypatch.setattr(service, 'utcnow', lambda: t0)
        live_ttl = client.post('/api/navigation/sessions', json=payload(key='live-2', mode='live')).json()
        monkeypatch.setattr(service, 'utcnow', lambda: t0 + timedelta(hours=2))
        # Expiry discovered via POST /end returning 409 must STILL release the live camera.
        end_expired = client.post(f"/api/navigation/sessions/{live_ttl['session_id']}/end", json={'expected_revision': 1})
        assert end_expired.status_code == 409
        assert end_expired.json()['detail']['code'] == 'session_expired'
        assert released == [live_ttl['session_id']]

        # Expiry discovered while creating a Demo session must also release previous live camera.
        released.clear()
        monkeypatch.setattr(service, 'utcnow', lambda: t0)
        live_ttl2 = client.post('/api/navigation/sessions', json=payload(key='live-3', mode='live')).json()
        monkeypatch.setattr(service, 'utcnow', lambda: t0 + timedelta(hours=2))
        new_demo = client.post('/api/navigation/sessions', json=payload(key='demo-2', mode='demo'))
        assert new_demo.status_code == 200
        assert released == [live_ttl2['session_id']]
    finally:
        app.dependency_overrides.pop(get_vision_stream_manager, None)


def test_create_idempotency_rejects_mismatched_mode(client):
    created = client.post('/api/navigation/sessions', json=payload(key='shared-key', mode='demo')).json()
    conflict = client.post('/api/navigation/sessions', json=payload(key='shared-key', mode='live'))
    assert conflict.status_code == 409
    assert conflict.json()['detail']['code'] == 'idempotency_key_conflict'
    assert conflict.json()['detail']['session']['session_id'] == created['session_id']


def test_same_destination_reroute_preserves_target_revision_and_unknown_404(client):
    session = client.post('/api/navigation/sessions', json=payload()).json()
    url = '/api/navigation/sessions/' + session['session_id']
    update = {k: payload()[k] for k in ('destination', 'route_id', 'route')}
    update['expected_revision'] = 1
    update['route_id'] = 'route-rerouted'
    changed = client.put(url + '/route', json=update)
    assert changed.status_code == 200
    assert changed.json()['revision'] == 2
    assert changed.json()['target_revision'] == 1

    for method, suffix, body in [
        ('get', '/nonexistent', None),
        ('put', '/nonexistent/route', update),
        ('patch', '/nonexistent/state', {'expected_revision': 1}),
        ('post', '/nonexistent/end', {'expected_revision': 1}),
    ]:
        res = getattr(client, method)('/api/navigation/sessions' + suffix, **({'json': body} if body else {}))
        assert res.status_code == 404
        assert res.json()['detail']['code'] == 'session_not_found'


def test_mid_transaction_fault_rolls_back_sqlite(client, monkeypatch):
    from app.config import get_settings
    from app.navigation.models import ReplaceRoute
    import app.navigation.service as service

    session = client.post('/api/navigation/sessions', json=payload()).json()
    orig_save_full = service.NavigationSessionService.save_full

    def broken_save(self, db, sess):
        orig_save_full(self, db, sess)
        raise RuntimeError('simulated mid-transaction failure')

    monkeypatch.setattr(service.NavigationSessionService, 'save_full', broken_save)
    update = {k: payload()[k] for k in ('destination', 'route_id', 'route')}
    update['expected_revision'] = 1
    update['destination']['name'] = '不应提交的终点'
    with pytest.raises(RuntimeError, match='simulated mid-transaction failure'):
        service.NavigationSessionService(get_settings().navigation_db_path).replace_route(
            session['session_id'], 1, ReplaceRoute(**update)
        )

    latest = client.get('/api/navigation/sessions/active').json()
    assert latest['revision'] == 1
    assert latest['destination']['name'] == '测试终点'


def test_navigation_config_body_limit_and_deploy_guards(client, monkeypatch):
    from app.config import get_settings
    from app.navigation.service import NavigationSessionService

    monkeypatch.setenv('NAVIGATION_DB_PATH', '   ')
    assert get_settings().navigation_db_path == 'data/navigation/sessions.sqlite3'
    for bad in ('', '   ', ':memory:'):
        with pytest.raises(ValueError):
            NavigationSessionService(bad)

    for raw, expected in [(None, 3600.0), ('120', 120.0), ('10', 3600.0), ('NaN', 3600.0), ('bad', 3600.0)]:
        if raw is None:
            monkeypatch.delenv('NAVIGATION_SESSION_TTL_S', raising=False)
        else:
            monkeypatch.setenv('NAVIGATION_SESSION_TTL_S', raw)
        assert get_settings().navigation_session_ttl_s == expected

    oversized = (' ' * (6 * 1024 * 1024 + 128)).encode('utf-8')
    res = client.post('/api/navigation/sessions', content=oversized, headers={'Content-Type': 'application/json'})
    assert res.status_code == 413
    assert res.json()['detail']['code'] == 'payload_too_large'

    from pathlib import Path
    root = Path(__file__).resolve().parents[2]
    nginx_conf = (root / 'frontend' / 'nginx.conf').read_text(encoding='utf-8')
    assert 'client_max_body_size 6m;' in nginx_conf
    assert 'proxy_set_header Host $http_host;' in nginx_conf
    compose = (root / 'docker-compose.yml').read_text(encoding='utf-8')
    assert 'VISION_ALLOWED_ORIGINS' in compose
