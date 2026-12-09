/**
 * Navigation State Machine Types & Port Interfaces (ADR-002, ADR-003, ADR-004).
 * Internal & backend standard coordinate system is strictly WGS-84 ({ lat, lon }).
 * GCJ-02 is confined to the Amap boundary adapter.
 */

export const DEFAULT_SPLIT_RATIO = 0.4;
export const MIN_SPLIT_RATIO = 0.25;
export const MAX_SPLIT_RATIO = 0.7;

export type Wgs84Position = {
  readonly crs?: "WGS-84";
  readonly lat: number;
  readonly lon: number;
};

export type Gcj02Position = {
  readonly crs: "GCJ-02";
  readonly lat: number;
  readonly lon: number;
};

export type AppMode = "live" | "demo";

export type NavigationLifecycle =
  | "idle"
  | "searching"
  | "preview"
  | "starting"
  | "navigating"
  | "arrived_nearby"
  | "ending";

export type GpsHealthLevel = "normal" | "low_accuracy" | "unavailable";

export type OcrControlMode = "auto" | "on" | "off";

export type VisionObservationState = "idle" | "searching" | "locked" | "lost" | "unavailable";

export type CameraState = "off" | "prewarming" | "connecting" | "streaming" | "unavailable";

export type MapViewportMode = "following" | "overview" | "free_explore";

export type MapPerspective = "3d" | "2d";

export type LayoutViewMode = "single_map" | "live_split" | "live_video_fullscreen";

export type DrawerState = "expanded" | "collapsed";

export interface PoiDestination {
  poiId: string;
  name: string;
  address?: string;
  aliases?: string[];
  position: Wgs84Position;
}

export interface RouteAlternative {
  routeId: string;
  distanceM: number;
  durationS: number;
  trafficLights?: number;
  tolls?: number;
  summary?: string;
}

export interface NavigationManeuver {
  instruction: string;
  nextInstruction?: string | null;
  distanceM: number | null;
  roadName?: string;
  stepIndex?: number;
}

export interface SearchSlice {
  inputMode: "text" | "voice";
  query: string;
  status: "idle" | "loading" | "ready" | "error";
  results: PoiDestination[];
  error: string | null;
  requestToken: number;
}

export interface RoutePreviewSlice {
  originWgs84: Wgs84Position | null;
  destination: PoiDestination | null;
  alternatives: RouteAlternative[];
  selectedIndex: number;
  status: "idle" | "planning" | "ready" | "error";
  error: string | null;
  requestToken: number;
}

export interface StagedChangeSlice {
  active: boolean;
  query: string;
  results: PoiDestination[];
  draftDestination: PoiDestination | null;
  draftRoutes: RouteAlternative[];
  selectedIndex: number;
  status: "idle" | "searching" | "planning" | "ready" | "error";
  error: string | null;
  requestToken: number;
}

export interface ActiveSessionSlice {
  sessionId: string;
  targetRevision: number;
  destination: PoiDestination;
  routeId: string;
  remainingDistanceM: number | null;
  etaSeconds: number | null;
  maneuver: NavigationManeuver | null;
  arrivedNoticeVisible: boolean;
  rerouting: boolean;
  rerouteError: string | null;
}

export interface DemoPlaybackSlice {
  status: "idle" | "playing" | "paused" | "arrived";
  stepIndex: number;
  distanceAlongM: number;
  currentPositionWgs84: Wgs84Position | null;
  headingDeg: number | null;
}

export interface MapCameraSlice {
  viewportMode: MapViewportMode;
  perspective: MapPerspective;
}

export interface LayoutSlice {
  viewMode: LayoutViewMode;
  splitRatio: number;
  drawer: DrawerState;
  endConfirmOpen: boolean;
}

export interface GpsHealthSlice {
  level: GpsHealthLevel;
  accuracyM: number | null;
  ageMs: number | null;
  backendConnected: boolean;
  lastCredibleWgs84: Wgs84Position | null;
  lastCredibleHeadingDeg: number | null;
}

export interface CameraSlice {
  state: CameraState;
  error: string | null;
}

export interface OcrSlice {
  control: OcrControlMode;
  visionState: VisionObservationState;
  firstLockNotifiedRevision: number | null;
  ocrActive: boolean;
  ocrHealthy: boolean;
  lockedBbox: { x1: number; y1: number; x2: number; y2: number } | null;
  lockedTargetName: string | null;
  frameWidth: number;
  frameHeight: number;
}

export interface VoiceGuidanceSlice {
  enabled: boolean;
}

export interface AppState {
  appMode: AppMode;
  lifecycle: NavigationLifecycle;
  search: SearchSlice;
  routePreview: RoutePreviewSlice;
  stagedChange: StagedChangeSlice;
  activeSession: ActiveSessionSlice | null;
  demoPlayback: DemoPlaybackSlice;
  mapCamera: MapCameraSlice;
  layout: LayoutSlice;
  gpsHealth: GpsHealthSlice;
  camera: CameraSlice;
  ocr: OcrSlice;
  voiceGuidance: VoiceGuidanceSlice;
}

export interface VisionEventFence {
  sessionId: string;
  targetRevision: number;
  visionState: VisionObservationState;
  frameAvailable: boolean;
  bbox?: { x1: number; y1: number; x2: number; y2: number } | null;
  targetName?: string | null;
  frameWidth?: number;
  frameHeight?: number;
  ocrActive?: boolean;
  ocrHealthy?: boolean;
}

export type Action =
  | { type: "SET_APP_MODE"; mode: AppMode }
  | { type: "SET_SEARCH_INPUT_MODE"; inputMode: "text" | "voice" }
  | { type: "SEARCH_STARTED"; query: string; requestToken: number }
  | { type: "SEARCH_RESOLVED"; requestToken: number; results: PoiDestination[] }
  | { type: "SEARCH_FAILED"; requestToken: number; error: string }
  | { type: "CLEAR_SEARCH" }
  | { type: "CLEAR_ROUTE_PREVIEW" }
  | { type: "SELECT_PREVIEW_ORIGIN"; originWgs84: Wgs84Position | null }
  | {
      type: "ROUTE_PREVIEW_STARTED";
      originWgs84: Wgs84Position | null;
      destination: PoiDestination;
      requestToken: number;
    }
  | { type: "ROUTE_PREVIEW_RESOLVED"; requestToken: number; alternatives: RouteAlternative[] }
  | { type: "ROUTE_PREVIEW_FAILED"; requestToken: number; error: string }
  | { type: "SELECT_ROUTE_ALTERNATIVE"; index: number }
  | { type: "START_NAVIGATION"; sessionId: string }
  | {
      type: "NAVIGATION_PROGRESS_UPDATED";
      remainingDistanceM: number | null;
      etaSeconds: number | null;
      maneuver: NavigationManeuver | null;
    }
  | { type: "NAVIGATION_REROUTE_STARTED" }
  | { type: "NAVIGATION_REROUTE_RESOLVED"; routeId: string }
  | { type: "NAVIGATION_REROUTE_FAILED"; error: string }
  | { type: "NAVIGATION_ARRIVED" }
  | { type: "OPEN_END_CONFIRM" }
  | { type: "CANCEL_END_CONFIRM" }
  | { type: "CONFIRM_END_NAVIGATION" }
  | { type: "BEGIN_STAGED_CHANGE" }
  | { type: "STAGED_ROUTE_STARTED"; destination: PoiDestination; requestToken: number }
  | { type: "STAGED_ROUTE_RESOLVED"; requestToken: number; routes: RouteAlternative[] }
  | { type: "STAGED_ROUTE_FAILED"; requestToken: number; error: string }
  | { type: "SELECT_STAGED_ROUTE"; index: number }
  | { type: "CANCEL_STAGED_CHANGE" }
  | { type: "COMMIT_STAGED_CHANGE" }
  | { type: "DEMO_PAUSE" }
  | { type: "DEMO_RESUME" }
  | { type: "DEMO_RESTART" }
  | {
      type: "DEMO_TICK";
      stepIndex: number;
      distanceAlongM: number;
      remainingDistanceM: number;
      etaSeconds: number;
      positionWgs84: Wgs84Position;
      headingDeg: number | null;
      maneuver: NavigationManeuver | null;
      arrived: boolean;
    }
  | { type: "MAP_USER_INTERACTED" }
  | { type: "MAP_RECENTER" }
  | { type: "MAP_SET_OVERVIEW" }
  | { type: "MAP_SET_PERSPECTIVE"; perspective: MapPerspective }
  | { type: "SET_DRAWER_STATE"; drawer: DrawerState }
  | { type: "SET_SPLIT_RATIO"; splitRatio: number }
  | { type: "TOGGLE_VIDEO_FULLSCREEN"; fullscreen?: boolean }
  | {
      type: "LIVE_GPS_UPDATED";
      level: GpsHealthLevel;
      accuracyM: number | null;
      ageMs: number | null;
      positionWgs84: Wgs84Position | null;
      headingDeg: number | null;
    }
  | { type: "BACKEND_CONNECTION_CHANGED"; connected: boolean }
  | { type: "CAMERA_STATE_CHANGED"; state: CameraState; error?: string | null }
  | { type: "SET_OCR_CONTROL"; control: OcrControlMode }
  | ({ type: "VISION_EVENT_RECEIVED" } & VisionEventFence)
  | {
      type: "VISION_STATUS_SYNCED";
      sessionId: string;
      ocrActive: boolean;
      ocrHealthy: boolean;
      visionState: VisionObservationState;
    }
  | { type: "VISION_STREAM_DISCONNECTED" }
  | { type: "SET_VOICE_GUIDANCE"; enabled: boolean };

export interface OcrModeContext {
  sessionId?: string;
  remainingDistanceM?: number | null;
  gpsHealth?: GpsHealthLevel;
}

/**
 * Port interface for Camera & Vision gateway (ADR-003).
 * Demo mode never invokes CameraPort methods.
 */
export interface CameraPort {
  prewarm(): Promise<void>;
  activate(sessionId: string, targetRevision: number, target: PoiDestination): Promise<void>;
  updateTarget(sessionId: string, targetRevision: number, target: PoiDestination): Promise<void>;
  setOcrMode(mode: OcrControlMode, context?: OcrModeContext): Promise<void>;
  updateNavContext(
    sessionId: string,
    remainingDistanceM: number | null,
    gpsHealth: GpsHealthLevel,
  ): Promise<boolean>;
  release(sessionId?: string): Promise<void>;
  buildStreamUrl(cacheBustToken?: string | number): string;
  startEventStream(explicitWsUrl?: string): void;
  stopEventStream(): void;
}

export const noopCameraPort: CameraPort = {
  prewarm: async () => {},
  activate: async () => {},
  updateTarget: async () => {},
  setOcrMode: async () => {},
  updateNavContext: async () => true,
  release: async () => {},
  buildStreamUrl: () => "",
  startEventStream: () => {},
  stopEventStream: () => {},
};

/**
 * Port interface for authoritative Navigation Session repository (WGS-84 only).
 * Uses an in-memory adapter until HTTP session persistence lands in Phase 4.
 */
export type NavigationProgress = Pick<ActiveSessionSlice, "remainingDistanceM" | "etaSeconds" | "maneuver" | "arrivedNoticeVisible">;

export interface NavigationSessionRecord {
  progress?: NavigationProgress;
  sessionId: string;
  revision: number;
  targetRevision: number;
  mode: AppMode;
  destination: PoiDestination;
  routeId: string;
}

export interface NavigationSessionRepository {
  createSession(record: Omit<NavigationSessionRecord, "revision">): Promise<NavigationSessionRecord>;
  updateRoute(
    sessionId: string,
    destination: PoiDestination,
    routeId: string,
    targetRevision: number,
  ): Promise<NavigationSessionRecord | null>;
  updateProgress(sessionId: string, progress: NavigationProgress): Promise<void>;
  endSession(sessionId: string): Promise<void>;
  getActiveSession(): Promise<NavigationSessionRecord | null>;
}

export function createInMemorySessionRepository(): NavigationSessionRepository {
  let active: NavigationSessionRecord | null = null;
  return {
    async createSession(record) {
      active = { ...record, revision: 1 };
      return { ...active };
    },
    async updateRoute(sessionId, destination, routeId, targetRevision) {
      if (!active || active.sessionId !== sessionId) return null;
      active = {
        ...active,
        destination,
        routeId,
        targetRevision,
        progress: undefined,
        revision: active.revision + 1,
      };
      return { ...active };
    },
    async updateProgress(sessionId, progress) {
      if (!active || active.sessionId !== sessionId) return;
      active = { ...active, progress: { ...progress }, revision: active.revision + 1 };
    },
    async endSession(sessionId) {
      if (active && active.sessionId === sessionId) {
        active = null;
      }
    },
    async getActiveSession() {
      return active ? { ...active } : null;
    },
  };
}
