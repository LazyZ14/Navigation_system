import os
import re
import subprocess
from pathlib import Path


def test_compose_keeps_all_services_on_loopback_by_default():
    root = Path(__file__).parents[2]
    environment = {**os.environ, "GPS_LAN_BIND_ADDRESS": "127.0.0.1", "GPS_DEVICE_TOKENS_JSON": "{}"}
    result = subprocess.run(
        ["docker", "compose", "config"],
        cwd=root,
        env=environment,
        check=True,
        capture_output=True,
        text=True,
    )

    for service in ("api:", "frontend:"):
        assert service in result.stdout
    assert 'osrm:' not in result.stdout
    assert result.stdout.count("host_ip: 127.0.0.1") == 2
    for target in ('target: 8000', 'target: 80'):
        assert target in result.stdout


def test_nginx_proxies_websockets_and_returns_404_for_unknown_files():
    root = Path(__file__).parents[2]
    nginx = (root / "frontend" / "nginx.conf").read_text()

    assert "try_files $uri $uri/ =404" in nginx
    assert "location /ws/" in nginx
    assert "proxy_set_header Upgrade $http_upgrade" in nginx


def test_nginx_preserves_port_in_host_header_for_api_video_and_ws():
    root = Path(__file__).parents[2]
    nginx = (root / "frontend" / "nginx.conf").read_text()

    for prefix in ("/api/", "/video/", "/ws/"):
        match = re.search(rf"location\s+{re.escape(prefix)}\s*\{{[^}}]*\}}", nginx)
        assert match is not None, f"Missing nginx location block for {prefix}"
        block = match.group(0)
        assert "proxy_set_header Host $http_host;" in block, f"{prefix} must forward $http_host"
        assert "proxy_set_header Host $host;" not in block, f"{prefix} must not strip port via $host"
