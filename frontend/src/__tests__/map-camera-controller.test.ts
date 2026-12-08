import { describe, expect, it } from "vitest";
import {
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

    // Turning east eases counter-clockwise, expressed in the SDK range [0, 360).
    const f2 = cam.computeFollowFrame({
      vehicleGcj: { lat: 22.3705, lon: 113.58 },
      headingDeg: 90,
      speedMps: 10,
      gpsHealth: "normal",
      distanceToNextManeuverM: 500,
      perspective: "3d",
      viewportHeightPx: 800,
    });
    expect(f2.rotationDeg).toBeGreaterThan(270);
    expect(f2.rotationDeg).toBeLessThan(355);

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

  it.each(["2d", "3d"] as const)("leaves %s screen anchoring to the SDK adapter for every viewport height (UI-34)", perspective => {
    const vehicle = { lat: 22.37, lon: 113.58 };
    for (const viewportHeightPx of [600, 1200]) {
      const frame = new MapCameraController().computeFollowFrame({
        vehicleGcj: vehicle,
        headingDeg: 90,
        speedMps: 8,
        gpsHealth: "normal",
        distanceToNextManeuverM: 400,
        perspective,
        viewportHeightPx,
      });
      expect(frame.centerGcj).toEqual(vehicle);
      expect(frame.rotationDeg).toBe(270);
    }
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
