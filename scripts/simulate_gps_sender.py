#!/usr/bin/env python3
"""Deterministic synthetic WGS-84 GPS fix sender for local/Ubuntu chain testing."""

from __future__ import annotations

import argparse
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import sys
import time
from typing import Any, TextIO
import urllib.error
import urllib.parse
import urllib.request
from uuid import UUID, uuid4

_DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_EARTH_RADIUS_M = 6_371_000.0


def _require_finite(name: str, value: float) -> float:
    parsed = float(value)
    if not math.isfinite(parsed):
        raise ValueError(f"{name} must be finite")
    return parsed


@dataclass(frozen=True)
class Wgs84Point:
    """Explicit WGS-84 coordinate pair."""

    lat: float
    lon: float

    def __post_init__(self) -> None:
        lat = _require_finite("lat", self.lat)
        lon = _require_finite("lon", self.lon)
        if not (-90.0 <= lat <= 90.0):
            raise ValueError("lat must be within [-90, 90]")
        if not (-180.0 <= lon <= 180.0):
            raise ValueError("lon must be within [-180, 180]")
        object.__setattr__(self, "lat", lat)
        object.__setattr__(self, "lon", lon)


@dataclass(frozen=True)
class SimConfig:
    """Validated runtime configuration for synthetic GPS fix streaming."""

    api_url: str
    device_id: str
    token: str
    stream_id: UUID
    origin: Wgs84Point
    destination: Wgs84Point | None = None
    interval_s: float = 1.0
    count: int = 0
    accuracy_m: float = 8.0
    speed_mps: float = 0.0
    heading_deg: float = 90.0
    timeout_s: float = 3.0
    dry_run: bool = False
    fail_fast: bool = False
    no_proxy: bool | None = None

    def __post_init__(self) -> None:
        parsed_url = urllib.parse.urlparse(self.api_url.strip())
        if parsed_url.scheme not in ("http", "https") or not parsed_url.netloc:
            raise ValueError("api_url must be a valid http(s) URL")
        object.__setattr__(self, "api_url", self.api_url.strip().rstrip("/"))

        device_id = self.device_id.strip()
        if not (1 <= len(device_id) <= 128) or not _DEVICE_ID_RE.match(device_id):
            raise ValueError("device_id must be 1-128 chars matching [A-Za-z0-9._-]+")
        object.__setattr__(self, "device_id", device_id)

        if not self.dry_run and not self.token.strip():
            raise ValueError("device token must be non-empty when not running in --dry-run mode")

        interval_s = _require_finite("interval_s", self.interval_s)
        if interval_s <= 0.0:
            raise ValueError("interval_s must be > 0")
        object.__setattr__(self, "interval_s", interval_s)

        if int(self.count) < 0:
            raise ValueError("count must be >= 0")
        object.__setattr__(self, "count", int(self.count))

        accuracy_m = _require_finite("accuracy_m", self.accuracy_m)
        if not (0.0 <= accuracy_m <= 10_000.0):
            raise ValueError("accuracy_m must be within [0, 10000]")
        object.__setattr__(self, "accuracy_m", accuracy_m)

        speed_mps = _require_finite("speed_mps", self.speed_mps)
        if not (0.0 <= speed_mps <= 120.0):
            raise ValueError("speed_mps must be within [0, 120]")
        object.__setattr__(self, "speed_mps", speed_mps)

        heading_deg = _require_finite("heading_deg", self.heading_deg)
        if not (0.0 <= heading_deg < 360.0):
            raise ValueError("heading_deg must be within [0, 360)")
        object.__setattr__(self, "heading_deg", heading_deg)

        timeout_s = _require_finite("timeout_s", self.timeout_s)
        if timeout_s <= 0.0:
            raise ValueError("timeout_s must be > 0")
        object.__setattr__(self, "timeout_s", timeout_s)


def parse_env_file(path: Path) -> dict[str, str]:
    """Parse KEY=VALUE lines from an env file without executing shell code."""
    entries: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("export "):
            stripped = stripped[len("export ") :].lstrip()
        if "=" not in stripped:
            continue
        key, val = stripped.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1]
        if key:
            entries[key] = val
    return entries


def _extract_token_from_json_mapping(raw_json: str, device_id: str, source_label: str) -> str | None:
    try:
        parsed = json.loads(raw_json)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid GPS_DEVICE_TOKENS_JSON in {source_label}") from exc
    if not isinstance(parsed, dict):
        raise ValueError(f"GPS_DEVICE_TOKENS_JSON in {source_label} must be a JSON object")
    candidate = parsed.get(device_id)
    if candidate is None:
        return None
    if not isinstance(candidate, str) or not candidate.strip():
        raise ValueError(f"Empty or non-string token for device_id={device_id!r} in {source_label}")
    return candidate.strip()


def resolve_device_token(
    device_id: str,
    *,
    token_env: str = "GPS_SIM_TOKEN",
    env: Mapping[str, str] | None = None,
    env_file: Path | None = None,
) -> str:
    """Resolve the device bearer token from environment variables or an env file."""
    source_env = os.environ if env is None else env

    direct = source_env.get(token_env, "").strip()
    if direct:
        return direct

    raw_env_json = source_env.get("GPS_DEVICE_TOKENS_JSON", "").strip()
    if raw_env_json:
        matched = _extract_token_from_json_mapping(raw_env_json, device_id, "environment")
        if matched:
            return matched

    if env_file is not None:
        if not env_file.is_file():
            raise FileNotFoundError(f"Env file not found: {env_file}")
        file_vars = parse_env_file(env_file)
        file_direct = file_vars.get(token_env, "").strip()
        if file_direct:
            return file_direct
        raw_file_json = file_vars.get("GPS_DEVICE_TOKENS_JSON", "").strip()
        if raw_file_json:
            matched = _extract_token_from_json_mapping(raw_file_json, device_id, str(env_file))
            if matched:
                return matched

    raise ValueError(
        f"No token found for device_id={device_id!r} in {token_env} or GPS_DEVICE_TOKENS_JSON"
    )


def haversine_distance_m(p1: Wgs84Point, p2: Wgs84Point) -> float:
    """Return great-circle distance in meters between two WGS-84 points."""
    lat1, lon1 = math.radians(p1.lat), math.radians(p1.lon)
    lat2, lon2 = math.radians(p2.lat), math.radians(p2.lon)
    dlat = lat2 - lat1
    dlon = lon2 - lon1
    a = math.sin(dlat / 2.0) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2.0) ** 2
    return 2.0 * _EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


def initial_bearing_deg(p1: Wgs84Point, p2: Wgs84Point) -> float:
    """Return initial forward azimuth in [0, 360) degrees from p1 to p2."""
    lat1, lon1 = math.radians(p1.lat), math.radians(p1.lon)
    lat2, lon2 = math.radians(p2.lat), math.radians(p2.lon)
    dlon = lon2 - lon1
    y = math.sin(dlon) * math.cos(lat2)
    x = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(dlon)
    deg = math.degrees(math.atan2(y, x)) % 360.0
    if deg >= 360.0 or math.isclose(deg, 360.0, abs_tol=1e-12):
        return 0.0
    return deg


def sample_point_at_step(config: SimConfig, step_index: int) -> tuple[Wgs84Point, float, float]:
    """Compute deterministic (point, speed_mps, heading_deg) for 0-based step_index."""
    if step_index < 0:
        raise ValueError("step_index must be >= 0")

    if config.destination is None:
        return config.origin, config.speed_mps, config.heading_deg

    total_distance_m = haversine_distance_m(config.origin, config.destination)
    if total_distance_m <= 1e-6:
        return config.destination, 0.0, config.heading_deg

    dest_bearing = initial_bearing_deg(config.origin, config.destination)
    if config.speed_mps <= 0.0:
        return config.origin, 0.0, dest_bearing

    traveled_m = step_index * config.interval_s * config.speed_mps
    if traveled_m >= total_distance_m:
        return config.destination, 0.0, dest_bearing

    fraction = traveled_m / total_distance_m
    point = Wgs84Point(
        lat=config.origin.lat + fraction * (config.destination.lat - config.origin.lat),
        lon=config.origin.lon + fraction * (config.destination.lon - config.origin.lon),
    )
    heading = initial_bearing_deg(point, config.destination)
    return point, config.speed_mps, heading


def build_fix_payload(
    config: SimConfig,
    *,
    sequence: int,
    timestamp: datetime | None = None,
) -> dict[str, Any]:
    """Build a schema-version-1 WGS-84 GPS fix payload."""
    if sequence < 0:
        raise ValueError("sequence must be >= 0")

    step_index = max(0, sequence - 1)
    point, speed_mps, heading_deg = sample_point_at_step(config, step_index)
    ts = (timestamp or datetime.now(timezone.utc)).astimezone(timezone.utc)
    return {
        "schema_version": 1,
        "device_id": config.device_id,
        "stream_id": str(config.stream_id),
        "sequence": sequence,
        "lat": round(point.lat, 7),
        "lon": round(point.lon, 7),
        "accuracy_m": config.accuracy_m,
        "speed_mps": round(speed_mps, 3),
        "heading_deg": round(heading_deg, 2) % 360.0,
        "timestamp": ts.isoformat().replace("+00:00", "Z"),
    }


def should_bypass_proxy(api_url: str, no_proxy: bool | None = None) -> bool:
    """Bypass HTTP(S)_PROXY by default for local loopback hosts unless overridden."""
    if no_proxy is not None:
        return no_proxy
    hostname = (urllib.parse.urlparse(api_url).hostname or "").strip().lower()
    return hostname in _LOOPBACK_HOSTS


def post_fix(
    api_url: str,
    token: str,
    payload: dict[str, Any],
    *,
    timeout_s: float = 3.0,
    bypass_proxy: bool = True,
    opener: Any | None = None,
) -> tuple[int, dict[str, Any]]:
    """Send a single GPS fix JSON payload to POST /api/gps/fixes."""
    base = api_url.rstrip("/")
    endpoint = base if base.endswith("/api/gps/fixes") else f"{base}/api/gps/fixes"
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
        method="POST",
    )
    active_opener = opener
    if active_opener is None:
        active_opener = (
            urllib.request.build_opener(urllib.request.ProxyHandler({}))
            if bypass_proxy
            else urllib.request.build_opener()
        )
    with active_opener.open(req, timeout=timeout_s) as resp:
        raw = resp.read().decode("utf-8").strip()
        data = json.loads(raw) if raw else {}
        return int(resp.status), data


def run_sender(
    config: SimConfig,
    *,
    post_fn: Callable[..., tuple[int, dict[str, Any]]] | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    now_fn: Callable[[], datetime] | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    """Run synthetic GPS heartbeat or trajectory loop until count or Ctrl-C."""
    out = stdout or sys.stdout
    err = stderr or sys.stderr
    sender = post_fn or post_fix
    get_now = now_fn or (lambda: datetime.now(timezone.utc))
    bypass_proxy = should_bypass_proxy(config.api_url, config.no_proxy)

    if not config.dry_run and config.interval_s > 8.0:
        err.write(
            f"Warning: interval {config.interval_s}s is close to or above the 10s live GPS timeout\n"
        )

    sequence = 1
    try:
        while config.count == 0 or sequence <= config.count:
            payload = build_fix_payload(config, sequence=sequence, timestamp=get_now())
            if config.dry_run:
                out.write(json.dumps(payload, ensure_ascii=False) + "\n")
                out.flush()
            else:
                try:
                    status_code, _resp_data = sender(
                        config.api_url,
                        config.token,
                        payload,
                        timeout_s=config.timeout_s,
                        bypass_proxy=bypass_proxy,
                    )
                except urllib.error.HTTPError as exc:
                    if exc.code in (401, 403) or config.fail_fast:
                        err.write(
                            f"HTTP {exc.code} sending sequence={sequence} for device_id={config.device_id}; stopping.\n"
                        )
                        return 1
                    err.write(
                        f"Warning: HTTP {exc.code} on sequence={sequence}; retrying next interval.\n"
                    )
                except (urllib.error.URLError, TimeoutError, OSError) as exc:
                    reason = getattr(exc, "reason", exc)
                    err.write(f"Warning: request failed on sequence={sequence}: {reason}\n")
                    if config.fail_fast:
                        return 1
                else:
                    out.write(
                        f"seq={sequence} status={status_code} "
                        f"lat={payload['lat']:.6f} lon={payload['lon']:.6f} "
                        f"speed_mps={payload['speed_mps']:.1f}\n"
                    )
                    out.flush()

            if config.count > 0 and sequence >= config.count:
                break
            if not (config.dry_run and config.count > 0):
                sleep_fn(config.interval_s)
            sequence += 1
    except KeyboardInterrupt:
        out.write(f"\nStopped synthetic GPS sender after {sequence - 1} fixes.\n")
        return 0

    return 0


def build_arg_parser() -> argparse.ArgumentParser:
    """Create CLI argument parser (without raw --token to protect shell history)."""
    parser = argparse.ArgumentParser(
        description="Send deterministic synthetic WGS-84 GPS fixes to /api/gps/fixes."
    )
    parser.add_argument("--api-url", default="http://127.0.0.1:8000", help="Backend base URL")
    parser.add_argument("--device-id", default="ubuntu-sim", help="Registered GPS device ID")
    parser.add_argument("--env-file", type=Path, default=None, help="Path to local .env file")
    parser.add_argument(
        "--token-env",
        default="GPS_SIM_TOKEN",
        help="Env var name holding device token (falls back to GPS_DEVICE_TOKENS_JSON)",
    )
    parser.add_argument("--lat", type=float, default=22.3734, help="Origin WGS-84 latitude")
    parser.add_argument("--lon", type=float, default=113.5786, help="Origin WGS-84 longitude")
    parser.add_argument("--dest-lat", type=float, default=None, help="Optional destination latitude")
    parser.add_argument("--dest-lon", type=float, default=None, help="Optional destination longitude")
    parser.add_argument("--accuracy-m", type=float, default=8.0, help="Horizontal accuracy in meters")
    parser.add_argument(
        "--speed-mps",
        type=float,
        default=None,
        help="Speed in m/s (defaults to 0.0 stationary, 8.0 when destination is set)",
    )
    parser.add_argument("--heading-deg", type=float, default=90.0, help="Stationary heading in [0, 360)")
    parser.add_argument("--interval", type=float, default=1.0, help="Send interval in seconds")
    parser.add_argument("--count", type=int, default=0, help="Number of fixes (0 = infinite)")
    parser.add_argument("--stream-id", type=str, default=None, help="Optional UUID stream_id")
    parser.add_argument("--timeout", type=float, default=3.0, help="HTTP request timeout in seconds")
    parser.add_argument("--dry-run", action="store_true", help="Print JSON payloads without sending")
    parser.add_argument("--fail-fast", action="store_true", help="Exit on first transient error")
    proxy_group = parser.add_mutually_exclusive_group()
    proxy_group.add_argument(
        "--no-proxy",
        dest="no_proxy",
        action="store_true",
        default=None,
        help="Bypass HTTP(S)_PROXY for all URLs",
    )
    proxy_group.add_argument(
        "--use-proxy",
        dest="no_proxy",
        action="store_false",
        help="Respect HTTP(S)_PROXY even for loopback URLs",
    )
    return parser


def main(
    argv: list[str] | None = None,
    *,
    env: Mapping[str, str] | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    """CLI entrypoint."""
    out = stdout or sys.stdout
    err = stderr or sys.stderr
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if (args.dest_lat is None) != (args.dest_lon is None):
        err.write("Error: --dest-lat and --dest-lon must be provided together.\n")
        return 2

    try:
        origin = Wgs84Point(lat=args.lat, lon=args.lon)
        destination = (
            Wgs84Point(lat=args.dest_lat, lon=args.dest_lon)
            if args.dest_lat is not None and args.dest_lon is not None
            else None
        )
        stream_id = UUID(args.stream_id) if args.stream_id else uuid4()
        speed_mps = args.speed_mps if args.speed_mps is not None else (8.0 if destination else 0.0)
        token = (
            ""
            if args.dry_run
            else resolve_device_token(
                args.device_id,
                token_env=args.token_env,
                env=env,
                env_file=args.env_file,
            )
        )
        config = SimConfig(
            api_url=args.api_url,
            device_id=args.device_id,
            token=token,
            stream_id=stream_id,
            origin=origin,
            destination=destination,
            interval_s=args.interval,
            count=args.count,
            accuracy_m=args.accuracy_m,
            speed_mps=speed_mps,
            heading_deg=args.heading_deg,
            timeout_s=args.timeout,
            dry_run=args.dry_run,
            fail_fast=args.fail_fast,
            no_proxy=args.no_proxy,
        )
    except (ValueError, FileNotFoundError) as exc:
        err.write(f"Error: {exc}\n")
        return 2

    return run_sender(config, stdout=out, stderr=err)


if __name__ == "__main__":
    raise SystemExit(main())
