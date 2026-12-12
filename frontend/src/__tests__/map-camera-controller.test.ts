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

  it.each(["2d", "3d"] as const)("shifts %s centerGcj forward along headingDeg and scales with viewportHeightPx for 68%% anchor (UI-34)", perspective => {
    const vehicle = { lat: 22.37, lon: 113.58 };
    const frameSmall = new MapCameraController().computeFollowFrame({
      vehicleGcj: vehicle,
      headingDeg: 90,
      speedMps: 8,
      gpsHealth: "normal",
      distanceToNextManeuverM: 400,
      perspective,
      viewportHeightPx: 600,
    });
    const frameLarge = new MapCameraController().computeFollowFrame({
      vehicleGcj: vehicle,
      headingDeg: 90,
      speedMps: 8,
      gpsHealth: "normal",
      distanceToNextManeuverM: 400,
      perspective,
      viewportHeightPx: 1200,
    });

    expect(frameSmall.centerGcj.lon).toBeGreaterThan(vehicle.lon);
    expect(frameSmall.centerGcj.lat).toBeCloseTo(vehicle.lat, 5);
    expect(frameSmall.rotationDeg).toBe(270);

    const deltaSmall = frameSmall.centerGcj.lon - vehicle.lon;
    const deltaLarge = frameLarge.centerGcj.lon - vehicle.lon;
    expect(deltaLarge / deltaSmall).toBeCloseTo(2.0, 2);
  });

  it("applies 3D perspective compensation to computeAnchorOffsetCenterGcj at pitch 50 deg vs 2D pitch 0", () => {
    const vehicle = { lat: 22.37, lon: 113.58 };
    const center2d = computeAnchorOffsetCenterGcj(vehicle, 0, 17.2, 0, 800);
    const center3d = computeAnchorOffsetCenterGcj(vehicle, 0, 17.2, 50, 800);

    const offset2d = center2d.lat - vehicle.lat;
    const offset3d = center3d.lat - vehicle.lat;
    expect(offset2d).toBeGreaterThan(0);
    expect(offset3d / offset2d).toBeGreaterThan(1.1);
    expect(offset3d / offset2d).toBeLessThan(1.6);
  });

  it("converges smoothly and returns identical frame values once stationary", () => {
    const cam = new MapCameraController();
    const vehicle = { lat: 22.37, lon: 113.58 };

    // Initialize at high speed far from turn (zoom 15.5, heading 0)
    cam.computeFollowFrame({
      vehicleGcj: vehicle,
      headingDeg: 0,
      speedMps: 25,
      gpsHealth: "normal",
      distanceToNextManeuverM: 1000,
      perspective: "3d",
      viewportHeightPx: 800,
    });

    // Stop near a maneuver (target zoom 18.0) and run stationary ticks until settled
    let latest = cam.computeFollowFrame({
      vehicleGcj: vehicle,
      headingDeg: 0,
      speedMps: 0,
      gpsHealth: "normal",
      distanceToNextManeuverM: 100,
      perspective: "3d",
      viewportHeightPx: 800,
    });
    for (let i = 0; i < 30; i++) {
      latest = cam.computeFollowFrame({
        vehicleGcj: vehicle,
        headingDeg: 0,
        speedMps: 0,
        gpsHealth: "normal",
        distanceToNextManeuverM: 100,
        perspective: "3d",
        viewportHeightPx: 800,
      });
    }
    const next = cam.computeFollowFrame({
      vehicleGcj: vehicle,
      headingDeg: 0,
      speedMps: 0,
      gpsHealth: "normal",
      distanceToNextManeuverM: 100,
      perspective: "3d",
      viewportHeightPx: 800,
    });
    expect(latest.zoom).toBe(18);
    expect(next).toEqual(latest);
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
