import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Only the browser and external SDK are replaced; the page, reducer and engines run together.
class Element {
  style: Record<string, any> = { setProperty: (key: string, value: string) => { this.style[key] = value; } };
  clientWidth = 1200;
  clientHeight = 800;
  getBoundingClientRect() { return { left: 0, width: this.clientWidth }; }
  classList = { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() };
  children: Element[] = [];
  listeners: Record<string, ((e: any) => void)[]> = {};
  textContent = "";
  private html = "";
  get innerHTML() { return this.html; }
  set innerHTML(value: string) { this.html = value; this.children = []; }
  value = "";
  disabled = false;
  checked = false;
  title = "";
  className = "";
  src = "";
  onerror: ((e: any) => void) | null = null;
  onload: ((e: any) => void) | null = null;
  addEventListener(type: string, fn: (e: any) => void) { (this.listeners[type] ??= []).push(fn); }
  setAttribute() {}
  appendChild(child: Element) { this.children.push(child); }
  click() { if (!this.disabled) this.listeners.click?.forEach(fn => fn({})); }
}

const sdk = vi.hoisted(() => ({ searches: [] as any[], pois: [] as any[], geolocations: [] as any[], sockets: [] as any[], mapClick: null as any, paths: [] as any[] }));
vi.mock("../amap-config", () => ({
  getAmapCredentials: () => ({ key: "", securityKey: "" }),
  saveAmapCredentials: () => {},
  loadAmapSdk: async () => {
    class Overlay {
      constructor(options: any) { if (options?.path) sdk.paths.push(options.path); }
      setMap() {} setPosition() {} setAngle() {} on() {}
    }
    return {
      Map: class { addControl() {} on(type: string, fn: any) { if (type === "click") sdk.mapClick = fn; } panTo() {} setZoomAndCenter() {} setFitView() {} getCenter() { return { getLng: () => 113.5, getLat: () => 22.3 }; } },
      Scale: class {}, ToolBar: class {}, Pixel: class {},
      Marker: Overlay, Polyline: Overlay,
      LngLat: class { constructor(public lon: number, public lat: number) {} },
      Geolocation: class { getCurrentPosition(fn: any) { sdk.geolocations.push(fn); } },
      Driving: class { search(origin: any, dest: any, callback: any) { sdk.searches.push({ origin, dest, callback }); } clear() {} },
      DrivingPolicy: { LEAST_TIME: 0 },
      PlaceSearch: class { searchNearBy(keyword: string, center: any, radius: any, callback: any) { sdk.pois.push({ keyword, callback }); } },
    };
  },
}));

function route(lon = 113.58) {
  return { distance: 1000, time: 100, steps: [{ instruction: "直行", distance: 1000, time: 100, path: [[lon, 22.37], [lon + .01, 22.37]] }] };
}
function poi(name: string, lon = 113.59) {
  return { id: name, name, address: "测试地址", location: { getLng: () => lon, getLat: () => 22.37 } };
}
let elements: Map<string, Element>;
let windowListeners: Record<string, ((e: any) => void)[]>;
const el = (id: string) => elements.get(id)!;
async function boot() {
  await import("../amap-main");
  await Promise.resolve();
}
function preview() {
  el("#btn-use-preset").click();
  sdk.searches.at(-1).callback("complete", { routes: [route()] });
}
function start() { preview(); el("#btn-start-navigation").click(); }
async function startLive(width = 1200) {
  await boot(); el("#btn-mode-live").click();
  el("#workspace-shell").clientWidth = width;
  const { gcj02ToWgs84 } = await import("../coord-transform");
  sdk.sockets.at(-1).onmessage({ data: JSON.stringify({
    device_id: "synthetic", stream_id: "test", sequence: 1,
    ...gcj02ToWgs84(22.37, 113.58), accuracy_m: 5, speed_mps: 10, heading_deg: 90,
    timestamp: new Date().toISOString(), received_at: new Date().toISOString(),
  }) });
  sdk.mapClick({ lnglat: { getLng: () => 113.59, getLat: () => 22.37 } });
  sdk.searches.at(-1).callback("complete", { routes: [route()] });
  el("#btn-start-navigation").click();
}
function stage(name: string, lon = 113.60) {
  el("#input-staged-keyword").value = name;
  el("#btn-staged-search").click();
  sdk.pois.at(-1).callback("complete", { poiList: { pois: [poi(name, lon)] } });
  el("#staged-poi-results").children.at(-1)!.click();
  return sdk.searches.at(-1);
}
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers();
  sdk.sockets = []; sdk.searches = []; sdk.pois = []; sdk.geolocations = []; sdk.paths = []; sdk.mapClick = null;
  elements = new Map();
  windowListeners = {};
  vi.stubGlobal("document", { querySelector: (id: string) => { if (!elements.has(id)) elements.set(id, new Element()); return el(id); }, createElement: () => new Element() });
  vi.stubGlobal("window", { location: { search: "", protocol: "http:", host: "localhost", href: "http://localhost/amap.html" }, localStorage: { getItem: () => null, setItem() {} }, history: { replaceState() {} }, addEventListener(type: string, fn: (e: any) => void) { (windowListeners[type] ??= []).push(fn); } });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ active: false }) })));
  vi.stubGlobal("WebSocket", class { constructor(public url = "") { sdk.sockets.push(this); } close() {} });
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("navigation page integration", () => {
  it.each([490, 640])("clamps a saved split on initial navigation in a %ipx container", async width => {
    window.localStorage.getItem = () => "0.7";
    await startLive(width);
    const ratio = Number(el("#workspace-shell").style["--split-ratio"]);
    expect(width * ratio).toBeGreaterThanOrEqual(239.9);
    expect(width * (1 - ratio) - 10).toBeGreaterThanOrEqual(239.9);
  });
  it("clamps the saved ratio on entering split and restoring from fullscreen at a narrower width", async () => {
    window.localStorage.getItem = () => "0.7";
    await startLive();
    el("#workspace-shell").clientWidth = 640;
    // A resize in fullscreen must also be respected when restoring the map.
    el("#btn-video-fullscreen").click();
    windowListeners.resize.forEach(fn => fn({}));
    el("#btn-video-fullscreen").click();
    const ratio = Number(el("#workspace-shell").style["--split-ratio"]);
    expect(640 * (1 - ratio) - 10).toBeGreaterThanOrEqual(239.9);
  });

  it.each(["pointercancel", "lostpointercapture"])("ends splitter dragging on %s", async event => {
    await startLive();
    const divider = el("#split-divider");
    divider.listeners.pointerdown[0]({ pointerId: 1 });
    windowListeners.pointermove.forEach(fn => fn({ pointerId: 1, clientX: 600 }));
    const before = el("#workspace-shell").style["--split-ratio"];
    (event === "pointercancel" ? windowListeners[event] : divider.listeners[event])?.forEach(fn => fn({ pointerId: 1 }));
    windowListeners.pointermove.forEach(fn => fn({ pointerId: 1, clientX: 800 }));
    expect(el("#workspace-shell").style["--split-ratio"]).toBe(before);
  });
  it.each(["demo", "live"])("uses the next maneuver distance on a long %s route, including recenter", async mode => {
    const { MapCameraController } = await import("../adapters/map-camera-controller");
    const compute = vi.spyOn(MapCameraController.prototype, "computeFollowFrame");
    await boot();
    const { gcj02ToWgs84 } = await import("../coord-transform");
    let sequence = 0;
    const fix = () => sdk.sockets.find((s) => String(s.url).includes("/ws/gps/live"))!.onmessage({ data: JSON.stringify({
      device_id: "synthetic", stream_id: "test", sequence: ++sequence,
      ...gcj02ToWgs84(22.37, 113.58), accuracy_m: 5, speed_mps: 10, heading_deg: 90,
      timestamp: new Date().toISOString(), received_at: new Date().toISOString(),
    }) });
    if (mode === "live") {
      el("#btn-mode-live").click(); fix();
      sdk.mapClick({ lnglat: { getLng: () => 113.60, getLat: () => 22.38 } });
    } else el("#btn-use-preset").click();
    sdk.searches.at(-1).callback("complete", { routes: [{ distance: 4000, time: 400, steps: [
      { instruction: "前方左转", path: [[113.58, 22.37], [113.581, 22.37]] },
      { instruction: "继续直行", path: [[113.581, 22.37], [113.581, 22.40]] },
    ] }] });
    el("#btn-start-navigation").click();
    if (mode === "live") fix(); else vi.advanceTimersByTime(1000);
    const distance = compute.mock.calls.at(-1)![0].distanceToNextManeuverM;
    expect(distance).toBeGreaterThan(0);
    expect(distance).toBeLessThan(150);
    el("#btn-map-overview").click(); el("#btn-map-recenter").click();
    expect(compute.mock.calls.at(-1)![0].distanceToNextManeuverM).toBe(distance);
  });

  it("recenters immediately on the restarted Demo position", async () => {
    const { MapCameraController } = await import("../adapters/map-camera-controller");
    const compute = vi.spyOn(MapCameraController.prototype, "computeFollowFrame");
    await boot(); start(); vi.advanceTimersByTime(10_000);
    el("#btn-demo-restart").click(); el("#btn-map-recenter").click();
    expect(compute.mock.calls.at(-1)![0].vehicleGcj.lon).toBeCloseTo(113.58, 6);
  });
  it.each(["demo", "live"])("previews a chosen POI once the first %s origin arrives", async mode => {
    await boot();
    if (mode === "live") el("#btn-mode-live").click();
    el("#input-poi-keyword").value = "目的地"; el("#btn-text-search").click();
    sdk.pois.at(-1).callback("complete", { poiList: { pois: [poi("目的地")] } });
    el("#poi-results-container").children[0].click();
    if (mode === "demo") {
      sdk.mapClick({ lnglat: { getLng: () => 113.58, getLat: () => 22.37 } });
    } else {
      const frame = { device_id: "synthetic", stream_id: "test", sequence: 1, lat: 22.37, lon: 113.58, accuracy_m: 5, speed_mps: 0, heading_deg: 0, timestamp: new Date().toISOString(), received_at: new Date().toISOString() };
      sdk.sockets.at(-1).onmessage({ data: JSON.stringify(frame) });
      sdk.sockets.at(-1).onmessage({ data: JSON.stringify({ ...frame, sequence: 2 }) });
    }
    expect(sdk.searches).toHaveLength(1);
    sdk.searches[0].callback("complete", { routes: [route()] });
    expect(el("#btn-start-navigation").disabled).toBe(false);
  });

  it("discards speech recognition results after switching mode", async () => {
    let recognition: any;
    (window as any).SpeechRecognition = class {
      constructor() { recognition = this; }
      start() { (this as any).onstart(); }
      stop() {} abort() {}
    };
    await boot(); el("#btn-voice-search").click();
    el("#btn-mode-live").click();
    recognition.onresult({ results: [[{ transcript: "旧模式目的地" }]] });
    expect(sdk.pois).toHaveLength(0);
  });

  it("synchronizes Demo progress into the session repository", async () => {
    const types = await import("../state/navigation-types");
    const repo = types.createInMemorySessionRepository();
    vi.spyOn(types, "createInMemorySessionRepository").mockReturnValue(repo);
    await boot(); start(); vi.advanceTimersByTime(1000);
    const record = await repo.getActiveSession();
    expect((record as any)?.progress?.remainingDistanceM).toBeGreaterThan(0);
    expect((record as any)?.progress?.maneuver?.instruction).toBe("直行");
  });

  it("speaks each navigation instruction once when enabled and cancels on disable", async () => {
    const spoken: string[] = [];
    const cancel = vi.fn();
    (window as any).speechSynthesis = { speak: (utterance: any) => spoken.push(utterance.text), cancel };
    vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(public text: string) {} });
    await boot(); start(); vi.advanceTimersByTime(1000);
    expect(spoken).toHaveLength(0);
    const toggle = el("#toggle-voice-guidance"); toggle.checked = true;
    toggle.listeners.change[0]({});
    vi.advanceTimersByTime(1000);
    expect(spoken).toEqual(["直行"]);
    toggle.checked = false; toggle.listeners.change[0]({});
    expect(cancel).toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(spoken).toEqual(["直行"]);
  });

  it("rejects an SDK route without usable geometry", async () => {
    await boot(); el("#btn-use-preset").click();
    sdk.searches.at(-1).callback("complete", { routes: [{ distance: 1000, time: 100, steps: [] }] });
    expect(el("#btn-start-navigation").disabled).toBe(true);
  });

  it("invalidates the old preview when Demo starts choosing a new origin", async () => {
    await boot(); preview();
    sdk.mapClick({ lnglat: { getLng: () => 113.6, getLat: () => 22.4 } });
    expect(el("#btn-start-navigation").disabled).toBe(true);
    expect(el("#route-result-box").style.display).toBe("none");
  });

  it("discards POI callbacks after switching mode", async () => {
    await boot();
    el("#input-poi-keyword").value = "旧检索"; el("#btn-text-search").click();
    const request = sdk.pois.at(-1);
    el("#btn-mode-live").click();
    request.callback("complete", { poiList: { pois: [poi("旧检索结果")] } });
    expect(el("#poi-results-container").children).toHaveLength(0);
  });

  it("keeps the latest staged route when callbacks finish out of order", async () => {
    await boot(); start(); el("#btn-change-destination").click();
    const old = stage("旧目标");
    const latest = stage("新目标", 113.62);
    latest.callback("complete", { routes: [route(113.62)] });
    old.callback("complete", { routes: [route(113.60)] });
    el("#btn-commit-staged").click();
    expect(el("#active-dest-name").textContent).toBe("新目标");
    expect(sdk.paths.at(-1)[0][0]).toBe(113.62);
  });

  it.each(["paused", "arrived"])("advances HUD after replacing a %s Demo route", async status => {
    await boot(); start();
    if (status === "paused") el("#btn-demo-pause-resume").click();
    else vi.advanceTimersByTime(100_000);
    el("#btn-change-destination").click();
    stage("新目标").callback("complete", { routes: [route(113.60)] });
    el("#btn-commit-staged").click();
    vi.advanceTimersByTime(1000);
    expect(el("#demo-playback-status").textContent).toBe("演示中");
    expect(el("#top-turn-primary").textContent).toContain("直行");
  });

  it("plans a replacement Demo route from the current simulated vehicle", async () => {
    await boot(); start(); vi.advanceTimersByTime(10_000);
    el("#btn-demo-pause-resume").click();
    el("#btn-change-destination").click();
    const request = stage("新目标");
    expect(request.origin.lon).toBeGreaterThan(113.581);
    expect(request.origin.lon).toBeLessThan(113.583);
  });

  it("keeps a new live destination when an old reroute completes late", async () => {
    await boot(); el("#btn-mode-live").click();
    const { gcj02ToWgs84 } = await import("../coord-transform");
    let sequence = 0;
    const fix = (lon: number, lat: number) => {
      const wgs = gcj02ToWgs84(lat, lon);
      sdk.sockets.find((s) => String(s.url).includes("/ws/gps/live"))!.onmessage({ data: JSON.stringify({ device_id: "synthetic", stream_id: "test", sequence: ++sequence, ...wgs, accuracy_m: 5, speed_mps: 10, heading_deg: 90, timestamp: new Date().toISOString(), received_at: new Date().toISOString() }) });
    };
    fix(113.58, 22.37);
    sdk.mapClick({ lnglat: { getLng: () => 113.59, getLat: () => 22.37 } });
    sdk.searches.at(-1).callback("complete", { routes: [route()] });
    el("#btn-start-navigation").click();
    fix(113.58, 22.38); fix(113.58, 22.38); fix(113.58, 22.38);
    const oldRecalc = sdk.searches.at(-1);
    el("#btn-change-destination").click();
    stage("新目标", 113.62).callback("complete", { routes: [route(113.62)] });
    el("#btn-commit-staged").click();
    oldRecalc.callback("complete", { routes: [route(113.58)] });
    await Promise.resolve(); await Promise.resolve();
    expect(el("#active-dest-name").textContent).toBe("新目标");
    expect(sdk.paths.at(-1)[0][0]).toBe(113.62);
  });

  it("ignores a late Demo geolocation after entering live mode", async () => {
    await boot(); el("#btn-locate").click();
    el("#btn-mode-live").click();
    sdk.geolocations[0]("complete", { position: { lng: 113.6, lat: 22.4 } });
    expect(el("#points-status").innerHTML).toContain("等待手机/GNSS");
  });

  it("enters live split on Live Start, toggles video fullscreen, and preserves 2D/3D across overview & recenter (Phase 2)", async () => {
    await boot();
    el("#btn-mode-live").click();
    const { gcj02ToWgs84 } = await import("../coord-transform");
    const wgs = gcj02ToWgs84(22.37, 113.58);
    sdk.sockets.at(-1).onmessage({
      data: JSON.stringify({
        device_id: "synthetic",
        stream_id: "test",
        sequence: 1,
        ...wgs,
        accuracy_m: 5,
        speed_mps: 10,
        heading_deg: 90,
        timestamp: new Date().toISOString(),
        received_at: new Date().toISOString(),
      }),
    });
    sdk.mapClick({ lnglat: { getLng: () => 113.59, getLat: () => 22.37 } });
    sdk.searches.at(-1).callback("complete", { routes: [route()] });
    el("#btn-start-navigation").click();

    // Live Start opens split divider & vision pane
    expect(el("#split-divider").style.display).toBe("flex");
    expect(el("#vision-pane").style.display).toBe("flex");

    // Toggle video fullscreen on & off
    el("#btn-video-fullscreen").click();
    expect(el("#split-divider").style.display).toBe("none");
    expect(el("#vision-pane").style.display).toBe("flex");
    el("#btn-video-fullscreen").click();
    expect(el("#split-divider").style.display).toBe("flex");

    // Switch 3D -> 2D, enter overview, then recenter -> 2D persists
    el("#btn-map-perspective").click();
    expect(el("#btn-map-perspective").textContent).toContain("2D");
    el("#btn-map-overview").click();
    el("#btn-map-recenter").click();
    expect(el("#btn-map-perspective").textContent).toContain("2D");
  });

  it("wires Phase 3 camera prewarm, MJPEG stream, contain bbox projection, OCR OFF clear, first-lock notice, camera fault isolation, and End teardown", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/gps/latest")) {
        return { ok: true, json: async () => ({ active: false }) };
      }
      return {
        ok: true,
        json: async () => ({
          camera_state: url.includes("/release") ? "off" : url.includes("/prewarm") ? "prewarming" : "streaming",
          ocr_control: url.includes("/ocr-control") ? "off" : "auto",
          ocr_active: false,
          ocr_healthy: true,
          vision_state: "idle",
          session_id: "live-1",
          target_revision: 1,
          target_name: "终点",
          frame_width: 1280,
          frame_height: 720,
          rotation_applied_deg: 0,
          error: null,
          ocr_error: null,
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    await boot();
    el("#btn-mode-live").click();
    const { gcj02ToWgs84 } = await import("../coord-transform");
    const wgs = gcj02ToWgs84(22.37, 113.58);
    const gpsWs = sdk.sockets.find((s) => String(s.url).includes("/ws/gps/live"));
    gpsWs.onmessage({
      data: JSON.stringify({
        device_id: "synthetic",
        stream_id: "test",
        sequence: 1,
        ...wgs,
        accuracy_m: 5,
        speed_mps: 10,
        heading_deg: 90,
        timestamp: new Date().toISOString(),
        received_at: new Date().toISOString(),
      }),
    });

    // Live preview triggers camera prewarm without starting video
    sdk.mapClick({ lnglat: { getLng: () => 113.59, getLat: () => 22.37 } });
    sdk.searches.at(-1).callback("complete", { routes: [route()] });
    await Promise.resolve();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/api/vision/prewarm"))).toBe(true);
    expect(el("#vision-video-img").src).toBe("");

    // Start Live -> attaches MJPEG stream and opens Vision WS
    el("#btn-start-navigation").click();
    await Promise.resolve();
    expect(el("#vision-video-img").src).toContain("/video/live.mjpeg");
    const visionWs = sdk.sockets.find((s) => String(s.url).includes("/ws/vision/events"));
    expect(visionWs).toBeTruthy();

    // Set #video-stage size for letterbox math (1000x800, 1280x720 => display 1000x562.5, yOffset 118.75)
    el("#video-stage").clientWidth = 1000;
    el("#video-stage").clientHeight = 800;

    // Stale revision event is ignored
    visionWs.onmessage({
      data: JSON.stringify({
        session_id: "live-1",
        target_revision: 99,
        frame_index: 1,
        timestamp_ms: 100,
        captured_at: "2026-12-09T04:00:00Z",
        state: "locked",
        target_poi_id: "p1",
        target_name: "错误目标",
        bbox: { x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.5 },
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
    expect(el("#vision-bbox-box").style.display).toBe("none");

    // Valid locked event renders green bbox & shows one-time text notice
    visionWs.onmessage({
      data: JSON.stringify({
        session_id: "live-1",
        target_revision: 1,
        frame_index: 2,
        timestamp_ms: 150,
        captured_at: "2026-12-09T04:00:00Z",
        state: "locked",
        target_poi_id: "p1",
        target_name: "百津汤包",
        bbox: { x1: 0.25, y1: 0.0, x2: 0.75, y2: 1.0 },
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
    expect(el("#vision-bbox-box").style.display).toBe("block");
    expect(el("#vision-bbox-box").style.left).toBe("250.0px");
    expect(el("#vision-bbox-box").style.top).toBe("118.8px");
    expect(el("#vision-first-lock-notice").style.display).toBe("block");

    // Manual OCR OFF clears bbox immediately
    el("#btn-ocr-off").click();
    expect(el("#vision-bbox-box").style.display).toBe("none");

    // Camera image error marks camera unavailable while keeping split & video HUD alive (UI-15)
    el("#vision-video-img").onerror?.({});
    expect(el("#vision-placeholder").style.display).toBe("flex");
    expect(el("#video-hud-maneuver").style.display).toBe("block");

    // Confirmed End releases camera & clears img.src
    el("#btn-end-navigation").click();
    el("#btn-confirm-end").click();
    await Promise.resolve();
    expect(el("#vision-video-img").src).toBe("");
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/api/vision/release"))).toBe(true);
  });

  it("never calls Vision endpoints or sets video stream in Demo mode (UI-43)", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ active: false }) }));
    vi.stubGlobal("fetch", fetchMock);
    await boot();
    start();
    await Promise.resolve();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/api/vision/"))).toBe(false);
    expect(el("#vision-video-img").src).toBe("");
    expect(sdk.sockets.some((s) => String(s.url).includes("/ws/vision/events"))).toBe(false);
  });
});
