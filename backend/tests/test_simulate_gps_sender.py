from __future__ import annotations

import importlib.util
import io
import json
import sys
import urllib.error
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

import pytest
from fastapi.testclient import TestClient

from app.api.gps import get_gps_ingress_service
from app.config import Settings, get_settings
from app.gps.models import GpsFixSubmission
from app.gps.service import GpsIngressService
from app.main import app


SCRIPT_PATH = Path(__file__).parents[2] / "scripts" / "simulate_gps_sender.py"
STREAM_ID = UUID("11111111-2222-4333-8444-555555555555")


def _load_sim_module():
    module_name = "simulate_gps_sender"
    if module_name in sys.modules:
        return sys.modules[module_name]
    if not SCRIPT_PATH.exists():
        pytest.fail(f"Expected script does not exist yet: {SCRIPT_PATH}")
    spec = importlib.util.spec_from_file_location(module_name, SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def sim():
    return _load_sim_module()


def test_resolve_device_token_from_env_and_json_and_env_file(sim, tmp_path: Path):
    assert (
        sim.resolve_device_token(
            "ubuntu-sim",
            env={"GPS_SIM_TOKEN": "sim-secret-1"},
        )
        == "sim-secret-1"
    )

    assert (
        sim.resolve_device_token(
            "ubuntu-sim",
            env={"GPS_DEVICE_TOKENS_JSON": '{"iphone":"tok-a","ubuntu-sim":"tok-b"}'},
        )
        == "tok-b"
    )

    env_file = tmp_path / ".env.ubuntu.local"
    env_file.write_text(
        "\n".join(
            [
                "# comment line",
                "",
                "export GPS_SIM_TOKEN='quoted-sim-token'",
                'VISION_SOURCE="/dev/video0"',
            ]
        ),
        encoding="utf-8",
    )
    assert sim.resolve_device_token("ubuntu-sim", env={}, env_file=env_file) == "quoted-sim-token"

    json_env_file = tmp_path / ".env.gps.local"
    json_env_file.write_text(
        'GPS_DEVICE_TOKENS_JSON={"ubuntu-sim":"from-json-file"}\n',
        encoding="utf-8",
    )
    assert sim.resolve_device_token("ubuntu-sim", env={}, env_file=json_env_file) == "from-json-file"


def test_resolve_device_token_errors_never_leak_secrets(sim, tmp_path: Path):
    secret = "super-sensitive-secret-value"
    env_file = tmp_path / ".env.bad"
    env_file.write_text(f"GPS_DEVICE_TOKENS_JSON={{bad-json-{secret}\n", encoding="utf-8")

    with pytest.raises(ValueError) as exc_info:
        sim.resolve_device_token("ubuntu-sim", env={}, env_file=env_file)
    assert secret not in str(exc_info.value)

    with pytest.raises(ValueError):
        sim.resolve_device_token("ubuntu-sim", env={"GPS_DEVICE_TOKENS_JSON": '{"other":"x"}'})


def test_stationary_payload_is_deterministic_and_matches_gps_schema(sim):
    ts = datetime(2026, 12, 11, 12, 0, 0, tzinfo=timezone.utc)
    config = sim.SimConfig(
        api_url="http://127.0.0.1:8000",
        device_id="ubuntu-sim",
        token="tok-1",
        stream_id=STREAM_ID,
        origin=sim.Wgs84Point(lat=22.3734, lon=113.5786),
        speed_mps=0.0,
        heading_deg=90.0,
    )

    first = sim.build_fix_payload(config, sequence=1, timestamp=ts)
    second = sim.build_fix_payload(config, sequence=1, timestamp=ts)

    assert first == second
    assert first["lat"] == 22.3734
    assert first["lon"] == 113.5786
    assert first["timestamp"] == "2026-12-11T12:00:00Z"

    validated = GpsFixSubmission.model_validate(first)
    assert validated.device_id == "ubuntu-sim"
    assert validated.sequence == 1


def test_trajectory_approach_is_deterministic_and_clamps_at_destination(sim):
    origin = sim.Wgs84Point(lat=22.3734, lon=113.5786)
    dest = sim.Wgs84Point(lat=22.3740, lon=113.5795)
    config = sim.SimConfig(
        api_url="http://127.0.0.1:8000",
        device_id="ubuntu-sim",
        token="tok-1",
        stream_id=STREAM_ID,
        origin=origin,
        destination=dest,
        interval_s=1.0,
        speed_mps=30.0,
    )

    seq_a = [sim.sample_point_at_step(config, step) for step in range(8)]
    seq_b = [sim.sample_point_at_step(config, step) for step in range(8)]
    assert seq_a == seq_b

    for point, speed, heading in seq_a:
        assert 0.0 <= heading < 360.0
        assert speed >= 0.0
        assert -90.0 <= point.lat <= 90.0

    # Step 0 starts at origin moving toward destination.
    assert seq_a[0][0] == origin
    assert seq_a[0][1] == 30.0

    # Later steps arrive and clamp at destination with zero speed.
    final_point, final_speed, _ = seq_a[-1]
    assert final_point == dest
    assert final_speed == 0.0


def test_config_and_cli_validation_reject_invalid_inputs(sim):
    with pytest.raises(ValueError):
        sim.Wgs84Point(lat=91.0, lon=113.5)
    with pytest.raises(ValueError):
        sim.Wgs84Point(lat=22.3, lon=181.0)

    origin = sim.Wgs84Point(lat=22.3734, lon=113.5786)
    with pytest.raises(ValueError):
        sim.SimConfig(
            api_url="http://127.0.0.1:8000",
            device_id="ubuntu-sim",
            token="tok",
            stream_id=STREAM_ID,
            origin=origin,
            accuracy_m=-1.0,
        )
    with pytest.raises(ValueError):
        sim.SimConfig(
            api_url="http://127.0.0.1:8000",
            device_id="ubuntu-sim",
            token="tok",
            stream_id=STREAM_ID,
            origin=origin,
            speed_mps=-0.5,
        )
    with pytest.raises(ValueError):
        sim.SimConfig(
            api_url="http://127.0.0.1:8000",
            device_id="ubuntu-sim",
            token="tok",
            stream_id=STREAM_ID,
            origin=origin,
            heading_deg=360.0,
        )
    with pytest.raises(ValueError):
        sim.SimConfig(
            api_url="http://127.0.0.1:8000",
            device_id="ubuntu-sim",
            token="tok",
            stream_id=STREAM_ID,
            origin=origin,
            interval_s=0.0,
        )
    with pytest.raises(ValueError):
        sim.SimConfig(
            api_url="http://127.0.0.1:8000",
            device_id="ubuntu-sim",
            token="tok",
            stream_id=STREAM_ID,
            origin=origin,
            count=-1,
        )

    err = io.StringIO()
    exit_code = sim.main(
        ["--dry-run", "--dest-lat", "22.3740"],
        env={},
        stderr=err,
    )
    assert exit_code != 0


def test_should_bypass_proxy(sim):
    assert sim.should_bypass_proxy("http://127.0.0.1:8000") is True
    assert sim.should_bypass_proxy("http://localhost:8000") is True
    assert sim.should_bypass_proxy("http://[::1]:8000") is True
    assert sim.should_bypass_proxy("http://192.168.1.50:8000") is False
    assert sim.should_bypass_proxy("http://192.168.1.50:8000", no_proxy=True) is True
    assert sim.should_bypass_proxy("http://127.0.0.1:8000", no_proxy=False) is False


def test_post_fix_builds_expected_request_and_parses_json(sim):
    captured = {}

    class DummyResponse:
        status = 202

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def read(self):
            return b'{"accepted": true, "sequence": 1}'

    class DummyOpener:
        def open(self, req, timeout=None):
            captured["url"] = req.full_url
            captured["method"] = req.get_method()
            captured["auth"] = req.get_header("Authorization")
            captured["ctype"] = req.get_header("Content-type")
            captured["body"] = json.loads(req.data.decode("utf-8"))
            captured["timeout"] = timeout
            return DummyResponse()

    status_code, data = sim.post_fix(
        "http://127.0.0.1:8000/",
        "tok-xyz",
        {"sequence": 1},
        timeout_s=2.5,
        opener=DummyOpener(),
    )
    assert status_code == 202
    assert data == {"accepted": True, "sequence": 1}
    assert captured["url"] == "http://127.0.0.1:8000/api/gps/fixes"
    assert captured["method"] == "POST"
    assert captured["auth"] == "Bearer tok-xyz"
    assert captured["ctype"] == "application/json"
    assert captured["body"] == {"sequence": 1}
    assert captured["timeout"] == 2.5


def test_run_sender_integrates_with_real_fastapi_gps_endpoints(sim):
    token = "integration-device-token"
    service = GpsIngressService()
    app.dependency_overrides[get_settings] = lambda: Settings(
        gps_device_tokens={"ubuntu-sim": token},
        gps_max_active_streams=10,
    )
    app.dependency_overrides[get_gps_ingress_service] = lambda: service

    try:
        with TestClient(app) as client:
            def post_via_testclient(api_url: str, auth_token: str, payload: dict, **_kwargs):
                resp = client.post(
                    "/api/gps/fixes",
                    json=payload,
                    headers={"Authorization": f"Bearer {auth_token}"},
                )
                if resp.status_code >= 400:
                    raise urllib.error.HTTPError(
                        f"{api_url}/api/gps/fixes",
                        resp.status_code,
                        resp.text,
                        resp.headers,
                        None,
                    )
                return resp.status_code, resp.json()

            config = sim.SimConfig(
                api_url="http://127.0.0.1:8000",
                device_id="ubuntu-sim",
                token=token,
                stream_id=STREAM_ID,
                origin=sim.Wgs84Point(lat=22.3734, lon=113.5786),
                interval_s=0.1,
                count=3,
            )
            out = io.StringIO()
            err = io.StringIO()
            code = sim.run_sender(
                config,
                post_fn=post_via_testclient,
                sleep_fn=lambda _s: None,
                stdout=out,
                stderr=err,
            )

            assert code == 0
            assert err.getvalue() == ""

            latest = client.get("/api/gps/latest")
            assert latest.status_code == 200
            body = latest.json()
            assert body["active"] is True
            assert body["fix"]["device_id"] == "ubuntu-sim"
            assert body["fix"]["sequence"] == 3
            assert body["fix"]["lat"] == 22.3734
            assert body["fix"]["lon"] == 113.5786
    finally:
        app.dependency_overrides.clear()


def test_run_sender_stops_on_401_without_printing_token(sim):
    secret_token = "do-not-print-this-secret-token"
    config = sim.SimConfig(
        api_url="http://127.0.0.1:8000",
        device_id="ubuntu-sim",
        token=secret_token,
        stream_id=STREAM_ID,
        origin=sim.Wgs84Point(lat=22.3734, lon=113.5786),
        count=5,
    )
    calls = 0

    def fail_401(*_args, **_kwargs):
        nonlocal calls
        calls += 1
        raise urllib.error.HTTPError(
            "http://127.0.0.1:8000/api/gps/fixes",
            401,
            "Unauthorized",
            None,
            None,
        )

    out = io.StringIO()
    err = io.StringIO()
    code = sim.run_sender(
        config,
        post_fn=fail_401,
        sleep_fn=lambda _s: None,
        stdout=out,
        stderr=err,
    )

    assert code == 1
    assert calls == 1
    assert secret_token not in out.getvalue()
    assert secret_token not in err.getvalue()


def test_dry_run_and_transient_error_handling(sim):
    out = io.StringIO()
    err = io.StringIO()
    code = sim.main(
        ["--dry-run", "--count", "2", "--lat", "22.3734", "--lon", "113.5786"],
        env={},
        stdout=out,
        stderr=err,
    )
    assert code == 0
    assert err.getvalue() == ""
    lines = [json.loads(line) for line in out.getvalue().strip().splitlines()]
    assert len(lines) == 2
    assert lines[0]["sequence"] == 1
    assert lines[1]["sequence"] == 2

    # Transient URLError retries by default, then succeeds on next sequence.
    attempt = 0

    def flaky_post(_api_url, _token, payload, **_kwargs):
        nonlocal attempt
        attempt += 1
        if attempt == 1:
            raise urllib.error.URLError("temporary network hiccup")
        return 202, {"accepted": True, "sequence": payload["sequence"]}

    retry_config = sim.SimConfig(
        api_url="http://127.0.0.1:8000",
        device_id="ubuntu-sim",
        token="tok",
        stream_id=STREAM_ID,
        origin=sim.Wgs84Point(lat=22.3734, lon=113.5786),
        count=2,
        fail_fast=False,
    )
    retry_out = io.StringIO()
    retry_err = io.StringIO()
    assert (
        sim.run_sender(
            retry_config,
            post_fn=flaky_post,
            sleep_fn=lambda _s: None,
            stdout=retry_out,
            stderr=retry_err,
        )
        == 0
    )
    assert attempt == 2
    assert "temporary network hiccup" in retry_err.getvalue()

    # With fail_fast=True, transient URLError aborts immediately.
    ff_config = sim.SimConfig(
        api_url="http://127.0.0.1:8000",
        device_id="ubuntu-sim",
        token="tok",
        stream_id=STREAM_ID,
        origin=sim.Wgs84Point(lat=22.3734, lon=113.5786),
        count=2,
        fail_fast=True,
    )
    assert (
        sim.run_sender(
            ff_config,
            post_fn=lambda *_a, **_kw: (_ for _ in ()).throw(urllib.error.URLError("down")),
            sleep_fn=lambda _s: None,
            stdout=io.StringIO(),
            stderr=io.StringIO(),
        )
        == 1
    )
