import type { GcjPoint } from "../amap-route-matcher";
import type { GpsHealthLevel, MapPerspective } from "../state/navigation-types";

export interface FollowCameraInput {
  vehicleGcj: GcjPoint;
  headingDeg: number | null;
  speedMps: number | null;
  gpsHealth: GpsHealthLevel;
  distanceToNextManeuverM: number | null;
  perspective: MapPerspective;
  viewportHeightPx: number;
}

export interface FollowCameraFrame {
  centerGcj: GcjPoint;
  zoom: number;
  pitchDeg: number;
  /** Amap JS API v2 clockwise map rotation in [0, 360); heading-up = 360 - heading. */
  rotationDeg: number;
  effectiveHeadingDeg: number;
}

const DEFAULT_ANCHOR_Y = 0.68;
const DEFAULT_CAMERA_FOV_DEG = 36.87;
const DEFAULT_3D_PITCH_DEG = 50;
const MIN_HEADING_UPDATE_SPEED_MPS = 1.5;
const HEADING_SMOOTH_ALPHA = 0.28;
const HEADING_SNAP_EPSILON_DEG = 0.2;
const ZOOM_SMOOTH_ALPHA = 0.25;
const ZOOM_SNAP_EPSILON = 0.02;

export function normalizeDeg(deg: number): number {
  const mod = deg % 360;
  return mod < 0 ? mod + 360 : mod;
}

/**
 * Signed shortest angular delta from `fromDeg` to `toDeg` in [-180, 180].
 */
export function shortestAngleDeltaDeg(fromDeg: number, toDeg: number): number {
  const diff = ((toDeg - fromDeg + 540) % 360) - 180;
  return diff;
}

/**
 * UI-33: Speed + next maneuver auto-zoom.
 * Maneuver readability takes priority over high-speed zoom-out.
 */
export function computeAutoZoom(
  speedMps: number | null,
  distanceToNextManeuverM: number | null,
): number {
  const speed = speedMps !== null && Number.isFinite(speedMps) ? Math.max(0, speedMps) : 0;
  let speedZoom = 17.2;
  if (speed >= 22) {
    speedZoom = 15.5;
  } else if (speed >= 12) {
    speedZoom = 16.5;
  } else if (speed >= 6) {
    speedZoom = 17.0;
  }

  let maneuverZoom = speedZoom;
  if (distanceToNextManeuverM !== null && Number.isFinite(distanceToNextManeuverM)) {
    if (distanceToNextManeuverM <= 150) {
      maneuverZoom = 18.0;
    } else if (distanceToNextManeuverM <= 350) {
      maneuverZoom = 17.5;
    }
  }

  return Math.max(speedZoom, maneuverZoom);
}

/**
 * UI-34: Shift map center forward along `headingDeg` so the vehicle renders at
 * `anchorY` (0.65-0.70) vertically down the viewport without a secondary `panBy` call,
 * compensating for 3D perspective foreshortening at `pitchDeg`.
 */
export function computeAnchorOffsetCenterGcj(
  vehicleGcj: GcjPoint,
  headingDeg: number,
  zoom: number,
  pitchDeg: number,
  viewportHeightPx: number,
  anchorY = DEFAULT_ANCHOR_Y,
): GcjPoint {
  if (!Number.isFinite(viewportHeightPx) || viewportHeightPx <= 0) {
    return { ...vehicleGcj };
  }
  const offsetFraction = Math.max(0, Math.min(0.35, anchorY - 0.5));
  const offsetPx = offsetFraction * viewportHeightPx;
  const latRad = (vehicleGcj.lat * Math.PI) / 180;
  const metersPerPixel = (156543.03392 * Math.cos(latRad)) / Math.pow(2, zoom);
  const clampedPitchDeg = Math.max(0, Math.min(75, Number.isFinite(pitchDeg) ? pitchDeg : 0));
  const pitchRad = (clampedPitchDeg * Math.PI) / 180;
  const tanHalfFov = Math.tan(((DEFAULT_CAMERA_FOV_DEG / 2) * Math.PI) / 180);
  const t = offsetFraction * 2 * tanHalfFov;
  const perspectiveDenom = Math.cos(pitchRad) + t * Math.sin(pitchRad);
  const forwardM = (offsetPx * metersPerPixel) / Math.max(0.25, perspectiveDenom);

  const headingRad = (normalizeDeg(headingDeg) * Math.PI) / 180;
  const northM = forwardM * Math.cos(headingRad);
  const eastM = forwardM * Math.sin(headingRad);

  const dLat = northM / 111_320;
  const dLon = eastM / (111_320 * Math.max(0.1, Math.cos(latRad)));
  return {
    lat: vehicleGcj.lat + dLat,
    lon: vehicleGcj.lon + dLon,
  };
}

/**
 * Pure deterministic vehicle map camera controller (UI-23, UI-32~36).
 */
export class MapCameraController {
  private smoothedHeadingDeg: number | null = null;
  private smoothedZoom: number | null = null;

  reset(): void {
    this.smoothedHeadingDeg = null;
    this.smoothedZoom = null;
  }

  computeFollowFrame(input: FollowCameraInput): FollowCameraFrame {
    const canUpdateHeading =
      input.gpsHealth !== "unavailable" &&
      input.headingDeg !== null &&
      Number.isFinite(input.headingDeg) &&
      (this.smoothedHeadingDeg === null ||
        (input.speedMps !== null &&
          Number.isFinite(input.speedMps) &&
          input.speedMps >= MIN_HEADING_UPDATE_SPEED_MPS));

    if (canUpdateHeading && input.headingDeg !== null) {
      const targetHeading = normalizeDeg(input.headingDeg);
      if (this.smoothedHeadingDeg === null) {
        this.smoothedHeadingDeg = targetHeading;
      } else {
        const delta = shortestAngleDeltaDeg(this.smoothedHeadingDeg, targetHeading);
        this.smoothedHeadingDeg =
          Math.abs(delta) < HEADING_SNAP_EPSILON_DEG
            ? targetHeading
            : normalizeDeg(this.smoothedHeadingDeg + delta * HEADING_SMOOTH_ALPHA);
      }
    }

    const effectiveHeadingDeg = this.smoothedHeadingDeg ?? 0;

    const targetZoom = computeAutoZoom(input.speedMps, input.distanceToNextManeuverM);
    if (this.smoothedZoom === null) {
      this.smoothedZoom = targetZoom;
    } else if (input.gpsHealth !== "unavailable") {
      const nextZoom = this.smoothedZoom + (targetZoom - this.smoothedZoom) * ZOOM_SMOOTH_ALPHA;
      this.smoothedZoom =
        Math.abs(targetZoom - nextZoom) < ZOOM_SNAP_EPSILON ? targetZoom : nextZoom;
    }

    const zoom = this.smoothedZoom;
    const pitchDeg = input.perspective === "3d" ? DEFAULT_3D_PITCH_DEG : 0;
    const rotationDeg = normalizeDeg(-effectiveHeadingDeg);
    const centerGcj = computeAnchorOffsetCenterGcj(
      input.vehicleGcj,
      effectiveHeadingDeg,
      zoom,
      pitchDeg,
      input.viewportHeightPx,
    );

    return {
      centerGcj,
      zoom,
      pitchDeg,
      rotationDeg,
      effectiveHeadingDeg,
    };
  }
}
