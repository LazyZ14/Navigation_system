import { describe, expect, it, vi } from "vitest";
import { wgs84ToGcj02 } from "../coord-transform";
import { buildIndexedAmapRoute, type GcjPoint, type IndexedAmapRoute } from "../amap-route-matcher";
import {
  AmapLiveController,
  type LiveGpsFixPayload,
  type LiveNavSnapshot,
} from "../amap-live-controller";

const BASE_TIME_MS = Date.parse("2026-11-27T05:10:00.000Z");

function makeFix(
  overrides: Partial<LiveGpsFixPayload> & { lat: number; lon: number; sequence?: number },
  offsetMs = 0,
): LiveGpsFixPayload {
  const sampleIso = new Date(BASE_TIME_MS + offsetMs).toISOString();
  const recvIso = new Date(BASE_TIME_MS + offsetMs + 28).toISOString();
  return {
    device_id: "iphone",
    stream_id: "19989152-7c55-40c8-b98f-fdf7d5aa81d9",
    sequence: overrides.sequence ?? 0,
    lat: overrides.lat,
    lon: overrides.lon,
    accuracy_m: overrides.accuracy_m ?? 6.0,
    speed_mps: overrides.speed_mps === undefined ? 8.0 : overrides.speed_mps,
    heading_deg: overrides.heading_deg === undefined ? 0 : overrides.heading_deg,
    timestamp: overrides.timestamp ?? sampleIso,
    received_at: overrides.received_at ?? recvIso,
  };
}

function buildZhuhaiNorthRouteFromWgs(): IndexedAmapRoute {
  const startGcj = wgs84ToGcj02(22.3700, 113.5786);
  const endGcj = wgs84ToGcj02(22.3750, 113.5786);
  return buildIndexedAmapRoute({
    distance: 550,
    time: 60,
    steps: [
      {
        instruction: "沿港湾大道向北直行",
        path: [
          [startGcj.lon, startGcj.lat],
          [endGcj.lon, endGcj.lat],
        ],
      },
    ],
  });
}

describe("AmapLiveController", () => {
  it("converts incoming WGS-84 fix to GCJ-02 and marks stream offline after 10s heartbeat timeout", () => {
    const snapshots: LiveNavSnapshot[] = [];
    const controller = new AmapLiveController({
      onSnapshot: (s) => snapshots.push(s),
      requestRecalculateRoute: async () => null,
    });

    controller.setMode("live");
    controller.ingestFix(makeFix({ lat: 22.3734, lon: 113.5786, speed_mps: 5.0, heading_deg: 85 }), BASE_TIME_MS + 50);

    const active = snapshots[snapshots.length - 1];
    const expectedGcj = wgs84ToGcj02(22.3734, 113.5786);
    expect(active.online).toBe(true);
    expect(active.rawWgs84).toEqual({ lat: 22.3734, lon: 113.5786 });
    expect(active.displayPositionGcj?.lat).toBeCloseTo(expectedGcj.lat, 5);
    expect(active.displayPositionGcj?.lon).toBeCloseTo(expectedGcj.lon, 5);
    expect(active.speedKmh).toBeCloseTo(18.0, 1);
    expect(active.delayMs).toBe(28);

    // 11 seconds later without new fixes -> offline
    controller.tickHeartbeat(BASE_TIME_MS + 11_100);
    const expired = snapshots[snapshots.length - 1];
    expect(expired.online).toBe(false);
    expect(expired.statusText).toContain("离线");
  });

  it("rejects noisy fixes with accuracy_m > 100 without moving vehicle or incrementing off-route count", () => {
    const snapshots: LiveNavSnapshot[] = [];
    const recalc = vi.fn(async () => null);
    const controller = new AmapLiveController({
      onSnapshot: (s) => snapshots.push(s),
      requestRecalculateRoute: recalc,
    });

    controller.setMode("live");
    controller.setActiveRoute(buildZhuhaiNorthRouteFromWgs());

    // Valid on-route fix
    controller.ingestFix(makeFix({ sequence: 1, lat: 22.3710, lon: 113.5786, accuracy_m: 8 }), BASE_TIME_MS + 100);
    const goodPos = snapshots[snapshots.length - 1].displayPositionGcj!;

    // 4 wild fixes 500m away with poor accuracy (150m)
    for (let i = 2; i <= 5; i++) {
      controller.ingestFix(
        makeFix({ sequence: i, lat: 22.3710, lon: 113.5840, accuracy_m: 150 }, i * 200),
        BASE_TIME_MS + i * 200 + 30,
      );
    }

    const latest = snapshots[snapshots.length - 1];
    expect(latest.weakSignal).toBe(true);
    expect(latest.displayPositionGcj).toEqual(goodPos);
    expect(latest.offRouteCount).toBe(0);
    expect(recalc).not.toHaveBeenCalled();
  });

  it("snaps to route during normal driving and stops off-route checks once arrived (<= 25m)", () => {
    const snapshots: LiveNavSnapshot[] = [];
    const recalc = vi.fn(async () => null);
    const controller = new AmapLiveController({
      onSnapshot: (s) => snapshots.push(s),
      requestRecalculateRoute: recalc,
    });

    const route = buildZhuhaiNorthRouteFromWgs();
    controller.setMode("live");
    controller.setActiveRoute(route);

    // ~8m east of route in WGS-84 -> should snap back onto route longitude
    controller.ingestFix(makeFix({ sequence: 1, lat: 22.3720, lon: 113.57868, heading_deg: 0 }), BASE_TIME_MS + 100);
    const mid = snapshots[snapshots.length - 1];
    expect(mid.match).not.toBeNull();
    expect(mid.displayPositionGcj?.lon).toBeCloseTo(route.path[0].lon, 5);
    expect(mid.arrived).toBe(false);

    // Arrive within 25m of destination (lat 22.37495 vs 22.3750)
    controller.ingestFix(makeFix({ sequence: 2, lat: 22.37495, lon: 113.5786, heading_deg: 0 }, 1000), BASE_TIME_MS + 1050);
    const end = snapshots[snapshots.length - 1];
    expect(end.arrived).toBe(true);

    // Even if user walks >60m away after arrival, no off-route recalculation fires
    for (let i = 3; i <= 6; i++) {
      controller.ingestFix(makeFix({ sequence: i, lat: 22.37495, lon: 113.5800 }, i * 1000), BASE_TIME_MS + i * 1000 + 30);
    }
    expect(recalc).not.toHaveBeenCalled();
  });

  it("triggers exactly one off-route recalculation after 3 consecutive >50m fixes (accuracy <= 50m) and enforces 10s cooldown", async () => {
    const snapshots: LiveNavSnapshot[] = [];
    const newRouteStart = wgs84ToGcj02(22.3720, 113.5800);
    const newRouteEnd = wgs84ToGcj02(22.3750, 113.5800);
    const rerouted = buildIndexedAmapRoute({
      distance: 330,
      time: 40,
      steps: [{ instruction: "沿新规划金凤路向北行驶", path: [[newRouteStart.lon, newRouteStart.lat], [newRouteEnd.lon, newRouteEnd.lat]] }],
    });

    const recalc = vi.fn(async (_origin: GcjPoint) => rerouted);
    const controller = new AmapLiveController({
      onSnapshot: (s) => snapshots.push(s),
      requestRecalculateRoute: recalc,
    });

    controller.setMode("live");
    controller.setActiveRoute(buildZhuhaiNorthRouteFromWgs());

    // 3 consecutive fixes ~140m east of original route (within 1.5s)
    controller.ingestFix(makeFix({ sequence: 1, lat: 22.3720, lon: 113.5800, accuracy_m: 10 }, 200), BASE_TIME_MS + 230);
    expect(recalc).toHaveBeenCalledTimes(0);
    controller.ingestFix(makeFix({ sequence: 2, lat: 22.3722, lon: 113.5800, accuracy_m: 10 }, 400), BASE_TIME_MS + 430);
    expect(recalc).toHaveBeenCalledTimes(0);
    controller.ingestFix(makeFix({ sequence: 3, lat: 22.3724, lon: 113.5800, accuracy_m: 10 }, 600), BASE_TIME_MS + 630);
    expect(recalc).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    await Promise.resolve();

    const afterReroute = snapshots[snapshots.length - 1];
    expect(afterReroute.recalculating).toBe(false);
    expect(afterReroute.statusText).toContain("重新规划");

    // Diverge again during 10s cooldown (at t = +3s) -> must NOT re-trigger yet
    for (let i = 4; i <= 7; i++) {
      controller.ingestFix(
        makeFix({ sequence: i, lat: 22.3725, lon: 113.5820, accuracy_m: 10 }, i * 500),
        BASE_TIME_MS + i * 500 + 30,
      );
    }
    expect(recalc).toHaveBeenCalledTimes(1);

    // After 10s cooldown passes (t = +12s), another valid off-route fix triggers recalculation #2
    controller.ingestFix(
      makeFix({ sequence: 8, lat: 22.3726, lon: 113.5820, accuracy_m: 10 }, 12_000),
      BASE_TIME_MS + 12_030,
    );
    expect(recalc).toHaveBeenCalledTimes(2);
  });

  it("handles unreachable route (requestRecalculateRoute returning null) with clear error status", async () => {
    const snapshots: LiveNavSnapshot[] = [];
    const recalc = vi.fn(async () => null);
    const controller = new AmapLiveController({
      onSnapshot: (s) => snapshots.push(s),
      requestRecalculateRoute: recalc,
    });

    controller.setMode("live");
    controller.setActiveRoute(buildZhuhaiNorthRouteFromWgs());

    for (let i = 1; i <= 3; i++) {
      controller.ingestFix(
        makeFix({ sequence: i, lat: 22.3720, lon: 113.5900, accuracy_m: 8 }, i * 300),
        BASE_TIME_MS + i * 300 + 20,
      );
    }

    await Promise.resolve();
    await Promise.resolve();

    const latest = snapshots[snapshots.length - 1];
    expect(recalc).toHaveBeenCalledTimes(1);
    expect(latest.recalculating).toBe(false);
    expect(latest.statusText).toContain("无可达");
  });

  it("ignores stale in-flight recalculation result after switching back to demo mode", async () => {
    let resolveReroute!: (r: IndexedAmapRoute | null) => void;
    const pendingPromise = new Promise<IndexedAmapRoute | null>((resolve) => {
      resolveReroute = resolve;
    });

    const snapshots: LiveNavSnapshot[] = [];
    const controller = new AmapLiveController({
      onSnapshot: (s) => snapshots.push(s),
      requestRecalculateRoute: () => pendingPromise,
    });

    const route = buildZhuhaiNorthRouteFromWgs();
    controller.setMode("live");
    controller.setActiveRoute(route);

    for (let i = 1; i <= 3; i++) {
      controller.ingestFix(
        makeFix({ sequence: i, lat: 22.3720, lon: 113.5810, accuracy_m: 8 }, i * 200),
        BASE_TIME_MS + i * 200 + 20,
      );
    }
    expect(snapshots[snapshots.length - 1].recalculating).toBe(true);

    // User switches to Demo mode before AMap Driving callback returns
    controller.setMode("demo");
    resolveReroute(route);
    await Promise.resolve();
    await Promise.resolve();

    const finalSnap = snapshots[snapshots.length - 1];
    expect(finalSnap.mode).toBe("demo");
    expect(finalSnap.recalculating).toBe(false);
    expect(finalSnap.statusText).not.toContain("重新规划");
  });

  it("deduplicates repeated/older sequence within same stream_id and honors initialAgeMs", () => {
    const snapshots: LiveNavSnapshot[] = [];
    const controller = new AmapLiveController({
      onSnapshot: (s) => snapshots.push(s),
      requestRecalculateRoute: async () => null,
    });

    controller.setMode("live");
    // Initial snapshot from /api/gps/latest is already 8500ms old
    const seq5 = makeFix({ sequence: 5, lat: 22.3734, lon: 113.5786, speed_mps: 6.0 });
    controller.ingestFix(seq5, BASE_TIME_MS + 8500, 8500);
    const snapCountAfterFirst = snapshots.length;

    // Duplicate seq=5 from WS connect and out-of-order seq=4 must be ignored completely
    controller.ingestFix(seq5, BASE_TIME_MS + 8600);
    controller.ingestFix(makeFix({ sequence: 4, lat: 22.3740, lon: 113.5790 }), BASE_TIME_MS + 8700);
    expect(snapshots.length).toBe(snapCountAfterFirst);

    // Only 2 seconds later (total age 10.5s > 10s), heartbeat must mark stream offline!
    controller.tickHeartbeat(BASE_TIME_MS + 10_500);
    expect(snapshots[snapshots.length - 1].online).toBe(false);
  });

  it("preserves recalculating and failed-recalculation status across subsequent 5Hz fixes during cooldown", async () => {
    let resolveReroute!: (r: IndexedAmapRoute | null) => void;
    const recalc = vi.fn(
      () =>
        new Promise<IndexedAmapRoute | null>((resolve) => {
          resolveReroute = resolve;
        }),
    );

    const snapshots: LiveNavSnapshot[] = [];
    const controller = new AmapLiveController({
      onSnapshot: (s) => snapshots.push(s),
      requestRecalculateRoute: recalc,
    });

    controller.setMode("live");
    controller.setActiveRoute(buildZhuhaiNorthRouteFromWgs());

    // Drive off-route PAST the destination latitude (22.3755 > 22.3750, ~140m east)
    for (let i = 1; i <= 3; i++) {
      controller.ingestFix(
        makeFix({ sequence: i, lat: 22.3755, lon: 113.5800, accuracy_m: 8 }, i * 200),
        BASE_TIME_MS + i * 200 + 20,
      );
    }
    expect(snapshots[snapshots.length - 1].arrived).toBe(false);
    expect(snapshots[snapshots.length - 1].recalculating).toBe(true);
    expect(snapshots[snapshots.length - 1].statusText).toContain("正在重新规划");

    // Next 5Hz fix while recalculating must NOT clobber "正在重新规划"
    controller.ingestFix(
      makeFix({ sequence: 4, lat: 22.3756, lon: 113.5800, accuracy_m: 8 }, 800),
      BASE_TIME_MS + 820,
    );
    expect(snapshots[snapshots.length - 1].statusText).toContain("正在重新规划");

    // Recalculation fails (unreachable)
    resolveReroute(null);
    await Promise.resolve();
    await Promise.resolve();
    expect(snapshots[snapshots.length - 1].statusText).toContain("无可达");

    // Subsequent 5Hz off-route fix during 10s cooldown must NOT erase the "无可达" failure status
    controller.ingestFix(
      makeFix({ sequence: 5, lat: 22.3757, lon: 113.5800, accuracy_m: 8 }, 1000),
      BASE_TIME_MS + 1020,
    );
    expect(snapshots[snapshots.length - 1].statusText).toContain("无可达");
  });

  it("reports 3-tier gpsHealth (normal / low_accuracy / unavailable) alongside existing fields (UI-50)", () => {
    const snapshots: LiveNavSnapshot[] = [];
    const controller = new AmapLiveController({
      onSnapshot: (s) => snapshots.push(s),
      requestRecalculateRoute: async () => null,
    });

    controller.setMode("live");
    expect(snapshots[snapshots.length - 1].gpsHealth).toBe("unavailable");

    // accuracy <= 50m & online -> normal
    controller.ingestFix(makeFix({ sequence: 1, lat: 22.3734, lon: 113.5786, accuracy_m: 12 }), BASE_TIME_MS + 50);
    expect(snapshots[snapshots.length - 1].gpsHealth).toBe("normal");

    // 50m < accuracy <= 100m & online -> low_accuracy
    controller.ingestFix(makeFix({ sequence: 2, lat: 22.3735, lon: 113.5786, accuracy_m: 75 }, 500), BASE_TIME_MS + 550);
    expect(snapshots[snapshots.length - 1].gpsHealth).toBe("low_accuracy");
    expect(snapshots[snapshots.length - 1].online).toBe(true);
    expect(snapshots[snapshots.length - 1].weakSignal).toBe(false);

    // accuracy > 100m -> unavailable (and weakSignal=true)
    controller.ingestFix(makeFix({ sequence: 3, lat: 22.3736, lon: 113.5786, accuracy_m: 140 }, 1000), BASE_TIME_MS + 1050);
    expect(snapshots[snapshots.length - 1].gpsHealth).toBe("unavailable");
    expect(snapshots[snapshots.length - 1].weakSignal).toBe(true);

    // Recover to normal, then expire heartbeat -> unavailable
    controller.ingestFix(makeFix({ sequence: 4, lat: 22.3737, lon: 113.5786, accuracy_m: 10 }, 1500), BASE_TIME_MS + 1550);
    expect(snapshots[snapshots.length - 1].gpsHealth).toBe("normal");
    controller.tickHeartbeat(BASE_TIME_MS + 15_000);
    expect(snapshots[snapshots.length - 1].gpsHealth).toBe("unavailable");
  });

  it("manual reroute retry cannot bypass cooldown, NaN/missing GPS, or duplicate an in-flight replan, and succeeds once ready", async () => {
    let resolvePending!: (route: IndexedAmapRoute | null) => void;
    let callCount = 0;
    const recalc = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<IndexedAmapRoute | null>((resolve) => {
          resolvePending = resolve;
        });
      }
      return Promise.resolve(buildZhuhaiNorthRouteFromWgs());
    });

    const controller = new AmapLiveController({ onSnapshot() {}, requestRecalculateRoute: recalc });
    controller.setMode("live");
    controller.setActiveRoute(buildZhuhaiNorthRouteFromWgs());

    for (let i = 1; i <= 3; i++) {
      controller.ingestFix(makeFix({ sequence: i, lat: 22.372, lon: 113.59 }), BASE_TIME_MS + i * 100);
    }
    expect(recalc).toHaveBeenCalledTimes(1);

    // Concurrent retry while first replan is still pending MUST be blocked
    expect(controller.retryRecalculate(BASE_TIME_MS + 500)).toBe(false);
    expect(recalc).toHaveBeenCalledTimes(1);

    resolvePending(null);
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getSnapshot().recalculating).toBe(false);

    // Blocked within 10s cooldown
    expect(controller.retryRecalculate(BASE_TIME_MS + 1000)).toBe(false);
    expect(controller.getRerouteCooldownRemainingMs(BASE_TIME_MS + 1000)).toBeGreaterThan(8000);
    expect(recalc).toHaveBeenCalledTimes(1);

    // NaN / weak accuracy after cooldown MUST be blocked
    controller.ingestFix(makeFix({ sequence: 4, lat: 22.372, lon: 113.59, accuracy_m: Number.NaN }), BASE_TIME_MS + 12_000);
    expect(controller.retryRecalculate(BASE_TIME_MS + 12_000)).toBe(false);
    expect(recalc).toHaveBeenCalledTimes(1);

    // Trigger a fresh normal fix just before a cooldown boundary? Better: stop auto-recalc on normal fix inside cooldown,
    // wait for cooldown to elapse while GPS is still fresh (age < 10s), then invoke manual retryRecalculate!
    const cooldownStartController = new AmapLiveController({ onSnapshot() {}, requestRecalculateRoute: recalc });
    callCount = 0;
    cooldownStartController.setMode("live");
    cooldownStartController.setActiveRoute(buildZhuhaiNorthRouteFromWgs());
    for (let i = 1; i <= 3; i++) {
      cooldownStartController.ingestFix(makeFix({ sequence: i, lat: 22.372, lon: 113.59 }), BASE_TIME_MS + i * 100);
    }
    resolvePending(null);
    await Promise.resolve();
    await Promise.resolve();
    // Fresh fix arrives at +9000ms (still inside 10s cooldown since +100ms, so auto-recalc does NOT fire)
    cooldownStartController.ingestFix(makeFix({ sequence: 4, lat: 22.372, lon: 113.59, accuracy_m: 8 }), BASE_TIME_MS + 9_000);
    expect(recalc).toHaveBeenCalledTimes(2); // 1st from previous controller + 1 from this controller
    // At +10_500ms: cooldown from +100ms has elapsed (10.4s >= 10s) AND fix from +9000ms is fresh (1.5s <= 10s)
    expect(cooldownStartController.retryRecalculate(BASE_TIME_MS + 10_500)).toBe(true);
    expect(recalc).toHaveBeenCalledTimes(3);
    await Promise.resolve();
    await Promise.resolve();
    expect(cooldownStartController.getSnapshot().recalculating).toBe(false);
  });

  it("clears displayPositionGcj, weakSignal, and speedKmh on setMode('live') rehydration", () => {
    const controller = new AmapLiveController({ onSnapshot() {}, requestRecalculateRoute: async () => null });
    controller.setMode("live");
    controller.ingestFix(makeFix({ lat: 22.3734, lon: 113.5786, speed_mps: 10 }), BASE_TIME_MS + 50);
    expect(controller.getSnapshot().gpsHealth).toBe("normal");
    expect(controller.getSnapshot().displayPositionGcj).not.toBeNull();
    expect(controller.getSnapshot().speedKmh).toBeGreaterThan(0);

    // Inject weakSignal before rehydrating
    controller.ingestFix(makeFix({ sequence: 2, lat: 22.3734, lon: 113.5786, accuracy_m: 150 }), BASE_TIME_MS + 100);
    expect(controller.getSnapshot().weakSignal).toBe(true);

    controller.setMode("live");
    const resetSnap = controller.getSnapshot();
    expect(resetSnap.gpsHealth).toBe("unavailable");
    expect(resetSnap.weakSignal).toBe(false);
    expect(resetSnap.displayPositionGcj).toBeNull();
    expect(resetSnap.displayHeadingDeg).toBeNull();
    expect(resetSnap.speedKmh).toBeNull();
  });

  it("never matches or marks arrival from a latest snapshot older than the GPS timeout", () => {
    const controller = new AmapLiveController({ onSnapshot() {}, requestRecalculateRoute: async () => null });
    controller.setMode("live");
    controller.setActiveRoute(buildZhuhaiNorthRouteFromWgs());
    controller.ingestFix(makeFix({ lat: 22.3750, lon: 113.5786 }), BASE_TIME_MS + 12000, 12000);
    expect(controller.getSnapshot().gpsHealth).toBe("unavailable");
    expect(controller.getSnapshot().arrived).toBe(false);
    expect(controller.getSnapshot().match).toBeNull();
  });

  it("does not repeatedly auto-reroute from the same stationary off-route coordinate, preserves non-null match on reroute, and resumes auto-reroute after moving >= 15m", async () => {
    const snapshots: LiveNavSnapshot[] = [];
    const newRouteStart = wgs84ToGcj02(22.3720, 113.5800);
    const newRouteEnd = wgs84ToGcj02(22.3750, 113.5800);
    const rerouted = buildIndexedAmapRoute({
      distance: 330,
      time: 40,
      steps: [{ instruction: "沿新规划路段向北直行", path: [[newRouteStart.lon, newRouteStart.lat], [newRouteEnd.lon, newRouteEnd.lat]] }],
    });
    const recalc = vi.fn(async (_origin: GcjPoint) => rerouted);
    const controller = new AmapLiveController({
      onSnapshot: (s) => snapshots.push(s),
      requestRecalculateRoute: recalc,
    });

    controller.setMode("live");
    controller.setActiveRoute(buildZhuhaiNorthRouteFromWgs());

    // Stationary >50m east of initial route: 3 fixes trigger 1 auto-reroute.
    for (let i = 1; i <= 3; i++) {
      controller.ingestFix(
        makeFix({ sequence: i, lat: 22.3720, lon: 113.5800, speed_mps: 0, accuracy_m: 8 }, i * 1000),
        BASE_TIME_MS + i * 1000 + 20,
      );
    }
    expect(recalc).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();

    const afterReroute = snapshots[snapshots.length - 1];
    expect(afterReroute.match).not.toBeNull();
    expect(afterReroute.match?.distanceToNextManeuverM).toBeGreaterThanOrEqual(0);

    // Move ~200m further east so it stays off even the new route, then keep stationary/micro-jittering (< 15m) past 10s cooldown.
    // Wait: let's keep it off BOTH routes by testing with a route that remains >50m away from (22.3720, 113.5800)!
    const farRouteStart = wgs84ToGcj02(22.3720, 113.5820);
    const farRouteEnd = wgs84ToGcj02(22.3750, 113.5820);
    const stillFarRoute = buildIndexedAmapRoute({
      distance: 330,
      time: 40,
      steps: [{ instruction: "远端道路", path: [[farRouteStart.lon, farRouteStart.lat], [farRouteEnd.lon, farRouteEnd.lat]] }],
    });
    const recalcFar = vi.fn(async (_origin: GcjPoint) => stillFarRoute);
    const farSnapshots: LiveNavSnapshot[] = [];
    const stationaryController = new AmapLiveController({
      onSnapshot: (s) => farSnapshots.push(s),
      requestRecalculateRoute: recalcFar,
    });
    stationaryController.setMode("live");
    stationaryController.setActiveRoute(buildZhuhaiNorthRouteFromWgs());

    for (let i = 1; i <= 3; i++) {
      stationaryController.ingestFix(
        makeFix({ sequence: i, lat: 22.3720, lon: 113.5800, speed_mps: 0, accuracy_m: 8 }, i * 1000),
        BASE_TIME_MS + i * 1000 + 20,
      );
    }
    expect(recalcFar).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(farSnapshots[farSnapshots.length - 1].match).not.toBeNull();

    // Past 10s cooldown at exact same point or <15m jitter -> must NOT auto-reroute again
    for (let i = 4; i <= 7; i++) {
      const t = 14_000 + (i - 4) * 2000;
      stationaryController.ingestFix(
        makeFix({ sequence: i, lat: 22.37202, lon: 113.58002, speed_mps: 0, accuracy_m: 8 }, t),
        BASE_TIME_MS + t + 20,
      );
    }
    expect(recalcFar).toHaveBeenCalledTimes(1);

    // Move >= 15m -> automatic rerouting resumes
    stationaryController.ingestFix(
      makeFix({ sequence: 8, lat: 22.3720, lon: 113.5806, speed_mps: 6, accuracy_m: 8 }, 24_000),
      BASE_TIME_MS + 24_020,
    );
    expect(recalcFar).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    await Promise.resolve();

    // When a stationary recalc fails (recalcFailed=true), auto-reroute stays suppressed without movement,
    // while explicit manual retryRecalculate() after cooldown is still allowed.
    let returnNull = true;
    const recalcFailThenRecover = vi.fn(async (_origin: GcjPoint) =>
      returnNull ? null : stillFarRoute,
    );
    const retryController = new AmapLiveController({
      onSnapshot() {},
      requestRecalculateRoute: recalcFailThenRecover,
    });
    retryController.setMode("live");
    retryController.setActiveRoute(buildZhuhaiNorthRouteFromWgs());
    for (let i = 1; i <= 3; i++) {
      retryController.ingestFix(
        makeFix({ sequence: i, lat: 22.3720, lon: 113.5800, speed_mps: 0, accuracy_m: 8 }, i * 1000),
        BASE_TIME_MS + i * 1000 + 20,
      );
    }
    expect(recalcFailThenRecover).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();

    // Past 10s cooldown while stationary -> auto-reroute does not repeat
    retryController.ingestFix(
      makeFix({ sequence: 4, lat: 22.37201, lon: 113.58001, speed_mps: 0, accuracy_m: 8 }, 15_000),
      BASE_TIME_MS + 15_020,
    );
    expect(recalcFailThenRecover).toHaveBeenCalledTimes(1);

    returnNull = false;
    expect(retryController.retryRecalculate(BASE_TIME_MS + 16_000)).toBe(true);
    expect(recalcFailThenRecover).toHaveBeenCalledTimes(2);
  });
});
