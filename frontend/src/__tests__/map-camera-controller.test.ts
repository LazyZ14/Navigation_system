import { describe, expect, it } from "vitest";
import {
  computeAnchorOffsetCenterGcj,
  computeAutoZoom,
  MapCameraController,
  shortestAngleDeltaDeg,
} from "../adapters/map-camera-controller";

describe("MapCameraController (UI-23, UI-32~36)", () => {
  it("computes shortest circular angle delta cleanly across 0/360 wraparound", () => {
    expect(shortestAngleDeltaDeg(350, 10)).toBeCloseTo(20, 5);
    expect(shortestAngleDeltaDeg(10, 350)).toBeCloseTo(-20, 5);
    expect(shortestAngleDeltaDeg(90, 90)).toBeCloseTo(0, 5);
  });

  it("smoothly rotates heading-up, filters low-speed heading noise, and freezes heading when GPS unavailable (UI-29, UI-32)", () => {
    const cam = new MapCameraController();

    // Moving north at 10 m/s -> adopts 0 deg heading
    const f1 = cam.computeFollowFrame({
      vehicleGcj: { lat: 22.37, lon: 113.58 },
      headingDeg: 0,
      speedMps: 10,
      gpsHealth: "normal",
      distanceToNextManeuverM: 500,
      perspective: "3d",
      viewportHeightPx: 800,
    });
    expect(f1.rotationDeg).toBeCloseTo(0, 1);

    // Turning east (90 deg) while moving -> smoothly interpolates toward -90 (Amap CCW map rotation)
    const f2 = cam.computeFollowFrame({
      vehicleGcj: { lat: 22.3705, lon: 113.58 },
      headingDeg: 90,
      speedMps: 10,
      gpsHealth: "normal",
      distanceToNextManeuverM: 500,
      perspective: "3d",
      viewportHeightPx: 800,
    });
    expect(Math.abs(f2.rotationDeg)).toBeGreaterThan(5);
    expect(Math.abs(f2.rotationDeg)).toBeLessThan(90);

    // Stopped / low speed noisy heading (220 deg at 0.3 m/s) -> must NOT jump
    const f3 = cam.computeFollowFrame({
      vehicleGcj: { lat: 22.3705, lon: 113.58 },
      headingDeg: 220,
      speedMps: 0.3,
      gpsHealth: "normal",
      distanceToNextManeuverM: 500,
      perspective: "3d",
      viewportHeightPx: 800,
    });
    expect(f3.rotationDeg).toBeCloseTo(f2.rotationDeg, 3);

    // GPS unavailable -> freezes last credible orientation
    const f4 = cam.computeFollowFrame({
      vehicleGcj: { lat: 22.3705, lon: 113.58 },
      headingDeg: 300,
      speedMps: 15,
      gpsHealth: "unavailable",
      distanceToNextManeuverM: 500,
      perspective: "3d",
      viewportHeightPx: 800,
    });
    expect(f4.rotationDeg).toBeCloseTo(f2.rotationDeg, 3);
  });

  it("prioritizes upcoming maneuver zoom over high-speed zoom-out and eases back after junction (UI-33)", () => {
    const highwayCruise = computeAutoZoom(25, 1200); // 90 km/h, far from turn
    const approachingTurnAtSpeed = computeAutoZoom(25, 120); // 90 km/h, 120m to turn
    const urbanSlow = computeAutoZoom(6, 800);

    expect(approachingTurnAtSpeed).toBeGreaterThan(highwayCruise);
    expect(approachingTurnAtSpeed).toBeGreaterThanOrEqual(17.5);
    expect(urbanSlow).toBeGreaterThan(highwayCruise);
  });

  it("anchors vehicle at 65-70% down the viewport along heading, independent of viewport size (UI-34)", () => {
    const vehicle = { lat: 22.37, lon: 113.58 };
    // Heading north (0 deg): map center must shift north of vehicle so vehicle renders below center (68% down)
    const centerNorthSmall = computeAnchorOffsetCenterGcj(vehicle, 0, 17, 600, 0.68);
    const centerNorthTall = computeAnchorOffsetCenterGcj(vehicle, 0, 17, 1200, 0.68);

    expect(centerNorthSmall.lat).toBeGreaterThan(vehicle.lat);
    expect(centerNorthSmall.lon).toBeCloseTo(vehicle.lon, 5);
    // Taller viewport shifts center further ahead in meters so normalized 68% anchor stays constant
    expect(centerNorthTall.lat - vehicle.lat).toBeCloseTo((centerNorthSmall.lat - vehicle.lat) * 2, 4);

    // Heading east (90 deg): map center shifts east of vehicle
    const centerEast = computeAnchorOffsetCenterGcj(vehicle, 90, 17, 800, 0.68);
    expect(centerEast.lon).toBeGreaterThan(vehicle.lon);
    expect(centerEast.lat).toBeCloseTo(vehicle.lat, 5);
  });

  it("applies 3D pitch by default and 0 pitch in 2D mode (UI-35)", () => {
    const cam = new MapCameraController();
    const frame3d = cam.computeFollowFrame({
      vehicleGcj: { lat: 22.37, lon: 113.58 },
      headingDeg: 0,
      speedMps: 8,
      gpsHealth: "normal",
      distanceToNextManeuverM: 400,
      perspective: "3d",
      viewportHeightPx: 800,
    });
    const frame2d = cam.computeFollowFrame({
      vehicleGcj: { lat: 22.37, lon: 113.58 },
      headingDeg: 0,
      speedMps: 8,
      gpsHealth: "normal",
      distanceToNextManeuverM: 400,
      perspective: "2d",
      viewportHeightPx: 800,
    });

    expect(frame3d.pitchDeg).toBeGreaterThanOrEqual(45);
    expect(frame2d.pitchDeg).toBe(0);
  });
});
