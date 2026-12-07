import { describe, expect, it } from "vitest";
import { createInitialAppState, navigationReducer } from "../state/navigation-reducer";
import type { PoiDestination, RouteAlternative, Wgs84Position } from "../state/navigation-types";
import {
  clampSplitRatio,
  DEFAULT_SPLIT_RATIO,
  loadSplitRatioPreference,
  saveSplitRatioPreference,
} from "../state/ui-helpers";

const ORIGIN: Wgs84Position = { crs: "WGS-84", lat: 22.3734, lon: 113.5786 };
const DEST: PoiDestination = {
  poiId: "poi-1",
  name: "珠海大剧院",
  position: { crs: "WGS-84", lat: 22.2816, lon: 113.5824 },
};
const ROUTE: RouteAlternative = { routeId: "r-1", distanceM: 12000, durationS: 900 };

function createMemoryStorage(): Pick<Storage, "getItem" | "setItem"> {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe("Phase 2 split shell & ratio persistence (UI-08, UI-13, UI-37, UI-39, UI-43)", () => {
  it("persists user-adjusted split ratio and clamps against narrow container bounds", () => {
    const storage = createMemoryStorage();
    expect(loadSplitRatioPreference(storage)).toBeCloseTo(DEFAULT_SPLIT_RATIO, 5);

    saveSplitRatioPreference(storage, 0.55);
    expect(loadSplitRatioPreference(storage)).toBeCloseTo(0.55, 5);

    // Clamped to safe bounds [0.25, 0.70] on wide viewport
    expect(clampSplitRatio(0.1, 1200)).toBeCloseTo(0.25, 5);
    expect(clampSplitRatio(0.9, 1200)).toBeCloseTo(0.7, 5);

    // Narrow viewport enforces minimum pane width guard
    const narrow = clampSplitRatio(0.15, 640);
    expect(narrow).toBeGreaterThanOrEqual(0.35);
    expect(narrow).toBeLessThanOrEqual(0.65);
  });

  it("enters live_split on Live Start, keeps Demo in single_map, and restores saved split ratio after video fullscreen", () => {
    let live = createInitialAppState({ appMode: "live", splitRatio: 0.52 });
    live = navigationReducer(live, {
      type: "LIVE_GPS_UPDATED",
      level: "normal",
      accuracyM: 6,
      ageMs: 50,
      positionWgs84: ORIGIN,
      headingDeg: 0,
    });
    live = navigationReducer(live, {
      type: "ROUTE_PREVIEW_STARTED",
      originWgs84: ORIGIN,
      destination: DEST,
      requestToken: 1,
    });
    live = navigationReducer(live, {
      type: "ROUTE_PREVIEW_RESOLVED",
      requestToken: 1,
      alternatives: [ROUTE],
    });
    live = navigationReducer(live, { type: "START_NAVIGATION", sessionId: "live-p2" });

    expect(live.layout.viewMode).toBe("live_split");
    expect(live.layout.splitRatio).toBeCloseTo(0.52, 5);

    // Toggle video fullscreen on & off -> restores saved split ratio 0.52
    const full = navigationReducer(live, { type: "TOGGLE_VIDEO_FULLSCREEN" });
    expect(full.layout.viewMode).toBe("live_video_fullscreen");
    const restored = navigationReducer(full, { type: "TOGGLE_VIDEO_FULLSCREEN" });
    expect(restored.layout.viewMode).toBe("live_split");
    expect(restored.layout.splitRatio).toBeCloseTo(0.52, 5);

    // Demo Start stays single_map
    let demo = createInitialAppState({ appMode: "demo" });
    demo = navigationReducer(demo, {
      type: "ROUTE_PREVIEW_STARTED",
      originWgs84: ORIGIN,
      destination: DEST,
      requestToken: 1,
    });
    demo = navigationReducer(demo, {
      type: "ROUTE_PREVIEW_RESOLVED",
      requestToken: 1,
      alternatives: [ROUTE],
    });
    demo = navigationReducer(demo, { type: "START_NAVIGATION", sessionId: "demo-p2" });
    expect(demo.layout.viewMode).toBe("single_map");
  });
});
