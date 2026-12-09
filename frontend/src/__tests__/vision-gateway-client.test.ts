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
});
