import type {
  CameraPort,
  CameraState,
  GpsHealthLevel,
  OcrControlMode,
  OcrModeContext,
  PoiDestination,
  VisionObservationState,
} from "../state/navigation-types";
import type { VisionStreamEventPayload } from "./video-viewport";

export interface VisionStatusPayload {
  camera_state: CameraState;
  ocr_control: OcrControlMode;
  ocr_active: boolean;
  ocr_healthy: boolean;
  vision_state: VisionObservationState;
  session_id: string | null;
  target_revision: number;
  target_name: string | null;
  frame_width: number;
  frame_height: number;
  rotation_applied_deg: 0 | 90 | 180 | 270;
  error: string | null;
  ocr_error: string | null;
}

export interface VisionStatusSyncPayload {
  sessionId: string;
  ocrActive: boolean;
  ocrHealthy: boolean;
  visionState: VisionObservationState;
}

export interface VisionGatewayClientOptions {
  apiBaseUrl?: string;
  streamUrl?: string;
  wsUrl?: string;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  createWebSocket?: (url: string) => WebSocket;
  onCameraStateChange: (state: CameraState, error?: string | null) => void;
  onVisionEvent: (event: VisionStreamEventPayload) => void;
  onVisionStatusSync?: (sync: VisionStatusSyncPayload) => void;
  onEventStreamDisconnected?: () => void;
}

const WS_RECONNECT_DELAYS_MS = [1000, 2000, 5000];
const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
const VALID_CAMERA_STATES = new Set<CameraState>([
  "off",
  "prewarming",
  "connecting",
  "streaming",
  "unavailable",
]);

function toTargetPoiPayload(target: PoiDestination) {
  return {
    poi_id: target.poiId,
    name: target.name,
    aliases: target.aliases ?? [],
    location: {
      lat: target.position.lat,
      lon: target.position.lon,
    },
  };
}

function sanitizeDistanceM(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, value);
}

export class VisionGatewayClient implements CameraPort {
  private readonly opts: VisionGatewayClientOptions;
  private readonly baseUrl: string;
  private readonly requestTimeoutMs: number;
  private running = false;
  private ws: WebSocket | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lifecycleEpoch = 0;
  private activeSessionId: string | null = null;
  private lastCameraState: CameraState = "off";
  private lastCameraError: string | null = null;

  constructor(opts: VisionGatewayClientOptions) {
    this.opts = opts;
    this.baseUrl = (opts.apiBaseUrl ?? "").replace(/\/+$/, "");
    this.requestTimeoutMs = Math.max(500, opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  }

  buildStreamUrl(cacheBustToken?: string | number): string {
    const base = this.opts.streamUrl ?? `${this.baseUrl}/video/live.mjpeg`;
    if (cacheBustToken === undefined) {
      return base;
    }
    const separator = base.includes("?") ? "&" : "?";
    return `${base}${separator}t=${encodeURIComponent(String(cacheBustToken))}`;
  }

  private defaultWsUrl(): string {
    if (this.opts.wsUrl) return this.opts.wsUrl;
    if (this.baseUrl) {
      try {
        const parsed = new URL(this.baseUrl);
        const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
        return `${wsProto}//${parsed.host}/ws/vision/events`;
      } catch {
        // Relative baseUrl; fall through to window.location
      }
    }
    if (typeof window !== "undefined" && window.location) {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      return `${protocol}//${window.location.host}/ws/vision/events`;
    }
    return "ws://127.0.0.1:8000/ws/vision/events";
  }

  private emitCameraState(state: CameraState, error: string | null = null): void {
    this.lastCameraState = state;
    this.lastCameraError = error;
    this.opts.onCameraStateChange(state, error);
  }

  private async requestJson(
    path: string,
    method: "POST" | "PUT",
    payload: unknown,
    options: { affectsCameraHealth: boolean; reqEpoch: number },
  ): Promise<VisionStatusPayload | null> {
    const fetchFn = this.opts.fetchImpl ?? fetch;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timeoutId = controller
      ? setTimeout(() => controller.abort(), this.requestTimeoutMs)
      : null;

    try {
      const init: RequestInit = {
        method,
        headers: payload !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: payload !== undefined ? JSON.stringify(payload) : undefined,
      };
      if (controller) {
        init.signal = controller.signal;
      }

      const response = await fetchFn(`${this.baseUrl}${path}`, init);
      if (options.reqEpoch !== this.lifecycleEpoch) {
        return null;
      }
      if (!response.ok) {
        if (options.affectsCameraHealth) {
          this.emitCameraState("unavailable", `摄像头服务异常 (${response.status})`);
        }
        return null;
      }
      const status = (await response.json()) as VisionStatusPayload;
      if (options.reqEpoch !== this.lifecycleEpoch) {
        return null;
      }
      if (options.affectsCameraHealth) {
        this.emitCameraState(status.camera_state, status.error);
      }
      if (status.session_id && this.opts.onVisionStatusSync) {
        this.opts.onVisionStatusSync({
          sessionId: status.session_id,
          ocrActive: status.ocr_active,
          ocrHealthy: status.ocr_healthy,
          visionState: status.vision_state,
        });
      }
      return status;
    } catch {
      if (options.reqEpoch === this.lifecycleEpoch && options.affectsCameraHealth) {
        this.emitCameraState("unavailable", "摄像头服务未连接");
      }
      return null;
    } finally {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
    }
  }

  async prewarm(): Promise<void> {
    const reqEpoch = ++this.lifecycleEpoch;
    this.activeSessionId = null;
    this.emitCameraState("prewarming", null);
    await this.requestJson("/api/vision/prewarm", "POST", undefined, {
      affectsCameraHealth: true,
      reqEpoch,
    });
  }

  async activate(
    sessionId: string,
    targetRevision: number,
    target: PoiDestination,
    ocrControl: OcrControlMode = "auto",
  ): Promise<boolean> {
    const reqEpoch = ++this.lifecycleEpoch;
    this.activeSessionId = sessionId;
    this.emitCameraState("connecting", null);
    const res = await this.requestJson(
      "/api/vision/activate",
      "POST",
      {
        session_id: sessionId,
        target_revision: targetRevision,
        target: toTargetPoiPayload(target),
        ocr_control: ocrControl,
      },
      { affectsCameraHealth: true, reqEpoch },
    );
    return res !== null;
  }

  async updateTarget(sessionId: string, targetRevision: number, target: PoiDestination): Promise<void> {
    const reqEpoch = this.lifecycleEpoch;
    await this.requestJson(
      "/api/vision/target",
      "PUT",
      {
        session_id: sessionId,
        target_revision: targetRevision,
        target: toTargetPoiPayload(target),
      },
      { affectsCameraHealth: false, reqEpoch },
    );
  }

  async setOcrMode(mode: OcrControlMode, context?: OcrModeContext): Promise<void> {
    const reqEpoch = this.lifecycleEpoch;
    const body: Record<string, unknown> = { control: mode };
    const sessionId = context?.sessionId ?? this.activeSessionId;
    if (sessionId) {
      body.session_id = sessionId;
    }
    const cleanDist = sanitizeDistanceM(context?.remainingDistanceM);
    if (cleanDist !== null) {
      body.remaining_distance_m = cleanDist;
    }
    if (context?.gpsHealth) {
      body.gps_health = context.gpsHealth;
    }
    await this.requestJson("/api/vision/ocr-control", "PUT", body, {
      affectsCameraHealth: false,
      reqEpoch,
    });
  }

  async updateNavContext(
    sessionId: string,
    remainingDistanceM: number | null,
    gpsHealth: GpsHealthLevel,
  ): Promise<boolean> {
    const reqEpoch = this.lifecycleEpoch;
    const res = await this.requestJson(
      "/api/vision/nav-context",
      "PUT",
      {
        session_id: sessionId,
        remaining_distance_m: sanitizeDistanceM(remainingDistanceM),
        gps_health: gpsHealth,
      },
      { affectsCameraHealth: false, reqEpoch },
    );
    return res !== null;
  }

  async release(sessionId?: string): Promise<void> {
    const targetSessionId = sessionId ?? this.activeSessionId;
    const reqEpoch = ++this.lifecycleEpoch;
    this.activeSessionId = null;
    this.stopEventStream();
    this.emitCameraState("off", null);
    await this.requestJson(
      "/api/vision/release",
      "POST",
      targetSessionId ? { session_id: targetSessionId } : {},
      { affectsCameraHealth: false, reqEpoch },
    );
  }

  startEventStream(explicitWsUrl?: string): void {
    if (this.running) return;
    this.running = true;
    this.reconnectAttempt = 0;
    this.openSocket(explicitWsUrl ?? this.defaultWsUrl());
  }

  stopEventStream(): void {
    this.running = false;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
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

  private openSocket(url: string): void {
    if (!this.running) return;
    const makeWs = this.opts.createWebSocket ?? ((u: string) => new WebSocket(u));
    let socket: WebSocket;
    try {
      socket = makeWs(url);
    } catch {
      this.scheduleReconnect(url);
      return;
    }
    this.ws = socket;

    socket.onopen = () => {
      if (!this.running || this.ws !== socket) return;
      this.reconnectAttempt = 0;
    };

    socket.onmessage = (event: { data: string }) => {
      if (!this.running || this.ws !== socket) return;
      try {
        const parsed = JSON.parse(event.data) as VisionStreamEventPayload;
        if (typeof parsed.session_id !== "string" || typeof parsed.target_revision !== "number") {
          return;
        }
        if (this.activeSessionId !== null && parsed.session_id !== this.activeSessionId) {
          return;
        }
        if (VALID_CAMERA_STATES.has(parsed.camera_state)) {
          const nextErr =
            parsed.camera_state === "unavailable"
              ? (this.lastCameraError ?? "实景摄像头暂不可用")
              : null;
          this.emitCameraState(parsed.camera_state, nextErr);
        }
        this.opts.onVisionEvent(parsed);
      } catch {
        // Ignore malformed Vision event frame
      }
    };

    socket.onclose = () => {
      if (!this.running || this.ws !== socket) return;
      this.ws = null;
      this.opts.onEventStreamDisconnected?.();
      this.scheduleReconnect(url);
    };
  }

  private scheduleReconnect(url: string): void {
    if (!this.running || this.reconnectTimer !== null) return;
    const delay =
      WS_RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, WS_RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket(url);
    }, delay);
  }
}
