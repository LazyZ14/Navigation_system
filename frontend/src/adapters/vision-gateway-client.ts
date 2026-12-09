import type {
  CameraPort,
  CameraState,
  GpsHealthLevel,
  OcrControlMode,
  PoiDestination,
} from "../state/navigation-types";
import type { VisionStreamEventPayload } from "./video-viewport";

export interface VisionStatusPayload {
  camera_state: CameraState;
  ocr_control: OcrControlMode;
  ocr_active: boolean;
  ocr_healthy: boolean;
  vision_state: VisionStreamEventPayload["state"];
  session_id: string | null;
  target_revision: number;
  target_name: string | null;
  frame_width: number;
  frame_height: number;
  rotation_applied_deg: 0 | 90 | 180 | 270;
  error: string | null;
  ocr_error: string | null;
}

export interface VisionGatewayClientOptions {
  apiBaseUrl?: string;
  streamUrl?: string;
  wsUrl?: string;
  fetchImpl?: typeof fetch;
  createWebSocket?: (url: string) => WebSocket;
  onCameraStateChange: (state: CameraState, error?: string | null) => void;
  onVisionEvent: (event: VisionStreamEventPayload) => void;
}

const WS_RECONNECT_DELAYS_MS = [1000, 2000, 5000];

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

export class VisionGatewayClient implements CameraPort {
  private readonly opts: VisionGatewayClientOptions;
  private readonly baseUrl: string;
  private running = false;
  private ws: WebSocket | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: VisionGatewayClientOptions) {
    this.opts = opts;
    this.baseUrl = (opts.apiBaseUrl ?? "").replace(/\/+$/, "");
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
    if (typeof window !== "undefined" && window.location) {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      return `${protocol}//${window.location.host}/ws/vision/events`;
    }
    return "ws://127.0.0.1:8000/ws/vision/events";
  }

  private async requestJson(
    path: string,
    method: "POST" | "PUT",
    payload?: unknown,
  ): Promise<VisionStatusPayload | null> {
    const fetchFn = this.opts.fetchImpl ?? fetch;
    try {
      const response = await fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers: payload !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: payload !== undefined ? JSON.stringify(payload) : undefined,
      });
      if (!response.ok) {
        this.opts.onCameraStateChange("unavailable", `摄像头服务异常 (${response.status})`);
        return null;
      }
      const status = (await response.json()) as VisionStatusPayload;
      this.opts.onCameraStateChange(status.camera_state, status.error);
      return status;
    } catch {
      this.opts.onCameraStateChange("unavailable", "摄像头服务未连接");
      return null;
    }
  }

  async prewarm(): Promise<void> {
    this.opts.onCameraStateChange("prewarming", null);
    await this.requestJson("/api/vision/prewarm", "POST");
  }

  async activate(sessionId: string, targetRevision: number, target: PoiDestination): Promise<void> {
    this.opts.onCameraStateChange("connecting", null);
    await this.requestJson("/api/vision/activate", "POST", {
      session_id: sessionId,
      target_revision: targetRevision,
      target: toTargetPoiPayload(target),
      ocr_control: "auto",
    });
  }

  async updateTarget(sessionId: string, targetRevision: number, target: PoiDestination): Promise<void> {
    await this.requestJson("/api/vision/target", "PUT", {
      session_id: sessionId,
      target_revision: targetRevision,
      target: toTargetPoiPayload(target),
    });
  }

  async setOcrMode(mode: OcrControlMode): Promise<void> {
    await this.requestJson("/api/vision/ocr-control", "PUT", {
      control: mode,
    });
  }

  async updateNavContext(
    sessionId: string,
    remainingDistanceM: number | null,
    gpsHealth: GpsHealthLevel,
  ): Promise<void> {
    await this.requestJson("/api/vision/nav-context", "PUT", {
      session_id: sessionId,
      remaining_distance_m: remainingDistanceM,
      gps_health: gpsHealth,
    });
  }

  async release(): Promise<void> {
    this.stopEventStream();
    await this.requestJson("/api/vision/release", "POST", {});
    this.opts.onCameraStateChange("off", null);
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
      this.reconnectAttempt = 0;
    };

    socket.onmessage = (event: { data: string }) => {
      if (!this.running) return;
      try {
        const parsed = JSON.parse(event.data) as VisionStreamEventPayload;
        if (typeof parsed.session_id === "string" && typeof parsed.target_revision === "number") {
          this.opts.onCameraStateChange(parsed.camera_state, null);
          this.opts.onVisionEvent(parsed);
        }
      } catch {
        // Ignore malformed Vision event frame
      }
    };

    socket.onclose = () => {
      if (!this.running) return;
      this.ws = null;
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
