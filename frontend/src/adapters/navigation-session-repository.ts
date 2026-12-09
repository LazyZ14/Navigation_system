import type { OcrControlMode } from '../state/navigation-types';

export interface StoredRoute {
  path: { lat: number; lon: number }[];
  steps: { index: number; instruction: string; start_distance_m: number; end_distance_m: number }[];
  total_distance_m: number;
  total_duration_s: number;
}
export interface SessionDestination {
  poi_id: string;
  name: string;
  address?: string | null;
  aliases?: string[];
  position: { lat: number; lon: number };
}
export interface SessionProgress {
  remaining_distance_m: number | null;
  eta_seconds: number | null;
  maneuver: { instruction: string; next_instruction?: string | null; distance_m: number | null; road_name?: string | null; step_index?: number | null } | null;
}
export interface SessionSnapshot {
  session_id: string;
  revision: number;
  target_revision: number;
  mode: 'live' | 'demo';
  lifecycle_state: 'navigating' | 'paused_demo' | 'arrived_nearby' | 'ended' | 'expired';
  destination: SessionDestination;
  route_id: string;
  route: StoredRoute;
  demo_distance_m: number;
  ocr_control: OcrControlMode;
  progress: SessionProgress;
}
export type SessionCreate = Pick<SessionSnapshot, 'mode' | 'destination' | 'route_id' | 'route'> & {client_request_id: string};
export type SessionStateUpdate = Partial<Pick<SessionSnapshot, 'lifecycle_state' | 'demo_distance_m' | 'ocr_control' | 'progress'>>;

export class SessionRequestError extends Error {
  constructor(public readonly status: number) { super(`导航会话同步失败 (${status || '网络异常'})`); }
}

function parseSnapshot(value: any): SessionSnapshot {
  const position = (p: any) => p && Number.isFinite(p.lat) && Math.abs(p.lat) <= 90 && Number.isFinite(p.lon) && Math.abs(p.lon) <= 180;
  const nonnegative = (n: any) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!value || typeof value.session_id !== 'string' || !value.session_id || !Number.isInteger(value.revision) || value.revision < 1 ||
      !Number.isInteger(value.target_revision) || value.target_revision < 1 || !['demo', 'live'].includes(value.mode) ||
      !['navigating', 'paused_demo', 'arrived_nearby', 'ended', 'expired'].includes(value.lifecycle_state) ||
      typeof value.destination?.name !== 'string' || typeof value.destination?.poi_id !== 'string' || !position(value.destination.position) ||
      typeof value.route_id !== 'string' || !Array.isArray(value.route?.path) || value.route.path.length < 2 || value.route.path.length > 50000 || !value.route.path.every(position) ||
      !Array.isArray(value.route.steps) || !value.route.steps.length || value.route.steps.length > 5000 ||
      !value.route.steps.every((s: any, i: number) => s.index === i && typeof s.instruction === 'string' && nonnegative(s.start_distance_m) && nonnegative(s.end_distance_m) && s.end_distance_m >= s.start_distance_m) ||
      !nonnegative(value.route.total_distance_m) || value.route.total_distance_m === 0 || !nonnegative(value.route.total_duration_s) ||
      !nonnegative(value.demo_distance_m) || !['auto', 'on', 'off'].includes(value.ocr_control) || !value.progress) {
    throw new Error('后端返回了无效导航会话');
  }
  return value;
}

export class NavigationSessionRepository {
  snapshot: SessionSnapshot | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  private routeGeneration = 0;
  private synchronized = false;

  constructor(private readonly fetcher: typeof fetch = fetch) {}

  private async request(path: string, method?: string, body?: unknown): Promise<SessionSnapshot | null> {
    const response = await this.fetcher(`/api/navigation/sessions${path}`, {
      method, cache: 'no-store', signal: AbortSignal.timeout(8000),
      ...(body ? {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {}),
    });
    if (response.status === 204) return null;
    if (!response.ok) throw new SessionRequestError(response.status);
    return parseSnapshot(await response.json());
  }

  async discover(): Promise<SessionSnapshot | null> {
    const epoch = ++this.epoch;
    this.synchronized = false;
    await this.tail.catch(() => {});
    const snapshot = await this.request('/active');
    if (epoch !== this.epoch) throw new Error('导航恢复请求已过期');
    this.snapshot = snapshot;
    this.synchronized = true;
    return snapshot;
  }

  private enqueue(operation: () => Promise<SessionSnapshot | null>): Promise<SessionSnapshot> {
    const epoch = this.epoch;
    const next = this.tail.then(async () => {
      if (epoch !== this.epoch || !this.synchronized) throw new Error('导航会话需要重新同步');
      try {
        const snapshot = await operation();
        if (!snapshot) throw new Error('后端未确认导航会话');
        if (epoch !== this.epoch) throw new Error('导航操作已过期');
        this.snapshot = snapshot;
        return snapshot;
      } catch (error) {
        this.synchronized = false;
        throw error;
      }
    });
    this.tail = next.catch(() => {});
    return next;
  }

  createSession(body: SessionCreate): Promise<SessionSnapshot> {
    return this.enqueue(() => this.request('', 'POST', body));
  }
  updateRoute(body: Pick<SessionSnapshot, 'destination' | 'route_id' | 'route'>): Promise<SessionSnapshot> {
    return this.mutate('/route', 'PUT', body);
  }
  updateState(body: SessionStateUpdate): Promise<SessionSnapshot> {
    return this.mutate('/state', 'PATCH', body);
  }
  endSession(): Promise<SessionSnapshot> { return this.mutate('/end', 'POST', {}); }

  private mutate(path: string, method: string, body: unknown): Promise<SessionSnapshot> {
    const sessionId = this.snapshot?.session_id;
    const generation = this.routeGeneration;
    return this.enqueue(async () => {
      if (path !== "/end" && generation !== this.routeGeneration) throw new Error("路线已更换，旧更新已取消");
      if (!sessionId || this.snapshot?.session_id !== sessionId) throw new Error('导航会话已更换');
      const result = await this.request(`/${encodeURIComponent(sessionId)}${path}`, method, {...body as object, expected_revision: this.snapshot.revision});
      if (path === "/route") this.routeGeneration++;
      return result;
    });
  }
}
