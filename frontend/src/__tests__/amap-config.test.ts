import {afterEach, beforeEach, expect, it, vi} from 'vitest';
let scripts: any[];
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers(); scripts = [];
  vi.stubGlobal('window', {});
  vi.stubGlobal('localStorage', {getItem: () => 'synthetic-config'});
  vi.stubGlobal('document', {createElement: () => ({remove: vi.fn()}), head: {appendChild: (s: any) => scripts.push(s)}});
});
afterEach(() => {vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();});
it('shares one pending SDK load and removes failed script before retry', async () => {
  const {loadAmapSdk} = await import('../amap-config');
  const first = loadAmapSdk(); const duplicate = loadAmapSdk();
  expect(first).toBe(duplicate);
  const failure = expect(first).rejects.toThrow('加载');
  scripts[0].onerror({}); await failure;
  expect(scripts[0].remove).toHaveBeenCalled();
  const next = loadAmapSdk();
  expect(scripts).toHaveLength(2);
  (window as any).AMap = {ready: true}; scripts[1].onload();
  expect(await next).toEqual({ready: true});
});
it('times out a hung load and ignores late callbacks', async () => {
  const {loadAmapSdk} = await import('../amap-config');
  const pending = loadAmapSdk();
  const failure = expect(pending).rejects.toThrow('超时');
  await vi.advanceTimersByTimeAsync(15000); await failure;
  expect(scripts[0].remove).toHaveBeenCalled();
  expect(scripts[0].onload).toBeNull();
});
