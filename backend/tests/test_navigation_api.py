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
    assert client.post('/api/navigation/sessions', json=payload('other')).status_code == 409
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
    assert client.put(url + '/route', json=update).status_code == 409
    state = {'expected_revision': 2, 'lifecycle_state': 'paused_demo', 'demo_distance_m': 200, 'ocr_control': 'off'}
    changed = client.patch(url + '/state', json=state).json()
    assert changed['revision'] == 3
    assert changed['demo_distance_m'] == 200
    assert client.post(url + '/end', json={'expected_revision': 2}).status_code == 409
    assert client.post(url + '/end', json={'expected_revision': 3}).json()['lifecycle_state'] == 'ended'
    assert client.post(url + '/end', json={'expected_revision': 3}).status_code == 200
    assert client.patch(url + '/state', json=state).status_code == 409
    assert client.get('/api/navigation/sessions/active').status_code == 204
    assert client.post('/api/navigation/sessions', json=payload()).json()['lifecycle_state'] == 'ended'
    assert client.post('/api/navigation/sessions', json=payload('new')).status_code == 200


def test_expiration_and_no_resurrection(client, monkeypatch):
    import app.navigation.service as service
    session = client.post('/api/navigation/sessions', json=payload(mode='live')).json()
    future = datetime.now(timezone.utc) + timedelta(hours=2)
    monkeypatch.setattr(service, 'utcnow', lambda: future)
    url = '/api/navigation/sessions/' + session['session_id']
    assert client.patch(url + '/state', json={'expected_revision': 1}).status_code == 409
    assert client.get('/api/navigation/sessions/active').status_code == 204
    assert client.get(url).json()['lifecycle_state'] == 'expired'
    assert client.patch(url + '/state', json={'expected_revision': 1}).status_code == 409


@pytest.mark.parametrize('change', ['coordinate', 'empty_route', 'nonfinite', 'extra', 'gcj', 'zero_route'])
def test_rejects_invalid_input(client, change):
    body = payload()
    if change == 'coordinate': body['destination']['position']['lat'] = 91
    if change == 'empty_route': body['route']['path'] = []
    if change == 'nonfinite': body['route']['total_distance_m'] = 'NaN'
    if change == 'extra': body['device_token'] = 'unaccepted'
    if change == 'gcj': body['destination']['position']['crs'] = 'GCJ-02'
    if change == 'zero_route': body['route']['total_distance_m'] = 0
    assert client.post('/api/navigation/sessions', json=body).status_code == 422


def test_live_cannot_accept_demo_state(client):
    session = client.post('/api/navigation/sessions', json=payload(mode='live')).json()
    url = '/api/navigation/sessions/' + session['session_id']
    assert client.patch(url + '/state', json={'expected_revision': 1, 'lifecycle_state': 'paused_demo'}).status_code == 422


def test_concurrent_create_and_stale_mutations_are_atomic(client):
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda key: client.post('/api/navigation/sessions', json=payload(key)), ['one', 'two']))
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



def test_sqlite_session_is_readable_by_a_fresh_python_process(client, monkeypatch):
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
