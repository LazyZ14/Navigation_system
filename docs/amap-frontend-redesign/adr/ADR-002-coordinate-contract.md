# ADR-002: Coordinate System Contract and Data Boundaries

- **Status:** Proposed (Phase 0 Architecture Gate — supersedes draft `position_gcj02` field)
- **Date:** 2026-12-05
- **Related Guardrails:** Root `AGENTS.md` (§2 坐标与地图, §3 工程约束), `DATA_POLICY.md`, `ARCHITECTURE.md`
- **Audited Codebase Baseline (`main` @ `d422fac`):**
  - `frontend/src/coord-transform.ts`
  - `frontend/src/amap-live-controller.ts`
  - `frontend/src/amap-route-matcher.ts`
  - `frontend/src/amap-main.ts`
  - `backend/app/gps/models.py`
  - `backend/app/vision/models.py`

---

## 1. Context

Root `AGENTS.md` and `DATA_POLICY.md` establish non-negotiable coordinate rules:

1. **Backend and internal standard coordinate system is fixed to WGS-84**, using explicit `lat` and `lon` fields (never untyped `[lon, lat]` arrays in API contracts).
2. **Amap JS API v2 uses GCJ-02** and `[lon, lat]` tuple ordering. Conversion must happen explicitly at the frontend boundary adapter (`frontend/src/coord-transform.ts`).
3. **FastAPI GPS bus (`/api/gps/*`, `/ws/gps/live`) must remain platform- and hardware-agnostic**, with zero Amap-private logic.

### Conflict Detected in Initial Planning Draft

In the initial draft of `STATE_AND_INTERFACE_CONTRACTS.md` (§C), the proposed `NavigationSnapshot` contained:

```ts
destination: { id: string; name: string; position_gcj02: Gcj02Position };
```

Persisting or transmitting `position_gcj02` in a backend API contract **conflicts with `AGENTS.md` §2.1 and `DATA_POLICY.md`**, because it leaks Amap's vendor coordinate system (GCJ-02) into backend models and invites mixed-datum bugs when `TargetPoi.location` (already typed as WGS-84 `GeoPoint` in `backend/app/vision/models.py`) or GPS fixes (WGS-84) are compared against destination coordinates (e.g., for OCR AUTO distance geofencing in UI-25).

---

## 2. Decision

1. **All backend APIs and internal domain models use WGS-84 exclusively**, represented as explicit `{ lat: number, lon: number }` objects (`Wgs84Position` / Python `GeoPoint`).
2. **Revise the proposed `NavigationSnapshot` contract**: replace `destination.position_gcj02` with `destination.position` in **WGS-84** (`Wgs84Position`), and represent any persisted route waypoints/polyline vertices in **WGS-84** if stored on the backend.
3. **Single conversion boundary**: `GCJ-02` and `[lon, lat]` tuples exist **only** inside the frontend Amap boundary adapter (`amap-map-adapter.ts`, `amap-route-matcher.ts`, and `coord-transform.ts`):
   - **Amap → Internal/Backend (Inbound):** Coordinates returned by `AMap.PlaceSearch`, `AMap.Driving`, `AMap.Geolocation`, or map click events are immediately converted via `gcj02ToWgs84(lat, lon)` before entering internal store state or backend API payloads.
   - **Internal/Backend → Amap (Outbound):** WGS-84 coordinates from `/ws/gps/live`, backend session snapshots, or Demo presets are converted once via `wgs84ToGcj02(lat, lon)` and mapped to `[lon, lat]` exclusively when calling Amap SDK APIs or `matchPointToAmapRoute`.
4. **GPS bus remains untouched**: `/api/gps/fixes`, `/api/gps/latest`, and `/ws/gps/live` continue to accept and emit pure WGS-84 `lat`/`lon` with zero Amap awareness.

---

## 3. Coordinate Flow & Boundary Diagram

```text
iPhone / GNSS (WGS-84)
  │  POST /api/gps/fixes { lat, lon } (WGS-84)
  ▼
Backend GPS Bus (WGS-84, vendor-agnostic)
  │  WS /ws/gps/live { lat, lon } (WGS-84)
  ▼
Frontend Internal Store & Session Client (WGS-84: Wgs84Position)
  │  ▲
  │  │  gcj02ToWgs84(lat, lon)  [Inbound from Amap Search/Click/Driving]
  │  │  wgs84ToGcj02(lat, lon)  [Outbound to Amap Map/Marker/RouteMatcher]
  ▼  │
Frontend Amap Boundary Adapter (GCJ-02: Gcj02Position & [lon, lat] tuples)
  │
  ▼
Amap JS API v2 (GCJ-02)
```

---

## 4. Revised Typed Interface Examples (Proposed — Not Yet Implemented)

### TypeScript (Frontend Boundary & Session Client)

```ts
/** Internal & backend standard coordinate (WGS-84). Never pass raw tuples across boundaries. */
export type Wgs84Position = {
  readonly crs?: "WGS-84";
  readonly lat: number; // [-90, 90]
  readonly lon: number; // [-180, 180]
};

/** Strictly confined to Amap adapter & amap-route-matcher.ts (GCJ-02). */
export type Gcj02Position = {
  readonly crs: "GCJ-02";
  readonly lat: number;
  readonly lon: number;
};

export type SessionDestination = {
  poi_id: string;
  name: string;
  aliases?: string[];
  /** Authoritative destination coordinate in WGS-84 (converted at Amap boundary). */
  position: Wgs84Position;
};
```

### Minimal JSON Example (WGS-84, Synthetic Coordinates)

```json
{
  "poi_id": "poi-demo-001",
  "name": "示例目的地",
  "aliases": ["示例点"],
  "position": {
    "lat": 22.3734,
    "lon": 113.5786
  }
}
```

### Python Pydantic Alignment (Backend Session & Vision)

Backend session models reuse the existing `GeoPoint` pattern in `backend/app/vision/models.py` (`lat: float` in `[-90, 90]`, `lon: float` in `[-180, 180]`, WGS-84), ensuring GPS fixes, navigation destinations, and `TargetPoi.location` share a single coordinate system without conversion on the server.

---

## 5. Safeguards Against Double-Conversion and Datum Mixing

1. **Compile-time type separation:** Use distinct TypeScript types (`Wgs84Position` vs `Gcj02Position` with discriminant `crs: "GCJ-02"`) so passing a WGS-84 object into a GCJ-02 helper (or vice versa) fails `tsc` type-checking.
2. **Single conversion module:** All conversions go through `frontend/src/coord-transform.ts` (`wgs84ToGcj02` and `gcj02ToWgs84`). No ad-hoc math or inline offset logic elsewhere.
3. **Tuple ban outside Amap adapter:** `[lon, lat]` tuples are forbidden in store state, unit test fixtures for domain logic, and all HTTP/WS payloads.
4. **Unit test invariants:**
   - Existing `coord-transform.test.ts` already verifies transform accuracy; Phase 1A adds boundary tests confirming `gcj02ToWgs84(wgs84ToGcj02(p))` round-trip error stays within sub-meter tolerance (< 1 m) and that session payloads never emit GCJ-02 values.
   - Because `gcj02ToWgs84` in `coord-transform.ts` uses 4-iteration fixed-point inversion (sub-meter precision), converting Amap POI coordinates once to WGS-84 for storage and back to GCJ-02 on reload introduces negligible (< 1 m) drift.

---

## 6. Trade-offs & Open Questions

- **Trade-off:** Converting Amap POI/route vertices to WGS-84 on save and back to GCJ-02 on reload adds a minor CPU step at route-commit/reload time (not per-frame), in exchange for strict datum hygiene across GPS, Session, and Vision subsystems.
- **Open Question 1:** For route polyline persistence in Phase 4 (UI-52), should the backend store the full route vertex list in WGS-84, or store only origin/destination WGS-84 + route summary and let the frontend re-query Amap if exact polyline restoration is unavailable? (Must be finalized before Phase 4 implementation.)
- **Open Question 2:** For OCR AUTO distance-to-destination geofencing (UI-25), confirm whether distance is computed along-route (from `AmapRouteMatcher.remainingDistanceM`) or straight-line Haversine in WGS-84 (or both with hysteresis).
