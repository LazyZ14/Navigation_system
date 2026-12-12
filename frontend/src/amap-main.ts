import { ModalFocusController } from "./adapters/dialog-focus";
import "./amap-style.css";
import { getAmapCredentials, loadAmapSdk, saveAmapCredentials } from "./amap-config";
import { analyzeUserIntent } from "./intent-parser";
import {
  buildIndexedAmapRoute,
  type GcjPoint,
  type IndexedAmapRoute,
} from "./amap-route-matcher";
import {
  AmapLiveController,
  type AmapAppMode,
  type LiveGpsFixPayload,
  type LiveNavSnapshot,
} from "./amap-live-controller";
import {
  canRenderLockedBboxFromState,
  canStartNavigation,
  canSwitchAppMode,
  createInitialAppState,
  isNavigationActive,
} from "./state/navigation-reducer";
import { createNavigationStore } from "./state/navigation-store";
import {
  type AppState,
  type OcrControlMode,
  type PoiDestination,
  type RouteAlternative,

} from "./state/navigation-types";
import {
  clampSplitRatio,
  DEFAULT_SPLIT_RATIO,
  deriveDemoPlaybackBarModel,
  deriveDrawerViewModel,
  deriveSystemStatusIndicators,
  deriveTopTurnBarModel,
  deriveVideoHudModel,
  escapeHtml,
  formatEtaMinutes,
  formatRemainingDistance,
  loadSplitRatioPreference,
  loadVoicePreference,
  saveSplitRatioPreference,
  saveVoicePreference,
  shouldDismissDrawerOnMapPointer,
  type PointerPoint,
} from "./state/ui-helpers";
import {
  AmapMapAdapter,
  persistRoute,
  restoreRoute,
  fromAmapLngLatTuple,
  gcj02ToTuple,
  toAmapLngLatTuple,
} from "./adapters/amap-map-adapter";
import { DemoPlaybackEngine, type DemoPlaybackTick } from "./adapters/demo-playback-engine";
import { MapCameraController } from "./adapters/map-camera-controller";
import { MjpegVideoViewport, projectNormalizedBboxToContain } from "./adapters/video-viewport";
import { VisionGatewayClient } from "./adapters/vision-gateway-client";

import {
  NavigationSessionRepository,
  StaleMutationError,
  type SessionDestination,
  type SessionSnapshot,
} from "./adapters/navigation-session-repository";

export interface MapClickAction {
  target: "origin" | "destination";
  clearDestination: boolean;
}

export interface ModePanelVisibility {
  showDemoLocateBox: boolean;
  showPresetButton: boolean;
  showCruiseButton: boolean;
  showLiveTelemetryBox: boolean;
}

export function resolveMapClickAction(
  mode: AmapAppMode,
  hasOrigin: boolean,
  hasDest: boolean,
): MapClickAction {
  if (mode === "live") {
    return { target: "destination", clearDestination: false };
  }
  if (!hasOrigin || (hasOrigin && hasDest)) {
    return { target: "origin", clearDestination: hasOrigin && hasDest };
  }
  return { target: "destination", clearDestination: false };
}

export function computeModePanelVisibility(mode: AmapAppMode): ModePanelVisibility {
  if (mode === "live") {
    return {
      showDemoLocateBox: false,
      showPresetButton: false,
      showCruiseButton: false,
      showLiveTelemetryBox: true,
    };
  }
  return {
    showDemoLocateBox: true,
    showPresetButton: true,
    showCruiseButton: true,
    showLiveTelemetryBox: false,
  };
}

export interface LiveGpsStreamClientOptions {
  wsUrl: string;
  latestUrl: string;
  onFix: (fix: LiveGpsFixPayload, initialAgeMs?: number) => void;
  onHeartbeat: () => void;
  onReconnect?: () => Promise<void>;
  onDisconnect?: () => void;
  fetchImpl?: typeof fetch;
  createWebSocket?: (url: string) => WebSocket;
}

export class DrivingSearchGuard {
  private activeToken = 0;
  private sessionValid = false;

  beginSearch(): number {
    this.activeToken += 1;
    this.sessionValid = true;
    return this.activeToken;
  }

  invalidateSession(): void {
    this.activeToken += 1;
    this.sessionValid = false;
  }

  isCurrent(token: number): boolean {
    return this.sessionValid && token === this.activeToken;
  }

  acceptOrCleanupStale(token: number, clearMapOverlay: () => void): boolean {
    if (this.isCurrent(token)) {
      return true;
    }
    if (!this.sessionValid) {
      clearMapOverlay();
    }
    return false;
  }
}

const RECONNECT_DELAYS_MS = [1000, 2000, 5000];
const DEMO_TICK_INTERVAL_MS = 250;

export class LiveGpsStreamClient {
  private readonly opts: LiveGpsStreamClientOptions;
  private running = false;
  private acceptingFrames = true;
  private snapshotGeneration = 0;
  private ws: WebSocket | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: LiveGpsStreamClientOptions) {
    this.opts = opts;
  }

  isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.acceptingFrames = true;
    this.reconnectAttempt = 0;
    this.openSocket();
    if (!this.opts.onReconnect) void this.fetchInitialLatest();
    this.heartbeatTimer = setInterval(() => {
      if (this.running) {
        this.opts.onHeartbeat();
      }
    }, 1000);
  }

  stop(): void {
    this.running = false;
    this.acceptingFrames = false;
    this.snapshotGeneration++;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws !== null) {
      this.ws.onopen = null;
      this.ws.onclose = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.close();
      this.ws = null;
    }
  }

  private async fetchInitialLatest(): Promise<void> {
    const generation = this.snapshotGeneration;
    const requestedAt = Date.now();
    const fetchFn = this.opts.fetchImpl ?? fetch;
    try {
      const resp = await fetchFn(this.opts.latestUrl);
      if (!resp.ok || !this.running) return;
      const body = (await resp.json()) as {
        active?: boolean;
        age_ms?: number | null;
        fix?: LiveGpsFixPayload | null;
      };
      if (this.running && generation === this.snapshotGeneration && body.active && body.fix) {
        this.opts.onFix(body.fix, (body.age_ms ?? 0) + Math.max(0, Date.now() - requestedAt));
      }
    } catch {
      // Initial snapshot is best-effort; WebSocket stream handles recovery
    }
  }

  private openSocket(): void {
    if (!this.running) return;
    const makeWs = this.opts.createWebSocket ?? ((url: string) => new WebSocket(url));
    let socket: WebSocket;
    try {
      socket = makeWs(this.opts.wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    this.snapshotGeneration++;

    socket.onopen = async () => {
      if (!this.running || this.ws !== socket) return;
      if (!this.opts.onReconnect) {
        this.reconnectAttempt = 0;
        this.acceptingFrames = true;
        return;
      }
      this.acceptingFrames = false;
      try {
        await this.opts.onReconnect();
        if (!this.running || this.ws !== socket) return;
        this.reconnectAttempt = 0;
        this.acceptingFrames = true;
        await this.fetchInitialLatest();
      } catch {
        if (this.ws === socket) socket.close();
      }
    };

    socket.onmessage = (event: { data: string }) => {
      if (!this.running || this.ws !== socket || !this.acceptingFrames) return;
      try {
        const parsed = JSON.parse(event.data) as LiveGpsFixPayload;
        if (typeof parsed.lat === "number" && typeof parsed.lon === "number") {
          this.opts.onFix(parsed);
        }
      } catch {
        // Ignore malformed frame
      }
    };

    socket.onclose = () => {
      if (!this.running || this.ws !== socket) return;
      this.ws = null;
      this.snapshotGeneration++;
      this.acceptingFrames = false;
      this.opts.onDisconnect?.();
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer !== null) return;
    const delay =
      RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }
}

interface PlannedRouteCandidate {
  meta: RouteAlternative;
  indexed: IndexedAmapRoute;
  pathTuples: [number, number][];
}

function extractRouteTuples(indexed: IndexedAmapRoute): [number, number][] {
  return indexed.path.map((pt) => [pt.lon, pt.lat]);
}

function bootstrapAmapPage(): void {
  const workspaceShellEl = document.querySelector<HTMLDivElement>("#workspace-shell")!;
  const mapContainerEl = document.querySelector<HTMLDivElement>("#amap-container")!;
  const splitDividerEl = document.querySelector<HTMLDivElement>("#split-divider")!;
  const visionPaneEl = document.querySelector<HTMLElement>("#vision-pane")!;
  const videoStageEl = document.querySelector<HTMLDivElement>("#video-stage")!;
  const visionVideoImg = document.querySelector<HTMLImageElement>("#vision-video-img")!;
  const visionBboxBox = document.querySelector<HTMLDivElement>("#vision-bbox-box")!;
  const visionBboxLabel = document.querySelector<HTMLSpanElement>("#vision-bbox-label")!;
  const videoHudManeuver = document.querySelector<HTMLDivElement>("#video-hud-maneuver")!;
  const videoHudManeuverPrimary = document.querySelector<HTMLSpanElement>("#video-hud-maneuver-primary")!;
  const videoHudManeuverSecondary = document.querySelector<HTMLDivElement>("#video-hud-maneuver-secondary")!;
  const videoHudStaleBadge = document.querySelector<HTMLSpanElement>("#video-hud-stale-badge")!;
  const videoHudDestination = document.querySelector<HTMLDivElement>("#video-hud-destination")!;
  const videoHudDestName = document.querySelector<HTMLDivElement>("#video-hud-dest-name")!;
  const videoHudDestMeta = document.querySelector<HTMLDivElement>("#video-hud-dest-meta")!;
  const visionFirstLockNotice = document.querySelector<HTMLDivElement>("#vision-first-lock-notice")!;
  const btnOcrAuto = document.querySelector<HTMLButtonElement>("#btn-ocr-auto")!;
  const btnOcrOn = document.querySelector<HTMLButtonElement>("#btn-ocr-on")!;
  const btnOcrOff = document.querySelector<HTMLButtonElement>("#btn-ocr-off")!;
  const statusIndicatorsBar = document.querySelector<HTMLDivElement>("#status-indicators-bar")!;
  const statusPillGps = document.querySelector<HTMLSpanElement>("#status-pill-gps")!;
  const statusPillCamera = document.querySelector<HTMLSpanElement>("#status-pill-camera")!;
  const statusPillOcr = document.querySelector<HTMLSpanElement>("#status-pill-ocr")!;
  const visionPlaceholderEl = document.querySelector<HTMLDivElement>("#vision-placeholder")!;
  const visionPlaceholderBadge = document.querySelector<HTMLDivElement>("#vision-placeholder-badge")!;
  const btnSplitReset = document.querySelector<HTMLButtonElement>("#btn-split-reset")!;
  const btnVideoFullscreen = document.querySelector<HTMLButtonElement>("#btn-video-fullscreen")!;

  const btnMapOverview = document.querySelector<HTMLButtonElement>("#btn-map-overview")!;
  const btnMapRecenter = document.querySelector<HTMLButtonElement>("#btn-map-recenter")!;
  const btnMapMore = document.querySelector<HTMLButtonElement>("#btn-map-more")!;
  const mapMoreMenu = document.querySelector<HTMLDivElement>("#map-more-menu")!;
  const btnMapPerspective = document.querySelector<HTMLButtonElement>("#btn-map-perspective")!;
  const btnMapZoomIn = document.querySelector<HTMLButtonElement>("#btn-map-zoom-in")!;
  const btnMapZoomOut = document.querySelector<HTMLButtonElement>("#btn-map-zoom-out")!;

  const controlPanelEl = document.querySelector<HTMLElement>("#control-panel")!;
  const btnDrawerCollapse = document.querySelector<HTMLButtonElement>("#btn-drawer-collapse")!;
  const btnDrawerReopen = document.querySelector<HTMLButtonElement>("#btn-drawer-reopen")!;

  const topTurnBar = document.querySelector<HTMLDivElement>("#top-turn-bar")!;
  const topTurnPrimary = document.querySelector<HTMLDivElement>("#top-turn-primary")!;
  const topTurnSecondary = document.querySelector<HTMLDivElement>("#top-turn-secondary")!;

  const panelPreNav = document.querySelector<HTMLDivElement>("#panel-pre-nav")!;
  const panelActiveNav = document.querySelector<HTMLDivElement>("#panel-active-nav")!;
  const panelStagedChange = document.querySelector<HTMLDivElement>("#panel-staged-change")!;

  const footerPreNav = document.querySelector<HTMLDivElement>("#footer-pre-nav")!;
  const footerActiveNav = document.querySelector<HTMLDivElement>("#footer-active-nav")!;
  const footerStagedChange = document.querySelector<HTMLDivElement>("#footer-staged-change")!;

  const statusEl = document.querySelector<HTMLDivElement>("#amap-status")!;
  const locationInfoEl = document.querySelector<HTMLDivElement>("#location-info")!;
  const pointsStatusEl = document.querySelector<HTMLDivElement>("#points-status")!;
  const routeModeTipEl = document.querySelector<HTMLDivElement>("#route-mode-tip")!;
  const btnLocate = document.querySelector<HTMLButtonElement>("#btn-locate")!;
  const btnUsePreset = document.querySelector<HTMLButtonElement>("#btn-use-preset")!;

  const routeResultBox = document.querySelector<HTMLDivElement>("#route-result-box")!;
  const routeDistTimeEl = document.querySelector<HTMLDivElement>("#route-distance-time")!;
  const routeExtraInfoEl = document.querySelector<HTMLDivElement>("#route-extra-info")!;
  const routeAlternativesWrap = document.querySelector<HTMLDivElement>("#route-alternatives-wrap")!;
  const btnToggleAlternatives = document.querySelector<HTMLButtonElement>("#btn-toggle-alternatives")!;
  const routeAlternativesList = document.querySelector<HTMLDivElement>("#route-alternatives-list")!;
  const routeStepsEl = document.querySelector<HTMLOListElement>("#route-steps")!;

  const startNavReasonEl = document.querySelector<HTMLDivElement>("#start-nav-reason")!;
  const btnStartNavigation = document.querySelector<HTMLButtonElement>("#btn-start-navigation")!;

  // 模式切换与实车遥测元素
  const btnModeLive = document.querySelector<HTMLButtonElement>("#btn-mode-live")!;
  const btnModeDemo = document.querySelector<HTMLButtonElement>("#btn-mode-demo")!;
  const demoLocateBox = document.querySelector<HTMLDivElement>("#demo-locate-box")!;
  const liveTelemetryBox = document.querySelector<HTMLDivElement>("#live-telemetry-box")!;
  const liveSignalBadge = document.querySelector<HTMLDivElement>("#live-signal-badge")!;
  const liveMetricSpeed = document.querySelector<HTMLSpanElement>("#live-metric-speed")!;
  const liveMetricHeading = document.querySelector<HTMLSpanElement>("#live-metric-heading")!;
  const liveMetricAccuracy = document.querySelector<HTMLSpanElement>("#live-metric-accuracy")!;
  const liveMetricDelay = document.querySelector<HTMLSpanElement>("#live-metric-delay")!;
  const liveCoordsEl = document.querySelector<HTMLDivElement>("#live-coords")!;

  // 可切换文字/语音检索（UI-06）
  const btnInputModeText = document.querySelector<HTMLButtonElement>("#btn-input-mode-text")!;
  const btnInputModeVoice = document.querySelector<HTMLButtonElement>("#btn-input-mode-voice")!;
  const textInputWrap = document.querySelector<HTMLDivElement>("#text-input-wrap")!;
  const voiceInputWrap = document.querySelector<HTMLDivElement>("#voice-input-wrap")!;
  const inputPoiKeyword = document.querySelector<HTMLInputElement>("#input-poi-keyword")!;
  const btnVoiceSearch = document.querySelector<HTMLButtonElement>("#btn-voice-search")!;
  const btnTextSearch = document.querySelector<HTMLButtonElement>("#btn-text-search")!;
  const poiResultsContainer = document.querySelector<HTMLDivElement>("#poi-results-container")!;
  const aiAgentBubble = document.querySelector<HTMLDivElement>("#ai-agent-bubble")!;
  const aiAgentTag = document.querySelector<HTMLDivElement>("#ai-agent-tag")!;
  const aiAgentText = document.querySelector<HTMLDivElement>("#ai-agent-text")!;

  // 导航中控制卡（UI-19, UI-41/42）
  const activeDestNameEl = document.querySelector<HTMLDivElement>("#active-dest-name")!;
  const activeRemainingEl = document.querySelector<HTMLDivElement>("#active-remaining")!;
  const activeEtaEl = document.querySelector<HTMLDivElement>("#active-eta")!;
  const activeArrivalNoticeEl = document.querySelector<HTMLDivElement>("#active-arrival-notice")!;
  const toggleVoiceGuidance = document.querySelector<HTMLInputElement>("#toggle-voice-guidance")!;
  const btnChangeDestination = document.querySelector<HTMLButtonElement>("#btn-change-destination")!;
  const btnEndNavigation = document.querySelector<HTMLButtonElement>("#btn-end-navigation")!;

  // 分段更换目的地（UI-20）
  const inputStagedKeyword = document.querySelector<HTMLInputElement>("#input-staged-keyword")!;
  const btnStagedSearch = document.querySelector<HTMLButtonElement>("#btn-staged-search")!;
  const stagedPoiResultsEl = document.querySelector<HTMLDivElement>("#staged-poi-results")!;
  const stagedRoutePreviewEl = document.querySelector<HTMLDivElement>("#staged-route-preview")!;
  const stagedDestTitleEl = document.querySelector<HTMLDivElement>("#staged-dest-title")!;
  const stagedRouteMetricsEl = document.querySelector<HTMLDivElement>("#staged-route-metrics")!;
  const stagedErrorEl = document.querySelector<HTMLDivElement>("#staged-error")!;
  const btnCancelStaged = document.querySelector<HTMLButtonElement>("#btn-cancel-staged")!;
  const btnCommitStaged = document.querySelector<HTMLButtonElement>("#btn-commit-staged")!;

  // Demo 底部播放条（UI-45, UI-46）
  const demoPlaybackBar = document.querySelector<HTMLDivElement>("#demo-playback-bar")!;
  const demoPlaybackStatusEl = document.querySelector<HTMLSpanElement>("#demo-playback-status")!;
  const btnDemoPauseResume = document.querySelector<HTMLButtonElement>("#btn-demo-pause-resume")!;
  const btnDemoRestart = document.querySelector<HTMLButtonElement>("#btn-demo-restart")!;

  // 结束导航二次确认弹窗（UI-31）
  const endConfirmModal = document.querySelector<HTMLDivElement>("#end-confirm-modal")!;
  const btnCancelEnd = document.querySelector<HTMLButtonElement>("#btn-cancel-end")!;
  const btnConfirmEnd = document.querySelector<HTMLButtonElement>("#btn-confirm-end")!;

  // Key 模态框
  const btnConfigKey = document.querySelector<HTMLButtonElement>("#btn-config-key")!;
  const keyModal = document.querySelector<HTMLDivElement>("#key-modal")!;
  const btnCloseModal = document.querySelector<HTMLButtonElement>("#btn-close-modal")!;
  const btnSaveKey = document.querySelector<HTMLButtonElement>("#btn-save-key")!;
  const inputAmapKey = document.querySelector<HTMLInputElement>("#input-amap-key")!;
  const inputAmapSecurity = document.querySelector<HTMLInputElement>("#input-amap-security")!;

  // 核心适配器、端口与状态 Store
  const mapAdapter = new AmapMapAdapter();
  const cameraController = new MapCameraController();
  const sessionRepo = new NavigationSessionRepository();
  const sessionRecoveryEl = document.querySelector<HTMLDivElement>("#session-recovery")!;
  const sessionStatusEl = document.querySelector<HTMLSpanElement>("#session-status")!;
  const btnSessionRetry = document.querySelector<HTMLButtonElement>("#btn-session-retry")!;
  const mapFaultEl = document.querySelector<HTMLDivElement>("#map-fault")!;
  const mapFaultTextEl = document.querySelector<HTMLSpanElement>("#map-fault-text")!;
  const btnMapRetry = document.querySelector<HTMLButtonElement>("#btn-map-retry")!;
  const mapSkeletonEl = document.querySelector<HTMLDivElement>("#map-skeleton")!;
  const rerouteStatusEl = document.querySelector<HTMLDivElement>("#reroute-status")!;
  const rerouteStatusTextEl = document.querySelector<HTMLSpanElement>("#reroute-status-text")!;
  const btnRerouteRetry = document.querySelector<HTMLButtonElement>("#btn-reroute-retry")!;
  let sessionReady = false;
  let sessionBusy = false;
  let disposed = false;
  let recoveryAttempt = 0;
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let recoveryFlight: Promise<void> | null = null;
  let activeIndexedRoute: IndexedAmapRoute | null = null;
  let pendingCreateKey: string | null = null;
  let mapInitFlight = false;
  let mapInitAttempt = 0;
  let mapRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const cameraPort = new VisionGatewayClient({
    onCameraStateChange: (cameraState, error) => {
      store.dispatch({ type: "CAMERA_STATE_CHANGED", state: cameraState, error: error ?? null });
    },
    onVisionEvent: (event) => {
      store.dispatch({
        type: "VISION_EVENT_RECEIVED",
        sessionId: event.session_id,
        targetRevision: event.target_revision,
        visionState: event.state,
        frameAvailable: event.frame_available,
        bbox: event.bbox,
        targetName: event.target_name,
        frameWidth: event.frame_width,
        frameHeight: event.frame_height,
        ocrActive: event.ocr_active,
        ocrHealthy: event.ocr_healthy,
      });
    },
    onVisionStatusSync: (sync) => {
      store.dispatch({
        type: "VISION_STATUS_SYNCED",
        sessionId: sync.sessionId,
        ocrActive: sync.ocrActive,
        ocrHealthy: sync.ocrHealthy,
        visionState: sync.visionState,
      });
    },
    onEventStreamDisconnected: () => {
      store.dispatch({ type: "VISION_STREAM_DISCONNECTED" });
    },
  });

  const initialMode: AmapAppMode =
    new URLSearchParams(window.location.search).get("mode") === "live" ? "live" : "demo";
  const initialVoiceEnabled = loadVoicePreference(window.localStorage);
  const initialSplitRatio = loadSplitRatioPreference(window.localStorage);

  const store = createNavigationStore(
    createInitialAppState({
      appMode: initialMode,
      voiceGuidanceEnabled: initialVoiceEnabled,
      splitRatio: initialSplitRatio,
    }),
  );

  const modalFocus = new ModalFocusController(workspaceShellEl);
  let lastDrawerState = store.getState().layout.drawer;
  let lastRenderedViewMode = store.getState().layout.viewMode;
  let lastRenderedSplitRatio = store.getState().layout.splitRatio;
  let lastAppliedCssSplitRatio = -1;
  let lastVehicleGcj: GcjPoint | null = null;
  let lastVehicleHeadingDeg: number | null = null;
  let lastVehicleSpeedMps: number | null = null;
  let lastDistanceToNextManeuverM: number | null = null;
  let mapMoreMenuOpen = false;

  let originLngLat: [number, number] | null = null;
  let destLngLat: [number, number] | null = null;
  let destName = "已选终点";
  let previewCandidates: PlannedRouteCandidate[] = [];
  let stagedCandidates: PlannedRouteCandidate[] = [];
  let alternativesExpanded = false;
  let hasCenteredLiveVehicle = false;
  let hasStickyStatusAlert = false;
  let searchSeq = 0;
  let stagedSeq = 0;

  let pageEpoch = 0;
  let geolocationSeq = 0;
  let stagedSearchSeq = 0;

  let demoEngine: DemoPlaybackEngine | null = null;
  let demoTimer: ReturnType<typeof setInterval> | null = null;
  let firstLockTimer: ReturnType<typeof setTimeout> | null = null;
  let lastNotifiedLockKey: string | null = null;
  let lastPushedNavContextKey = "";
  let lastPushedNavContextAt = 0;

  function clearFirstLockNotice(): void {
    if (firstLockTimer !== null) {
      clearTimeout(firstLockTimer);
      firstLockTimer = null;
    }
    visionFirstLockNotice.style.display = "none";
  }

  function setStatusTextChild(container: HTMLElement, text: string): void {
    container.innerHTML = "";
    const div = document.createElement("div");
    div.className = "status-text";
    div.textContent = text;
    container.appendChild(div);
  }

  function setErrorTextChild(target: HTMLElement, text: string): void {
    target.innerHTML = "";
    target.textContent = "";
    const span = document.createElement("span");
    span.className = "status-error-text";
    span.textContent = text;
    target.appendChild(span);
  }

  function hasValidPoiLocation(poi: any): boolean {
    return (
      typeof poi?.location?.getLng === "function" &&
      typeof poi?.location?.getLat === "function"
    );
  }

  function createPoiCardButton(index: number, poi: any): HTMLButtonElement {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "poi-card";
    const header = document.createElement("div");
    header.className = "poi-card-header";
    const titleEl = document.createElement("span");
    titleEl.className = "poi-card-title";
    titleEl.textContent = `${index + 1}. ${poi.name ?? "未知地点"}`;
    const distEl = document.createElement("span");
    distEl.className = "poi-card-distance";
    distEl.textContent = poi.distance ? `${Math.round(poi.distance)} 米` : "附近";
    header.appendChild(titleEl);
    header.appendChild(distEl);
    const addrEl = document.createElement("div");
    addrEl.className = "poi-card-address";
    addrEl.textContent = poi.address || poi.type || "暂无具体门牌地址";
    card.appendChild(header);
    card.appendChild(addrEl);
    return card;
  }

  let videoViewport: MjpegVideoViewport;

  function renderVisionBbox(state: AppState): void {
    const session = state.activeSession;
    if (!canRenderLockedBboxFromState(state) || !session || !state.ocr.lockedBbox) {
      visionBboxBox.style.display = "none";
      return;
    }

    const frameW = state.ocr.frameWidth || visionVideoImg.naturalWidth || 0;
    const frameH = state.ocr.frameHeight || visionVideoImg.naturalHeight || 0;
    const containerSize = videoViewport.getContainerSize();
    const projected = projectNormalizedBboxToContain(
      state.ocr.lockedBbox,
      { width: frameW, height: frameH },
      containerSize,
    );
    if (!projected) {
      visionBboxBox.style.display = "none";
      return;
    }

    visionBboxBox.style.display = "block";
    visionBboxBox.style.left = `${projected.x.toFixed(1)}px`;
    visionBboxBox.style.top = `${projected.y.toFixed(1)}px`;
    visionBboxBox.style.width = `${projected.width.toFixed(1)}px`;
    visionBboxBox.style.height = `${projected.height.toFixed(1)}px`;
    visionBboxLabel.textContent = state.ocr.lockedTargetName || session.destination.name;
  }

  videoViewport = new MjpegVideoViewport({
    imgEl: visionVideoImg,
    stageEl: videoStageEl,
    fallbackPaneEl: visionPaneEl,
    onResize: () => renderVisionBbox(store.getState()),
  });

  const searchGuard = new DrivingSearchGuard();
  let speechRecognitionInstance: any = null;
  let isRecording = false;
  let speechEpoch = -1;

  const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const liveWsUrl = `${wsProtocol}//${window.location.host}/ws/gps/live`;

  const liveController = new AmapLiveController({
    onSnapshot: renderLiveSnapshot,
    requestRecalculateRoute: async (originGcj: GcjPoint) => {
      const session = store.getState().activeSession;
      if (disposed || !session || !destLngLat || !mapAdapter.hasDriving()) return null;
      if (!sessionReady || sessionBusy) return null;
      store.dispatch({ type: "NAVIGATION_REROUTE_STARTED" });
      const candidates = await planDrivingCandidates([originGcj.lon, originGcj.lat], destLngLat, true);
      const current = store.getState().activeSession;
      if (
        disposed ||
        !sessionReady ||
        sessionBusy ||
        !current ||
        current.sessionId !== session.sessionId ||
        current.targetRevision !== session.targetRevision
      ) {
        return null;
      }
      if (candidates && candidates.length > 0) {
        const best = candidates[0];
        sessionBusy = true;
        renderFromState(store.getState());
        try {
          await sessionRepo.updateRoute({
            destination: toSessionDestination(current.destination),
            route_id: best.meta.routeId,
            route: persistRoute(best.indexed),
          });
          const refreshed = store.getState().activeSession;
          if (
            disposed ||
            !sessionReady ||
            !refreshed ||
            refreshed.sessionId !== current.sessionId ||
            refreshed.targetRevision !== current.targetRevision
          ) {
            return null;
          }
          setOrigin([originGcj.lon, originGcj.lat], "偏航重算起点");
          activeIndexedRoute = best.indexed;
          mapAdapter.renderRoutePolyline(best.pathTuples);
          store.dispatch({ type: "NAVIGATION_REROUTE_RESOLVED", routeId: best.meta.routeId });
          return best.indexed;
        } catch (error) {
          sessionFault(error);
          return null;
        } finally {
          sessionBusy = false;
          flushPendingProgressIfNeeded();
          if (!disposed) {
            renderFromState(store.getState());
          }
        }
      }
      store.dispatch({ type: "NAVIGATION_REROUTE_FAILED", error: "当前位置无可达驾车路线" });
      return null;
    },
  });

  const liveStreamClient = new LiveGpsStreamClient({
    wsUrl: liveWsUrl,
    latestUrl: "/api/gps/latest",
    onFix: (fix, initialAgeMs) => { if (sessionReady && !sessionBusy) liveController.ingestFix(fix, Date.now(), initialAgeMs ?? 0); },
    onReconnect: () => recoverSession(),
    onDisconnect: () => { if (store.getState().appMode === "live") sessionFault(new Error("后端连接中断")); },
    onHeartbeat: () => liveController.tickHeartbeat(),
  });

  // ==================== Store -> DOM 统一渲染 ====================

  function renderFromState(state: AppState): void {
    const drawerVm = deriveDrawerViewModel(state);
    const turnBar = deriveTopTurnBarModel(state);
    const demoBar = deriveDemoPlaybackBarModel(state);
    workspaceShellEl.classList.toggle("navigation-active", isNavigationActive(state));

    // 1. 抽屉展开/收起（UI-10, UI-12, UI-56）
    controlPanelEl.classList.toggle("collapsed", drawerVm.isCollapsed);
    controlPanelEl.setAttribute("aria-hidden", String(drawerVm.isCollapsed));
    (controlPanelEl as HTMLElement & { inert: boolean }).inert = drawerVm.isCollapsed;
    btnDrawerReopen.style.display = drawerVm.isCollapsed ? "inline-flex" : "none";

    // 2. 模式切换按钮锁定（UI-04, UI-44）
    btnModeLive.classList.toggle("active", state.appMode === "live");
    btnModeDemo.classList.toggle("active", state.appMode === "demo");
    btnModeLive.setAttribute("aria-selected", String(state.appMode === "live"));
    btnModeDemo.setAttribute("aria-selected", String(state.appMode === "demo"));
    btnModeLive.tabIndex = state.appMode === "live" ? 0 : -1;
    btnModeDemo.tabIndex = state.appMode === "demo" ? 0 : -1;
    document.querySelector("#mode-panel")?.setAttribute("aria-labelledby", state.appMode === "live" ? "btn-mode-live" : "btn-mode-demo");
    btnModeLive.disabled = drawerVm.modeSwitchDisabled;
    btnModeDemo.disabled = drawerVm.modeSwitchDisabled;

    // 3. 输入模式切换（UI-06）
    const isVoiceMode = state.search.inputMode === "voice";
    btnInputModeText.classList.toggle("active", !isVoiceMode);
    btnInputModeVoice.classList.toggle("active", isVoiceMode);
    btnInputModeText.setAttribute("aria-pressed", String(!isVoiceMode));
    btnInputModeVoice.setAttribute("aria-pressed", String(isVoiceMode));
    textInputWrap.style.display = isVoiceMode ? "none" : "flex";
    voiceInputWrap.style.display = isVoiceMode ? "block" : "none";

    // 4. 抽屉内容与底栏视图切换（导航前 / 导航中 / 分段换目的地）
    panelPreNav.style.display = drawerVm.panelMode === "pre_nav" ? "block" : "none";
    panelActiveNav.style.display = drawerVm.panelMode === "active_nav" ? "block" : "none";
    panelStagedChange.style.display = drawerVm.panelMode === "staged_change" ? "block" : "none";

    footerPreNav.style.display = drawerVm.panelMode === "pre_nav" ? "block" : "none";
    footerActiveNav.style.display = drawerVm.panelMode === "active_nav" ? "block" : "none";
    footerStagedChange.style.display = drawerVm.panelMode === "staged_change" ? "grid" : "none";

    // 5. 开始导航按钮门禁（UI-05, UI-49）
    btnStartNavigation.disabled = !sessionReady || sessionBusy || !drawerVm.startAllowed;
    btnModeLive.disabled ||= !sessionReady || sessionBusy;
    btnModeDemo.disabled ||= !sessionReady || sessionBusy;
    btnConfirmEnd.disabled = !sessionReady || sessionBusy;
    btnCancelEnd.disabled = sessionBusy;
    btnCancelStaged.disabled = sessionBusy;
    btnStagedSearch.disabled = sessionBusy;
    btnChangeDestination.disabled = !sessionReady || sessionBusy;
    inputStagedKeyword.disabled = sessionBusy;
    btnRerouteRetry.disabled = !sessionReady || sessionBusy;
    btnSessionRetry.disabled = Boolean(recoveryFlight);
    btnSessionRetry.setAttribute("aria-busy", String(Boolean(recoveryFlight)));
    btnMapRetry.disabled = mapInitFlight;
    btnMapRetry.setAttribute("aria-busy", String(mapInitFlight));
    (panelPreNav as HTMLElement & {inert: boolean}).inert = !sessionReady || sessionBusy;
    (panelStagedChange as HTMLElement & {inert: boolean}).inert = !sessionReady || sessionBusy;
    rerouteStatusEl.style.display = state.activeSession?.rerouting || state.activeSession?.rerouteError ? "flex" : "none";
    rerouteStatusTextEl.textContent = state.activeSession?.rerouting ? "正在重新规划路线…" : (state.activeSession?.rerouteError ?? "");
    btnRerouteRetry.style.display = state.activeSession?.rerouteError ? "inline-flex" : "none";
    startNavReasonEl.textContent = drawerVm.startAllowed ? "" : (drawerVm.startDisabledReason ?? "");

    // 6. 导航中控制卡数据（UI-19, UI-30, UI-41/42）
    if (state.activeSession) {
      activeDestNameEl.textContent = state.activeSession.destination.name;
      activeRemainingEl.textContent = `剩余 ${formatRemainingDistance(state.activeSession.remainingDistanceM)}`;
      activeEtaEl.textContent = formatEtaMinutes(state.activeSession.etaSeconds);
      activeArrivalNoticeEl.style.display = state.activeSession.arrivedNoticeVisible ? "block" : "none";
    }
    toggleVoiceGuidance.checked = state.voiceGuidance.enabled;

    // 7. 分段换目的地提交门禁（UI-20）
    btnCommitStaged.disabled = !(
      sessionReady && !sessionBusy && state.stagedChange.active &&
      state.stagedChange.status === "ready" &&
      state.stagedChange.draftRoutes.length > 0
    );
    if (state.stagedChange.error) {
      stagedErrorEl.style.display = "block";
      stagedErrorEl.textContent = state.stagedChange.error;
    } else {
      stagedErrorEl.style.display = "none";
    }

    // 8. 独立顶部转向提示条（UI-48）
    topTurnBar.style.display = turnBar.visible ? "block" : "none";
    topTurnBar.classList.toggle("arrived", turnBar.isArrived);
    topTurnPrimary.textContent = turnBar.primaryText;
    topTurnSecondary.textContent = turnBar.secondaryText;

    // 9. Demo 底部播放条（UI-45, UI-46）
    demoPlaybackBar.style.display = demoBar.visible ? "flex" : "none";
    if (demoBar.visible) {
      demoPlaybackStatusEl.textContent = demoBar.statusLabel;
      btnDemoPauseResume.style.display = demoBar.canPause || demoBar.canResume ? "inline-flex" : "none";
      btnDemoPauseResume.textContent = demoBar.canPause ? "⏸ 暂停" : "▶ 继续";
      btnDemoPauseResume.disabled = !sessionReady || sessionBusy;
      btnDemoRestart.disabled = !sessionReady || sessionBusy;
    }

    // 10. 结束导航二次确认弹窗（UI-31）
    endConfirmModal.style.display = state.layout.endConfirmOpen ? "flex" : "none";
    endConfirmModal.setAttribute("aria-busy", String(state.layout.endConfirmOpen && sessionBusy));
    const endError = document.querySelector<HTMLParagraphElement>("#end-confirm-error")!;
    endError.hidden = sessionReady || !state.layout.endConfirmOpen;
    endError.textContent = endError.hidden ? "" : "连接异常，尚未确认结束。可选择继续导航，待服务恢复后重试。";

    // 11. 响应式分屏外壳与视频全屏（UI-08, UI-13, UI-37, UI-39）
    const isSplit = state.layout.viewMode === "live_split";
    const isVideoFull = state.layout.viewMode === "live_video_fullscreen";
    workspaceShellEl.classList.toggle("single-map", state.layout.viewMode === "single_map");
    workspaceShellEl.classList.toggle("live-split", isSplit);
    workspaceShellEl.classList.toggle("live-video-fullscreen", isVideoFull);
    if (
      typeof workspaceShellEl.style.setProperty === "function" &&
      Math.abs(state.layout.splitRatio - lastAppliedCssSplitRatio) > 0.0001
    ) {
      lastAppliedCssSplitRatio = state.layout.splitRatio;
      workspaceShellEl.style.setProperty("--split-ratio", state.layout.splitRatio.toFixed(4));
    }
    splitDividerEl.style.display = isSplit ? "flex" : "none";
    splitDividerEl.setAttribute("aria-valuenow", String(Math.round(state.layout.splitRatio * 100)));
    visionPaneEl.style.display = isSplit || isVideoFull ? "flex" : "none";
    btnVideoFullscreen.textContent = isVideoFull ? "⤢ 恢复分屏" : "⛶ 全屏视频";
    btnVideoFullscreen.setAttribute("aria-pressed", String(isVideoFull));
    btnSplitReset.style.display = isSplit ? "inline-flex" : "none";

    if (
      state.layout.viewMode !== lastRenderedViewMode ||
      Math.abs(state.layout.splitRatio - lastRenderedSplitRatio) > 0.0001
    ) {
      lastRenderedViewMode = state.layout.viewMode;
      lastRenderedSplitRatio = state.layout.splitRatio;
      videoViewport.invalidateSize();
      if (state.layout.viewMode !== "live_video_fullscreen") {
        mapAdapter.resize();
        applyFollowCameraIfNeeded(true);
      }
    }

    // 12. 紧凑地图控制区（UI-23, UI-35, UI-36, UI-38）
    btnMapOverview.classList.toggle("active", state.mapCamera.viewportMode === "overview");
    btnMapRecenter.classList.toggle("active", state.mapCamera.viewportMode === "following");
    btnMapOverview.setAttribute("aria-pressed", String(state.mapCamera.viewportMode === "overview"));
    btnMapRecenter.setAttribute("aria-pressed", String(state.mapCamera.viewportMode === "following"));
    btnMapPerspective.textContent =
      state.mapCamera.perspective === "3d" ? "视角：3D（切 2D）" : "视角：2D（切 3D）";
    mapMoreMenu.style.display = mapMoreMenuOpen ? "flex" : "none";
    btnMapMore.setAttribute("aria-expanded", String(mapMoreMenuOpen));

    // 13. 实景视频流、固定 HUD、OCR 模式与状态指示（UI-15~18, UI-25~28, UI-40）
    const hud = deriveVideoHudModel(state);
    const indicators = deriveSystemStatusIndicators(state);
    videoHudManeuver.style.display = hud.visible ? "block" : "none";
    videoHudDestination.style.display = hud.visible ? "block" : "none";
    statusIndicatorsBar.style.display = indicators.visible ? "flex" : "none";

    if (hud.visible) {
      videoHudManeuverPrimary.textContent = hud.maneuverPrimary;
      videoHudManeuverSecondary.textContent = hud.maneuverSecondary;
      videoHudStaleBadge.style.display = hud.stale ? "inline-flex" : "none";
      videoHudDestName.textContent = hud.destinationName;
      videoHudDestMeta.textContent = hud.stale
        ? `${hud.remainingText} · ${hud.etaText} · 已冻结`
        : `${hud.remainingText} · ${hud.etaText}`;
    }

    if (indicators.visible) {
      statusPillGps.textContent = indicators.gps.label;
      statusPillGps.className = `status-pill ${indicators.gps.tone}`;
      statusPillCamera.textContent = indicators.camera.label;
      statusPillCamera.className = `status-pill ${indicators.camera.tone}`;
      statusPillOcr.textContent = indicators.ocr.label;
      statusPillOcr.className = `status-pill ${indicators.ocr.tone}`;
    }

    btnOcrAuto.classList.toggle("active", state.ocr.control === "auto");
    btnOcrOn.classList.toggle("active", state.ocr.control === "on");
    btnOcrOff.classList.toggle("active", state.ocr.control === "off");
    btnOcrAuto.disabled = !sessionReady || sessionBusy;
    btnOcrOn.disabled = !sessionReady || sessionBusy;
    btnOcrOff.disabled = !sessionReady || sessionBusy;
    btnOcrAuto.setAttribute("aria-pressed", String(state.ocr.control === "auto"));
    btnOcrOn.setAttribute("aria-pressed", String(state.ocr.control === "on"));
    btnOcrOff.setAttribute("aria-pressed", String(state.ocr.control === "off"));

    const showVideoPane = isSplit || isVideoFull;
    const cameraOnline = showVideoPane && state.camera.state === "streaming";
    if (cameraOnline && state.appMode === "live" && isNavigationActive(state)) {
      if (!videoViewport.isAttached()) {
        videoViewport.attach(cameraPort.buildStreamUrl(Date.now()));
      }
    } else {
      videoViewport.detach();
    }
    visionVideoImg.style.display = cameraOnline ? "block" : "none";
    visionPlaceholderEl.style.display = showVideoPane && !cameraOnline ? "flex" : "none";
    if (showVideoPane && !cameraOnline) {
      visionPlaceholderBadge.textContent =
        state.camera.state === "unavailable"
          ? `📷 ${state.camera.error || "实景摄像头暂不可用"}`
          : "📷 正在连接实景摄像头...";
    }

    if (
      state.appMode === "live" &&
      state.activeSession &&
      state.ocr.firstLockNotifiedRevision === state.activeSession.targetRevision
    ) {
      const lockKey = `${state.activeSession.sessionId}:${state.activeSession.targetRevision}`;
      if (lockKey !== lastNotifiedLockKey) {
        lastNotifiedLockKey = lockKey;
        visionFirstLockNotice.textContent = `已识别目标：${state.ocr.lockedTargetName || state.activeSession.destination.name}`;
        visionFirstLockNotice.style.display = "block";
        if (firstLockTimer !== null) clearTimeout(firstLockTimer);
        firstLockTimer = setTimeout(() => {
          firstLockTimer = null;
          visionFirstLockNotice.style.display = "none";
        }, 3000);
      }
    } else if (!state.activeSession || state.ocr.firstLockNotifiedRevision === null) {
      lastNotifiedLockKey = null;
      clearFirstLockNotice();
    }

    renderVisionBbox(state);
    const keyOpen = keyModal.style.display === "flex";
    endConfirmModal.setAttribute("aria-hidden", String(!state.layout.endConfirmOpen));
    keyModal.setAttribute("aria-hidden", String(!keyOpen));
    const activeDialog = state.layout.endConfirmOpen ? endConfirmModal : keyOpen ? keyModal : null;
    const drawerTarget = state.stagedChange.active ? inputStagedKeyword : isNavigationActive(state) ? btnChangeDestination : state.search.inputMode === "voice" ? btnVoiceSearch : inputPoiKeyword;
    const drawerFocus = drawerTarget.disabled ? btnDrawerCollapse : drawerTarget;
    const returnFocus = state.layout.drawer === "collapsed" ? btnDrawerReopen : drawerFocus;
    modalFocus.sync(activeDialog, state.layout.endConfirmOpen ? btnCancelEnd : inputAmapKey, returnFocus);
    if (!activeDialog && state.layout.drawer !== lastDrawerState) {
      if (state.layout.drawer === "collapsed") btnDrawerReopen.focus();
      else drawerFocus.focus();
    }
    lastDrawerState = state.layout.drawer;

  }

  let spokenInstructionKey: string | null = null;
  store.subscribe((state) => {
    renderFromState(state);
    const speech = window.speechSynthesis;
    const session = state.activeSession;
    if (!speech) return;
    if (!session || !state.voiceGuidance.enabled || (state.appMode === "live" && state.gpsHealth.level === "unavailable")) {
      if (spokenInstructionKey !== null) speech.cancel();
      spokenInstructionKey = null;
      return;
    }
    const text = session.arrivedNoticeVisible
      ? `已到达${session.destination.name}附近`
      : session.maneuver?.instruction;
    if (!text) return;
    const key = `${session.sessionId}:${session.targetRevision}:${session.routeId}:${session.maneuver?.stepIndex}:${text}`;
    if (key === spokenInstructionKey) return;
    spokenInstructionKey = key;
    try {
      speech.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = "zh-CN";
      speech.speak(utterance);
    } catch {
      // Speech availability must never interrupt navigation.
    }
  });

  // ==================== 辅助方法 ====================

  function stopDemoTicker(): void {
    if (demoTimer !== null) {
      clearInterval(demoTimer);
      demoTimer = null;
    }
  }

  function startDemoTicker(): void {
    stopDemoTicker();
    demoTimer = setInterval(() => {
      if (!demoEngine) return;
      const tick = demoEngine.tick(DEMO_TICK_INTERVAL_MS);
      renderDemoVehicle(tick);
      store.dispatch({
        type: "DEMO_TICK",
        stepIndex: tick.currentStepIndex,
        distanceAlongM: tick.distanceAlongM,
        remainingDistanceM: tick.remainingDistanceM,
        etaSeconds: tick.etaSeconds,
        positionWgs84: tick.positionWgs84,
        headingDeg: tick.headingDeg,
        maneuver: {
          instruction: tick.currentInstruction,
          nextInstruction: tick.nextInstruction,
          distanceM: tick.remainingDistanceM,
          stepIndex: tick.currentStepIndex,
        },
        arrived: tick.arrived,
      });

      if (tick.arrived) {
        stopDemoTicker();
        void syncSessionProgress(true);
      }
    }, DEMO_TICK_INTERVAL_MS);
  }

  function renderDemoVehicle(tick: DemoPlaybackTick): void {
    lastVehicleGcj = { lat: tick.positionGcj02.lat, lon: tick.positionGcj02.lon };
    lastVehicleHeadingDeg = tick.headingDeg;
    lastVehicleSpeedMps = 13.89;
    lastDistanceToNextManeuverM = tick.distanceToNextManeuverM;
    mapAdapter.upsertCarMarker(gcj02ToTuple(tick.positionGcj02), tick.headingDeg);
    applyFollowCameraIfNeeded();
  }

  function applyFollowCameraIfNeeded(force = false): void {
    const state = store.getState();
    if (!mapAdapter.isMounted() || !lastVehicleGcj) return;
    if (!isNavigationActive(state) || state.mapCamera.viewportMode !== "following") return;
    if (state.layout.viewMode === "live_video_fullscreen") return;

    const frame = cameraController.computeFollowFrame({
      vehicleGcj: lastVehicleGcj,
      headingDeg: lastVehicleHeadingDeg,
      speedMps: lastVehicleSpeedMps,
      gpsHealth: state.appMode === "live" ? state.gpsHealth.level : "normal",
      distanceToNextManeuverM: lastDistanceToNextManeuverM,
      perspective: state.mapCamera.perspective,
      viewportHeightPx: mapContainerEl.clientHeight || 800,
    });
    mapAdapter.applyFollowCamera(
      [frame.centerGcj.lon, frame.centerGcj.lat],
      frame.zoom,
      frame.pitchDeg,
      frame.rotationDeg,
      mapContainerEl.clientHeight || 800,
      force,
    );
  }

  function toSessionDestination(destination: PoiDestination): SessionDestination {
    return {poi_id: destination.poiId, name: destination.name, address: destination.address,
      aliases: destination.aliases, position: {lat: destination.position.lat, lon: destination.position.lon}};
  }

  function sessionFault(error: unknown): void {
    if (disposed) return;
    sessionReady = false;
    store.dispatch({ type: "BACKEND_CONNECTION_CHANGED", connected: false });
    stopDemoTicker();
    demoEngine?.pause();
    if (store.getState().demoPlayback.status === "playing") {
      store.dispatch({ type: "DEMO_PAUSE" });
    }
    sessionRecoveryEl.style.display = "flex";
    sessionStatusEl.textContent = `导航会话恢复中：${error instanceof Error ? error.message : "连接失败"}`;
    if (store.getState().appMode === "live") {
      store.dispatch({ type: "LIVE_GPS_UPDATED", level: "unavailable", accuracyM: null, ageMs: null, positionWgs84: null, headingDeg: null });
    }
    renderFromState(store.getState());
    if (!recoveryTimer && !recoveryFlight) {
      const delay = Math.min(30000, 1000 * 2 ** Math.min(recoveryAttempt++, 5));
      recoveryTimer = setTimeout(() => { recoveryTimer = null; void recoverSession().catch(() => {}); }, delay);
    }
  }

  function renderRestoredRoute(): void {
    if (!activeIndexedRoute || !mapAdapter.isMounted()) return;
    mapAdapter.renderRoutePolyline(extractRouteTuples(activeIndexedRoute));
    if (originLngLat) mapAdapter.setOriginMarker(originLngLat, "路线起点");
    if (destLngLat) mapAdapter.setDestinationMarker(destLngLat, destName);
  }

  function ensureIdleModeReady(): void {
    const state = store.getState();
    if (disposed || !sessionReady || state.activeSession) return;
    applyModeUI(state.appMode);
    if (state.appMode === "demo") {
      if (mapAdapter.isMounted()) statusEl.textContent = "✅ 手动演示模式就绪，请选点或搜索目的地预览路线";
      return;
    }
    if (!liveStreamClient.isRunning()) {
      liveController.setMode("live");
      liveStreamClient.start();
    }
    updatePointsDisplay();
  }

  function restoreSession(
    record: SessionSnapshot,
    options?: {
      preserveLiveGps?: boolean;
      initialRemainingDistanceM?: number | null;
      initialEtaSeconds?: number | null;
      initialManeuver?: AppState["activeSession"] extends infer T
        ? T extends { maneuver: infer M }
          ? M
          : null
        : null;
    },
  ): void {
    pageEpoch += 1;
    searchGuard.invalidateSession();
    stopDemoTicker();
    activeIndexedRoute = restoreRoute(record.route);
    const destination: PoiDestination = {
      poiId: record.destination.poi_id,
      name: record.destination.name,
      address: record.destination.address ?? undefined,
      aliases: record.destination.aliases,
      position: record.destination.position,
    };
    const oldSession = store.getState().activeSession;
    if (oldSession && oldSession.sessionId !== record.session_id) {
      cameraPort.stopEventStream();
      videoViewport.detach();
    }
    if (record.mode === "demo") liveStreamClient.stop();
    const preserveLiveGps = Boolean(options?.preserveLiveGps && record.mode === "live");
    if (!preserveLiveGps) {
      liveController.setMode(record.mode);
    }
    const maneuver = record.progress.maneuver;
    demoEngine = record.mode === "demo" ? new DemoPlaybackEngine(activeIndexedRoute) : null;
    const isRecordArrived = record.lifecycle_state === "arrived_nearby";
    const tick = demoEngine?.restore(record.demo_distance_m, isRecordArrived);
    const arrived = isRecordArrived || Boolean(tick?.arrived);
    const restoredManeuver =
      record.mode === "demo" && maneuver
        ? {
            instruction: maneuver.instruction,
            nextInstruction: maneuver.next_instruction,
            distanceM: maneuver.distance_m,
            stepIndex: maneuver.step_index ?? undefined,
          }
        : options?.initialManeuver ?? null;
    store.dispatch({
      type: "RESTORE_NAVIGATION",
      mode: record.mode,
      arrived,
      preserveGps: preserveLiveGps,
      session: {
        sessionId: record.session_id,
        targetRevision: record.target_revision,
        destination,
        routeId: record.route_id,
        remainingDistanceM:
          record.mode === "demo"
            ? tick!.remainingDistanceM
            : (options?.initialRemainingDistanceM ?? null),
        etaSeconds:
          record.mode === "demo"
            ? tick!.etaSeconds
            : (options?.initialEtaSeconds ?? null),
        maneuver: restoredManeuver,
        arrivedNoticeVisible: arrived,
        rerouting: false,
        rerouteError: null,
      },
      demoPlayback: tick
        ? {
            status: tick.status,
            stepIndex: tick.currentStepIndex,
            distanceAlongM: tick.distanceAlongM,
            currentPositionWgs84: tick.positionWgs84,
            headingDeg: tick.headingDeg,
          }
        : { status: "idle", stepIndex: 0, distanceAlongM: 0, currentPositionWgs84: null, headingDeg: null },
      ocrControl: record.ocr_control,
    });
    originLngLat = toAmapLngLatTuple(record.route.path[0]);
    destLngLat = toAmapLngLatTuple(destination.position);
    destName = destination.name;
    applyModeUI(record.mode);
    renderRestoredRoute();
    if (record.mode === "live") {
      liveController.setActiveRoute(activeIndexedRoute, arrived);
      clampLayoutSplitRatio();
      liveStreamClient.start();
      cameraPort.startEventStream();
      void cameraPort
        .activate(record.session_id, record.target_revision, destination, record.ocr_control)
        .then(async (ok) => {
          if (!ok || disposed) return;
          const nowState = store.getState();
          if (
            nowState.appMode !== "live" ||
            nowState.activeSession?.sessionId !== record.session_id ||
            nowState.activeSession?.targetRevision !== record.target_revision
          ) {
            return;
          }
          await cameraPort.setOcrMode(nowState.ocr.control, {
            sessionId: record.session_id,
            gpsHealth: nowState.gpsHealth.level,
            remainingDistanceM: nowState.activeSession.remainingDistanceM,
          });
          await cameraPort.updateNavContext(
            record.session_id,
            nowState.activeSession.remainingDistanceM,
            nowState.gpsHealth.level,
          );
        });
    } else {
      cameraPort.stopEventStream();
      videoViewport.detach();
      if (tick && mapAdapter.isMounted()) renderDemoVehicle(tick);
    }
    updatePointsDisplay();
  }

  function recoverSession(): Promise<void> {
    if (recoveryFlight) return recoveryFlight;
    if (disposed) return Promise.reject(new Error("页面已关闭"));
    sessionReady = false;
    if (recoveryTimer) { clearTimeout(recoveryTimer); recoveryTimer = null; }
    renderFromState(store.getState());
    recoveryFlight = (async () => {
      try {
        const previous = sessionRepo.snapshot;
        const record = await sessionRepo.discover();
        if (disposed) return;
        const current = store.getState().activeSession;
        const changed = record && (!current || current.sessionId !== record.session_id || previous?.revision !== record.revision || sessionRecoveryEl.style.display !== "none");
        if (changed && record) {
          restoreSession(record);
        } else if (!record && current) {
          const prevMode = store.getState().appMode;
          clearMapSessionState();
          activeIndexedRoute = null;
          store.dispatch({ type: "CONFIRM_END_NAVIGATION" });
          cameraPort.stopEventStream();
          videoViewport.detach();
          if (prevMode === "live") {
            void cameraPort.release(current.sessionId);
          }
        }
        sessionReady = true;
        if (recoveryTimer) { clearTimeout(recoveryTimer); recoveryTimer = null; }
        if (!record && !store.getState().activeSession) {
          ensureIdleModeReady();
        }
        store.dispatch({ type: "BACKEND_CONNECTION_CHANGED", connected: true });
        pendingCreateKey = null;
        recoveryAttempt = 0;
        sessionRecoveryEl.style.display = "none";
        mapSkeletonEl.style.display = mapAdapter.isMounted() ? "none" : "flex";
        recoveryFlight = null;
        renderFromState(store.getState());
        flushPendingProgressIfNeeded();
      } catch (error) {
        recoveryFlight = null;
        sessionFault(error);
        throw error;
      }
    })();
    return recoveryFlight;
  }

  let progressFlight = false;
  let progressPending = false;
  function flushPendingProgressIfNeeded(): void {
    if (progressPending && !progressFlight && !sessionBusy && sessionReady && !disposed) {
      progressPending = false;
      void syncSessionProgress(true);
    }
  }
  async function syncSessionProgress(immediate = false): Promise<void> {
    if (disposed) return;
    const state = store.getState();
    const session = state.activeSession;
    if (!session || !sessionReady || sessionBusy) {
      if (immediate && session && sessionReady) {
        progressPending = true;
      }
      return;
    }
    if (progressFlight) { progressPending ||= immediate; return; }
    progressFlight = true;
    try {
      const m = session.maneuver;
      await sessionRepo.updateState({
        lifecycle_state: state.lifecycle === "arrived_nearby" ? "arrived_nearby" : state.appMode === "demo" && state.demoPlayback.status === "paused" ? "paused_demo" : "navigating",
        ...(state.appMode === "demo" ? { demo_distance_m: state.demoPlayback.distanceAlongM } : {}),
        ocr_control: state.ocr.control,
        progress: {
          remaining_distance_m: session.remainingDistanceM,
          eta_seconds: session.etaSeconds,
          maneuver: m ? { instruction: m.instruction, next_instruction: m.nextInstruction, distance_m: m.distanceM, step_index: m.stepIndex } : null,
        },
      });
    } catch (error) {
      if (!(error instanceof StaleMutationError)) {
        sessionFault(error);
      }
    } finally {
      progressFlight = false;
      flushPendingProgressIfNeeded();
    }
  }
  const progressTimer = setInterval(() => { void syncSessionProgress(); }, 5000);
  btnSessionRetry.addEventListener("click", () => { void recoverSession().catch(() => {}); });
  btnMapRetry.addEventListener("click", () => { mapInitAttempt = 0; void initApp(); });
  btnRerouteRetry.addEventListener("click", () => {
    if (!sessionReady || sessionBusy) return;
    const triggered = liveController.retryRecalculate();
    if (!triggered) {
      const remainingMs = liveController.getRerouteCooldownRemainingMs();
      if (remainingMs > 0) {
        rerouteStatusTextEl.textContent = `重算冷却中，请等待 ${Math.ceil(remainingMs / 1000)} 秒后再试`;
      }
    }
  });

  function updatePointsDisplay(): void {
    const mode = store.getState().appMode;
    const originStr = originLngLat
      ? `[${originLngLat[0].toFixed(5)}, ${originLngLat[1].toFixed(5)}]${mode === "live" ? " (实车)" : ""}`
      : mode === "live"
        ? "等待手机/GNSS 定位..."
        : "未选择";
    const destStr = destLngLat
      ? `${destName} [${destLngLat[0].toFixed(5)}, ${destLngLat[1].toFixed(5)}]`
      : "未选择";
    pointsStatusEl.innerHTML = `起点: ${escapeHtml(originStr)}<br/>终点: ${escapeHtml(destStr)}`;
  }

  function setOrigin(lngLat: [number, number], title = "起点"): void {
    originLngLat = lngLat;
    store.dispatch({
      type: "SELECT_PREVIEW_ORIGIN",
      originWgs84: fromAmapLngLatTuple(lngLat),
    });
    if (mapAdapter.isMounted()) {
      mapAdapter.setOriginMarker(lngLat, title);
    }
    updatePointsDisplay();
  }

  function setDestination(lngLat: [number, number], title = "终点"): void {
    destLngLat = lngLat;
    destName = title;
    if (mapAdapter.isMounted()) {
      mapAdapter.setDestinationMarker(lngLat, title);
    }
    updatePointsDisplay();
  }

  function renderSelectedPreviewCandidate(index: number): void {
    const chosen = previewCandidates[index];
    if (!chosen) return;
    const distKm = (chosen.meta.distanceM / 1000).toFixed(1);
    const timeMin = Math.max(1, Math.round(chosen.meta.durationS / 60));

    routeResultBox.style.display = "block";
    routeDistTimeEl.textContent = `${distKm} 公里 · 约 ${timeMin} 分钟`;
    routeExtraInfoEl.textContent = `红绿灯: ${chosen.meta.trafficLights ?? 0} 个 · 收费: ¥${chosen.meta.tolls ?? 0}`;

    routeStepsEl.innerHTML = "";
    chosen.indexed.steps.forEach((step) => {
      const li = document.createElement("li");
      li.textContent = step.instruction;
      routeStepsEl.appendChild(li);
    });

    mapAdapter.renderRoutePolyline(chosen.pathTuples);
    mapAdapter.setFitView();

    // 备选路线列表（UI-22）
    if (previewCandidates.length > 1) {
      routeAlternativesWrap.style.display = "block";
      btnToggleAlternatives.textContent = alternativesExpanded
        ? "收起备选路线"
        : `查看其他 ${previewCandidates.length - 1} 条备选路线`;
      btnToggleAlternatives.setAttribute("aria-expanded", String(alternativesExpanded));
      routeAlternativesList.style.display = alternativesExpanded ? "flex" : "none";
      routeAlternativesList.innerHTML = "";

      previewCandidates.forEach((cand, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `route-alt-item${idx === index ? " selected" : ""}`;
        const label = idx === 0 ? "推荐方案" : `备选方案 ${idx + 1}`;
        btn.textContent = `${label} · ${(cand.meta.distanceM / 1000).toFixed(1)} 公里 · 约 ${Math.max(1, Math.round(cand.meta.durationS / 60))} 分钟`;
        btn.addEventListener("click", () => {
          store.dispatch({ type: "SELECT_ROUTE_ALTERNATIVE", index: idx });
          renderSelectedPreviewCandidate(idx);
        });
        routeAlternativesList.appendChild(btn);
      });
    } else {
      routeAlternativesWrap.style.display = "none";
    }
  }

  function clearMapSessionState(): void {
    pageEpoch += 1;
    speechRecognitionInstance?.abort();
    isRecording = false;
    btnVoiceSearch.classList.remove("recording");
    btnVoiceSearch.textContent = "🎤 点击开始语音输入目的地";
    searchSeq += 1;
    stagedSearchSeq += 1;
    poiResultsContainer.innerHTML = "";
    poiResultsContainer.style.display = "none";
    stopDemoTicker();
    demoEngine?.end();
    demoEngine = null;
    mapAdapter.clearSessionOverlays();
    mapAdapter.clearPoiMarkers();
    originLngLat = null;
    destLngLat = null;
    destName = "已选终点";
    previewCandidates = [];
    stagedCandidates = [];
    alternativesExpanded = false;
    hasCenteredLiveVehicle = false;
    hasStickyStatusAlert = false;
    searchGuard.invalidateSession();
    routeResultBox.style.display = "none";
    routeAlternativesWrap.style.display = "none";
    stagedRoutePreviewEl.style.display = "none";
    stagedPoiResultsEl.style.display = "none";
    liveController.clearRoute();
    cameraController.reset();
    lastVehicleGcj = null;
    lastVehicleHeadingDeg = null;
    lastVehicleSpeedMps = null;
    lastDistanceToNextManeuverM = null;
    lastPushedNavContextKey = "";
    lastPushedNavContextAt = 0;
    updatePointsDisplay();
  }

  function planDrivingCandidates(
    origin: [number, number],
    dest: [number, number],
    isAutoRecalc = false,
  ): Promise<PlannedRouteCandidate[] | null> {
    if (!mapAdapter.hasDriving()) {
      return Promise.resolve(null);
    }

    const searchToken = searchGuard.beginSearch();
    const requestEpoch = pageEpoch;
    const session = store.getState().activeSession;
    const destPoi: PoiDestination = {
      poiId: `dest-${searchToken}`,
      name: destName,
      position: fromAmapLngLatTuple(dest),
    };

    if (!isAutoRecalc) {
      hasStickyStatusAlert = false;
      statusEl.textContent = "正在规划驾车路线预览...";
      store.dispatch({
        type: "ROUTE_PREVIEW_STARTED",
        originWgs84: fromAmapLngLatTuple(origin),
        destination: destPoi,
        requestToken: searchToken,
      });
    }

    return new Promise((resolve) => {
      mapAdapter.searchDriving(origin, dest, (status: string, result: any) => {
        const active = store.getState().activeSession;
        if (requestEpoch !== pageEpoch || (isAutoRecalc && (!active || active.sessionId !== session?.sessionId || active.targetRevision !== session?.targetRevision))) {
          resolve(null);
          return;
        }
        if (!searchGuard.isCurrent(searchToken)) {
          resolve(null);
          return;
        }

        const candidates: PlannedRouteCandidate[] = status === "complete" && Array.isArray(result?.routes)
          ? result.routes
              .map((r: any, idx: number) => {
                const indexed = buildIndexedAmapRoute(r);
                return {
                  meta: {
                    routeId: `route-${searchToken}-${idx}`,
                    distanceM: indexed.totalDistanceM || r.distance || 0,
                    durationS: indexed.totalDurationS || r.time || 0,
                    trafficLights: r.traffic_lights ?? 0,
                    tolls: r.tolls ?? 0,
                  },
                  indexed,
                  pathTuples: extractRouteTuples(indexed),
                };
              })
              .filter((c: PlannedRouteCandidate) => c.indexed.path.length >= 2)
          : [];
        if (candidates.length > 0) {
          hasStickyStatusAlert = false;

          if (!isAutoRecalc) {
            previewCandidates = candidates;
            alternativesExpanded = false;
            store.dispatch({
              type: "ROUTE_PREVIEW_RESOLVED",
              requestToken: searchToken,
              alternatives: candidates.map((c) => c.meta),
            });
            statusEl.textContent = `✅ 路线预览就绪（共 ${candidates.length} 条方案），点击“开始导航”出发`;
            renderSelectedPreviewCandidate(0);

            // UI-24 / UI-43: 仅实车路线预览触发相机预热，Demo 绝不调用
            if (store.getState().appMode === "live") {
              void cameraPort.prewarm();
            }
          } else {
            statusEl.textContent = "✅ 已偏航重新规划路线";
          }

          resolve(candidates);
        } else {
          if (!isAutoRecalc) {
            hasStickyStatusAlert = true;
            previewCandidates = [];
            routeResultBox.style.display = "none";
            store.dispatch({
              type: "ROUTE_PREVIEW_FAILED",
              requestToken: searchToken,
              error: result?.info || "当前位置无可达驾车路线",
            });
          }
          setErrorTextChild(statusEl, `算路失败: ${result?.info || "当前位置无可达驾车路线"}`);
          resolve(null);
        }
      });
    });
  }

  function renderLiveSnapshot(snap: LiveNavSnapshot): void {
    if (snap.mode !== "live" || !sessionReady) return;

    store.dispatch({
      type: "LIVE_GPS_UPDATED",
      level: snap.gpsHealth,
      accuracyM: snap.accuracyM,
      ageMs: snap.delayMs,
      positionWgs84: snap.rawWgs84 ? { crs: "WGS-84", lat: snap.rawWgs84.lat, lon: snap.rawWgs84.lon } : null,
      headingDeg: snap.displayHeadingDeg,
    });

    if (snap.recalculating) {
      liveSignalBadge.className = "live-badge recalculating";
    } else if (snap.gpsHealth === "normal") {
      liveSignalBadge.className = "live-badge online";
    } else {
      liveSignalBadge.className = "live-badge offline";
    }
    liveSignalBadge.textContent = snap.statusText;
    if (!isRecording && (!hasStickyStatusAlert || snap.recalculating)) {
      statusEl.textContent = snap.statusText;
    }

    liveMetricSpeed.textContent = snap.speedKmh !== null ? `${snap.speedKmh.toFixed(1)} km/h` : "-- km/h";
    liveMetricHeading.textContent =
      snap.displayHeadingDeg !== null ? `${Math.round(snap.displayHeadingDeg)}°` : "--°";
    liveMetricAccuracy.textContent =
      snap.accuracyM !== null ? `±${snap.accuracyM.toFixed(1)} m` : "±-- m";
    liveMetricDelay.textContent = snap.delayMs !== null ? `${snap.delayMs} ms` : "-- ms";

    const currentState = store.getState();
    const liveActive = isNavigationActive(currentState) && currentState.appMode === "live";

    if (snap.gpsHealth !== "unavailable" && snap.displayPositionGcj && snap.rawWgs84) {
      const gcjTuple: [number, number] = [snap.displayPositionGcj.lon, snap.displayPositionGcj.lat];
      liveCoordsEl.innerHTML =
        `GCJ-02: ${gcjTuple[0].toFixed(5)}, ${gcjTuple[1].toFixed(5)}<br/>` +
        `WGS-84: ${snap.rawWgs84.lon.toFixed(5)}, ${snap.rawWgs84.lat.toFixed(5)}`;

      mapAdapter.upsertCarMarker(gcjTuple, snap.displayHeadingDeg);
      lastVehicleGcj = { ...snap.displayPositionGcj };
      lastVehicleHeadingDeg = snap.displayHeadingDeg;
      lastVehicleSpeedMps = snap.speedKmh !== null ? snap.speedKmh / 3.6 : null;
      lastDistanceToNextManeuverM = snap.match?.distanceToNextManeuverM ?? null;

      if (!liveActive) {
        const firstOrigin = originLngLat === null;
        setOrigin(gcjTuple, "实车当前位置");
        if (firstOrigin && destLngLat) void planDrivingCandidates(gcjTuple, destLngLat);
      }

      if (mapAdapter.isMounted()) {
        if (!hasCenteredLiveVehicle) {
          mapAdapter.setZoomAndCenter(16, gcjTuple);
          hasCenteredLiveVehicle = true;
        } else if (liveActive) {
          applyFollowCameraIfNeeded();
        }
      }
    }

    if (snap.gpsHealth !== "unavailable" && snap.match && liveActive) {
      if (snap.arrived && snap.gpsHealth === "normal") {
        const wasArrived = currentState.lifecycle === "arrived_nearby";
        store.dispatch({ type: "NAVIGATION_ARRIVED" });
        if (!wasArrived) {
          void syncSessionProgress(true);
        }
      } else {
        store.dispatch({
          type: "NAVIGATION_PROGRESS_UPDATED",
          remainingDistanceM: snap.match.remainingDistanceM,
          etaSeconds: snap.match.remainingDurationS,
          maneuver: {
            instruction: snap.match.currentInstruction,
            nextInstruction: snap.match.nextInstruction,
            distanceM: snap.match.remainingDistanceM,
            stepIndex: snap.match.currentStepIndex,
          },
        });
      }


      const sessionNow = store.getState().activeSession;
      if (sessionNow) {
        const dist = snap.arrived ? 0 : snap.match.remainingDistanceM;
        const bucketStep = dist > 500 ? 50 : 10;
        const remBucket = snap.arrived ? 0 : Math.round(dist / bucketStep) * bucketStep;
        const ctxKey = `${sessionNow.sessionId}:${sessionNow.targetRevision}:${snap.gpsHealth}:${remBucket}`;
        const prevParts = lastPushedNavContextKey.split(":");
        const urgentChange =
          prevParts[0] !== sessionNow.sessionId ||
          prevParts[1] !== String(sessionNow.targetRevision) ||
          prevParts[2] !== snap.gpsHealth ||
          snap.arrived;
        const nowMs = Date.now();
        if (ctxKey !== lastPushedNavContextKey && (urgentChange || nowMs - lastPushedNavContextAt >= 1000)) {
          lastPushedNavContextKey = ctxKey;
          lastPushedNavContextAt = nowMs;
          void cameraPort.updateNavContext(sessionNow.sessionId, dist, snap.gpsHealth).then((ok) => {
            if (!ok && lastPushedNavContextKey === ctxKey) {
              lastPushedNavContextKey = "";
            }
          });
        }
      }
    } else if (snap.gpsHealth === "unavailable" && liveActive && currentState.activeSession) {
      const ctxKey = `${currentState.activeSession.sessionId}:${currentState.activeSession.targetRevision}:unavailable:null`;
      if (ctxKey !== lastPushedNavContextKey) {
        lastPushedNavContextKey = ctxKey;
        lastPushedNavContextAt = Date.now();
        void cameraPort
          .updateNavContext(currentState.activeSession.sessionId, null, "unavailable")
          .then((ok) => {
            if (!ok && lastPushedNavContextKey === ctxKey) {
              lastPushedNavContextKey = "";
            }
          });
      }
    }

    updatePointsDisplay();
  }

  function applyModeUI(mode: AmapAppMode): void {
    const vis = computeModePanelVisibility(mode);
    demoLocateBox.style.display = vis.showDemoLocateBox ? "block" : "none";
    liveTelemetryBox.style.display = vis.showLiveTelemetryBox ? "block" : "none";
    routeModeTipEl.textContent =
      mode === "live"
        ? "提示：起点由实车 GPS 锁定；选择目的地后自动预览路线，满足定位条件后点击“开始导航”。"
        : "提示：点击地图或填充测试点后自动预览路线，点击“开始导航”进入 Demo 播放。";
  }

  function switchAppMode(mode: AmapAppMode): void {
    const prevState = store.getState();
    if (mode === prevState.appMode || !sessionReady || sessionBusy || !canSwitchAppMode(prevState)) return;
    if (prevState.appMode === "live" && mode !== "live" && prevState.camera.state !== "off") {
      void cameraPort.release();
    }
    clearMapSessionState();
    store.dispatch({ type: "SET_APP_MODE", mode });
    applyModeUI(mode);
    liveController.setMode(mode);

    const url = new URL(window.location.href);
    if (mode === "live") {
      url.searchParams.set("mode", "live");
      window.history.replaceState({}, "", url.toString());
      liveStreamClient.start();
    } else {
      url.searchParams.delete("mode");
      window.history.replaceState({}, "", url.toString());
      liveStreamClient.stop();
      statusEl.textContent = "✅ 手动演示模式就绪，请选点或搜索目的地预览路线";
    }
    updatePointsDisplay();
  }

  function searchNearbyPoi(rawInput: string): void {
    const cleanInput = rawInput.trim();
    if (!sessionReady || sessionBusy || !cleanInput) return;

    if (!mapAdapter.hasPlaceSearch()) {
      setErrorTextChild(statusEl, "搜索插件尚未就绪，请稍候");
      return;
    }

    const intentResult = analyzeUserIntent(cleanInput);
    if (isNavigationActive(store.getState())) return;
    const reqToken = ++searchSeq;
    const requestEpoch = pageEpoch;
    const isCurrent = () => requestEpoch === pageEpoch && reqToken === searchSeq && !isNavigationActive(store.getState());
    store.dispatch({ type: "SEARCH_STARTED", query: cleanInput, requestToken: reqToken });

    aiAgentBubble.style.display = "flex";
    if (intentResult.isFuzzyMatched) {
      aiAgentTag.textContent = `🤖 意图理解：【${intentResult.categoryName}】`;
      aiAgentText.textContent = `${intentResult.replyMessage}（检索词：${intentResult.searchKeywords.join(" / ")}）`;
    } else {
      aiAgentTag.textContent = "📍 地点检索";
      aiAgentText.textContent = intentResult.replyMessage;
    }

    let centerCoords: [number, number];
    const liveSnap = liveController.getSnapshot();
    if (store.getState().appMode === "live" && liveSnap.displayPositionGcj) {
      centerCoords = [liveSnap.displayPositionGcj.lon, liveSnap.displayPositionGcj.lat];
    } else if (originLngLat) {
      centerCoords = originLngLat;
    } else {
      centerCoords = mapAdapter.getCenterTuple() ?? [113.5786, 22.3734];
    }

    mapAdapter.clearPoiMarkers();
    poiResultsContainer.style.display = "flex";
    const searchWord = intentResult.searchKeywords[0] || cleanInput;
    setStatusTextChild(poiResultsContainer, `🔍 正在搜寻周边 5km 内的“${searchWord}”...`);

    mapAdapter.searchNearBy(searchWord, centerCoords, 5000, (status: string, result: any) => {
      if (!isCurrent()) return;
      const pois =
        status === "complete" && Array.isArray(result?.poiList?.pois)
          ? result.poiList.pois.filter(hasValidPoiLocation)
          : [];
      if (pois.length > 0) {
        store.dispatch({
          type: "SEARCH_RESOLVED",
          requestToken: reqToken,
          results: pois.map((poi: any, index: number) => ({
            poiId: poi.id || `poi-${reqToken}-${index}`,
            name: poi.name,
            address: poi.address || poi.type || "",
            position: fromAmapLngLatTuple([poi.location.getLng(), poi.location.getLat()]),
          })),
        });
        poiResultsContainer.innerHTML = "";

        pois.forEach((poi: any, index: number) => {
          const poiLng = poi.location.getLng();
          const poiLat = poi.location.getLat();
          const card = createPoiCardButton(index, poi);

          card.addEventListener("click", () => {
            if (!isCurrent()) return;
            mapAdapter.panTo([poiLng, poiLat]);
            if (store.getState().appMode === "live") {
              const snap = liveController.getSnapshot();
              if (snap.displayPositionGcj) {
                setOrigin([snap.displayPositionGcj.lon, snap.displayPositionGcj.lat], "实车当前位置");
              }
            }
            setDestination([poiLng, poiLat], poi.name);
            if (originLngLat) {
              void planDrivingCandidates(originLngLat, [poiLng, poiLat]);
            } else {
              statusEl.textContent =
                store.getState().appMode === "live"
                  ? `已将“${poi.name}”设为终点，等待实车定位在线后即可预览路线`
                  : `已将“${poi.name}”设为终点，请在地图点击或获取位置作为起点`;
            }
          });

          mapAdapter.addPoiMarker([poiLng, poiLat], poi.name, `${index + 1}. ${poi.name}`, () => {
            card.click();
          });

          poiResultsContainer.appendChild(card);
        });

        mapAdapter.setFitViewWithPois();
      } else {
        store.dispatch({
          type: "SEARCH_FAILED",
          requestToken: reqToken,
          error: `未在周边 5km 找到“${searchWord}”`,
        });
        setStatusTextChild(poiResultsContainer, `未在周边 5km 找到与“${searchWord}”匹配的地点。`);
      }
    });
  }

  // ==================== 分段更换目的地（UI-20） ====================

  function searchStagedDestination(rawInput: string): void {
    const cleanInput = rawInput.trim();
    if (!cleanInput || !mapAdapter.hasPlaceSearch() || !store.getState().stagedChange.active) return;
    const queryToken = ++stagedSearchSeq;
    const session = store.getState().activeSession;
    const isCurrent = () => {
      const state = store.getState();
      return state.stagedChange.active && queryToken === stagedSearchSeq && state.activeSession?.sessionId === session?.sessionId && state.activeSession?.targetRevision === session?.targetRevision;
    };

    const currentOrigin =
      originLngLat ?? mapAdapter.getCenterTuple() ?? ([113.5786, 22.3734] as [number, number]);
    stagedPoiResultsEl.style.display = "flex";
    setStatusTextChild(stagedPoiResultsEl, `🔍 正在检索新目的地“${cleanInput}”...`);
    stagedRoutePreviewEl.style.display = "none";

    mapAdapter.searchNearBy(cleanInput, currentOrigin, 5000, (status: string, result: any) => {
      if (!isCurrent()) return;
      const pois =
        status === "complete" && Array.isArray(result?.poiList?.pois)
          ? result.poiList.pois.filter(hasValidPoiLocation).slice(0, 5)
          : [];
      if (pois.length > 0) {
        stagedPoiResultsEl.innerHTML = "";
        pois.forEach((poi: any, index: number) => {
          const poiLng = poi.location.getLng();
          const poiLat = poi.location.getLat();
          const card = createPoiCardButton(index, poi);
          card.addEventListener("click", () => {
            if (!isCurrent()) return;
            const token = ++stagedSeq;
            stagedCandidates = [];
            const candidateDest: PoiDestination = {
              poiId: poi.id || `staged-${token}`,
              name: poi.name,
              position: fromAmapLngLatTuple([poiLng, poiLat]),
            };
            store.dispatch({
              type: "STAGED_ROUTE_STARTED",
              destination: candidateDest,
              requestToken: token,
            });
            stagedRoutePreviewEl.style.display = "block";
            stagedDestTitleEl.textContent = `规划中：${poi.name}`;
            stagedRouteMetricsEl.textContent = "正在计算新路线...";

            const liveSnap = liveController.getSnapshot();
            const startTuple: [number, number] =
              store.getState().appMode === "live" && liveSnap.displayPositionGcj
                ? [liveSnap.displayPositionGcj.lon, liveSnap.displayPositionGcj.lat]
                : store.getState().demoPlayback.currentPositionWgs84
                  ? toAmapLngLatTuple(store.getState().demoPlayback.currentPositionWgs84!)
                  : originLngLat ?? currentOrigin;

            mapAdapter.searchDriving(startTuple, [poiLng, poiLat], (rStatus: string, rResult: any) => {
              if (!isCurrent() || store.getState().stagedChange.requestToken !== token) return;
              const candidates: PlannedRouteCandidate[] = rStatus === "complete" && Array.isArray(rResult?.routes)
                ? rResult.routes
                    .map((r: any, idx: number) => {
                      const indexed = buildIndexedAmapRoute(r);
                      return {
                        meta: {
                          routeId: `staged-route-${token}-${idx}`,
                          distanceM: indexed.totalDistanceM || r.distance || 0,
                          durationS: indexed.totalDurationS || r.time || 0,
                        },
                        indexed,
                        pathTuples: extractRouteTuples(indexed),
                      };
                    })
                    .filter((c: PlannedRouteCandidate) => c.indexed.path.length >= 2)
                : [];
              if (candidates.length > 0) {
                stagedCandidates = candidates;
                store.dispatch({
                  type: "STAGED_ROUTE_RESOLVED",
                  requestToken: token,
                  routes: stagedCandidates.map((c) => c.meta),
                });
                const best = stagedCandidates[0];
                stagedDestTitleEl.textContent = `候选目标：${poi.name}`;
                stagedRouteMetricsEl.textContent = `${(best.meta.distanceM / 1000).toFixed(1)} 公里 · 约 ${Math.max(1, Math.round(best.meta.durationS / 60))} 分钟`;
              } else {
                stagedCandidates = [];
                stagedRoutePreviewEl.style.display = "none";
                store.dispatch({
                  type: "STAGED_ROUTE_FAILED",
                  requestToken: token,
                  error: rResult?.info || "新目的地无可达路线",
                });
              }
            });
          });
          stagedPoiResultsEl.appendChild(card);
        });
      } else {
        setStatusTextChild(stagedPoiResultsEl, "未找到匹配的新目的地。");
      }
    });
  }

  // ==================== 事件绑定 ====================

  // Key 模态框
  btnConfigKey.addEventListener("click", () => {
    const { key, securityKey } = getAmapCredentials();
    inputAmapKey.value = key;
    inputAmapSecurity.value = securityKey;
    keyModal.style.display = "flex";
    renderFromState(store.getState());
  });
  btnCloseModal.addEventListener("click", () => {
    keyModal.style.display = "none";
    renderFromState(store.getState());
  });
  btnSaveKey.addEventListener("click", () => {
    saveAmapCredentials(inputAmapKey.value, inputAmapSecurity.value);
    keyModal.style.display = "none";
    window.location.reload();
  });

  // 抽屉收起与展开（UI-10, UI-12）
  btnDrawerCollapse.addEventListener("click", () => {
    store.dispatch({ type: "SET_DRAWER_STATE", drawer: "collapsed" });
  });
  btnDrawerReopen.addEventListener("click", () => {
    store.dispatch({ type: "SET_DRAWER_STATE", drawer: "expanded" });
  });

  // UI-57: 点击地图空白处收起抽屉，拖拽/双指缩放及确认弹窗期间不触发
  let mapPointerDown: PointerPoint | null = null;
  let activePointers = 0;
  let hadMultiTouch = false;

  mapContainerEl.addEventListener("pointerdown", (e: PointerEvent) => {
    activePointers += 1;
    if (activePointers > 1) {
      hadMultiTouch = true;
      mapPointerDown = null;
      return;
    }
    hadMultiTouch = false;
    mapPointerDown = { x: e.clientX, y: e.clientY };
  });

  mapContainerEl.addEventListener("pointerup", (e: PointerEvent) => {
    activePointers = Math.max(0, activePointers - 1);
    if (mapPointerDown) {
      const state = store.getState();
      if (
        shouldDismissDrawerOnMapPointer(
          mapPointerDown,
          { x: e.clientX, y: e.clientY },
          6,
          hadMultiTouch,
          state.layout.drawer === "expanded",
          state.layout.endConfirmOpen,
        )
      ) {
        store.dispatch({ type: "SET_DRAWER_STATE", drawer: "collapsed" });
      }
    }
    if (activePointers === 0) {
      mapPointerDown = null;
      hadMultiTouch = false;
    }
  });

  mapContainerEl.addEventListener("pointercancel", () => {
    activePointers = 0;
    mapPointerDown = null;
    hadMultiTouch = false;
  });

  // 双模式切换
  btnModeLive.addEventListener("click", () => {
    if (store.getState().appMode !== "live") {
      switchAppMode("live");
    }
  });
  btnModeDemo.addEventListener("click", () => {
    if (store.getState().appMode !== "demo") {
      switchAppMode("demo");
    }
  });

  for (const tab of [btnModeLive, btnModeDemo]) {
    tab.addEventListener("keydown", (event: KeyboardEvent) => {
      if (!sessionReady || sessionBusy || !canSwitchAppMode(store.getState())) return;
      let next: typeof tab;
      if (event.key === "Home") next = btnModeLive;
      else if (event.key === "End") next = btnModeDemo;
      else if (event.key === "ArrowLeft" || event.key === "ArrowRight") next = tab === btnModeLive ? btnModeDemo : btnModeLive;
      else return;
      event.preventDefault();
      switchAppMode(next === btnModeLive ? "live" : "demo");
      next.focus();
    });
  }

  // 输入模式切换（文字 / 语音，UI-06）
  btnInputModeText.addEventListener("click", () => {
    store.dispatch({ type: "SET_SEARCH_INPUT_MODE", inputMode: "text" });
  });
  btnInputModeVoice.addEventListener("click", () => {
    store.dispatch({ type: "SET_SEARCH_INPUT_MODE", inputMode: "voice" });
  });

  // 备选路线展开/收起（UI-22）
  btnToggleAlternatives.addEventListener("click", () => {
    alternativesExpanded = !alternativesExpanded;
    renderSelectedPreviewCandidate(store.getState().routePreview.selectedIndex);
  });

  // 开始导航（UI-05, UI-08, UI-14, UI-43, UI-49）
  btnStartNavigation.addEventListener("click", async () => {
    const state = store.getState();
    const gate = canStartNavigation(state);
    if (!sessionReady || sessionBusy || !gate.allowed) return;

    const chosen = previewCandidates[state.routePreview.selectedIndex];
    if (!chosen || !state.routePreview.destination) return;

    sessionBusy = true;
    renderFromState(store.getState());
    let created: SessionSnapshot;
    try {
      pendingCreateKey ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), v => v.toString(16).padStart(2, "0")).join("");
      created = await sessionRepo.createSession({client_request_id: pendingCreateKey, mode: state.appMode,
        destination: toSessionDestination(state.routePreview.destination), route_id: chosen.meta.routeId, route: persistRoute(chosen.indexed)});
    } catch (error) { sessionBusy = false; flushPendingProgressIfNeeded(); sessionFault(error); return; }
    sessionBusy = false;
    pendingCreateKey = null;
    if (disposed || !sessionReady || created.lifecycle_state === "ended" || created.lifecycle_state === "expired") {
      flushPendingProgressIfNeeded();
      if (!disposed) void recoverSession().catch(() => {});
      return;
    }
    speechRecognitionInstance?.abort();
    isRecording = false;
    btnVoiceSearch.classList.remove("recording");
    btnVoiceSearch.textContent = "🎤 点击开始语音输入目的地";
    mapAdapter.clearPoiMarkers();
    store.dispatch({ type: "BACKEND_CONNECTION_CHANGED", connected: true });
    const firstStep = chosen.indexed.steps[0];
    restoreSession(created, {
      preserveLiveGps: created.mode === "live",
      initialRemainingDistanceM: chosen.meta.distanceM,
      initialEtaSeconds: chosen.meta.durationS,
      initialManeuver: firstStep
        ? {
            instruction: firstStep.instruction,
            nextInstruction: chosen.indexed.steps[1]?.instruction ?? null,
            distanceM: chosen.meta.distanceM,
            stepIndex: firstStep.index,
          }
        : null,
    });
    if (created.mode === "demo" && demoEngine && created.lifecycle_state === "navigating" && created.demo_distance_m === 0) {
      const firstTick = demoEngine.start();
      store.dispatch({ type: "DEMO_RESUME" });
      renderDemoVehicle(firstTick);
      startDemoTicker();
    }
    flushPendingProgressIfNeeded();

  });

  // 导航语音开关（UI-41, UI-42）
  toggleVoiceGuidance.addEventListener("change", () => {
    const enabled = toggleVoiceGuidance.checked;
    saveVoicePreference(window.localStorage, enabled);
    store.dispatch({ type: "SET_VOICE_GUIDANCE", enabled });
  });

  // 分段更换目的地（UI-20）
  btnChangeDestination.addEventListener("click", () => {
    if (!sessionReady || sessionBusy) return;
    stagedSearchSeq += 1;
    stagedCandidates = [];
    inputStagedKeyword.value = "";
    stagedPoiResultsEl.style.display = "none";
    stagedRoutePreviewEl.style.display = "none";
    store.dispatch({ type: "BEGIN_STAGED_CHANGE" });
  });
  btnStagedSearch.addEventListener("click", () => {
    searchStagedDestination(inputStagedKeyword.value);
  });
  inputStagedKeyword.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      searchStagedDestination(inputStagedKeyword.value);
    }
  });
  btnCancelStaged.addEventListener("click", () => {
    if (sessionBusy) return;
    stagedSearchSeq += 1;
    stagedCandidates = [];
    store.dispatch({ type: "CANCEL_STAGED_CHANGE" });
  });
  btnCommitStaged.addEventListener("click", async () => {
    if (!sessionReady || sessionBusy) return;
    const prevState = store.getState();
    const chosen = stagedCandidates[prevState.stagedChange.selectedIndex];
    if (!chosen || prevState.stagedChange.status !== "ready" || chosen.meta.routeId !== prevState.stagedChange.draftRoutes[prevState.stagedChange.selectedIndex]?.routeId || !prevState.stagedChange.draftDestination || !prevState.activeSession) return;
    sessionBusy = true;
    renderFromState(store.getState());
    let updated: SessionSnapshot;
    try {
      updated = await sessionRepo.updateRoute({
        destination: toSessionDestination(prevState.stagedChange.draftDestination),
        route_id: chosen.meta.routeId,
        route: persistRoute(chosen.indexed),
      });
    } catch (error) {
      sessionBusy = false;
      flushPendingProgressIfNeeded();
      sessionFault(error);
      return;
    }
    sessionBusy = false;
    if (disposed || !sessionReady) {
      flushPendingProgressIfNeeded();
      if (!disposed) renderFromState(store.getState());
      return;
    }
    activeIndexedRoute = chosen.indexed;
    searchGuard.invalidateSession();

    const newDest = prevState.stagedChange.draftDestination;
    store.dispatch({ type: "COMMIT_STAGED_CHANGE", targetRevision: updated.target_revision });
    const nextSession = store.getState().activeSession;

    setDestination(toAmapLngLatTuple(newDest.position), newDest.name);
    mapAdapter.renderRoutePolyline(chosen.pathTuples);

    if (nextSession) {
      if (store.getState().appMode === "live") {
        liveController.setActiveRoute(chosen.indexed);
        lastDistanceToNextManeuverM = null;
        clearFirstLockNotice();
        lastNotifiedLockKey = null;
        lastPushedNavContextKey = "";
        lastPushedNavContextAt = 0;
        void cameraPort.updateTarget(
          nextSession.sessionId,
          updated.target_revision,
          nextSession.destination,
        );
      } else {
        demoEngine = new DemoPlaybackEngine(chosen.indexed);
        const tick = demoEngine.start();
        cameraController.reset();
        renderDemoVehicle(tick);
        startDemoTicker();
      }
    }
    stagedCandidates = [];
    flushPendingProgressIfNeeded();
  });

  // Demo 底部播放控制（UI-45, UI-46）
  btnDemoPauseResume.addEventListener("click", () => {
    if (!sessionReady || sessionBusy) return;
    const status = store.getState().demoPlayback.status;
    if (status === "playing") {
      demoEngine?.pause();
      stopDemoTicker();
      store.dispatch({ type: "DEMO_PAUSE" });
    } else if (status === "paused") {
      demoEngine?.resume();
      store.dispatch({ type: "DEMO_RESUME" });
      startDemoTicker();
    }
    void syncSessionProgress(true);
  });
  btnDemoRestart.addEventListener("click", () => {
    if (!sessionReady || sessionBusy) return;
    if (!demoEngine) return;
    const tick = demoEngine.restart();
    cameraController.reset();
    renderDemoVehicle(tick);
    store.dispatch({
      type: "DEMO_RESTART",
      originWgs84: tick.positionWgs84,
      remainingDistanceM: tick.remainingDistanceM,
      etaSeconds: tick.etaSeconds,
      maneuver: {
        instruction: tick.currentInstruction,
        nextInstruction: tick.nextInstruction,
        distanceM: tick.remainingDistanceM,
        stepIndex: tick.currentStepIndex,
      },
    });
    void syncSessionProgress(true);
    startDemoTicker();
  });

  // 结束导航二次确认（UI-31）
  btnEndNavigation.addEventListener("click", () => {
    store.dispatch({ type: "OPEN_END_CONFIRM" });
  });
  btnCancelEnd.addEventListener("click", () => {
    if (sessionBusy) return;
    store.dispatch({ type: "CANCEL_END_CONFIRM" });
  });
  window.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape" && store.getState().layout.endConfirmOpen) {
      if (sessionBusy) return;
      store.dispatch({ type: "CANCEL_END_CONFIRM" });
      return;
    }
    if (e.key === "Escape" && keyModal.style.display === "flex") {
      keyModal.style.display = "none";
      renderFromState(store.getState());
      return;
    }
    if (e.key === "Escape" && mapMoreMenuOpen) {
      mapMoreMenuOpen = false;
      renderFromState(store.getState());
      btnMapMore.focus();
    }
  });
  btnConfirmEnd.addEventListener("click", async () => {
    if (!sessionReady || sessionBusy) return;
    sessionBusy = true;
    renderFromState(store.getState());
    try { await sessionRepo.endSession(); }
    catch (error) { sessionBusy = false; flushPendingProgressIfNeeded(); sessionFault(error); return; }
    sessionBusy = false;
    if (disposed) return;
    const active = store.getState().activeSession;
    const mode = store.getState().appMode;
    clearFirstLockNotice();
    lastNotifiedLockKey = null;
    lastPushedNavContextKey = "";
    lastPushedNavContextAt = 0;
    videoViewport.detach();
    clearMapSessionState();
    activeIndexedRoute = null;
    store.dispatch({ type: "CONFIRM_END_NAVIGATION" });
    if (mode === "live") {
      void cameraPort.release(active?.sessionId);
    }
    flushPendingProgressIfNeeded();
  });

  // OCR 模式切换（UI-25, UI-26）与视频流容错（UI-15）
  function bindOcrButton(btn: HTMLButtonElement, mode: OcrControlMode): void {
    btn.addEventListener("click", () => {
      const state = store.getState();
      if (!sessionReady || sessionBusy || state.appMode !== "live" || !isNavigationActive(state)) return;
      lastPushedNavContextKey = "";
      lastPushedNavContextAt = 0;
      store.dispatch({ type: "SET_OCR_CONTROL", control: mode });
      void syncSessionProgress(true);
      void cameraPort.setOcrMode(mode, {
        sessionId: state.activeSession?.sessionId,
        remainingDistanceM: state.activeSession?.remainingDistanceM ?? null,
        gpsHealth: state.gpsHealth.level,
      });
    });
  }
  bindOcrButton(btnOcrAuto, "auto");
  bindOcrButton(btnOcrOn, "on");
  bindOcrButton(btnOcrOff, "off");

  visionVideoImg.onerror = () => {
    videoViewport.detach();
    const state = store.getState();
    if (state.appMode !== "live" || !isNavigationActive(state)) return;
    store.dispatch({
      type: "CAMERA_STATE_CHANGED",
      state: "unavailable",
      error: "实景视频流连接中断，正在等待重连",
    });
  };
  visionVideoImg.onload = () => {
    renderVisionBbox(store.getState());
  };

  // ==================== Phase 2：分屏拖拽、视频全屏与紧凑地图控制 ====================

  function updateSplitRatioFromClientX(clientX: number, persist = true): void {
    const rect =
      typeof workspaceShellEl.getBoundingClientRect === "function"
        ? workspaceShellEl.getBoundingClientRect()
        : { left: 0, width: window.innerWidth || 1200 };
    const width = rect.width > 0 ? rect.width : 1200;
    const rawRatio = (clientX - rect.left) / width;
    const clamped = clampSplitRatio(rawRatio, width);
    if (persist) {
      saveSplitRatioPreference(window.localStorage, clamped);
    }
    store.dispatch({ type: "SET_SPLIT_RATIO", splitRatio: clamped });
  }

  function clampLayoutSplitRatio(): void {
    const width = workspaceShellEl.clientWidth || window.innerWidth || 1200;
    const state = store.getState();
    const clamped = clampSplitRatio(state.layout.splitRatio, width);
    if (Math.abs(clamped - state.layout.splitRatio) > 0.0001) {
      store.dispatch({ type: "SET_SPLIT_RATIO", splitRatio: clamped });
    }
  }

  let draggingSplitPointerId: number | null = null;
  let pendingSplitClientX: number | null = null;
  let splitDragRafId: number | null = null;

  function stopSplitDrag(): void {
    if (draggingSplitPointerId === null) return;
    draggingSplitPointerId = null;
    if (splitDragRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(splitDragRafId);
      splitDragRafId = null;
    }
    if (pendingSplitClientX !== null) {
      const finalX = pendingSplitClientX;
      pendingSplitClientX = null;
      updateSplitRatioFromClientX(finalX, false);
    }
    saveSplitRatioPreference(window.localStorage, store.getState().layout.splitRatio);
    splitDividerEl.classList.remove("dragging");
    videoViewport.invalidateSize();
    mapAdapter.resize();
  }
  splitDividerEl.addEventListener("pointerdown", (e: PointerEvent) => {
    if (store.getState().layout.viewMode !== "live_split") return;
    if (draggingSplitPointerId !== null) return;
    draggingSplitPointerId = e.pointerId;
    splitDividerEl.classList.add("dragging");
    if (typeof splitDividerEl.setPointerCapture === "function" && typeof e.pointerId === "number") {
      try {
        splitDividerEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failure in synthetic tests
      }
    }
  });
  window.addEventListener("pointermove", (e: PointerEvent) => {
    if (draggingSplitPointerId === null || e.pointerId !== draggingSplitPointerId) return;
    if (store.getState().layout.viewMode !== "live_split") { stopSplitDrag(); return; }
    if (typeof requestAnimationFrame === "function") {
      pendingSplitClientX = e.clientX;
      if (splitDragRafId === null) {
        splitDragRafId = requestAnimationFrame(() => {
          splitDragRafId = null;
          if (pendingSplitClientX === null) return;
          const x = pendingSplitClientX;
          pendingSplitClientX = null;
          updateSplitRatioFromClientX(x, false);
        });
      }
    } else {
      updateSplitRatioFromClientX(e.clientX, false);
    }
  });
  window.addEventListener("pointerup", (e: PointerEvent) => {
    if (e.pointerId === draggingSplitPointerId) stopSplitDrag();
  });
  window.addEventListener("pointercancel", stopSplitDrag);
  splitDividerEl.addEventListener("lostpointercapture", stopSplitDrag);
  splitDividerEl.addEventListener("keydown", (e: KeyboardEvent) => {
    if (store.getState().layout.viewMode !== "live_split") return;
    const step = e.key === "ArrowLeft" ? -0.02 : e.key === "ArrowRight" ? 0.02 : 0;
    if (step === 0) return;
    e.preventDefault();
    const width = workspaceShellEl.clientWidth || window.innerWidth || 1200;
    const next = clampSplitRatio(store.getState().layout.splitRatio + step, width);
    saveSplitRatioPreference(window.localStorage, next);
    store.dispatch({ type: "SET_SPLIT_RATIO", splitRatio: next });
  });

  btnSplitReset.addEventListener("click", () => {
    const width = workspaceShellEl.clientWidth || window.innerWidth || 1200;
    const resetRatio = clampSplitRatio(DEFAULT_SPLIT_RATIO, width);
    saveSplitRatioPreference(window.localStorage, resetRatio);
    store.dispatch({ type: "SET_SPLIT_RATIO", splitRatio: resetRatio });
  });

  btnVideoFullscreen.addEventListener("click", () => {
    stopSplitDrag();
    clampLayoutSplitRatio();
    store.dispatch({ type: "TOGGLE_VIDEO_FULLSCREEN" });
  });

  window.addEventListener("resize", () => {
    const state = store.getState();
    videoViewport.invalidateSize();
    if (state.layout.viewMode !== "single_map") clampLayoutSplitRatio();
    if (state.layout.viewMode !== "live_video_fullscreen") {
      mapAdapter.resize();
      applyFollowCameraIfNeeded(true);
    }
    renderVisionBbox(store.getState());
  });

  function disposePage(): void {
    if (disposed) return;
    disposed = true;
    modalFocus.dispose();
    clearInterval(progressTimer);
    if (recoveryTimer) { clearTimeout(recoveryTimer); recoveryTimer = null; }
    if (mapRetryTimer) { clearTimeout(mapRetryTimer); mapRetryTimer = null; }
    if (splitDragRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(splitDragRafId);
      splitDragRafId = null;
    }
    stopDemoTicker();
    liveStreamClient.stop();
    clearFirstLockNotice();
    cameraPort.stopEventStream();
    videoViewport.dispose();
  }

  window.addEventListener("pagehide", disposePage);
  window.addEventListener("beforeunload", disposePage);

  // 紧凑地图控制区（UI-23, UI-35, UI-36, UI-38）
  btnMapOverview.addEventListener("click", () => {
    mapMoreMenuOpen = false;
    store.dispatch({ type: "MAP_SET_OVERVIEW" });
    mapAdapter.applyOverviewCamera();
  });

  btnMapRecenter.addEventListener("click", () => {
    mapMoreMenuOpen = false;
    store.dispatch({ type: "MAP_RECENTER" });
    const state = store.getState();
    if (isNavigationActive(state) && lastVehicleGcj) {
      applyFollowCameraIfNeeded(true);
    } else if (lastVehicleGcj) {
      mapAdapter.setZoomAndCenter(16, [lastVehicleGcj.lon, lastVehicleGcj.lat]);
    }
  });

  btnMapMore.addEventListener("click", () => {
    mapMoreMenuOpen = !mapMoreMenuOpen;
    renderFromState(store.getState());
  });

  btnMapPerspective.addEventListener("click", () => {
    const current = store.getState().mapCamera.perspective;
    const next = current === "3d" ? "2d" : "3d";
    store.dispatch({ type: "MAP_SET_PERSPECTIVE", perspective: next });
    const state = store.getState();
    if (isNavigationActive(state) && state.mapCamera.viewportMode === "following" && lastVehicleGcj) {
      applyFollowCameraIfNeeded(true);
    } else if (state.mapCamera.viewportMode !== "overview") {
      mapAdapter.setPitch(next === "3d" ? 50 : 0);
    }
  });

  btnMapZoomIn.addEventListener("click", () => {
    store.dispatch({ type: "MAP_USER_INTERACTED" });
    mapAdapter.zoomIn();
  });

  btnMapZoomOut.addEventListener("click", () => {
    store.dispatch({ type: "MAP_USER_INTERACTED" });
    mapAdapter.zoomOut();
  });

  function initSpeechRecognition(): void {
    const SpeechRecognition =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    if (!SpeechRecognition) {
      btnVoiceSearch.title = "当前浏览器不支持 Web Speech API，可切换文字输入";
      btnVoiceSearch.addEventListener("click", () => {
        statusEl.textContent = "当前浏览器不支持原生语音识别，请切换“文字”输入模式检索目的地。";
      });
      return;
    }

    speechRecognitionInstance = new SpeechRecognition();
    speechRecognitionInstance.lang = "zh-CN";
    speechRecognitionInstance.continuous = false;
    speechRecognitionInstance.interimResults = false;

    speechRecognitionInstance.onstart = () => {
      if (speechEpoch !== pageEpoch) return;
      isRecording = true;
      btnVoiceSearch.classList.add("recording");
      btnVoiceSearch.textContent = "⏹ 正在倾听，点击停止";
      statusEl.textContent = "🎙️ 正在倾听，请说出目的地...";
    };

    speechRecognitionInstance.onresult = (event: any) => {
      if (speechEpoch !== pageEpoch || isNavigationActive(store.getState())) return;
      const transcript = event.results[0][0].transcript.replace(/[。？！，]/g, "").trim();
      inputPoiKeyword.value = transcript;
      statusEl.textContent = `🎙️ 识别成功：“${transcript}”，正在搜索...`;
      searchNearbyPoi(transcript);
    };

    speechRecognitionInstance.onerror = (event: any) => {
      if (speechEpoch !== pageEpoch) return;
      isRecording = false;
      btnVoiceSearch.classList.remove("recording");
      btnVoiceSearch.textContent = "🎤 点击开始语音输入目的地";
      setErrorTextChild(statusEl, `语音识别取消或失败 (${String(event?.error ?? "unknown")})`);
    };

    speechRecognitionInstance.onend = () => {
      if (speechEpoch !== pageEpoch) return;
      isRecording = false;
      btnVoiceSearch.classList.remove("recording");
      btnVoiceSearch.textContent = "🎤 点击开始语音输入目的地";
    };

    btnVoiceSearch.addEventListener("click", () => {
      if (isRecording) {
        speechRecognitionInstance.stop();
      } else {
        try {
          speechEpoch = pageEpoch;
          speechRecognitionInstance.start();
        } catch {
          speechRecognitionInstance.stop();
        }
      }
    });
  }

  // Demo 浏览器定位
  btnLocate.addEventListener("click", () => {
    if (
      !mapAdapter.isMounted() ||
      !sessionReady ||
      sessionBusy ||
      store.getState().appMode !== "demo" ||
      isNavigationActive(store.getState())
    ) {
      return;
    }
    const requestEpoch = pageEpoch;
    const token = ++geolocationSeq;
    locationInfoEl.textContent = "正在请求浏览器定位...";
    mapAdapter.getCurrentPosition((status: string, result: any) => {
      if (requestEpoch !== pageEpoch || token !== geolocationSeq || store.getState().appMode !== "demo" || isNavigationActive(store.getState())) return;
      if (status === "complete") {
        const gcjLat = result.position.lat;
        const gcjLon = result.position.lng;
        const wgs = fromAmapLngLatTuple([gcjLon, gcjLat]);
        locationInfoEl.innerHTML = "";
        const line1 = document.createElement("strong");
        line1.textContent = "定位成功:";
        const line2 = document.createElement("div");
        line2.textContent = `GCJ-02: ${gcjLon.toFixed(5)}, ${gcjLat.toFixed(5)}`;
        const line3 = document.createElement("div");
        line3.textContent = `WGS-84: ${wgs.lon.toFixed(5)}, ${wgs.lat.toFixed(5)}`;
        locationInfoEl.appendChild(line1);
        locationInfoEl.appendChild(line2);
        locationInfoEl.appendChild(line3);
        setOrigin([gcjLon, gcjLat], "当前自身位置");
        if (destLngLat) {
          void planDrivingCandidates([gcjLon, gcjLat], destLngLat);
        }
      } else {
        setErrorTextChild(locationInfoEl, `定位失败: ${result?.message || "用户拒绝或网络超时"}`);
      }
    });
  });

  btnTextSearch.addEventListener("click", () => {
    if (!sessionReady || sessionBusy) return;
    searchNearbyPoi(inputPoiKeyword.value);
  });

  inputPoiKeyword.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      if (!sessionReady || sessionBusy) return;
      searchNearbyPoi(inputPoiKeyword.value);
    }
  });

  // Demo 预设测试点（自动触发路线预览）
  btnUsePreset.addEventListener("click", () => {
    if (
      !mapAdapter.isMounted() ||
      !sessionReady ||
      sessionBusy ||
      store.getState().appMode !== "demo" ||
      isNavigationActive(store.getState())
    ) {
      return;
    }
    const wgsOrigin = { crs: "WGS-84" as const, lon: 113.5786, lat: 22.3734 };
    const wgsDest = { crs: "WGS-84" as const, lon: 113.5824, lat: 22.2816 };
    const gcjOrigin = toAmapLngLatTuple(wgsOrigin);
    const gcjDest = toAmapLngLatTuple(wgsDest);

    setOrigin(gcjOrigin, "金鼎高新区");
    setDestination(gcjDest, "珠海大剧院(日月贝)");
    void planDrivingCandidates(gcjOrigin, gcjDest);
  });

  initSpeechRecognition();

  async function initApp(): Promise<void> {
    if (disposed || mapInitFlight || mapAdapter.isMounted()) return;
    mapInitFlight = true;
    if (mapRetryTimer) { clearTimeout(mapRetryTimer); mapRetryTimer = null; }
    applyModeUI(store.getState().appMode);
    renderFromState(store.getState());

    try {
      statusEl.textContent = "正在联网加载底图与导航服务...";
      const AMap = await loadAmapSdk();
      if (disposed) return;
      mapAdapter.mount(AMap, "amap-container");

      // UI-23: 用户拖拽或缩放地图后退出自动跟随，仅显式点击回正恢复
      mapAdapter.onUserMapInteraction(() => {
        if (store.getState().mapCamera.viewportMode !== "free_explore") {
          store.dispatch({ type: "MAP_USER_INTERACTED" });
        }
      });

      // 地图点击拾取（导航前自动预览路线）
      mapAdapter.onMapClick((clickedLngLat) => {
        if (!sessionReady || sessionBusy || isNavigationActive(store.getState())) return;
        const action = resolveMapClickAction(
          store.getState().appMode,
          Boolean(originLngLat),
          Boolean(destLngLat),
        );

        if (action.clearDestination) {
          mapAdapter.clearDestinationMarker();
          mapAdapter.clearRoutePolyline();
          searchGuard.invalidateSession();
          previewCandidates = [];
          routeResultBox.style.display = "none";
          routeAlternativesWrap.style.display = "none";
          store.dispatch({ type: "CLEAR_ROUTE_PREVIEW" });
          destLngLat = null;
        }

        if (action.target === "origin") {
          setOrigin(clickedLngLat);
          if (destLngLat) void planDrivingCandidates(clickedLngLat, destLngLat);
        } else {
          if (store.getState().appMode === "live") {
            const snap = liveController.getSnapshot();
            if (snap.displayPositionGcj) {
              setOrigin([snap.displayPositionGcj.lon, snap.displayPositionGcj.lat], "实车当前位置");
            }
          }
          setDestination(clickedLngLat, "地图选点终点");
          if (originLngLat) {
            void planDrivingCandidates(originLngLat, clickedLngLat);
          }
        }
      });

      if (store.getState().activeSession) {
        renderRestoredRoute();
        if (demoEngine) {
          renderDemoVehicle(demoEngine.tick(0));
        } else {
          if (lastVehicleGcj) {
            mapAdapter.upsertCarMarker([lastVehicleGcj.lon, lastVehicleGcj.lat], lastVehicleHeadingDeg ?? 0);
          }
          mapAdapter.setFitView();
        }
      } else if (sessionReady) {
        ensureIdleModeReady();
      }
      mapInitAttempt = 0;
      mapFaultEl.style.display = "none";
      mapSkeletonEl.style.display = sessionReady ? "none" : "flex";
    } catch (err: any) {
      mapAdapter.dispose();
      if (disposed) return;
      mapFaultEl.style.display = "flex";
      mapFaultTextEl.textContent = `地图初始化失败：${String(err?.message ?? err)}`;
      const credentials = getAmapCredentials();
      if (err?.retryable !== false && credentials.key && credentials.securityKey && mapInitAttempt < 4) {
        mapRetryTimer = setTimeout(() => { mapRetryTimer = null; void initApp(); }, 1000 * 2 ** mapInitAttempt++);
      }
    } finally {
      mapInitFlight = false;
      if (!disposed) renderFromState(store.getState());
    }
  }
  sessionRecoveryEl.style.display = "flex";
  sessionStatusEl.textContent = "正在恢复导航会话…";
  void recoverSession().catch(() => {});
  void initApp();
}

if (typeof document !== "undefined" && document.querySelector("#amap-container")) {
  bootstrapAmapPage();
}
