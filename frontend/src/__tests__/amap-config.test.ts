import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let scripts: any[];
let creds: { key: string; securityKey: string };

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubEnv('VITE_AMAP_KEY', '');
  vi.stubEnv('VITE_AMAP_SECURITY_KEY', '');
  scripts = [];
  creds = { key: 'synthetic key+1', securityKey: 'sec-1' };
  vi.stubGlobal('window', {});
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => (k === 'amap_user_key' ? creds.key : creds.securityKey),
  });
  vi.stubGlobal('document', {
    createElement: () => ({ remove: vi.fn() }),
    head: { appendChild: (s: any) => scripts.push(s) },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('shares one pending SDK load, encodes key, refreshes security config on retry, and retains script on success', async () => {
  const { loadAmapSdk } = await import('../amap-config');
  const first = loadAmapSdk();
  const duplicate = loadAmapSdk();
  expect(first).toBe(duplicate);
  expect(scripts[0].src).toContain(`key=${encodeURIComponent('synthetic key+1')}`);
  expect((window as any)._AMapSecurityConfig).toEqual({ securityJsCode: 'sec-1' });

  const failure = expect(first).rejects.toThrow('加载');
  scripts[0].onerror({});
  await failure;
  expect(scripts[0].remove).toHaveBeenCalled();

  creds = { key: 'synthetic-key-2', securityKey: 'sec-2' };
  const next = loadAmapSdk();
  expect(scripts).toHaveLength(2);
  expect((window as any)._AMapSecurityConfig).toEqual({ securityJsCode: 'sec-2' });
  (window as any).AMap = { ready: true };
  scripts[1].onload();
  expect(await next).toEqual({ ready: true });
  expect(scripts[1].remove).not.toHaveBeenCalled();

  // Subsequent calls short-circuit when window.AMap already exists
  expect(await loadAmapSdk()).toEqual({ ready: true });
  expect(scripts).toHaveLength(2);
});

it('times out a hung load and ignores late callbacks', async () => {
  const { loadAmapSdk } = await import('../amap-config');
  const pending = loadAmapSdk();
  const failure = expect(pending).rejects.toThrow('超时');
  await vi.advanceTimersByTimeAsync(15000);
  await failure;
  expect(scripts[0].remove).toHaveBeenCalled();
  expect(scripts[0].onload).toBeNull();
});

it('fails non-retryably when credentials are missing or onload runs without window.AMap', async () => {
  const { AmapSdkLoadError, loadAmapSdk } = await import('../amap-config');
  await expect(loadAmapSdk({ key: '', securityKey: '' })).rejects.toMatchObject({
    name: 'AmapSdkLoadError',
    retryable: false,
  });

  const pending = loadAmapSdk({ key: 'synthetic-key', securityKey: 'sec' });
  const errPromise = pending.catch((e) => e);
  scripts[0].onload();
  const err = await errPromise;
  expect(err).toBeInstanceOf(AmapSdkLoadError);
  expect(err.retryable).toBe(false);
  expect(scripts[0].remove).toHaveBeenCalled();
});
