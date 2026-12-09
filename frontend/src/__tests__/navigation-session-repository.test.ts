import { describe, expect, it, vi } from 'vitest';
import { NavigationSessionRepository } from '../adapters/navigation-session-repository';
import { restoreRoute, persistRoute } from '../adapters/amap-map-adapter';
import { DemoPlaybackEngine } from '../adapters/demo-playback-engine';
const indexed = { path: [{lat: 22.3, lon: 113.5}, {lat: 22.3, lon: 113.51}], steps: [{index: 0, instruction: '直行', startDistanceM: 0, endDistanceM: 1000}], totalDistanceM: 1000, totalDurationS: 100 };
const record = (revision = 1) => ({session_id: 's1', revision, target_revision: 1, mode: 'demo', lifecycle_state: 'navigating', route_id: 'r1', route: persistRoute(indexed), demo_distance_m: 0, ocr_control: 'auto', destination: {poi_id: 'p1', name: '测试', position: {lat: 22.3, lon: 113.51}}, progress: {remaining_distance_m: null, eta_seconds: null, maneuver: null}});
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
  it('uses latest acknowledged revision for serialized mutations', async () => {
    const requests: any[] = [];
    const fetcher = vi.fn(async (_url, init) => { requests.push(init?.body && JSON.parse(init.body)); return new Response(JSON.stringify(record(requests.length)), {status: 200}); });
    const repo = new NavigationSessionRepository(fetcher as typeof fetch);
    await repo.discover();
    await Promise.all([repo.updateState({ocr_control: 'off'}), repo.updateState({demo_distance_m: 12})]);
    expect(requests.slice(1).map(r => r.expected_revision)).toEqual([1, 2]);
  });
  it('rejects queued writes after a conflict until discovery', async () => {
    let writes = 0;
    const repo = new NavigationSessionRepository(vi.fn(async (_url, init) => {
      if (init?.method) { writes++; return new Response('', {status: 409}); }
      return new Response(JSON.stringify(record()), {status: 200});
    }) as typeof fetch);
    await repo.discover();
    const outcomes = await Promise.allSettled([repo.updateState({ocr_control: 'off'}), repo.updateState({demo_distance_m: 12})]);
    expect(outcomes.every(x => x.status === 'rejected')).toBe(true);
    expect(writes).toBe(1);
    await repo.discover();
    await expect(repo.updateState({ocr_control: 'on'})).rejects.toThrow();
    expect(writes).toBe(2);
  });
  it('treats 204 as no session and refuses malformed discovery', async () => {
    const repo = new NavigationSessionRepository(vi.fn(async () => new Response(null, {status: 204})) as typeof fetch);
    expect(await repo.discover()).toBeNull();
    const broken = new NavigationSessionRepository(vi.fn(async () => new Response('{}')) as typeof fetch);
    await expect(broken.discover()).rejects.toThrow();
  });
});

it('fences queued old-route progress after a route replacement', async () => {
  let writes = 0;
  const repo = new NavigationSessionRepository(vi.fn(async (_url, init) => {
    if (init?.method) writes++;
    return new Response(JSON.stringify({...record(writes + 1), route_id: writes ? 'new-route' : 'r1'}));
  }) as typeof fetch);
  await repo.discover();
  const results = await Promise.allSettled([
    repo.updateRoute({destination: record().destination, route_id: 'new-route', route: record().route}),
    repo.updateState({demo_distance_m: 500}),
  ]);
  expect(results[0].status).toBe('fulfilled');
  expect(results[1].status).toBe('rejected');
  expect(writes).toBe(1);
});
