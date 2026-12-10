import {
  calculateSegmentHeadingDeg,
  distanceBetweenGcjM,
  type IndexedAmapRoute,
} from "../amap-route-matcher";
import { fromAmapGcj02 } from "./amap-map-adapter";
import type { Gcj02Position, Wgs84Position } from "../state/navigation-types";

export type DemoPlaybackStatus = "idle" | "playing" | "paused" | "arrived";

export interface DemoPlaybackOptions {
  /** Synthetic cruising speed in m/s (default ~50 km/h) */
  speedMps?: number;
}

export interface DemoPlaybackTick {
  status: DemoPlaybackStatus;
  positionWgs84: Wgs84Position;
  positionGcj02: Gcj02Position;
  headingDeg: number;
  distanceAlongM: number;
  remainingDistanceM: number;
  distanceToNextManeuverM: number;
  etaSeconds: number;
  currentStepIndex: number;
  currentInstruction: string;
  nextInstruction: string | null;
  arrived: boolean;
}

interface RouteSegment {
  start: Gcj02Position;
  end: Gcj02Position;
  startDistM: number;
  lengthM: number;
  headingDeg: number;
}

const DEFAULT_DEMO_SPEED_MPS = 13.89; // ~50 km/h

/**
 * Deterministic synthetic Demo position stepper (ADR-004, UI-43, UI-45).
 * Identical route + tick deltaMs sequence always yields identical poses & instructions.
 */
export class DemoPlaybackEngine {
  private readonly route: IndexedAmapRoute;
  private readonly speedMps: number;
  private readonly segments: RouteSegment[] = [];
  private readonly totalLengthM: number;

  private status: DemoPlaybackStatus = "idle";
  private distanceAlongM = 0;

  constructor(route: IndexedAmapRoute, options: DemoPlaybackOptions = {}) {
    this.route = route;
    this.speedMps =
      options.speedMps !== undefined && options.speedMps > 0
        ? options.speedMps
        : DEFAULT_DEMO_SPEED_MPS;

    let cumulativeM = 0;
    for (let i = 0; i < route.path.length - 1; i++) {
      const p0 = route.path[i];
      const p1 = route.path[i + 1];
      const len = distanceBetweenGcjM(p0, p1);
      if (len <= 0) continue;
      this.segments.push({
        start: { crs: "GCJ-02", lat: p0.lat, lon: p0.lon },
        end: { crs: "GCJ-02", lat: p1.lat, lon: p1.lon },
        startDistM: cumulativeM,
        lengthM: len,
        headingDeg: calculateSegmentHeadingDeg(p0, p1),
      });
      cumulativeM += len;
    }
    this.totalLengthM = cumulativeM;
  }

  getStatus(): DemoPlaybackStatus {
    return this.status;
  }

  start(): DemoPlaybackTick {
    this.distanceAlongM = 0;
    this.status = this.totalLengthM > 0 ? "playing" : "arrived";
    return this.sample();
  }

  pause(): DemoPlaybackTick {
    if (this.status === "playing") {
      this.status = "paused";
    }
    return this.sample();
  }

  resume(): DemoPlaybackTick {
    if (this.status === "paused") {
      this.status = "playing";
    }
    return this.sample();
  }

  restart(): DemoPlaybackTick {
    return this.start();
  }

  restore(distanceM: number, arrived = false): DemoPlaybackTick {
    this.distanceAlongM = arrived
      ? this.totalLengthM
      : Math.min(this.totalLengthM, Math.max(0, distanceM));
    this.status = arrived || this.distanceAlongM >= this.totalLengthM ? "arrived" : "paused";
    return this.sample();
  }

  end(): void {
    this.status = "idle";
    this.distanceAlongM = 0;
  }

  tick(deltaMs: number): DemoPlaybackTick {
    if (this.status === "playing" && deltaMs > 0) {
      this.distanceAlongM = Math.min(
        this.totalLengthM,
        this.distanceAlongM + this.speedMps * (deltaMs / 1000),
      );
      if (this.distanceAlongM >= this.totalLengthM) {
        this.distanceAlongM = this.totalLengthM;
        this.status = "arrived";
      }
    }
    return this.sample();
  }

  private sample(): DemoPlaybackTick {
    let gcj: Gcj02Position;
    let headingDeg = 0;

    if (this.segments.length === 0) {
      const fallback = this.route.path[0] ?? { lat: 0, lon: 0 };
      gcj = { crs: "GCJ-02", lat: fallback.lat, lon: fallback.lon };
    } else {
      let seg = this.segments[this.segments.length - 1];
      for (const candidate of this.segments) {
        if (this.distanceAlongM <= candidate.startDistM + candidate.lengthM) {
          seg = candidate;
          break;
        }
      }
      const ratio =
        seg.lengthM > 0
          ? Math.min(1, Math.max(0, (this.distanceAlongM - seg.startDistM) / seg.lengthM))
          : 1;
      gcj = {
        crs: "GCJ-02",
        lat: seg.start.lat + ratio * (seg.end.lat - seg.start.lat),
        lon: seg.start.lon + ratio * (seg.end.lon - seg.start.lon),
      };
      headingDeg = seg.headingDeg;
    }

    const remainingDistanceM = Math.max(0, this.totalLengthM - this.distanceAlongM);
    const etaSeconds =
      remainingDistanceM > 0 ? Math.max(1, Math.round(remainingDistanceM / this.speedMps)) : 0;

    let currentStepIndex = Math.max(0, this.route.steps.length - 1);
    for (let i = 0; i < this.route.steps.length; i++) {
      if (this.distanceAlongM <= this.route.steps[i].endDistanceM + 0.5) {
        currentStepIndex = i;
        break;
      }
    }

    const currentInstruction = this.route.steps[currentStepIndex]?.instruction ?? "";
    const nextInstruction =
      currentStepIndex + 1 < this.route.steps.length
        ? this.route.steps[currentStepIndex + 1].instruction
        : null;

    return {
      status: this.status,
      positionWgs84: fromAmapGcj02(gcj),
      positionGcj02: gcj,
      headingDeg,
      distanceAlongM: this.distanceAlongM,
      remainingDistanceM,
      distanceToNextManeuverM: Math.max(0, (this.route.steps[currentStepIndex]?.endDistanceM ?? this.totalLengthM) - this.distanceAlongM),
      etaSeconds,
      currentStepIndex,
      currentInstruction,
      nextInstruction,
      arrived: this.status === "arrived",
    };
  }
}
