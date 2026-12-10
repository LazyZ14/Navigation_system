import { describe, expect, it } from "vitest";
import { buildIndexedAmapRoute, type IndexedAmapRoute } from "../amap-route-matcher";
import { wgs84ToGcj02 } from "../coord-transform";
import { DemoPlaybackEngine, type DemoPlaybackTick } from "../adapters/demo-playback-engine";

function buildSyntheticTwoStepRoute(): IndexedAmapRoute {
  const p0 = wgs84ToGcj02(22.3700, 113.5786);
  const p1 = wgs84ToGcj02(22.3720, 113.5786); // ~222m north
  const p2 = wgs84ToGcj02(22.3720, 113.5810); // ~247m east
  return buildIndexedAmapRoute({
    distance: 470,
    time: 47,
    steps: [
      {
        instruction: "沿示例北路向北直行",
        path: [
          [p0.lon, p0.lat],
          [p1.lon, p1.lat],
        ],
      },
      {
        instruction: "右转进入示例东路",
        path: [
          [p1.lon, p1.lat],
          [p2.lon, p2.lat],
        ],
      },
    ],
  });
}

describe("DemoPlaybackEngine (deterministic synthetic Demo stepper)", () => {
  it("produces identical state sequences for identical route and tick schedules", () => {
    const route = buildSyntheticTwoStepRoute();
    const runSchedule = () => {
      const engine = new DemoPlaybackEngine(route, { speedMps: 20 });
      engine.start();
      const ticks: DemoPlaybackTick[] = [];
      for (let i = 0; i < 6; i++) {
        ticks.push(engine.tick(1000));
      }
      return ticks;
    };

    const run1 = runSchedule();
    const run2 = runSchedule();
    expect(run1).toEqual(run2);
    expect(run1[0].distanceAlongM).toBeCloseTo(20, 1);
    expect(run1[5].distanceAlongM).toBeCloseTo(120, 1);
    expect(run1[0].currentInstruction).toBe("沿示例北路向北直行");
    expect(run1[0].nextInstruction).toBe("右转进入示例东路");
  });

  it("supports Pause, Resume, Restart, and Arrival without auto-ending (UI-30, UI-45)", () => {
    const route = buildSyntheticTwoStepRoute();
    const engine = new DemoPlaybackEngine(route, { speedMps: 50 });

    engine.start();
    const t1 = engine.tick(2000); // 100m
    expect(t1.status).toBe("playing");
    expect(t1.distanceAlongM).toBeCloseTo(100, 1);

    // Pause halts position advancement
    engine.pause();
    const pausedTick = engine.tick(5000);
    expect(pausedTick.status).toBe("paused");
    expect(pausedTick.distanceAlongM).toBeCloseTo(100, 1);

    // Resume continues from paused distance and advances into step 2
    engine.resume();
    const t2 = engine.tick(4000); // +200m => 300m (in step 2)
    expect(t2.status).toBe("playing");
    expect(t2.distanceAlongM).toBeCloseTo(300, 1);
    expect(t2.currentStepIndex).toBe(1);
    expect(t2.currentInstruction).toBe("右转进入示例东路");

    // Advance to arrival
    const arrived = engine.tick(10_000);
    expect(arrived.status).toBe("arrived");
    expect(arrived.arrived).toBe(true);
    expect(arrived.remainingDistanceM).toBe(0);

    // Restart resets cleanly to start of route and plays again
    engine.restart();
    const restarted = engine.tick(1000);
    expect(restarted.status).toBe("playing");
    expect(restarted.arrived).toBe(false);
    expect(restarted.distanceAlongM).toBeCloseTo(50, 1);
    expect(restarted.currentStepIndex).toBe(0);
  });

  it("clamps negative/oversized distances and snaps to totalLengthM when restoring arrived=true", () => {
    const route = buildSyntheticTwoStepRoute();
    const engine = new DemoPlaybackEngine(route, { speedMps: 20 });

    const neg = engine.restore(-50, false);
    expect(neg.distanceAlongM).toBe(0);
    expect(neg.status).toBe("paused");
    expect(neg.arrived).toBe(false);

    const pastEnd = engine.restore(route.totalDistanceM + 500, false);
    expect(pastEnd.distanceAlongM).toBeCloseTo(route.totalDistanceM, 6);
    expect(pastEnd.remainingDistanceM).toBe(0);
    expect(pastEnd.status).toBe("arrived");
    expect(pastEnd.arrived).toBe(true);

    // Restoring an arrived session whose saved demo_distance_m slightly trailed totalLengthM
    const arrivedEarly = engine.restore(120, true);
    expect(arrivedEarly.status).toBe("arrived");
    expect(arrivedEarly.arrived).toBe(true);
    expect(arrivedEarly.distanceAlongM).toBeCloseTo(route.totalDistanceM, 6);
    expect(arrivedEarly.remainingDistanceM).toBe(0);
  });
});
