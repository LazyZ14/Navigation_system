import { describe, expect, it, vi } from "vitest";
import {
  computeModePanelVisibility,
  DrivingSearchGuard,
  LiveGpsStreamClient,
  resolveMapClickAction,
} from "../amap-main";
import type { LiveGpsFixPayload } from "../amap-live-controller";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  url: string;
  closed = false;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }
}

const SAMPLE_FIX: LiveGpsFixPayload = {
  device_id: "iphone",
  stream_id: "19989152-7c55-40c8-b98f-fdf7d5aa81d9",
  sequence: 7,
  lat: 22.3734,
  lon: 113.5786,
  accuracy_m: 5.5,
  speed_mps: 6.0,
  heading_deg: 90,
  timestamp: "2026-11-27T05:10:00.000Z",
  received_at: "2026-11-27T05:10:00.030Z",
};

describe("amap dual-mode UI & transport helpers", () => {
  it("isolates map-click behavior and panel visibility between demo and live modes", () => {
    // Demo mode: 1st click origin, 2nd click destination, 3rd click resets origin
    expect(resolveMapClickAction("demo", false, false)).toEqual({
      target: "origin",
      clearDestination: false,
    });
    expect(resolveMapClickAction("demo", true, false)).toEqual({
      target: "destination",
      clearDestination: false,
    });
    expect(resolveMapClickAction("demo", true, true)).toEqual({
      target: "origin",
      clearDestination: true,
    });

    // Live mode: map click ONLY sets destination, never overwrites live origin
    expect(resolveMapClickAction("live", false, false)).toEqual({
      target: "destination",
      clearDestination: false,
    });
    expect(resolveMapClickAction("live", true, false)).toEqual({
      target: "destination",
      clearDestination: false,
    });
    expect(resolveMapClickAction("live", true, true)).toEqual({
      target: "destination",
      clearDestination: false,
    });

    expect(computeModePanelVisibility("demo")).toEqual({
      showDemoLocateBox: true,
      showPresetButton: true,
      showCruiseButton: true,
      showLiveTelemetryBox: false,
    });
    expect(computeModePanelVisibility("live")).toEqual({
      showDemoLocateBox: false,
      showPresetButton: false,
      showCruiseButton: false,
      showLiveTelemetryBox: true,
    });
  });

  it("loads initial /api/gps/latest snapshot, streams WS frames, reconnects on drop, and tears down cleanly on stop", async () => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    const receivedFixes: LiveGpsFixPayload[] = [];
    let heartbeats = 0;

    const fakeFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ active: true, age_ms: 40, fix: SAMPLE_FIX }),
    })) as unknown as typeof fetch;

    try {
      const client = new LiveGpsStreamClient({
        wsUrl: "ws://127.0.0.1:5173/ws/gps/live",
        latestUrl: "/api/gps/latest",
        fetchImpl: fakeFetch,
        createWebSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
        onFix: (fix) => receivedFixes.push(fix),
        onHeartbeat: () => {
          heartbeats += 1;
        },
      });

      client.start();
      await Promise.resolve();
      await Promise.resolve();

      // Initial active snapshot ingested + 1st WebSocket opened
      expect(receivedFixes).toHaveLength(1);
      expect(receivedFixes[0].sequence).toBe(7);
      expect(FakeWebSocket.instances).toHaveLength(1);

      // Push live frame over WebSocket
      const ws1 = FakeWebSocket.instances[0];
      ws1.onmessage?.({
        data: JSON.stringify({ ...SAMPLE_FIX, sequence: 8, lat: 22.3740 }),
      });
      expect(receivedFixes).toHaveLength(2);
      expect(receivedFixes[1].sequence).toBe(8);

      // Heartbeat fires every 1s
      vi.advanceTimersByTime(1000);
      expect(heartbeats).toBe(1);

      // Unexpected close triggers reconnect after 1s backoff
      ws1.onclose?.();
      vi.advanceTimersByTime(1000);
      expect(FakeWebSocket.instances).toHaveLength(2);

    // Switching back to demo calls stop(): closes active WS and cancels timers
    client.stop();
    expect(FakeWebSocket.instances[1].closed).toBe(true);
    const hbBefore = heartbeats;
    vi.advanceTimersByTime(5000);
    expect(heartbeats).toBe(hbBefore);
    expect(FakeWebSocket.instances).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
  });

  it("resumes frames after reconnect without onReconnect, ignores stopped/stale sockets, and preserves backoff when onReconnect fails", async () => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    const received: LiveGpsFixPayload[] = [];
    const clientNoHook = new LiveGpsStreamClient({
      wsUrl: "ws://test",
      latestUrl: "/latest",
      fetchImpl: vi.fn(async () => ({ ok: true, json: async () => ({ active: false }) })) as unknown as typeof fetch,
      createWebSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      onFix: (fix) => received.push(fix),
      onHeartbeat() {},
    });

    try {
      clientNoHook.start();
      const ws1 = FakeWebSocket.instances[0];
      ws1.onclose?.();
      vi.advanceTimersByTime(1000);
      const ws2 = FakeWebSocket.instances[1];
      // Stale ws1.onclose or ws1.onmessage must not affect ws2
      ws1.onclose?.();
      ws2.onopen?.();
      ws2.onmessage?.({ data: JSON.stringify({ ...SAMPLE_FIX, sequence: 99 }) });
      expect(received).toHaveLength(1);
      expect(received[0].sequence).toBe(99);

      // stop() clears onopen and next start() resets acceptingFrames
      clientNoHook.stop();
      expect(ws2.onopen).toBeNull();
      clientNoHook.start();
      const ws3 = FakeWebSocket.instances[2];
      ws3.onmessage?.({ data: JSON.stringify({ ...SAMPLE_FIX, sequence: 100 }) });
      expect(received).toHaveLength(2);
      clientNoHook.stop();

      // When onReconnect rejects, reconnectAttempt backoff grows instead of resetting to 1000ms
      FakeWebSocket.instances = [];
      let shouldFailReconnect = true;
      const clientWithHook = new LiveGpsStreamClient({
        wsUrl: "ws://test",
        latestUrl: "/latest",
        fetchImpl: vi.fn(async () => ({ ok: true, json: async () => ({ active: false }) })) as unknown as typeof fetch,
        createWebSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
        onFix: (fix) => received.push(fix),
        onHeartbeat() {},
        onReconnect: async () => {
          if (shouldFailReconnect) throw new Error("503");
        },
      });
      clientWithHook.start();
      const hookWs1 = FakeWebSocket.instances[0];
      await hookWs1.onopen?.();
      expect(hookWs1.closed).toBe(true);
      hookWs1.onclose?.(); // attempt 1 -> schedules 1000ms
      vi.advanceTimersByTime(1000);
      expect(FakeWebSocket.instances).toHaveLength(2);

      const hookWs2 = FakeWebSocket.instances[1];
      await hookWs2.onopen?.();
      hookWs2.onclose?.(); // attempt 2 -> must wait 2000ms, NOT 1000ms
      vi.advanceTimersByTime(1500);
      expect(FakeWebSocket.instances).toHaveLength(2);
      vi.advanceTimersByTime(500);
      expect(FakeWebSocket.instances).toHaveLength(3);

      // Succeeding resets backoff and ignores late close from stopped ws
      shouldFailReconnect = false;
      const hookWs3 = FakeWebSocket.instances[2];
      await hookWs3.onopen?.();
      clientWithHook.stop();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("discards stale in-flight Driving.search callback and clears map overlay after mode switch", () => {
    const guard = new DrivingSearchGuard();
    const clearOverlay = vi.fn();

    // Start an off-route search in live mode
    const token1 = guard.beginSearch();
    expect(guard.isCurrent(token1)).toBe(true);

    // Switch from live -> demo (invalidates active session without starting a new search)
    guard.invalidateSession();
    expect(guard.isCurrent(token1)).toBe(false);

    // When late AMap Driving.search finishes, handleCompletion clears the stale auto-rendered polyline and returns false
    const accepted = guard.acceptOrCleanupStale(token1, clearOverlay);
    expect(accepted).toBe(false);
    expect(clearOverlay).toHaveBeenCalledTimes(1);

    // If a newer Demo search already started before token1 returned, stale token1 is rejected WITHOUT clearing the newer search!
    const tokenOld = guard.beginSearch();
    const tokenNew = guard.beginSearch();
    clearOverlay.mockClear();
    expect(guard.acceptOrCleanupStale(tokenOld, clearOverlay)).toBe(false);
    expect(clearOverlay).not.toHaveBeenCalled();
    expect(guard.acceptOrCleanupStale(tokenNew, clearOverlay)).toBe(true);
  });

  it("discards a latest-fix HTTP response from a superseded socket", async () => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    let resolveLatest!: (body: any) => void;
    const received = vi.fn();
    const client = new LiveGpsStreamClient({
      wsUrl: "ws://test",
      latestUrl: "/latest",
      onFix: received,
      onHeartbeat() {},
      onReconnect: async () => {},
      createWebSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      fetchImpl: vi.fn(() => new Promise((resolve) => { resolveLatest = resolve; })) as any,
    });
    try {
      client.start();
      FakeWebSocket.instances[0].onopen?.();
      await Promise.resolve();
      await Promise.resolve();
      FakeWebSocket.instances[0].onclose?.();
      resolveLatest({ ok: true, json: async () => ({ active: true, age_ms: 0, fix: SAMPLE_FIX }) });
      await Promise.resolve();
      await Promise.resolve();
      expect(received).not.toHaveBeenCalled();
    } finally {
      client.stop();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("includes HTTP response latency in the latest-fix age", async () => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    let resolveLatest!: (body: any) => void;
    const received = vi.fn();
    const client = new LiveGpsStreamClient({
      wsUrl: "ws://test",
      latestUrl: "/latest",
      onFix: received,
      onHeartbeat() {},
      createWebSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
      fetchImpl: vi.fn(() => new Promise((resolve) => { resolveLatest = resolve; })) as any,
    });
    try {
      client.start();
      vi.advanceTimersByTime(12000);
      resolveLatest({ ok: true, json: async () => ({ active: true, age_ms: 50, fix: SAMPLE_FIX }) });
      await Promise.resolve();
      await Promise.resolve();
      expect(received.mock.calls[0]?.[1]).toBeGreaterThanOrEqual(12050);
    } finally {
      client.stop();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
