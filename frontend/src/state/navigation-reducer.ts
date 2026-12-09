import {
  DEFAULT_SPLIT_RATIO,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  type Action,
  type AppMode,
  type AppState,
  type DemoPlaybackSlice,
  type OcrSlice,
  type RoutePreviewSlice,
  type SearchSlice,
  type StagedChangeSlice,
  type VisionEventFence,
} from "./navigation-types";
import { isValidNormalizedBbox } from "../adapters/video-viewport";

function createEmptySearch(inputMode: "text" | "voice" = "text", requestToken = 0): SearchSlice {
  return {
    inputMode,
    query: "",
    status: "idle",
    results: [],
    error: null,
    requestToken,
  };
}

function createEmptyRoutePreview(requestToken = 0): RoutePreviewSlice {
  return {
    originWgs84: null,
    destination: null,
    alternatives: [],
    selectedIndex: 0,
    status: "idle",
    error: null,
    requestToken,
  };
}

function createEmptyStagedChange(requestToken = 0): StagedChangeSlice {
  return {
    active: false,
    query: "",
    results: [],
    draftDestination: null,
    draftRoutes: [],
    selectedIndex: 0,
    status: "idle",
    error: null,
    requestToken,
  };
}

function createEmptyDemoPlayback(): DemoPlaybackSlice {
  return {
    status: "idle",
    stepIndex: 0,
    distanceAlongM: 0,
    currentPositionWgs84: null,
    headingDeg: null,
  };
}

function createEmptyOcr(): OcrSlice {
  return {
    control: "auto",
    visionState: "idle",
    firstLockNotifiedRevision: null,
    ocrActive: false,
    ocrHealthy: true,
    lockedBbox: null,
    lockedTargetName: null,
    frameWidth: 0,
    frameHeight: 0,
  };
}

export interface InitialAppStateOptions {
  appMode?: AppMode;
  voiceGuidanceEnabled?: boolean;
  splitRatio?: number;
}

export function createInitialAppState(options: InitialAppStateOptions = {}): AppState {
  const splitRatio =
    typeof options.splitRatio === "number" && Number.isFinite(options.splitRatio)
      ? Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, options.splitRatio))
      : DEFAULT_SPLIT_RATIO;

  return {
    appMode: options.appMode ?? "demo",
    lifecycle: "idle",
    search: createEmptySearch(),
    routePreview: createEmptyRoutePreview(),
    stagedChange: createEmptyStagedChange(),
    activeSession: null,
    demoPlayback: createEmptyDemoPlayback(),
    mapCamera: {
      viewportMode: "following",
      perspective: "3d",
    },
    layout: {
      viewMode: "single_map",
      splitRatio,
      drawer: "expanded",
      endConfirmOpen: false,
    },
    gpsHealth: {
      level: "unavailable",
      accuracyM: null,
      ageMs: null,
      backendConnected: false,
      lastCredibleWgs84: null,
      lastCredibleHeadingDeg: null,
    },
    camera: {
      state: "off",
      error: null,
    },
    ocr: createEmptyOcr(),
    voiceGuidance: {
      enabled: options.voiceGuidanceEnabled ?? false,
    },
  };
}

export function isNavigationActive(state: AppState): boolean {
  return (
    state.lifecycle === "starting" ||
    state.lifecycle === "navigating" ||
    state.lifecycle === "arrived_nearby" ||
    state.lifecycle === "ending"
  );
}

export function canSwitchAppMode(state: AppState): boolean {
  return !isNavigationActive(state);
}

export function canStartNavigation(state: AppState): { allowed: boolean; reason: string | null } {
  const selectedRoute = state.routePreview.alternatives[state.routePreview.selectedIndex];
  if (
    state.routePreview.status !== "ready" ||
    !state.routePreview.destination ||
    !selectedRoute
  ) {
    return { allowed: false, reason: "请先选择目的地并完成有效路线规划" };
  }

  if (state.appMode === "live" && state.gpsHealth.level !== "normal") {
    return {
      allowed: false,
      reason:
        state.gpsHealth.level === "low_accuracy"
          ? "当前 GPS 精度偏低，请等待信号稳定后再开始导航"
          : "当前无可用实时 GPS 定位，请等待定位在线后再开始导航",
    };
  }

  return { allowed: true, reason: null };
}

export function shouldRenderVisionBbox(state: AppState, event: VisionEventFence): boolean {
  if (state.appMode !== "live") return false;
  if (!state.activeSession) return false;
  if (state.ocr.control === "off") return false;
  if (event.sessionId !== state.activeSession.sessionId) return false;
  if (event.targetRevision !== state.activeSession.targetRevision) return false;
  if (event.bbox !== undefined && (event.bbox === null || !isValidNormalizedBbox(event.bbox))) {
    return false;
  }
  return event.visionState === "locked" && event.frameAvailable;
}

export function canRenderLockedBboxFromState(state: AppState): boolean {
  if (state.appMode !== "live" || !isNavigationActive(state) || !state.activeSession) {
    return false;
  }
  if (state.camera.state !== "streaming" || state.ocr.control === "off") {
    return false;
  }
  return (
    state.ocr.visionState === "locked" &&
    state.ocr.lockedBbox !== null &&
    isValidNormalizedBbox(state.ocr.lockedBbox)
  );
}

export function navigationReducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "SET_APP_MODE": {
      if (!canSwitchAppMode(state) || action.mode === state.appMode) {
        return state;
      }
      return {
        ...state,
        appMode: action.mode,
        lifecycle: "idle",
        search: createEmptySearch(state.search.inputMode, state.search.requestToken + 1),
        routePreview: createEmptyRoutePreview(state.routePreview.requestToken + 1),
        stagedChange: createEmptyStagedChange(state.stagedChange.requestToken + 1),
        activeSession: null,
        demoPlayback: createEmptyDemoPlayback(),
        layout: {
          ...state.layout,
          viewMode: "single_map",
          drawer: "expanded",
          endConfirmOpen: false,
        },
        gpsHealth:
          action.mode === "demo"
            ? {
                level: "unavailable",
                accuracyM: null,
                ageMs: null,
                backendConnected: false,
                lastCredibleWgs84: null,
                lastCredibleHeadingDeg: null,
              }
            : state.gpsHealth,
        camera: { state: "off", error: null },
        ocr: createEmptyOcr(),
      };
    }

    case "SET_SEARCH_INPUT_MODE":
      return {
        ...state,
        search: { ...state.search, inputMode: action.inputMode },
      };

    case "SEARCH_STARTED":
      return {
        ...state,
        lifecycle: isNavigationActive(state) ? state.lifecycle : "searching",
        search: {
          ...state.search,
          query: action.query,
          status: "loading",
          error: null,
          requestToken: action.requestToken,
        },
      };

    case "SEARCH_RESOLVED": {
      if (action.requestToken !== state.search.requestToken) {
        return state;
      }
      return {
        ...state,
        search: {
          ...state.search,
          status: "ready",
          results: action.results,
          error: null,
        },
      };
    }

    case "SEARCH_FAILED": {
      if (action.requestToken !== state.search.requestToken) {
        return state;
      }
      return {
        ...state,
        search: {
          ...state.search,
          status: "error",
          results: [],
          error: action.error,
        },
      };
    }

    case "CLEAR_SEARCH":
      return {
        ...state,
        lifecycle: isNavigationActive(state) ? state.lifecycle : "idle",
        search: createEmptySearch(state.search.inputMode, state.search.requestToken + 1),
      };

    case "CLEAR_ROUTE_PREVIEW":
      if (isNavigationActive(state)) return state;
      return { ...state, lifecycle: "idle", routePreview: createEmptyRoutePreview(state.routePreview.requestToken + 1) };

    case "SELECT_PREVIEW_ORIGIN":
      return {
        ...state,
        routePreview: {
          ...state.routePreview,
          originWgs84: action.originWgs84,
        },
      };

    case "ROUTE_PREVIEW_STARTED":
      return {
        ...state,
        lifecycle: isNavigationActive(state) ? state.lifecycle : "preview",
        routePreview: {
          originWgs84: action.originWgs84,
          destination: action.destination,
          alternatives: [],
          selectedIndex: 0,
          status: "planning",
          error: null,
          requestToken: action.requestToken,
        },
      };

    case "ROUTE_PREVIEW_RESOLVED": {
      if (action.requestToken !== state.routePreview.requestToken) {
        return state;
      }
      if (action.alternatives.length === 0) {
        return {
          ...state,
          routePreview: {
            ...state.routePreview,
            alternatives: [],
            selectedIndex: 0,
            status: "error",
            error: "当前位置无可达驾车路线",
          },
        };
      }
      return {
        ...state,
        lifecycle: isNavigationActive(state) ? state.lifecycle : "preview",
        routePreview: {
          ...state.routePreview,
          alternatives: action.alternatives,
          selectedIndex: 0,
          status: "ready",
          error: null,
        },
      };
    }

    case "ROUTE_PREVIEW_FAILED": {
      if (action.requestToken !== state.routePreview.requestToken) {
        return state;
      }
      return {
        ...state,
        routePreview: {
          ...state.routePreview,
          alternatives: [],
          selectedIndex: 0,
          status: "error",
          error: action.error,
        },
      };
    }

    case "SELECT_ROUTE_ALTERNATIVE": {
      if (action.index < 0 || action.index >= state.routePreview.alternatives.length) {
        return state;
      }
      return {
        ...state,
        routePreview: {
          ...state.routePreview,
          selectedIndex: action.index,
        },
      };
    }

    case "RESTORE_NAVIGATION": {
      const clean = createInitialAppState({
        appMode: action.mode,
        voiceGuidanceEnabled: state.voiceGuidance.enabled,
        splitRatio: state.layout.splitRatio,
      });
      const preserveGps = Boolean(action.preserveGps && action.mode === "live");
      return {
        ...clean,
        lifecycle: action.arrived ? "arrived_nearby" : "navigating",
        activeSession: action.session,
        demoPlayback: action.mode === "demo" ? action.demoPlayback : createEmptyDemoPlayback(),
        layout: {
          ...clean.layout,
          viewMode: action.mode === "live" ? "live_split" : "single_map",
          drawer: "collapsed",
        },
        gpsHealth: preserveGps
          ? { ...state.gpsHealth }
          : {
              ...clean.gpsHealth,
              backendConnected: state.gpsHealth.backendConnected,
            },
        ocr: {
          ...clean.ocr,
          control: action.mode === "live" ? action.ocrControl : "auto",
        },
      };
    }

    case "START_NAVIGATION": {
      if (isNavigationActive(state)) {
        return state;
      }
      const check = canStartNavigation(state);
      if (!check.allowed || !state.routePreview.destination) {
        return state;
      }
      const chosen = state.routePreview.alternatives[state.routePreview.selectedIndex];
      return {
        ...state,
        lifecycle: "navigating",
        activeSession: {
          sessionId: action.sessionId,
          targetRevision: 1,
          destination: state.routePreview.destination,
          routeId: chosen.routeId,
          remainingDistanceM: chosen.distanceM,
          etaSeconds: chosen.durationS,
          maneuver: null,
          arrivedNoticeVisible: false,
          rerouting: false,
          rerouteError: null,
        },
        demoPlayback:
          state.appMode === "demo"
            ? {
                status: "playing",
                stepIndex: 0,
                distanceAlongM: 0,
                currentPositionWgs84: state.routePreview.originWgs84,
                headingDeg: null,
              }
            : createEmptyDemoPlayback(),
        mapCamera: {
          viewportMode: "following",
          perspective: "3d",
        },
        layout: {
          ...state.layout,
          viewMode: state.appMode === "live" ? "live_split" : "single_map",
          drawer: "collapsed",
          endConfirmOpen: false,
        },
        ocr: createEmptyOcr(),
      };
    }

    case "NAVIGATION_PROGRESS_UPDATED": {
      if (!state.activeSession) return state;
      return {
        ...state,
        activeSession: {
          ...state.activeSession,
          remainingDistanceM: action.remainingDistanceM,
          etaSeconds: action.etaSeconds,
          maneuver: action.maneuver,
        },
      };
    }

    case "NAVIGATION_REROUTE_STARTED": {
      if (!state.activeSession) return state;
      return {
        ...state,
        activeSession: {
          ...state.activeSession,
          rerouting: true,
          rerouteError: null,
        },
      };
    }

    case "NAVIGATION_REROUTE_RESOLVED": {
      if (!state.activeSession) return state;
      return {
        ...state,
        activeSession: {
          ...state.activeSession,
          routeId: action.routeId,
          rerouting: false,
          rerouteError: null,
        },
      };
    }

    case "NAVIGATION_REROUTE_FAILED": {
      if (!state.activeSession) return state;
      return {
        ...state,
        activeSession: {
          ...state.activeSession,
          rerouting: false,
          rerouteError: action.error,
        },
      };
    }

    case "NAVIGATION_ARRIVED": {
      if (!state.activeSession || state.lifecycle !== "navigating") {
        return state;
      }
      return {
        ...state,
        lifecycle: "arrived_nearby",
        activeSession: {
          ...state.activeSession,
          remainingDistanceM: 0,
          etaSeconds: 0,
          arrivedNoticeVisible: true,
        },
      };
    }

    case "OPEN_END_CONFIRM": {
      if (!isNavigationActive(state)) return state;
      return {
        ...state,
        layout: {
          ...state.layout,
          endConfirmOpen: true,
        },
      };
    }

    case "CANCEL_END_CONFIRM":
      return {
        ...state,
        layout: {
          ...state.layout,
          endConfirmOpen: false,
        },
      };

    case "CONFIRM_END_NAVIGATION":
      return {
        ...state,
        lifecycle: "idle",
        routePreview: createEmptyRoutePreview(state.routePreview.requestToken + 1),
        stagedChange: createEmptyStagedChange(state.stagedChange.requestToken + 1),
        activeSession: null,
        demoPlayback: createEmptyDemoPlayback(),
        mapCamera: {
          viewportMode: "following",
          perspective: "3d",
        },
        layout: {
          ...state.layout,
          viewMode: "single_map",
          drawer: "expanded",
          endConfirmOpen: false,
        },
        camera: { state: "off", error: null },
        ocr: createEmptyOcr(),
      };

    case "BEGIN_STAGED_CHANGE": {
      if (!state.activeSession) return state;
      return {
        ...state,
        stagedChange: {
          ...createEmptyStagedChange(state.stagedChange.requestToken + 1),
          active: true,
        },
      };
    }

    case "STAGED_ROUTE_STARTED": {
      if (!state.stagedChange.active) return state;
      return {
        ...state,
        stagedChange: {
          ...state.stagedChange,
          draftDestination: action.destination,
          draftRoutes: [],
          selectedIndex: 0,
          status: "planning",
          error: null,
          requestToken: action.requestToken,
        },
      };
    }

    case "STAGED_ROUTE_RESOLVED": {
      if (!state.stagedChange.active || action.requestToken !== state.stagedChange.requestToken) {
        return state;
      }
      if (action.routes.length === 0) {
        return {
          ...state,
          stagedChange: {
            ...state.stagedChange,
            draftRoutes: [],
            selectedIndex: 0,
            status: "error",
            error: "当前位置无可达驾车路线",
          },
        };
      }
      return {
        ...state,
        stagedChange: {
          ...state.stagedChange,
          draftRoutes: action.routes,
          selectedIndex: 0,
          status: "ready",
          error: null,
        },
      };
    }

    case "STAGED_ROUTE_FAILED": {
      if (!state.stagedChange.active || action.requestToken !== state.stagedChange.requestToken) {
        return state;
      }
      return {
        ...state,
        stagedChange: {
          ...state.stagedChange,
          draftRoutes: [],
          selectedIndex: 0,
          status: "error",
          error: action.error,
        },
      };
    }

    case "SELECT_STAGED_ROUTE": {
      if (
        !state.stagedChange.active ||
        action.index < 0 ||
        action.index >= state.stagedChange.draftRoutes.length
      ) {
        return state;
      }
      return {
        ...state,
        stagedChange: {
          ...state.stagedChange,
          selectedIndex: action.index,
        },
      };
    }

    case "CANCEL_STAGED_CHANGE":
      return {
        ...state,
        stagedChange: createEmptyStagedChange(state.stagedChange.requestToken + 1),
      };

    case "COMMIT_STAGED_CHANGE": {
      if (
        !state.activeSession ||
        !state.stagedChange.active ||
        state.stagedChange.status !== "ready" ||
        !state.stagedChange.draftDestination
      ) {
        return state;
      }
      const nextRoute = state.stagedChange.draftRoutes[state.stagedChange.selectedIndex];
      if (!nextRoute) return state;

      return {
        ...state,
        lifecycle: "navigating",
        activeSession: {
          ...state.activeSession,
          destination: state.stagedChange.draftDestination,
          routeId: nextRoute.routeId,
          targetRevision:
            typeof action.targetRevision === "number" && action.targetRevision >= 1
              ? action.targetRevision
              : state.activeSession.targetRevision + 1,
          remainingDistanceM: nextRoute.distanceM,
          etaSeconds: nextRoute.durationS,
          maneuver: null,
          arrivedNoticeVisible: false,
          rerouting: false,
          rerouteError: null,
        },
        stagedChange: createEmptyStagedChange(state.stagedChange.requestToken + 1),
        demoPlayback: state.appMode === "demo"
          ? { ...createEmptyDemoPlayback(), status: "playing", currentPositionWgs84: state.demoPlayback.currentPositionWgs84 }
          : state.demoPlayback,
        ocr: {
          ...state.ocr,
          visionState: "idle",
          firstLockNotifiedRevision: null,
          lockedBbox: null,
          lockedTargetName: null,
        },
      };
    }

    case "DEMO_PAUSE": {
      if (state.appMode !== "demo" || state.demoPlayback.status !== "playing") {
        return state;
      }
      return {
        ...state,
        demoPlayback: {
          ...state.demoPlayback,
          status: "paused",
        },
      };
    }

    case "DEMO_RESUME": {
      if (state.appMode !== "demo" || state.demoPlayback.status !== "paused") {
        return state;
      }
      return {
        ...state,
        demoPlayback: {
          ...state.demoPlayback,
          status: "playing",
        },
      };
    }

    case "DEMO_RESTART": {
      if (state.appMode !== "demo" || !state.activeSession) {
        return state;
      }
      return {
        ...state,
        lifecycle: "navigating",
        activeSession: {
          ...state.activeSession,
          arrivedNoticeVisible: false,
          remainingDistanceM:
            action.remainingDistanceM !== undefined
              ? action.remainingDistanceM
              : state.activeSession.remainingDistanceM,
          etaSeconds:
            action.etaSeconds !== undefined
              ? action.etaSeconds
              : state.activeSession.etaSeconds,
          maneuver:
            action.maneuver !== undefined
              ? action.maneuver
              : state.activeSession.maneuver,
        },
        demoPlayback: {
          status: "playing",
          stepIndex: 0,
          distanceAlongM: 0,
          currentPositionWgs84:
            action.originWgs84 !== undefined
              ? action.originWgs84
              : state.routePreview.originWgs84,
          headingDeg: null,
        },
      };
    }

    case "DEMO_TICK": {
      if (state.appMode !== "demo" || state.demoPlayback.status !== "playing" || !state.activeSession) {
        return state;
      }
      return {
        ...state,
        lifecycle: action.arrived ? "arrived_nearby" : state.lifecycle,
        activeSession: {
          ...state.activeSession,
          remainingDistanceM: action.remainingDistanceM,
          etaSeconds: action.etaSeconds,
          maneuver: action.maneuver,
          arrivedNoticeVisible: action.arrived ? true : state.activeSession.arrivedNoticeVisible,
        },
        demoPlayback: {
          status: action.arrived ? "arrived" : "playing",
          stepIndex: action.stepIndex,
          distanceAlongM: action.distanceAlongM,
          currentPositionWgs84: action.positionWgs84,
          headingDeg: action.headingDeg,
        },
      };
    }

    case "MAP_USER_INTERACTED":
      return {
        ...state,
        mapCamera: {
          ...state.mapCamera,
          viewportMode: "free_explore",
        },
      };

    case "MAP_RECENTER":
      return {
        ...state,
        mapCamera: {
          ...state.mapCamera,
          viewportMode: "following",
        },
      };

    case "MAP_SET_OVERVIEW":
      return {
        ...state,
        mapCamera: {
          ...state.mapCamera,
          viewportMode: "overview",
        },
      };

    case "MAP_SET_PERSPECTIVE":
      return {
        ...state,
        mapCamera: {
          ...state.mapCamera,
          perspective: action.perspective,
        },
      };

    case "SET_DRAWER_STATE":
      return {
        ...state,
        layout: {
          ...state.layout,
          drawer: action.drawer,
        },
      };

    case "SET_SPLIT_RATIO": {
      if (!Number.isFinite(action.splitRatio)) return state;
      return {
        ...state,
        layout: {
          ...state.layout,
          splitRatio: Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, action.splitRatio)),
        },
      };
    }

    case "TOGGLE_VIDEO_FULLSCREEN": {
      if (state.appMode !== "live" || !isNavigationActive(state)) {
        return state;
      }
      const nextFullscreen =
        action.fullscreen !== undefined
          ? action.fullscreen
          : state.layout.viewMode !== "live_video_fullscreen";
      return {
        ...state,
        layout: {
          ...state.layout,
          viewMode: nextFullscreen ? "live_video_fullscreen" : "live_split",
        },
      };
    }

    case "LIVE_GPS_UPDATED": {
      if (state.appMode !== "live") return state;
      const isCredible = action.level !== "unavailable" && action.positionWgs84 !== null;
      return {
        ...state,
        gpsHealth: {
          ...state.gpsHealth,
          level: action.level,
          accuracyM: action.accuracyM,
          ageMs: action.ageMs,
          lastCredibleWgs84: isCredible ? action.positionWgs84 : state.gpsHealth.lastCredibleWgs84,
          lastCredibleHeadingDeg:
            isCredible && action.headingDeg !== null
              ? action.headingDeg
              : state.gpsHealth.lastCredibleHeadingDeg,
        },
      };
    }

    case "BACKEND_CONNECTION_CHANGED":
      return {
        ...state,
        gpsHealth: {
          ...state.gpsHealth,
          backendConnected: action.connected,
        },
      };

    case "CAMERA_STATE_CHANGED": {
      if (state.appMode !== "live") return state;
      const nextError = action.error ?? null;
      const shouldClearOcr = action.state === "unavailable" || action.state === "off";
      if (
        state.camera.state === action.state &&
        state.camera.error === nextError &&
        (!shouldClearOcr ||
          (state.ocr.lockedBbox === null &&
            state.ocr.lockedTargetName === null &&
            !state.ocr.ocrActive))
      ) {
        return state;
      }
      return {
        ...state,
        camera: {
          state: action.state,
          error: nextError,
        },
        ocr: shouldClearOcr
          ? {
              ...state.ocr,
              visionState: action.state === "off" ? "idle" : "lost",
              ocrActive: false,
              lockedBbox: null,
              lockedTargetName: null,
            }
          : state.ocr,
      };
    }

    case "SET_OCR_CONTROL": {
      if (state.appMode !== "live") return state;
      const shouldResetLock =
        action.control === "off" || (state.ocr.control === "on" && action.control === "auto");
      return {
        ...state,
        ocr: {
          ...state.ocr,
          control: action.control,
          visionState: shouldResetLock ? "idle" : state.ocr.visionState,
          ocrActive: shouldResetLock ? false : state.ocr.ocrActive,
          lockedBbox: shouldResetLock ? null : state.ocr.lockedBbox,
          lockedTargetName: shouldResetLock ? null : state.ocr.lockedTargetName,
        },
      };
    }

    case "VISION_EVENT_RECEIVED": {
      if (state.appMode !== "live" || !state.activeSession) return state;
      if (
        action.sessionId !== state.activeSession.sessionId ||
        action.targetRevision !== state.activeSession.targetRevision
      ) {
        return state;
      }
      if (state.ocr.control === "off") {
        return state;
      }
      const hasValidBbox = Boolean(action.bbox && isValidNormalizedBbox(action.bbox));
      const isLockedVisible =
        action.visionState === "locked" && action.frameAvailable && hasValidBbox;
      const nextVisionState = !action.frameAvailable
        ? "lost"
        : action.visionState === "locked" && !hasValidBbox
          ? "searching"
          : action.visionState;
      const nextNotifiedRevision = isLockedVisible
        ? state.ocr.firstLockNotifiedRevision ?? action.targetRevision
        : state.ocr.firstLockNotifiedRevision;

      return {
        ...state,
        ocr: {
          ...state.ocr,
          visionState: nextVisionState,
          firstLockNotifiedRevision: nextNotifiedRevision,
          ocrActive: action.ocrActive ?? state.ocr.ocrActive,
          ocrHealthy: action.ocrHealthy ?? state.ocr.ocrHealthy,
          lockedBbox: isLockedVisible ? (action.bbox ?? null) : null,
          lockedTargetName: isLockedVisible
            ? (action.targetName ?? state.activeSession.destination.name)
            : null,
          frameWidth:
            typeof action.frameWidth === "number" && action.frameWidth > 0
              ? action.frameWidth
              : state.ocr.frameWidth,
          frameHeight:
            typeof action.frameHeight === "number" && action.frameHeight > 0
              ? action.frameHeight
              : state.ocr.frameHeight,
        },
      };
    }

    case "VISION_STATUS_SYNCED": {
      if (
        state.appMode !== "live" ||
        !state.activeSession ||
        action.sessionId !== state.activeSession.sessionId
      ) {
        return state;
      }
      const keepLocked =
        state.ocr.control !== "off" &&
        action.ocrActive &&
        action.visionState === "locked" &&
        state.ocr.lockedBbox !== null;
      return {
        ...state,
        ocr: {
          ...state.ocr,
          ocrActive: state.ocr.control === "off" ? false : action.ocrActive,
          ocrHealthy: action.ocrHealthy,
          visionState: state.ocr.control === "off" ? "idle" : action.visionState,
          lockedBbox: keepLocked ? state.ocr.lockedBbox : null,
          lockedTargetName: keepLocked ? state.ocr.lockedTargetName : null,
        },
      };
    }

    case "VISION_STREAM_DISCONNECTED": {
      if (state.appMode !== "live") return state;
      if (state.ocr.lockedBbox === null && state.ocr.visionState !== "locked") {
        return state;
      }
      return {
        ...state,
        ocr: {
          ...state.ocr,
          visionState: state.ocr.visionState === "locked" ? "lost" : state.ocr.visionState,
          lockedBbox: null,
          lockedTargetName: null,
        },
      };
    }

    case "SET_VOICE_GUIDANCE":
      return {
        ...state,
        voiceGuidance: {
          enabled: action.enabled,
        },
      };
  }
}
