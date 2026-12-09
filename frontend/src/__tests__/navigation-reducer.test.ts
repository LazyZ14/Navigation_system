import { describe, expect, it } from "vitest";
import {
  canRenderLockedBboxFromState,
  canStartNavigation,
  canSwitchAppMode,
  createInitialAppState,
  isNavigationActive,
  navigationReducer,
  shouldRenderVisionBbox,
} from "../state/navigation-reducer";
import { createNavigationStore } from "../state/navigation-store";
import type { PoiDestination, RouteAlternative, Wgs84Position } from "../state/navigation-types";
import { fromAmapGcj02, toAmapGcj02, toAmapLngLatTuple, fromAmapLngLatTuple } from "../adapters/amap-map-adapter";
import { distanceBetweenGcjM } from "../amap-route-matcher";

const ORIGIN_WGS84: Wgs84Position = { crs: "WGS-84", lat: 22.3734, lon: 113.5786 };
const DEST_A: PoiDestination = {
  poiId: "poi-a",
  name: "珠海大剧院",
  position: { crs: "WGS-84", lat: 22.2816, lon: 113.5824 },
};
const DEST_B: PoiDestination = {
  poiId: "poi-b",
  name: "唐家湾站",
  position: { crs: "WGS-84", lat: 22.3612, lon: 113.5511 },
};

const ROUTE_A1: RouteAlternative = {
  routeId: "route-a1",
  distanceM: 12400,
  durationS: 1080,
  trafficLights: 12,
  tolls: 0,
};
const ROUTE_A2: RouteAlternative = {
  routeId: "route-a2",
  distanceM: 14100,
  durationS: 1200,
  trafficLights: 8,
  tolls: 5,
};
const ROUTE_B1: RouteAlternative = {
  routeId: "route-b1",
  distanceM: 4200,
  durationS: 480,
};

function setupLiveReadyPreview() {
  let state = createInitialAppState({ appMode: "live" });
  state = navigationReducer(state, {
    type: "LIVE_GPS_UPDATED",
    level: "normal",
    accuracyM: 6,
    ageMs: 80,
    positionWgs84: ORIGIN_WGS84,
    headingDeg: 90,
  });
  state = navigationReducer(state, {
    type: "ROUTE_PREVIEW_STARTED",
    originWgs84: ORIGIN_WGS84,
    destination: DEST_A,
    requestToken: 1,
  });
  state = navigationReducer(state, {
    type: "ROUTE_PREVIEW_RESOLVED",
    requestToken: 1,
    alternatives: [ROUTE_A1, ROUTE_A2],
  });
  return state;
}

describe("navigation-reducer (Phase 1A pure state machine)", () => {
  it("defaults voice guidance to OFF for first-time users and honors saved preference (UI-41, UI-42)", () => {
    const firstTime = createInitialAppState();
    expect(firstTime.voiceGuidance.enabled).toBe(false);
    expect(firstTime.layout.splitRatio).toBeCloseTo(0.4, 5);

    const savedOn = createInitialAppState({ voiceGuidanceEnabled: true });
    expect(savedOn.voiceGuidance.enabled).toBe(true);

    const toggled = navigationReducer(firstTime, { type: "SET_VOICE_GUIDANCE", enabled: true });
    expect(toggled.voiceGuidance.enabled).toBe(true);
  });

  it("blocks Live Start unless GPS health is normal and a valid route is selected (UI-49)", () => {
    let state = createInitialAppState({ appMode: "live" });
    expect(canStartNavigation(state).allowed).toBe(false);

    // Valid route planned, but GPS is unavailable
    state = navigationReducer(state, {
      type: "ROUTE_PREVIEW_STARTED",
      originWgs84: ORIGIN_WGS84,
      destination: DEST_A,
      requestToken: 1,
    });
    state = navigationReducer(state, {
      type: "ROUTE_PREVIEW_RESOLVED",
      requestToken: 1,
      alternatives: [ROUTE_A1],
    });
    expect(canStartNavigation(state).allowed).toBe(false);
    expect(canStartNavigation(state).reason).toBeTruthy();

    // Low accuracy still blocks starting a new live session
    state = navigationReducer(state, {
      type: "LIVE_GPS_UPDATED",
      level: "low_accuracy",
      accuracyM: 75,
      ageMs: 200,
      positionWgs84: ORIGIN_WGS84,
      headingDeg: 0,
    });
    expect(canStartNavigation(state).allowed).toBe(false);
    const blockedStart = navigationReducer(state, { type: "START_NAVIGATION", sessionId: "nav-1" });
    expect(blockedStart.lifecycle).toBe("preview");
    expect(blockedStart.activeSession).toBeNull();

    // Normal GPS allows Start
    state = navigationReducer(state, {
      type: "LIVE_GPS_UPDATED",
      level: "normal",
      accuracyM: 8,
      ageMs: 100,
      positionWgs84: ORIGIN_WGS84,
      headingDeg: 0,
    });
    expect(canStartNavigation(state)).toEqual({ allowed: true, reason: null });

    const started = navigationReducer(state, { type: "START_NAVIGATION", sessionId: "nav-1" });
    expect(started.lifecycle).toBe("navigating");
    expect(started.activeSession?.sessionId).toBe("nav-1");
    expect(started.activeSession?.routeId).toBe("route-a1");
    expect(started.layout.drawer).toBe("collapsed");
  });

  it("locks mode switching during active navigation and isolates Live/Demo streams (UI-43, UI-44)", () => {
    let state = setupLiveReadyPreview();
    expect(canSwitchAppMode(state)).toBe(true);

    state = navigationReducer(state, { type: "START_NAVIGATION", sessionId: "nav-live-1" });
    expect(isNavigationActive(state)).toBe(true);
    expect(canSwitchAppMode(state)).toBe(false);

    // Attempting to switch to demo during live navigation is ignored
    const attemptedSwitch = navigationReducer(state, { type: "SET_APP_MODE", mode: "demo" });
    expect(attemptedSwitch.appMode).toBe("live");
    expect(attemptedSwitch.activeSession?.sessionId).toBe("nav-live-1");

    // Demo ticks are ignored in live mode
    const afterDemoTick = navigationReducer(state, {
      type: "DEMO_TICK",
      stepIndex: 2,
      distanceAlongM: 120,
      remainingDistanceM: 500,
      etaSeconds: 40,
      positionWgs84: ORIGIN_WGS84,
      headingDeg: 45,
      maneuver: { instruction: "直行", distanceM: 100 },
      arrived: false,
    });
    expect(afterDemoTick.demoPlayback.stepIndex).toBe(0);

    // In demo mode, camera/vision/live GPS actions are ignored and layout stays single_map
    let demoState = createInitialAppState({ appMode: "demo" });
    demoState = navigationReducer(demoState, {
      type: "LIVE_GPS_UPDATED",
      level: "normal",
      accuracyM: 5,
      ageMs: 50,
      positionWgs84: ORIGIN_WGS84,
      headingDeg: 0,
    });
    expect(demoState.gpsHealth.level).toBe("unavailable");

    demoState = navigationReducer(demoState, {
      type: "CAMERA_STATE_CHANGED",
      state: "streaming",
    });
    expect(demoState.camera.state).toBe("off");
    expect(demoState.layout.viewMode).toBe("single_map");
  });

  it("rejects stale async search and route preview responses using requestToken", () => {
    let state = createInitialAppState({ appMode: "live" });
    state = navigationReducer(state, { type: "SEARCH_STARTED", query: "咖啡", requestToken: 1 });
    state = navigationReducer(state, { type: "SEARCH_STARTED", query: "大剧院", requestToken: 2 });

    // Stale token 1 arrives late -> ignored
    state = navigationReducer(state, {
      type: "SEARCH_RESOLVED",
      requestToken: 1,
      results: [DEST_B],
    });
    expect(state.search.status).toBe("loading");
    expect(state.search.results).toEqual([]);

    // Current token 2 arrives -> accepted
    state = navigationReducer(state, {
      type: "SEARCH_RESOLVED",
      requestToken: 2,
      results: [DEST_A],
    });
    expect(state.search.status).toBe("ready");
    expect(state.search.results).toEqual([DEST_A]);

    // Unreachable route failure updates preview error and keeps Start disabled
    state = navigationReducer(state, {
      type: "ROUTE_PREVIEW_STARTED",
      originWgs84: ORIGIN_WGS84,
      destination: DEST_A,
      requestToken: 10,
    });
    state = navigationReducer(state, {
      type: "ROUTE_PREVIEW_FAILED",
      requestToken: 10,
      error: "当前位置无可达驾车路线",
    });
    expect(state.routePreview.status).toBe("error");
    expect(state.routePreview.error).toContain("无可达");
    expect(canStartNavigation(state).allowed).toBe(false);
  });

  it("handles staged destination change atomically on commit and preserves old target on cancel (UI-20)", () => {
    let state = setupLiveReadyPreview();
    state = navigationReducer(state, { type: "START_NAVIGATION", sessionId: "nav-20" });
    state = navigationReducer(state, { type: "NAVIGATION_ARRIVED" });
    expect(state.lifecycle).toBe("arrived_nearby");
    expect(state.activeSession?.targetRevision).toBe(1);

    // Begin staged destination change
    state = navigationReducer(state, { type: "BEGIN_STAGED_CHANGE" });
    expect(state.stagedChange.active).toBe(true);
    expect(state.activeSession?.destination.poiId).toBe("poi-a");

    // Plan candidate route B
    state = navigationReducer(state, {
      type: "STAGED_ROUTE_STARTED",
      destination: DEST_B,
      requestToken: 101,
    });
    state = navigationReducer(state, {
      type: "STAGED_ROUTE_RESOLVED",
      requestToken: 101,
      routes: [ROUTE_B1],
    });

    // Cancel keeps old activeSession untouched
    const cancelled = navigationReducer(state, { type: "CANCEL_STAGED_CHANGE" });
    expect(cancelled.stagedChange.active).toBe(false);
    expect(cancelled.activeSession?.destination.poiId).toBe("poi-a");
    expect(cancelled.activeSession?.targetRevision).toBe(1);

    // Commit atomically replaces target, increments targetRevision, clears arrived state & returns to navigating
    const committed = navigationReducer(state, { type: "COMMIT_STAGED_CHANGE" });
    expect(committed.stagedChange.active).toBe(false);
    expect(committed.lifecycle).toBe("navigating");
    expect(committed.activeSession?.destination.poiId).toBe("poi-b");
    expect(committed.activeSession?.routeId).toBe("route-b1");
    expect(committed.activeSession?.targetRevision).toBe(2);
    expect(committed.activeSession?.arrivedNoticeVisible).toBe(false);
    expect(committed.ocr.firstLockNotifiedRevision).toBeNull();
  });

  it("retains active session on arrival and requires two-step confirmation to end (UI-30, UI-31)", () => {
    let state = setupLiveReadyPreview();
    state = navigationReducer(state, { type: "START_NAVIGATION", sessionId: "nav-30" });
    state = navigationReducer(state, { type: "SET_OCR_CONTROL", control: "off" });
    state = navigationReducer(state, { type: "MAP_SET_PERSPECTIVE", perspective: "2d" });

    state = navigationReducer(state, { type: "NAVIGATION_ARRIVED" });
    expect(state.lifecycle).toBe("arrived_nearby");
    expect(state.activeSession?.arrivedNoticeVisible).toBe(true);

    // Step 1: open confirm modal (non-destructive)
    state = navigationReducer(state, { type: "OPEN_END_CONFIRM" });
    expect(state.layout.endConfirmOpen).toBe(true);
    expect(state.lifecycle).toBe("arrived_nearby");

    // Cancel confirm modal leaves navigation intact
    const kept = navigationReducer(state, { type: "CANCEL_END_CONFIRM" });
    expect(kept.layout.endConfirmOpen).toBe(false);
    expect(kept.activeSession?.sessionId).toBe("nav-30");

    // Confirm end resets session, OCR -> auto, perspective -> 3d, drawer -> expanded, viewMode -> single_map
    const ended = navigationReducer(state, { type: "CONFIRM_END_NAVIGATION" });
    expect(ended.lifecycle).toBe("idle");
    expect(ended.activeSession).toBeNull();
    expect(ended.layout.endConfirmOpen).toBe(false);
    expect(ended.layout.drawer).toBe("expanded");
    expect(ended.layout.viewMode).toBe("single_map");
    expect(ended.ocr.control).toBe("auto");
    expect(ended.mapCamera.perspective).toBe("3d");
  });

  it("fences Vision bbox rendering by sessionId, targetRevision, ocrControl, and locked state (UI-27, UI-28)", () => {
    let state = setupLiveReadyPreview();
    state = navigationReducer(state, { type: "START_NAVIGATION", sessionId: "nav-vis" });

    const validLockedEvent = {
      sessionId: "nav-vis",
      targetRevision: 1,
      visionState: "locked" as const,
      frameAvailable: true,
    };

    expect(shouldRenderVisionBbox(state, validLockedEvent)).toBe(true);
    expect(shouldRenderVisionBbox(state, { ...validLockedEvent, targetRevision: 0 })).toBe(false);
    expect(shouldRenderVisionBbox(state, { ...validLockedEvent, sessionId: "old-nav" })).toBe(false);
    expect(shouldRenderVisionBbox(state, { ...validLockedEvent, visionState: "searching" })).toBe(false);
    expect(shouldRenderVisionBbox(state, { ...validLockedEvent, frameAvailable: false })).toBe(false);

    // First lock records notified revision once and stores lockedBbox
    state = navigationReducer(state, {
      type: "VISION_EVENT_RECEIVED",
      ...validLockedEvent,
      bbox: { x1: 0.2, y1: 0.3, x2: 0.5, y2: 0.6 },
      targetName: "百津汤包",
      frameWidth: 1280,
      frameHeight: 720,
      ocrActive: true,
      ocrHealthy: true,
    });
    expect(state.ocr.firstLockNotifiedRevision).toBe(1);
    expect(state.ocr.lockedBbox).toEqual({ x1: 0.2, y1: 0.3, x2: 0.5, y2: 0.6 });
    expect(state.ocr.frameWidth).toBe(1280);

    // Manual OCR OFF suppresses bbox immediately and clears stored lockedBbox
    const ocrOff = navigationReducer(state, { type: "SET_OCR_CONTROL", control: "off" });
    expect(shouldRenderVisionBbox(ocrOff, validLockedEvent)).toBe(false);
    expect(ocrOff.ocr.lockedBbox).toBeNull();
  });

  it("enforces camera/ws fault clearing, valid bbox gate, relock suppression, and staged target reset (UI-20, UI-25..28)", () => {
    let state = setupLiveReadyPreview();
    state = navigationReducer(state, { type: "START_NAVIGATION", sessionId: "nav-vis-2" });
    state = navigationReducer(state, { type: "CAMERA_STATE_CHANGED", state: "streaming" });
    // Unchanged CAMERA_STATE_CHANGED is a no-op returning the same state reference
    expect(navigationReducer(state, { type: "CAMERA_STATE_CHANGED", state: "streaming" })).toBe(state);

    // Locked event with null or degenerate bbox must NOT record firstLockNotifiedRevision or locked state
    const badLock = navigationReducer(state, {
      type: "VISION_EVENT_RECEIVED",
      sessionId: "nav-vis-2",
      targetRevision: 1,
      visionState: "locked",
      frameAvailable: true,
      bbox: null,
      targetName: "百津汤包",
    });
    expect(badLock.ocr.firstLockNotifiedRevision).toBeNull();
    expect(badLock.ocr.visionState).not.toBe("locked");
    expect(canRenderLockedBboxFromState(badLock)).toBe(false);

    // Stale session / revision / Demo mode events are completely dropped by reducer
    const wrongSession = navigationReducer(state, {
      type: "VISION_EVENT_RECEIVED",
      sessionId: "other-sess",
      targetRevision: 1,
      visionState: "locked",
      frameAvailable: true,
      bbox: { x1: 0.2, y1: 0.2, x2: 0.5, y2: 0.5 },
    });
    expect(wrongSession).toBe(state);

    // Valid lock for rev 1 -> transient lost -> relock preserves firstLockNotifiedRevision === 1
    state = navigationReducer(state, {
      type: "VISION_EVENT_RECEIVED",
      sessionId: "nav-vis-2",
      targetRevision: 1,
      visionState: "locked",
      frameAvailable: true,
      bbox: { x1: 0.2, y1: 0.2, x2: 0.5, y2: 0.5 },
      targetName: "百津汤包",
      frameWidth: 1280,
      frameHeight: 720,
      ocrActive: true,
      ocrHealthy: true,
    });
    expect(state.ocr.firstLockNotifiedRevision).toBe(1);
    expect(canRenderLockedBboxFromState(state)).toBe(true);

    const transientLost = navigationReducer(state, {
      type: "VISION_EVENT_RECEIVED",
      sessionId: "nav-vis-2",
      targetRevision: 1,
      visionState: "lost",
      frameAvailable: true,
      bbox: null,
    });
    expect(transientLost.ocr.lockedBbox).toBeNull();
    expect(transientLost.ocr.firstLockNotifiedRevision).toBe(1);

    const relocked = navigationReducer(transientLost, {
      type: "VISION_EVENT_RECEIVED",
      sessionId: "nav-vis-2",
      targetRevision: 1,
      visionState: "locked",
      frameAvailable: true,
      bbox: { x1: 0.22, y1: 0.22, x2: 0.52, y2: 0.52 },
    });
    expect(relocked.ocr.firstLockNotifiedRevision).toBe(1);

    // Camera unavailable clears lockedBbox & ocrActive while preserving ocr.control and firstLockNotifiedRevision
    const camDown = navigationReducer(relocked, { type: "CAMERA_STATE_CHANGED", state: "unavailable", error: "掉线" });
    expect(camDown.ocr.lockedBbox).toBeNull();
    expect(camDown.ocr.visionState).toBe("lost");
    expect(camDown.ocr.ocrActive).toBe(false);
    expect(camDown.ocr.firstLockNotifiedRevision).toBe(1);
    expect(canRenderLockedBboxFromState(camDown)).toBe(false);

    // WS disconnect clears lockedBbox without wiping camera.state or firstLockNotifiedRevision
    const wsDown = navigationReducer(relocked, { type: "VISION_STREAM_DISCONNECTED" });
    expect(wsDown.ocr.lockedBbox).toBeNull();
    expect(wsDown.ocr.firstLockNotifiedRevision).toBe(1);
    expect(wsDown.camera.state).toBe("streaming");

    // Switching ON -> AUTO clears lockedBbox immediately, and VISION_STATUS_SYNCED syncs server state
    let onLocked = navigationReducer(relocked, { type: "SET_OCR_CONTROL", control: "on" });
    const switchedToAuto = navigationReducer(onLocked, { type: "SET_OCR_CONTROL", control: "auto" });
    expect(switchedToAuto.ocr.lockedBbox).toBeNull();
    const syncedIdle = navigationReducer(relocked, {
      type: "VISION_STATUS_SYNCED",
      sessionId: "nav-vis-2",
      ocrActive: false,
      ocrHealthy: true,
      visionState: "idle",
    });
    expect(syncedIdle.ocr.lockedBbox).toBeNull();
    expect(syncedIdle.ocr.ocrActive).toBe(false);

    // COMMIT_STAGED_CHANGE clears lockedBbox & firstLockNotifiedRevision while keeping split & camera alive
    let staged = navigationReducer(relocked, { type: "BEGIN_STAGED_CHANGE" });
    staged = navigationReducer(staged, { type: "STAGED_ROUTE_STARTED", destination: DEST_B, requestToken: 9 });
    staged = navigationReducer(staged, { type: "STAGED_ROUTE_RESOLVED", requestToken: 9, routes: [ROUTE_B1] });
    const committed = navigationReducer(staged, { type: "COMMIT_STAGED_CHANGE" });
    expect(committed.layout.viewMode).toBe("live_split");
    expect(committed.camera.state).toBe("streaming");
    expect(committed.ocr.lockedBbox).toBeNull();
    expect(committed.ocr.firstLockNotifiedRevision).toBeNull();

    // CLEAR_ROUTE_PREVIEW & duplicate START_NAVIGATION are no-ops during active navigation
    expect(navigationReducer(committed, { type: "CLEAR_ROUTE_PREVIEW" })).toBe(committed);
    expect(navigationReducer(committed, { type: "START_NAVIGATION", sessionId: "dup" })).toBe(committed);

    // Demo mode ignores SET_OCR_CONTROL and TOGGLE_VIDEO_FULLSCREEN
    const demo = createInitialAppState({ appMode: "demo" });
    expect(navigationReducer(demo, { type: "SET_OCR_CONTROL", control: "on" })).toBe(demo);
    expect(navigationReducer(demo, { type: "TOGGLE_VIDEO_FULLSCREEN", fullscreen: true })).toBe(demo);
  });

  it("notifies store subscribers on dispatched state transitions", () => {
    const store = createNavigationStore(createInitialAppState({ appMode: "demo" }));
    const seenModes: string[] = [];
    const unsubscribe = store.subscribe((s) => seenModes.push(s.appMode));

    store.dispatch({ type: "SET_APP_MODE", mode: "live" });
    expect(store.getState().appMode).toBe("live");
    expect(seenModes).toEqual(["live"]);

    unsubscribe();
    store.dispatch({ type: "SET_APP_MODE", mode: "demo" });
    expect(seenModes).toEqual(["live"]);
  });

  it("enforces sub-meter WGS-84 <-> GCJ-02 round-trip precision at the Amap adapter boundary (ADR-002)", () => {
    const gcj = toAmapGcj02(ORIGIN_WGS84);
    expect(gcj.crs).toBe("GCJ-02");
    expect(gcj.lat).not.toBeCloseTo(ORIGIN_WGS84.lat, 5);

    const roundTrip = fromAmapGcj02(gcj);
    expect(roundTrip.crs).toBe("WGS-84");
    const errM = distanceBetweenGcjM(
      { lat: ORIGIN_WGS84.lat, lon: ORIGIN_WGS84.lon },
      { lat: roundTrip.lat, lon: roundTrip.lon },
    );
    expect(errM).toBeLessThan(1.0);

    const tuple = toAmapLngLatTuple(ORIGIN_WGS84);
    expect(tuple[0]).toBeCloseTo(gcj.lon, 6);
    expect(tuple[1]).toBeCloseTo(gcj.lat, 6);

    const backFromTuple = fromAmapLngLatTuple(tuple);
    expect(backFromTuple.lat).toBeCloseTo(ORIGIN_WGS84.lat, 5);
    expect(backFromTuple.lon).toBeCloseTo(ORIGIN_WGS84.lon, 5);
  });

  it("enforces Live/Demo isolation, preserves backendConnected/GPS when requested, handles DEMO_RESTART after restore, and honors explicit targetRevision", () => {
    let base = createInitialAppState({ appMode: "live" });
    base = navigationReducer(base, { type: "BACKEND_CONNECTION_CHANGED", connected: true });
    base = navigationReducer(base, {
      type: "LIVE_GPS_UPDATED",
      level: "normal",
      accuracyM: 6,
      ageMs: 20,
      positionWgs84: ORIGIN_WGS84,
      headingDeg: 90,
    });

    // Live restore with preserveGps retains backendConnected & validated GPS and rejects demoPlayback leakage
    const restoredLive = navigationReducer(base, {
      type: "RESTORE_NAVIGATION",
      mode: "live",
      arrived: false,
      preserveGps: true,
      session: {
        sessionId: "live-1",
        targetRevision: 1,
        destination: DEST_A,
        routeId: "r-live",
        remainingDistanceM: 500,
        etaSeconds: 50,
        maneuver: null,
        arrivedNoticeVisible: false,
        rerouting: false,
        rerouteError: null,
      },
      demoPlayback: {
        status: "playing",
        stepIndex: 2,
        distanceAlongM: 99,
        currentPositionWgs84: ORIGIN_WGS84,
        headingDeg: 45,
      },
      ocrControl: "on",
    });
    expect(restoredLive.gpsHealth.backendConnected).toBe(true);
    expect(restoredLive.gpsHealth.level).toBe("normal");
    expect(restoredLive.demoPlayback.status).toBe("idle");
    expect(restoredLive.demoPlayback.distanceAlongM).toBe(0);
    expect(restoredLive.ocr.control).toBe("on");

    // Demo restore forces ocr.control = "auto" even if payload carries "off"
    const restoredDemo = navigationReducer(base, {
      type: "RESTORE_NAVIGATION",
      mode: "demo",
      arrived: true,
      session: {
        sessionId: "demo-1",
        targetRevision: 1,
        destination: DEST_A,
        routeId: "r-demo",
        remainingDistanceM: 0,
        etaSeconds: 0,
        maneuver: null,
        arrivedNoticeVisible: true,
        rerouting: false,
        rerouteError: null,
      },
      demoPlayback: {
        status: "arrived",
        stepIndex: 0,
        distanceAlongM: 1200,
        currentPositionWgs84: DEST_A.position,
        headingDeg: 90,
      },
      ocrControl: "off",
    });
    expect(restoredDemo.ocr.control).toBe("auto");
    expect(restoredDemo.layout.viewMode).toBe("single_map");

    // DEMO_RESTART after restore updates origin, remainingDistanceM, etaSeconds, and maneuver
    const restarted = navigationReducer(restoredDemo, {
      type: "DEMO_RESTART",
      originWgs84: ORIGIN_WGS84,
      remainingDistanceM: 1200,
      etaSeconds: 120,
      maneuver: { instruction: "沿合成北路出发", stepIndex: 0 },
    });
    expect(restarted.lifecycle).toBe("navigating");
    expect(restarted.demoPlayback.status).toBe("playing");
    expect(restarted.demoPlayback.distanceAlongM).toBe(0);
    expect(restarted.demoPlayback.currentPositionWgs84).toEqual(ORIGIN_WGS84);
    expect(restarted.activeSession?.remainingDistanceM).toBe(1200);
    expect(restarted.activeSession?.etaSeconds).toBe(120);
    expect(restarted.activeSession?.maneuver?.instruction).toBe("沿合成北路出发");

    // COMMIT_STAGED_CHANGE honors server-authoritative targetRevision when destination did not change
    let staged = navigationReducer(restoredLive, { type: "BEGIN_STAGED_CHANGE" });
    staged = navigationReducer(staged, { type: "STAGED_ROUTE_STARTED", destination: DEST_A, requestToken: 1 });
    staged = navigationReducer(staged, { type: "STAGED_ROUTE_RESOLVED", requestToken: 1, routes: [ROUTE_A1] });
    const sameTargetCommit = navigationReducer(staged, { type: "COMMIT_STAGED_CHANGE", targetRevision: 1 });
    expect(sameTargetCommit.activeSession?.targetRevision).toBe(1);
  });
});
