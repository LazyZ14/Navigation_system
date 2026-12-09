import { describe, expect, it } from "vitest";
import {
  createInitialAppState,
  navigationReducer,
} from "../state/navigation-reducer";
import type { PoiDestination, RouteAlternative, Wgs84Position } from "../state/navigation-types";
import {
  deriveDemoPlaybackBarModel,
  deriveDrawerViewModel,
  deriveSystemStatusIndicators,
  deriveTopTurnBarModel,
  deriveVideoHudModel,
  loadVoicePreference,
  saveVoicePreference,
  shouldDismissDrawerOnMapPointer,
} from "../state/ui-helpers";

const ORIGIN: Wgs84Position = { crs: "WGS-84", lat: 22.3734, lon: 113.5786 };
const DEST: PoiDestination = {
  poiId: "poi-1",
  name: "珠海大剧院",
  position: { crs: "WGS-84", lat: 22.2816, lon: 113.5824 },
};
const ROUTE: RouteAlternative = {
  routeId: "r-1",
  distanceM: 12400,
  durationS: 1080,
};

function createMemoryStorage(): Pick<Storage, "getItem" | "setItem"> {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe("Phase 1B UI helpers (UI-19, UI-20, UI-41/42, UI-45/46, UI-48, UI-57)", () => {
  it("defaults voice preference to OFF for first-time users and persists explicit choices (UI-41, UI-42)", () => {
    const storage = createMemoryStorage();
    expect(loadVoicePreference(storage)).toBe(false);

    saveVoicePreference(storage, true);
    expect(loadVoicePreference(storage)).toBe(true);

    saveVoicePreference(storage, false);
    expect(loadVoicePreference(storage)).toBe(false);
  });

  it("dismisses expanded drawer on blank-map tap but ignores drag, pinch, or open confirm modal (UI-57)", () => {
    // Simple tap with expanded drawer -> dismiss
    expect(
      shouldDismissDrawerOnMapPointer({ x: 200, y: 300 }, { x: 202, y: 301 }, 6, false, true, false),
    ).toBe(true);

    // Map drag (> 6px) -> must NOT dismiss
    expect(
      shouldDismissDrawerOnMapPointer({ x: 200, y: 300 }, { x: 225, y: 310 }, 6, false, true, false),
    ).toBe(false);

    // Pinch / multi-touch -> must NOT dismiss
    expect(
      shouldDismissDrawerOnMapPointer({ x: 200, y: 300 }, { x: 201, y: 300 }, 6, true, true, false),
    ).toBe(false);

    // End confirmation dialog open -> must NOT dismiss
    expect(
      shouldDismissDrawerOnMapPointer({ x: 200, y: 300 }, { x: 200, y: 300 }, 6, false, true, true),
    ).toBe(false);

    // Already collapsed -> no-op
    expect(
      shouldDismissDrawerOnMapPointer({ x: 200, y: 300 }, { x: 200, y: 300 }, 6, false, false, false),
    ).toBe(false);
  });

  it("derives independent top turn bar for both Live and Demo active sessions (UI-30, UI-48)", () => {
    let state = createInitialAppState({ appMode: "demo" });
    expect(deriveTopTurnBarModel(state).visible).toBe(false);

    state = navigationReducer(state, {
      type: "ROUTE_PREVIEW_STARTED",
      originWgs84: ORIGIN,
      destination: DEST,
      requestToken: 1,
    });
    state = navigationReducer(state, {
      type: "ROUTE_PREVIEW_RESOLVED",
      requestToken: 1,
      alternatives: [ROUTE],
    });
    state = navigationReducer(state, { type: "START_NAVIGATION", sessionId: "demo-1" });
    state = navigationReducer(state, {
      type: "DEMO_TICK",
      stepIndex: 0,
      distanceAlongM: 100,
      remainingDistanceM: 12300,
      etaSeconds: 1050,
      positionWgs84: ORIGIN,
      headingDeg: 180,
      maneuver: {
        instruction: "沿情侣北路向南直行",
        nextInstruction: "前方右转进入港湾大道",
        distanceM: 450,
      },
      arrived: false,
    });

    const bar = deriveTopTurnBarModel(state);
    expect(bar.visible).toBe(true);
    expect(bar.isArrived).toBe(false);
    expect(bar.primaryText).toContain("沿情侣北路向南直行");
    expect(bar.secondaryText).toContain("前方右转进入港湾大道");

    // Arrival notice keeps top bar visible with arrived state
    state = navigationReducer(state, { type: "NAVIGATION_ARRIVED" });
    const arrivedBar = deriveTopTurnBarModel(state);
    expect(arrivedBar.visible).toBe(true);
    expect(arrivedBar.isArrived).toBe(true);
  });

  it("derives Demo bottom playback bar only in active Demo mode (UI-43, UI-45, UI-46)", () => {
    let demo = createInitialAppState({ appMode: "demo" });
    expect(deriveDemoPlaybackBarModel(demo).visible).toBe(false);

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
    demo = navigationReducer(demo, { type: "START_NAVIGATION", sessionId: "demo-2" });

    const playing = deriveDemoPlaybackBarModel(demo);
    expect(playing.visible).toBe(true);
    expect(playing.canPause).toBe(true);
    expect(playing.canResume).toBe(false);
    expect(playing.canRestart).toBe(true);

    demo = navigationReducer(demo, { type: "DEMO_PAUSE" });
    const paused = deriveDemoPlaybackBarModel(demo);
    expect(paused.canPause).toBe(false);
    expect(paused.canResume).toBe(true);

    // Live active navigation must NEVER show Demo playback bar
    let live = createInitialAppState({ appMode: "live" });
    live = navigationReducer(live, {
      type: "LIVE_GPS_UPDATED",
      level: "normal",
      accuracyM: 6,
      ageMs: 40,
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
    live = navigationReducer(live, { type: "START_NAVIGATION", sessionId: "live-1" });
    expect(deriveDemoPlaybackBarModel(live).visible).toBe(false);
  });

  it("switches drawer view model between pre_nav, active_nav, and staged_change (UI-19, UI-20, UI-44)", () => {
    let state = createInitialAppState({ appMode: "demo" });
    expect(deriveDrawerViewModel(state).panelMode).toBe("pre_nav");
    expect(deriveDrawerViewModel(state).modeSwitchDisabled).toBe(false);

    state = navigationReducer(state, {
      type: "ROUTE_PREVIEW_STARTED",
      originWgs84: ORIGIN,
      destination: DEST,
      requestToken: 1,
    });
    state = navigationReducer(state, {
      type: "ROUTE_PREVIEW_RESOLVED",
      requestToken: 1,
      alternatives: [ROUTE],
    });
    state = navigationReducer(state, { type: "START_NAVIGATION", sessionId: "demo-3" });

    const activeVm = deriveDrawerViewModel(state);
    expect(activeVm.panelMode).toBe("active_nav");
    expect(activeVm.modeSwitchDisabled).toBe(true);
    expect(activeVm.isCollapsed).toBe(true);

    state = navigationReducer(state, { type: "BEGIN_STAGED_CHANGE" });
    expect(deriveDrawerViewModel(state).panelMode).toBe("staged_change");
  });
});


describe("GPS stale guidance", () => {
  it("marks frozen live guidance unavailable and clears the notice on recovery", () => {
    const state = createInitialAppState({ appMode: "live" });
    state.lifecycle = "navigating";
    state.activeSession = {
      sessionId: "synthetic", targetRevision: 1, routeId: "route",
      destination: { poiId: "end", name: "终点", position: { lat: 22.3, lon: 113.5 } },
      remainingDistanceM: 500, etaSeconds: 100,
      maneuver: { instruction: "直行", distanceM: 500 },
      arrivedNoticeVisible: false, rerouting: false, rerouteError: null,
    };
    expect(deriveTopTurnBarModel(state).secondaryText).toContain("定位不可用");
    state.gpsHealth.level = "normal";
    expect(deriveTopTurnBarModel(state).secondaryText).not.toContain("定位不可用");
  });

  it("derives fixed video HUD and accessible non-color-only GPS/Camera/OCR indicators (UI-17, UI-18, UI-40)", () => {
    let state = createInitialAppState({ appMode: "live" });
    state = navigationReducer(state, {
      type: "LIVE_GPS_UPDATED",
      level: "normal",
      accuracyM: 6,
      ageMs: 80,
      positionWgs84: ORIGIN,
      headingDeg: 90,
    });
    state = navigationReducer(state, {
      type: "ROUTE_PREVIEW_STARTED",
      originWgs84: ORIGIN,
      destination: DEST,
      requestToken: 1,
    });
    state = navigationReducer(state, {
      type: "ROUTE_PREVIEW_RESOLVED",
      requestToken: 1,
      alternatives: [ROUTE],
    });
    state = navigationReducer(state, { type: "START_NAVIGATION", sessionId: "live-hud-1" });
    state = navigationReducer(state, {
      type: "NAVIGATION_PROGRESS_UPDATED",
      remainingDistanceM: 320,
      etaSeconds: 45,
      maneuver: { instruction: "前方右转进入情侣路", nextInstruction: "到达目的地", distanceM: 320 },
    });
    state = navigationReducer(state, { type: "CAMERA_STATE_CHANGED", state: "streaming" });

    const hud = deriveVideoHudModel(state);
    expect(hud.visible).toBe(true);
    expect(hud.stale).toBe(false);
    expect(hud.maneuverPrimary).toContain("前方右转");
    expect(hud.destinationName).toBe("珠海大剧院");
    expect(hud.remainingText).toContain("320");

    const indicators = deriveSystemStatusIndicators(state);
    expect(indicators.visible).toBe(true);
    expect(indicators.gps.label).toContain("GPS");
    expect(indicators.camera.label).toContain("摄像头");
    expect(indicators.ocr.label).toContain("OCR");

    // Demo hides both video HUD and status indicators
    const demo = createInitialAppState({ appMode: "demo" });
    expect(deriveVideoHudModel(demo).visible).toBe(false);
    expect(deriveSystemStatusIndicators(demo).visible).toBe(false);

    // Low accuracy surfaces warning consistently on both top turn bar & video HUD
    state = navigationReducer(state, {
      type: "LIVE_GPS_UPDATED",
      level: "low_accuracy",
      accuracyM: 80,
      ageMs: 100,
      positionWgs84: ORIGIN,
      headingDeg: 90,
    });
    expect(deriveTopTurnBarModel(state).secondaryText).toContain("定位精度偏低");
    expect(deriveVideoHudModel(state).maneuverSecondary).toContain("定位精度偏低");

    // Arrived + GPS unavailable preserves arrival headline while marking stale guidance
    state = navigationReducer(state, { type: "NAVIGATION_ARRIVED" });
    state = navigationReducer(state, {
      type: "LIVE_GPS_UPDATED",
      level: "unavailable",
      accuracyM: null,
      ageMs: 12000,
      positionWgs84: null,
      headingDeg: null,
    });
    const arrivedStaleBar = deriveTopTurnBarModel(state);
    expect(arrivedStaleBar.isArrived).toBe(true);
    expect(arrivedStaleBar.secondaryText).toContain("定位不可用");
    const arrivedStaleHud = deriveVideoHudModel(state);
    expect(arrivedStaleHud.isArrived).toBe(true);
    expect(arrivedStaleHud.stale).toBe(true);

    // Indicator tones for error/locked/off states
    state = navigationReducer(state, { type: "CAMERA_STATE_CHANGED", state: "unavailable", error: "掉线" });
    expect(deriveSystemStatusIndicators(state).camera.tone).toBe("error");
    state = navigationReducer(state, { type: "CAMERA_STATE_CHANGED", state: "streaming" });
    state = navigationReducer(state, {
      type: "VISION_EVENT_RECEIVED",
      sessionId: "live-hud-1",
      targetRevision: 1,
      visionState: "locked",
      frameAvailable: true,
      bbox: { x1: 0.1, y1: 0.1, x2: 0.3, y2: 0.3 },
      ocrActive: true,
      ocrHealthy: true,
    });
    expect(deriveSystemStatusIndicators(state).ocr.tone).toBe("ok");
    state = navigationReducer(state, {
      type: "VISION_EVENT_RECEIVED",
      sessionId: "live-hud-1",
      targetRevision: 1,
      visionState: "lost",
      frameAvailable: true,
      ocrActive: true,
      ocrHealthy: false,
    });
    expect(deriveSystemStatusIndicators(state).ocr.tone).toBe("error");
    state = navigationReducer(state, { type: "SET_OCR_CONTROL", control: "off" });
    expect(deriveSystemStatusIndicators(state).ocr.tone).toBe("muted");
  });
});
