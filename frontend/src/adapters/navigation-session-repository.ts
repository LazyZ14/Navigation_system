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
  maneuver: {
    instruction: string;
    next_instruction?: string | null;
    distance_m: number | null;
    road_name?: string | null;
    step_index?: number | null;
  } | null;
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
export type SessionStateAck = Omit<SessionSnapshot, 'destination' | 'route'>;
export type SessionCreate = Pick<SessionSnapshot, 'mode' | 'destination' | 'route_id' | 'route'> & {
  client_request_id: string;
};
export type SessionStateUpdate = Partial<{
  lifecycle_state: 'navigating' | 'paused_demo' | 'arrived_nearby';
  demo_distance_m: number;
  ocr_control: OcrControlMode;
  progress: SessionProgress;
}>;

export class SessionRequestError extends Error {
  constructor(public readonly status: number, public readonly detailCode?: string) {
    super(`导航会话同步失败 (${status || '网络异常'})`);
    this.name = 'SessionRequestError';
  }
}

export class StaleMutationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleMutationError';
  }
}

const isNonBlankString = (v: any): v is string => typeof v === 'string' && v.trim().length > 0;
const isPosition = (p: any) =>
  Boolean(p && typeof p === 'object' && Number.isFinite(p.lat) && Math.abs(p.lat) <= 90 && Number.isFinite(p.lon) && Math.abs(p.lon) <= 180);
const isNonnegative = (n: any) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const isProgress = (p: any) => Boolean(p && typeof p === 'object' && !Array.isArray(p));

function parseSnapshot(value: any): SessionSnapshot {
  if (
    !value ||
    !isNonBlankString(value.session_id) ||
    !Number.isInteger(value.revision) ||
    value.revision < 1 ||
    !Number.isInteger(value.target_revision) ||
    value.target_revision < 1 ||
    !['demo', 'live'].includes(value.mode) ||
    !['navigating', 'paused_demo', 'arrived_nearby', 'ended', 'expired'].includes(value.lifecycle_state) ||
    !isNonBlankString(value.destination?.name) ||
    !isNonBlankString(value.destination?.poi_id) ||
    !isPosition(value.destination.position) ||
    !isNonBlankString(value.route_id) ||
    !Array.isArray(value.route?.path) ||
    value.route.path.length < 2 ||
    value.route.path.length > 50000 ||
    !value.route.path.every(isPosition) ||
    !Array.isArray(value.route.steps) ||
    !value.route.steps.length ||
    value.route.steps.length > 5000 ||
    !value.route.steps.every(
      (s: any, i: number) =>
        Boolean(s && typeof s === 'object') &&
        s.index === i &&
        typeof s.instruction === 'string' &&
        isNonnegative(s.start_distance_m) &&
        isNonnegative(s.end_distance_m) &&
        s.end_distance_m >= s.start_distance_m,
    ) ||
    !isNonnegative(value.route.total_distance_m) ||
    value.route.total_distance_m === 0 ||
    !isNonnegative(value.route.total_duration_s) ||
    !isNonnegative(value.demo_distance_m) ||
    !['auto', 'on', 'off'].includes(value.ocr_control) ||
    !isProgress(value.progress)
  ) {
    throw new Error('后端返回了无效导航会话');
  }
  return value;
}

function parseMutationResult(value: any, current: SessionSnapshot): SessionSnapshot {
  if (value && typeof value === 'object' && value.route && value.destination) {
    return parseSnapshot(value);
  }
  if (
    !value ||
    value.session_id !== current.session_id ||
    !Number.isInteger(value.revision) ||
    value.revision < 1 ||
    !Number.isInteger(value.target_revision) ||
    value.target_revision < 1 ||
    !['demo', 'live'].includes(value.mode) ||
    !['navigating', 'paused_demo', 'arrived_nearby', 'ended', 'expired'].includes(value.lifecycle_state) ||
    !isNonBlankString(value.route_id) ||
    !isNonnegative(value.demo_distance_m) ||
    !['auto', 'on', 'off'].includes(value.ocr_control) ||
    !isProgress(value.progress)
  ) {
    throw new Error('后端返回了无效导航会话状态');
  }
  return {
    ...current,
    revision: value.revision,
    target_revision: value.target_revision,
    mode: value.mode,
    lifecycle_state: value.lifecycle_state,
    route_id: value.route_id,
    demo_distance_m: value.demo_distance_m,
    ocr_control: value.ocr_control,
    progress: value.progress,
  };
}

export class NavigationSessionRepository {
  private _snapshot: SessionSnapshot | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  private routeGeneration = 0;
  private synchronized = false;
  private activeAbortController: AbortController | null = null;

  constructor(private readonly fetcher: typeof fetch = fetch) {}

  get snapshot(): SessionSnapshot | null {
    return this._snapshot;
  }

  private async request<T>(
    path: string,
    method: string | undefined,
    body: unknown,
    parser: (raw: any) => T,
    externalSignal?: AbortSignal,
  ): Promise<T | null> {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (externalSignal?.aborted) {
      controller?.abort();
    }
    const onExternalAbort = () => controller?.abort();
    if (externalSignal && controller) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timeoutId = controller ? setTimeout(() => controller.abort(), 8000) : null;
    try {
      const fetcher = this.fetcher;
      const response = await fetcher(`/api/navigation/sessions${path}`, {
        method,
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      if (response.status === 204) return null;
      if (!response.ok) {
        throw new SessionRequestError(response.status);
      }
      return parser(await response.json());
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async discover(): Promise<SessionSnapshot | null> {
    const epoch = ++this.epoch;
    this.synchronized = false;
    this.activeAbortController?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    this.activeAbortController = controller;
    await this.tail.catch(() => {});
    if (epoch !== this.epoch) throw new Error('导航恢复请求已过期');
    const snapshot = await this.request('/active', undefined, undefined, parseSnapshot, controller?.signal);
    if (epoch !== this.epoch) throw new Error('导航恢复请求已过期');
    if (this.activeAbortController === controller) {
      this.activeAbortController = null;
    }
    this._snapshot = snapshot;
    this.synchronized = true;
    return snapshot;
  }

  private enqueue(operation: (signal?: AbortSignal) => Promise<SessionSnapshot | null>): Promise<SessionSnapshot> {
    const epoch = this.epoch;
    const next = this.tail.then(async () => {
      if (epoch !== this.epoch || !this.synchronized) throw new Error('导航会话需要重新同步');
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      this.activeAbortController = controller;
      try {
        const snapshot = await operation(controller?.signal);
        if (!snapshot) throw new Error('后端未确认导航会话');
        if (epoch !== this.epoch) throw new Error('导航操作已过期');
        this._snapshot = snapshot;
        return snapshot;
      } catch (error) {
        if (!(error instanceof StaleMutationError)) {
          this.synchronized = false;
        }
        throw error;
      } finally {
        if (this.activeAbortController === controller) {
          this.activeAbortController = null;
        }
      }
    });
    this.tail = next.catch(() => {});
    return next;
  }

  createSession(body: SessionCreate): Promise<SessionSnapshot> {
    return this.enqueue((signal) => this.request('', 'POST', body, parseSnapshot, signal));
  }

  updateRoute(body: Pick<SessionSnapshot, 'destination' | 'route_id' | 'route'>): Promise<SessionSnapshot> {
    return this.mutate('/route', 'PUT', body);
  }

  updateState(body: SessionStateUpdate): Promise<SessionSnapshot> {
    return this.mutate('/state', 'PATCH', body);
  }

  endSession(): Promise<SessionSnapshot> {
    return this.mutate('/end', 'POST', {});
  }

  private mutate(path: string, method: string, body: unknown): Promise<SessionSnapshot> {
    const sessionId = this._snapshot?.session_id;
    const generation = this.routeGeneration;
    return this.enqueue(async (signal) => {
      if (path === '/state' && generation !== this.routeGeneration) {
        throw new StaleMutationError('路线已更换，旧更新已取消');
      }
      if (!sessionId || this._snapshot?.session_id !== sessionId) {
        throw new StaleMutationError('导航会话已更换');
      }
      if (path !== '/end' && (this._snapshot.lifecycle_state === 'ended' || this._snapshot.lifecycle_state === 'expired')) {
        throw new StaleMutationError('导航会话已结束');
      }
      const current = this._snapshot;
      const result = await this.request(
        `/${encodeURIComponent(sessionId)}${path}`,
        method,
        { ...(body as object), expected_revision: current.revision },
        (raw) => parseMutationResult(raw, current),
        signal,
      );
      if (path === '/route') this.routeGeneration++;
      return result;
    });
  }
}
