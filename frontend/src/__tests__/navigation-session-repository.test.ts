import { describe, expect, it, vi } from 'vitest';
import {
  NavigationSessionRepository,
  SessionRequestError,
  StaleMutationError,
} from '../adapters/navigation-session-repository';
import { restoreRoute, persistRoute } from '../adapters/amap-map-adapter';
import { DemoPlaybackEngine } from '../adapters/demo-playback-engine';

const indexed = {
  path: [{ lat: 22.3, lon: 113.5 }, { lat: 22.3, lon: 113.51 }],
  steps: [{ index: 0, instruction: '直行', startDistanceM: 0, endDistanceM: 1000 }],
  totalDistanceM: 1000,
  totalDurationS: 100,
};

const record = (revision = 1, overrides: Record<string, unknown> = {}) => ({
  session_id: 's1',
  client_request_id: 'req-1',
  revision,
  target_revision: 1,
  mode: 'demo',
  lifecycle_state: 'navigating',
  route_id: 'r1',
  route: persistRoute(indexed),
  demo_distance_m: 0,
  ocr_control: 'auto',
  destination: { poi_id: 'p1', name: '测试', position: { lat: 22.3, lon: 113.51 } },
  progress: { remaining_distance_m: null, eta_seconds: null, maneuver: null },
  started_at: '2026-12-09T08:00:00Z',
  updated_at: '2026-12-09T08:00:00Z',
  ended_at: null,
  ...overrides,
});

const stateAck = (revision: number, overrides: Record<string, unknown> = {}) => ({
  session_id: 's1',
  client_request_id: 'req-1',
  revision,
  target_revision: 1,
  mode: 'demo',
  lifecycle_state: 'paused_demo',
  route_id: 'r1',
  demo_distance_m: 120,
  ocr_control: 'auto',
  progress: { remaining_distance_m: 880, eta_seconds: 88, maneuver: null },
  started_at: '2026-12-09T08:00:00Z',
  updated_at: '2026-12-09T08:01:00Z',
  ended_at: null,
  ...overrides,
});

describe('authoritative session repository', () => {
  it('round trips the route through the coordinate boundary', () => {
    const saved = persistRoute(indexed);
    expect(saved.path[0].lon).not.toBe(indexed.path[0].lon);
    expect(Object.keys(saved.path[0]).sort()).toEqual(['lat', 'lon']);
    const restored = restoreRoute(saved);
    expect(restored.path[0].lon).toBeCloseTo(indexed.path[0].lon, 6);
    expect(restored.steps).toEqual(indexed.steps);
  });

  it('restores Demo at the saved distance paused', () => {
    const engine = new DemoPlaybackEngine(indexed);
    const tick = engine.restore(200);
    expect(tick.distanceAlongM).toBe(200);
    expect(tick.status).toBe('paused');
    expect(engine.tick(1000).distanceAlongM).toBe(200);
  });

  it('uses latest acknowledged revision for serialized mutations and merges lightweight acks', async () => {
    const requests: any[] = [];
    const fetcher = vi.fn(async (_url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push(body);
      if (!init?.method) return new Response(JSON.stringify(record(1)), { status: 200 });
      return new Response(JSON.stringify(stateAck(requests.length, { demo_distance_m: body?.demo_distance_m ?? 0 })), { status: 200 });
    });
    const repo = new NavigationSessionRepository(fetcher as typeof fetch);
    await repo.discover();
    await Promise.all([repo.updateState({ ocr_control: 'auto' }), repo.updateState({ demo_distance_m: 12 })]);
    expect(requests.slice(1).map((r) => r.expected_revision)).toEqual([1, 2]);
    expect(repo.snapshot?.revision).toBe(3);
    expect(repo.snapshot?.route.total_distance_m).toBe(1000);
    expect(repo.snapshot?.destination.name).toBe('测试');
  });

  it('rejects queued writes after a conflict until discovery', async () => {
    let writes = 0;
    const repo = new NavigationSessionRepository(
      vi.fn(async (_url, init) => {
        if (init?.method) {
          writes++;
          return new Response('', { status: 409 });
        }
        return new Response(JSON.stringify(record()), { status: 200 });
      }) as typeof fetch,
    );
    await repo.discover();
    const outcomes = await Promise.allSettled([repo.updateState({ demo_distance_m: 10 }), repo.updateState({ demo_distance_m: 12 })]);
    expect(outcomes.every((x) => x.status === 'rejected')).toBe(true);
    expect(outcomes[0].status === 'rejected' && outcomes[0].reason).toBeInstanceOf(SessionRequestError);
    expect((outcomes[0] as PromiseRejectedResult).reason.name).toBe('SessionRequestError');
    expect((outcomes[0] as PromiseRejectedResult).reason.status).toBe(409);
    expect(writes).toBe(1);
    await repo.discover();
    await expect(repo.updateState({ demo_distance_m: 20 })).rejects.toThrow();
    expect(writes).toBe(2);
  });

  it('treats 204 as no session and refuses malformed or null-step discovery', async () => {
    const repo = new NavigationSessionRepository(vi.fn(async () => new Response(null, { status: 204 })) as typeof fetch);
    expect(await repo.discover()).toBeNull();
    const broken = new NavigationSessionRepository(vi.fn(async () => new Response('{}')) as typeof fetch);
    await expect(broken.discover()).rejects.toThrow('后端返回了无效导航会话');

    const nullStep = record();
    (nullStep.route as any).steps = [null];
    const brokenStepRepo = new NavigationSessionRepository(vi.fn(async () => new Response(JSON.stringify(nullStep))) as typeof fetch);
    await expect(brokenStepRepo.discover()).rejects.toThrow('后端返回了无效导航会话');

    const blankDest = record(1, { destination: { poi_id: '  ', name: '测试', position: { lat: 22.3, lon: 113.51 } } });
    const blankRepo = new NavigationSessionRepository(vi.fn(async () => new Response(JSON.stringify(blankDest))) as typeof fetch);
    await expect(blankRepo.discover()).rejects.toThrow('后端返回了无效导航会话');
  });

  it('fences queued old-route progress without poisoning synchronization for subsequent writes', async () => {
    let writes = 0;
    const repo = new NavigationSessionRepository(
      vi.fn(async (_url, init) => {
        if (init?.method) {
          writes++;
          if (writes === 1) {
            return new Response(JSON.stringify({ ...record(2), route_id: 'new-route' }), { status: 200 });
          }
          return new Response(JSON.stringify(stateAck(writes + 1, { route_id: 'new-route', demo_distance_m: 50 })), { status: 200 });
        }
        return new Response(JSON.stringify(record(1)), { status: 200 });
      }) as typeof fetch,
    );
    await repo.discover();
    const results = await Promise.allSettled([
      repo.updateRoute({ destination: record().destination, route_id: 'new-route', route: record().route }),
      repo.updateState({ demo_distance_m: 500 }),
    ]);
    expect(results[0].status).toBe('fulfilled');
    expect(results[1].status).toBe('rejected');
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(StaleMutationError);
    expect(writes).toBe(1);

    // Subsequent writes MUST succeed without calling discover()!
    const nextAck = await repo.updateState({ demo_distance_m: 50 });
    expect(nextAck.revision).toBe(3);
    expect(writes).toBe(2);
  });

  it('does not cancel queued replacement updateRoute behind an earlier updateRoute', async () => {
    let writes = 0;
    const repo = new NavigationSessionRepository(
      vi.fn(async (_url, init) => {
        if (init?.method) {
          writes++;
          return new Response(JSON.stringify({ ...record(writes + 1), route_id: `route-${writes}` }), { status: 200 });
        }
        return new Response(JSON.stringify(record(1)), { status: 200 });
      }) as typeof fetch,
    );
    await repo.discover();
    const results = await Promise.allSettled([
      repo.updateRoute({ destination: record().destination, route_id: 'route-1', route: record().route }),
      repo.updateRoute({ destination: record().destination, route_id: 'route-2', route: record().route }),
    ]);
    expect(results[0].status).toBe('fulfilled');
    expect(results[1].status).toBe('fulfilled');
    expect(writes).toBe(2);
    expect(repo.snapshot?.route_id).toBe('route-2');
  });

  it('supports createSession, endSession, fences post-end state writes cleanly, and handles discover epoch races & 404/500', async () => {
    let releaseFirstDiscover!: () => void;
    let markFetch1Started!: () => void;
    const fetch1Started = new Promise<void>((resolve) => {
      markFetch1Started = resolve;
    });
    let firstDiscoverAborted = false;
    let calls = 0;
    const repo = new NavigationSessionRepository(
      vi.fn((_url, init) => {
        calls++;
        if (!init?.method && calls === 1) {
          markFetch1Started();
          return new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              firstDiscoverAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            });
            releaseFirstDiscover = () => resolve(new Response(JSON.stringify(record(1)), { status: 200 }));
          });
        }
        if (!init?.method) {
          return Promise.resolve(new Response(JSON.stringify(record(1)), { status: 200 }));
        }
        return Promise.resolve(new Response('', { status: 500 }));
      }) as unknown as typeof fetch,
    );

    const d1 = repo.discover();
    const d1Error = d1.catch((e) => e);
    await fetch1Started;
    const d2 = repo.discover();
    await expect(d2).resolves.not.toBeNull();
    releaseFirstDiscover?.();
    expect(await d1Error).toBeInstanceOf(Error);
    expect(firstDiscoverAborted).toBe(true);

    const errRepo = new NavigationSessionRepository(
      vi.fn(async (url, init) => {
        if (!init?.method) return new Response(null, { status: 204 });
        if (String(url).endsWith('/end')) {
          return new Response(JSON.stringify(stateAck(2, { lifecycle_state: 'ended', ended_at: '2026-12-09T08:05:00Z' })), { status: 200 });
        }
        if (init.method === 'POST') {
          return new Response(JSON.stringify(record(1)), { status: 200 });
        }
        return new Response('', { status: 404 });
      }) as typeof fetch,
    );

    await errRepo.discover();
    const created = await errRepo.createSession({
      client_request_id: 'c1',
      mode: 'demo',
      destination: record().destination,
      route_id: 'r1',
      route: record().route,
    });
    expect(created.session_id).toBe('s1');

    const [endedRes, lateStateRes] = await Promise.allSettled([
      errRepo.endSession(),
      errRepo.updateState({ demo_distance_m: 100 }),
    ]);
    expect(endedRes.status).toBe('fulfilled');
    expect(lateStateRes.status).toBe('rejected');
    expect((lateStateRes as PromiseRejectedResult).reason).toBeInstanceOf(StaleMutationError);

    // Next updateState on terminal ended snapshot fails cleanly before HTTP call
    await expect(errRepo.updateState({ demo_distance_m: 200 })).rejects.toBeInstanceOf(StaleMutationError);

    // 404/500 propagates SessionRequestError with exact status
    const missingRepo = new NavigationSessionRepository(
      vi.fn(async () => new Response('', { status: 404 })) as typeof fetch,
    );
    await expect(missingRepo.discover()).rejects.toMatchObject({ name: 'SessionRequestError', status: 404 });
  });
});

it('calls native-compatible fetch without binding the repository as its receiver', async () => {
  const fetcher = async function(this: unknown) {
    expect(this).toBeUndefined();
    return new Response(JSON.stringify(record()));
  };
  const repo = new NavigationSessionRepository(fetcher as typeof fetch);
  expect((await repo.discover())?.session_id).toBe('s1');
});
