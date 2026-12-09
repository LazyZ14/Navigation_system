import { afterEach, describe, expect, it, vi } from "vitest";
import { VisionGatewayClient } from "../adapters/vision-gateway-client";

class FakeWebSocket {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public readonly url: string) {}
  close() {
    this.closed = true;
  }
}

describe("VisionGatewayClient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends prewarm, activate, target update, ocr-control, nav-context, and release requests", async () => {
    const requests: Array<{ url: string; method: string; body?: any }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(
        JSON.stringify({
          camera_state: "streaming",
          ocr_control: "auto",
          ocr_active: false,
          ocr_healthy: true,
          vision_state: "idle",
          session_id: "sess-1",
          target_revision: 1,
          target_name: "百津汤包",
          frame_width: 1280,
          frame_height: 720,
          rotation_applied_deg: 0,
          error: null,
          ocr_error: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const states: string[] = [];
    const client = new VisionGatewayClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onCameraStateChange: (state) => states.push(state),
      onVisionEvent: () => {},
    });

    const poi = { poiId: "poi-1", name: "百津汤包", aliases: ["百津"], position: { lat: 22.37, lon: 113.58 } };
    await client.prewarm();
    await client.activate("sess-1", 1, poi);
    await client.updateTarget("sess-1", 2, { ...poi, poiId: "poi-2", name: "芙蓉餐馆" });
    await client.setOcrMode("on");
    await client.updateNavContext("sess-1", 120, "normal");
    await client.release();

    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /api/vision/prewarm",
      "POST /api/vision/activate",
      "PUT /api/vision/target",
      "PUT /api/vision/ocr-control",
      "PUT /api/vision/nav-context",
      "POST /api/vision/release",
    ]);
    expect(requests[1].body.target.location).toEqual({ lat: 22.37, lon: 113.58 });
    expect(states[0]).toBe("prewarming");
    expect(states).toContain("streaming");
    expect(states.at(-1)).toBe("off");
  });

  it("isolates HTTP failures as camera unavailable without throwing", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const cameraEvents: Array<{ state: string; error?: string | null }> = [];
    const client = new VisionGatewayClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onCameraStateChange: (state, error) => cameraEvents.push({ state, error }),
      onVisionEvent: () => {},
    });

    await expect(client.prewarm()).resolves.toBeUndefined();
    expect(cameraEvents.at(-1)?.state).toBe("unavailable");
  });

  it("connects WebSocket, forwards events, reconnects on close, and closes cleanly on stop", () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const received: any[] = [];
    const client = new VisionGatewayClient({
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
      onCameraStateChange: () => {},
      onVisionEvent: (ev) => received.push(ev),
    });

    client.startEventStream("ws://localhost:8000/ws/vision/events");
    expect(sockets).toHaveLength(1);
    sockets[0].onmessage?.({
      data: JSON.stringify({
        session_id: "sess-1",
        target_revision: 1,
        frame_index: 5,
        timestamp_ms: 200,
        captured_at: "2026-12-09T04:00:00Z",
        state: "locked",
        target_poi_id: "poi-1",
        target_name: "百津汤包",
        bbox: { x1: 0.1, y1: 0.2, x2: 0.3, y2: 0.4 },
        frame_width: 1280,
        frame_height: 720,
        rotation_applied_deg: 0,
        frame_available: true,
        camera_state: "streaming",
        ocr_control: "auto",
        ocr_active: true,
        ocr_healthy: true,
      }),
    });
    expect(received).toHaveLength(1);
    expect(received[0].state).toBe("locked");

    sockets[0].onclose?.();
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);

    client.stopEventStream();
    expect(sockets[1].closed).toBe(true);
  });

  it("fences in-flight HTTP epochs, isolates OCR errors from camera health, and forwards status sync", async () => {
    let resolveActivate!: (value: Response) => void;
    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/activate")) {
        return new Promise<Response>((resolve) => {
          resolveActivate = resolve;
        });
      }
      if (url.includes("/ocr-control") || url.includes("/nav-context")) {
        return Promise.resolve(new Response("err", { status: 500 }));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            camera_state: "off",
            ocr_control: "auto",
            ocr_active: false,
            ocr_healthy: true,
            vision_state: "idle",
            session_id: null,
            target_revision: 0,
            target_name: null,
            frame_width: 0,
            frame_height: 0,
            rotation_applied_deg: 0,
            error: null,
            ocr_error: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });

    const cameraStates: Array<{ state: string; error?: string | null }> = [];
    const syncs: any[] = [];
    const client = new VisionGatewayClient({
      apiBaseUrl: "https://car.local:8443",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onCameraStateChange: (state, error) => cameraStates.push({ state, error }),
      onVisionEvent: () => {},
      onVisionStatusSync: (sync) => syncs.push(sync),
    });

    // Late activate() completing AFTER release() must NOT clobber "off" back to "streaming"
    const poi = { poiId: "poi-1", name: "百津汤包", position: { lat: 22.37, lon: 113.58 } };
    const activatePromise = client.activate("sess-race", 1, poi);
    await client.release("sess-race");
    expect(cameraStates.at(-1)?.state).toBe("off");
    const releaseCall = fetchImpl.mock.calls.find((c) => String(c[0]).includes("/release"));
    expect(JSON.parse(String(releaseCall?.[1]?.body))).toEqual({ session_id: "sess-race" });

    resolveActivate(
      new Response(
        JSON.stringify({
          camera_state: "streaming",
          ocr_control: "auto",
          ocr_active: false,
          ocr_healthy: true,
          vision_state: "idle",
          session_id: "sess-race",
          target_revision: 1,
          target_name: "百津汤包",
          frame_width: 1280,
          frame_height: 720,
          rotation_applied_deg: 0,
          error: null,
          ocr_error: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await activatePromise;
    expect(cameraStates.at(-1)?.state).toBe("off");

    // OCR/nav-context HTTP errors never flip camera.state to unavailable
    cameraStates.length = 0;
    const okCtx = await client.updateNavContext("sess-race", -10, "normal");
    expect(okCtx).toBe(false);
    const navCall = fetchImpl.mock.calls.find((c) => String(c[0]).includes("/nav-context"));
    expect(JSON.parse(String(navCall?.[1]?.body)).remaining_distance_m).toBe(0);
    await client.setOcrMode("auto", { sessionId: "sess-race", remainingDistanceM: 120, gpsHealth: "normal" });
    expect(cameraStates.some((c) => c.state === "unavailable")).toBe(false);
    expect(syncs).toHaveLength(0);
  });

  it("derives WS URL from apiBaseUrl, guards stale sockets, backs off reconnects, and emits disconnect", () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const cameraEvents: Array<{ state: string; error?: string | null }> = [];
    const disconnectSpy = vi.fn();
    const client = new VisionGatewayClient({
      apiBaseUrl: "https://car.local:8443",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
      onCameraStateChange: (state, error) => cameraEvents.push({ state, error }),
      onVisionEvent: () => {},
      onEventStreamDisconnected: disconnectSpy,
    });

    client.startEventStream();
    expect(sockets[0].url).toBe("wss://car.local:8443/ws/vision/events");

    // Exponential backoff 1s -> 2s -> 5s -> 5s
    sockets[0].onclose?.();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    // Late callback from replaced socket[0] is ignored
    sockets[0].onclose?.();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    sockets[1].onclose?.();
    vi.advanceTimersByTime(2000);
    expect(sockets).toHaveLength(3);

    sockets[2].onclose?.();
    vi.advanceTimersByTime(5000);
    expect(sockets).toHaveLength(4);

    // onopen resets attempt counter back to 1s
    sockets[3].onopen?.();
    sockets[3].onclose?.();
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(5);

    // Invalid camera_state in WS frame is ignored
    sockets[4].onmessage?.({
      data: JSON.stringify({
        session_id: "s1",
        target_revision: 1,
        camera_state: "bogus_state",
        state: "idle",
        frame_available: false,
      }),
    });
    expect(cameraEvents.some((e) => e.state === "bogus_state")).toBe(false);

    client.stopEventStream();
    vi.advanceTimersByTime(10000);
    expect(sockets).toHaveLength(5);
  });
});
