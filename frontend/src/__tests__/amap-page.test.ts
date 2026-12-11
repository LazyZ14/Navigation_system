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
  inert = false;
  tabIndex = 0;
  isConnected = true;
  focus() { (document as any).activeElement = this; }
  getClientRects() { return this.style.display === "none" ? [] : [{}]; }
  hasAttribute(name: string) { return name === "disabled" ? this.disabled : name in this.attributes; }
  closest() { return null; }
  querySelectorAll() {
    if (this === elements.get("#end-confirm-modal")) return [el("#btn-cancel-end"), el("#btn-confirm-end")];
    if (this === elements.get("#key-modal")) return [el("#input-amap-key"), el("#input-amap-security"), el("#btn-close-modal"), el("#btn-save-key")];
    return [];
  }
  contains(target: Element) { return target === this || this.querySelectorAll().includes(target); }
  attributes: Record<string, string> = {};
  onerror: ((e: any) => void) | null = null;
  onload: ((e: any) => void) | null = null;
  addEventListener(type: string, fn: (e: any) => void) { (this.listeners[type] ??= []).push(fn); }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  getAttribute(name: string) { return this.attributes[name] ?? null; }
  removeAttribute(name: string) {
    delete this.attributes[name];
    if (name === "src") this.src = "";
  }
  appendChild(child: Element) { this.children.push(child); }
  click() { if (!this.disabled) this.listeners.click?.forEach(fn => fn({})); }
}

const sdk = vi.hoisted(() => ({ searches: [] as any[], pois: [] as any[], geolocations: [] as any[], sockets: [] as any[], mapClick: null as any, paths: [] as any[], failScale: false, loadGate: null as Promise<void> | null }));
vi.mock("../amap-config", () => ({
  getAmapCredentials: () => ({ key: "", securityKey: "" }),
  saveAmapCredentials: () => {},
  loadAmapSdk: async () => {
    if (sdk.loadGate) await sdk.loadGate;
    class Overlay {
      constructor(options: any) { if (options?.path) sdk.paths.push(options.path); }
      setMap() {} setPosition() {} setAngle() {} on() {}
    }
    return {
      Map: class { addControl() {} on(type: string, fn: any) { if (type === "click") sdk.mapClick = fn; } panTo() {} setZoomAndCenter() {} setFitView() {} getCenter() { return { getLng: () => 113.5, getLat: () => 22.3 }; } },
      Scale: class { constructor() { if (sdk.failScale) throw new Error("synthetic Scale failure"); } }, ToolBar: class {}, Pixel: class {},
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
let savedSession: any = null;
let navigationFailure = false;
let discoveryGate: Promise<void> | null = null;
let stateGate: Promise<void> | null = null;
let routeGate: Promise<void> | null = null;
let createFailure = false;
let endFailure = false;
let lostCreateResponse = false;
let lostEndResponse = false;
async function flush() { for (let i = 0; i < 50; i++) await Promise.resolve(); }
function navigationFetch(url: string, init?: RequestInit): any {
  if (navigationFailure || (createFailure && init?.method === 'POST' && !url.endsWith('/end')) || (endFailure && url.endsWith('/end'))) return {ok: false, status: 503};
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (!init?.method) return savedSession ? {ok: true, status: 200, json: async () => structuredClone(savedSession)} : {ok: true, status: 204};
  if (init.method === 'POST' && !url.endsWith('/end')) savedSession = {...body, session_id: body.mode + '-1', revision: 1, target_revision: 1, lifecycle_state: 'navigating', demo_distance_m: 0, ocr_control: 'auto', progress: {remaining_distance_m: null, eta_seconds: null, maneuver: null}};
  else {
    if (!savedSession || body.expected_revision !== savedSession.revision) return {ok: false, status: 409};
    if (url.endsWith('/route') && savedSession.destination.poi_id !== body.destination.poi_id) savedSession.target_revision++;
    savedSession = {...savedSession, ...body, revision: savedSession.revision + 1};
    if (url.endsWith('/end')) { const ended = {...savedSession, lifecycle_state: 'ended'}; savedSession = null; if (lostEndResponse) throw new TypeError("lost end response"); return {ok: true, status: 200, json: async () => ended}; }
  }
  if (lostCreateResponse && init.method === "POST") throw new TypeError("lost create response");
  return {ok: true, status: 200, json: async () => structuredClone(savedSession)};
}
async function boot() {
  const originalFetch = fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes('/api/navigation/sessions')) return originalFetch(input, init);
    if (stateGate && init?.method === 'PATCH') return stateGate.then(() => navigationFetch(url, init));
    if (routeGate && init?.method === 'PUT') return routeGate.then(() => navigationFetch(url, init));
    if (discoveryGate && !init?.method) return discoveryGate.then(() => navigationFetch(url, init));
    return Promise.resolve(navigationFetch(url, init));
  });
  await import("../amap-main");
  await flush();
}
function preview() {
  el("#btn-use-preset").click();
  sdk.searches.at(-1).callback("complete", { routes: [route()] });
}
async function start() { preview(); el("#btn-start-navigation").click(); await flush(); }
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
  el("#btn-start-navigation").click(); await flush();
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
  sdk.loadGate = null; sdk.failScale = false; discoveryGate = null; stateGate = null; routeGate = null;
  savedSession = null; navigationFailure = false; createFailure = false; endFailure = false; lostCreateResponse = false; lostEndResponse = false;
  elements = new Map();
  windowListeners = {};
  vi.stubGlobal("document", { activeElement: null, addEventListener() {}, removeEventListener() {}, querySelector: (id: string) => { if (!elements.has(id)) elements.set(id, new Element()); return el(id); }, createElement: () => new Element() });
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
    el("#btn-start-navigation").click(); await flush();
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
    await boot(); await start(); vi.advanceTimersByTime(10_000);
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
    await boot(); await start(); vi.advanceTimersByTime(5000); await flush();
    expect(savedSession.progress.remaining_distance_m).toBeGreaterThan(0);
    expect(savedSession.progress.maneuver.instruction).toBe("直行");
  });

  it("speaks each navigation instruction once when enabled and cancels on disable", async () => {
    const spoken: string[] = [];
    const cancel = vi.fn();
    (window as any).speechSynthesis = { speak: (utterance: any) => spoken.push(utterance.text), cancel };
    vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(public text: string) {} });
    await boot(); await start(); vi.advanceTimersByTime(1000);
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
    await boot(); await start(); el("#btn-change-destination").click();
    const old = stage("旧目标");
    const latest = stage("新目标", 113.62);
    latest.callback("complete", { routes: [route(113.62)] });
    old.callback("complete", { routes: [route(113.60)] });
    el("#btn-commit-staged").click(); await flush();
    expect(el("#active-dest-name").textContent).toBe("新目标");
    expect(sdk.paths.at(-1)[0][0]).toBe(113.62);
  });

  it.each(["paused", "arrived"])("advances HUD after replacing a %s Demo route", async status => {
    await boot(); await start();
    if (status === "paused") el("#btn-demo-pause-resume").click();
    else vi.advanceTimersByTime(100_000);
    el("#btn-change-destination").click();
    stage("新目标").callback("complete", { routes: [route(113.60)] });
    el("#btn-commit-staged").click(); await flush();
    vi.advanceTimersByTime(1000);
    expect(el("#demo-playback-status").textContent).toBe("演示中");
    expect(el("#top-turn-primary").textContent).toContain("直行");
  });

  it("plans a replacement Demo route from the current simulated vehicle", async () => {
    await boot(); await start(); vi.advanceTimersByTime(10_000);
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
    el("#btn-start-navigation").click(); await flush();
    fix(113.58, 22.38); fix(113.58, 22.38); fix(113.58, 22.38);
    const oldRecalc = sdk.searches.at(-1);
    el("#btn-change-destination").click();
    stage("新目标", 113.62).callback("complete", { routes: [route(113.62)] });
    el("#btn-commit-staged").click(); await flush();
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
    el("#btn-start-navigation").click(); await flush();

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

    // Start Live -> does NOT attach MJPEG before activate confirms streaming (avoids startup 503 race)
    el("#btn-start-navigation").click(); await flush();
    await flush();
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
    el("#btn-confirm-end").click(); await flush();
    await Promise.resolve();
    expect(el("#vision-video-img").src).toBe("");
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/api/vision/release"))).toBe(true);
  });

  it("never calls Vision endpoints or sets video stream in Demo mode (UI-43)", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ active: false }) }));
    vi.stubGlobal("fetch", fetchMock);
    await boot();
    await start();
    await Promise.resolve();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/api/vision/"))).toBe(false);
    expect(el("#vision-video-img").src).toBe("");
    expect(sdk.sockets.some((s) => String(s.url).includes("/ws/vision/events"))).toBe(false);
  });

  it("clears locked bbox on camera drop, auto-recovers MJPEG on streaming, and preserves fullscreen stream (UI-15, UI-39)", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/gps/latest")) return { ok: true, json: async () => ({ active: false }) };
      return {
        ok: true,
        json: async () => ({
          camera_state: url.includes("/release") ? "off" : "streaming",
          ocr_control: "auto",
          ocr_active: true,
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
    const gpsWs = sdk.sockets.find((s) => String(s.url).includes("/ws/gps/live"));
    gpsWs.onmessage({
      data: JSON.stringify({
        device_id: "synthetic", stream_id: "test", sequence: 1,
        ...gcj02ToWgs84(22.37, 113.58), accuracy_m: 5, speed_mps: 10, heading_deg: 90,
        timestamp: new Date().toISOString(), received_at: new Date().toISOString(),
      }),
    });
    sdk.mapClick({ lnglat: { getLng: () => 113.59, getLat: () => 22.37 } });
    sdk.searches.at(-1).callback("complete", { routes: [route()] });
    el("#btn-start-navigation").click(); await flush();
    await flush();

    const firstStreamSrc = el("#vision-video-img").src;
    expect(firstStreamSrc).toContain("/video/live.mjpeg");
    el("#video-stage").clientWidth = 1000;
    el("#video-stage").clientHeight = 800;

    const visionWs = sdk.sockets.find((s) => String(s.url).includes("/ws/vision/events"));
    const lockedPayload = (rev: number, frameIdx: number, name = "百津汤包") => JSON.stringify({
      session_id: "live-1", target_revision: rev, frame_index: frameIdx, timestamp_ms: frameIdx * 100,
      captured_at: "2026-12-09T04:00:00Z", state: "locked", target_poi_id: "p1", target_name: name,
      bbox: { x1: 0.25, y1: 0.0, x2: 0.75, y2: 1.0 },
      frame_width: 1280, frame_height: 720, rotation_applied_deg: 0, frame_available: true,
      camera_state: "streaming", ocr_control: "auto", ocr_active: true, ocr_healthy: true,
    });
    visionWs.onmessage({ data: lockedPayload(1, 1) });
    expect(el("#vision-bbox-box").style.display).toBe("block");

    // Fullscreen preserves src & WS count, keeps OCR mode, and reprojects bbox
    const wsCountBefore = sdk.sockets.filter((s) => String(s.url).includes("/ws/vision/events")).length;
    el("#video-stage").clientWidth = 1280;
    el("#video-stage").clientHeight = 720;
    el("#btn-video-fullscreen").click();
    expect(el("#vision-video-img").src).toBe(firstStreamSrc);
    expect(sdk.sockets.filter((s) => String(s.url).includes("/ws/vision/events")).length).toBe(wsCountBefore);
    expect(el("#vision-bbox-box").style.left).toBe("320.0px");
    el("#btn-video-fullscreen").click();

    // Camera error while locked MUST hide bbox immediately, detach src, and keep video HUD alive
    el("#vision-video-img").onerror?.({});
    expect(el("#vision-bbox-box").style.display).toBe("none");
    expect(el("#vision-video-img").src).toBe("");
    expect(el("#vision-placeholder").style.display).toBe("flex");
    expect(el("#video-hud-maneuver").style.display).toBe("block");

    // Recovery event re-attaches MJPEG with a fresh URL
    vi.advanceTimersByTime(5);
    visionWs.onmessage({ data: lockedPayload(1, 2) });
    expect(el("#vision-video-img").src).toContain("/video/live.mjpeg");
    expect(el("#vision-video-img").src).not.toBe(firstStreamSrc);
    expect(el("#vision-bbox-box").style.display).toBe("block");
  });

  it("handles UI-20 staged target commit, UI-28 first-lock dedupe/dismiss, UI-24 preview release, and UI-25/29 OCR & stale sync", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/gps/latest")) return { ok: true, json: async () => ({ active: false }) };
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      return {
        ok: true,
        json: async () => ({
          camera_state: url.includes("/release") ? "off" : url.includes("/prewarm") ? "prewarming" : "streaming",
          ocr_control: body.control ?? "auto",
          ocr_active: body.control === "on",
          ocr_healthy: true,
          vision_state: "idle",
          session_id: "live-1",
          target_revision: body.target_revision ?? 1,
          target_name: body.target?.name ?? "终点",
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
    let seq = 0;
    const sendFix = (lon: number, lat: number, acc = 5) => {
      const ws = sdk.sockets.filter((s) => String(s.url).includes("/ws/gps/live")).at(-1)!;
      ws.onmessage({
        data: JSON.stringify({
          device_id: "synthetic", stream_id: "test", sequence: ++seq,
          ...gcj02ToWgs84(lat, lon), accuracy_m: acc, speed_mps: 10, heading_deg: 90,
          timestamp: new Date().toISOString(), received_at: new Date().toISOString(),
        }),
      });
    };
    sendFix(113.58, 22.37);
    sdk.mapClick({ lnglat: { getLng: () => 113.59, getLat: () => 22.37 } });
    sdk.searches.at(-1).callback("complete", { routes: [route()] });
    await flush();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/api/vision/prewarm"))).toBe(true);

    // Leaving Live preview to Demo releases prewarmed camera (UI-24)
    el("#btn-mode-demo").click();
    await Promise.resolve();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/api/vision/release"))).toBe(true);

    // Return to Live and start navigation
    fetchMock.mockClear();
    el("#btn-mode-live").click();
    sendFix(113.58, 22.37);
    sdk.mapClick({ lnglat: { getLng: () => 113.59, getLat: () => 22.37 } });
    sdk.searches.at(-1).callback("complete", { routes: [route()] });
    el("#btn-start-navigation").click(); await flush();
    await flush();

    const visionWs = sdk.sockets.find((s) => String(s.url).includes("/ws/vision/events"));
    el("#video-stage").clientWidth = 1000;
    el("#video-stage").clientHeight = 800;

    // First lock rev 1 -> auto-dismisses after 3000ms -> transient lost -> relock rev 1 does NOT repeat toast (UI-28)
    const lockEvent = (rev: number, frameIdx: number, state: "locked" | "lost", name = "百津汤包") => JSON.stringify({
      session_id: "live-1", target_revision: rev, frame_index: frameIdx, timestamp_ms: frameIdx * 100,
      captured_at: "2026-12-09T04:00:00Z", state, target_poi_id: "p1", target_name: name,
      bbox: state === "locked" ? { x1: 0.25, y1: 0.0, x2: 0.75, y2: 1.0 } : null,
      frame_width: 1280, frame_height: 720, rotation_applied_deg: 0, frame_available: true,
      camera_state: "streaming", ocr_control: "auto", ocr_active: true, ocr_healthy: true,
    });
    visionWs.onmessage({ data: lockEvent(1, 1, "locked") });
    expect(el("#vision-first-lock-notice").style.display).toBe("block");
    vi.advanceTimersByTime(3000);
    expect(el("#vision-first-lock-notice").style.display).toBe("none");

    visionWs.onmessage({ data: lockEvent(1, 2, "lost") });
    visionWs.onmessage({ data: lockEvent(1, 3, "locked") });
    expect(el("#vision-first-lock-notice").style.display).toBe("none");

    // Switch ON -> AUTO passes nav context (session_id & gps_health) and clears stale bbox; ARIA updates
    el("#btn-ocr-on").click();
    expect(el("#btn-ocr-on").getAttribute("aria-pressed")).toBe("true");
    el("#btn-ocr-auto").click();
    expect(el("#vision-bbox-box").style.display).toBe("none");
    const ocrCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes("/api/vision/ocr-control"));
    const lastOcrBody = JSON.parse(String(ocrCalls.at(-1)?.[1]?.body));
    expect(lastOcrBody.control).toBe("auto");
    expect(lastOcrBody.session_id).toBe("live-1");

    // Staged destination change keeps active target until commit, then updates backend target rev 2 & clears bbox (UI-20)
    visionWs.onmessage({ data: lockEvent(1, 4, "locked") });
    expect(el("#vision-bbox-box").style.display).toBe("block");
    el("#btn-change-destination").click();
    stage("芙蓉餐馆", 113.62).callback("complete", { routes: [route(113.62)] });
    expect(el("#vision-bbox-box").style.display).toBe("block");
    el("#btn-commit-staged").click(); await flush();
    await flush();
    expect(el("#vision-bbox-box").style.display).toBe("none");
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/api/vision/target") && JSON.parse(String(c[1]?.body)).target_revision === 2)).toBe(true);

    // Locking rev 2 triggers fresh first-lock notice
    visionWs.onmessage({ data: lockEvent(2, 5, "locked", "芙蓉餐馆") });
    expect(el("#vision-first-lock-notice").style.display).toBe("block");
    expect(el("#vision-first-lock-notice").textContent).toContain("芙蓉餐馆");

    // GPS unavailable (>10s heartbeat) syncs /api/vision/nav-context & marks BOTH map bar and video HUD stale (UI-29)
    vi.advanceTimersByTime(11_000);
    expect(el("#top-turn-secondary").textContent).toContain("定位不可用");
    expect(el("#video-hud-stale-badge").style.display).toBe("inline-flex");
    expect(
      fetchMock.mock.calls.some(
        (c) => String(c[0]).includes("/api/vision/nav-context") && JSON.parse(String(c[1]?.body)).gps_health === "unavailable",
      ),
    ).toBe(true);
  });

  it("prevents DOM XSS on POI search/status and keeps collapsed drawer inert with ARIA attributes", async () => {
    await boot();
    expect(el("#control-panel").inert).toBe(false);

    // Search with XSS payload must NOT inject unescaped HTML into #poi-results-container
    el("#input-poi-keyword").value = "<img src=x onerror=alert(1)>";
    el("#btn-text-search").click();
    expect(el("#poi-results-container").innerHTML).not.toContain("<img");

    sdk.pois.at(-1).callback("complete", { poiList: { pois: [poi("<script>evil()</script>")] } });
    expect(el("#poi-results-container").children).toHaveLength(1);
    expect(el("#poi-results-container").children[0].innerHTML).not.toContain("<script>");

    // Collapsing drawer marks it aria-hidden & inert
    el("#btn-drawer-collapse").click();
    expect(el("#control-panel").getAttribute("aria-hidden")).toBe("true");
    expect(el("#control-panel").inert).toBe(true);
  });
});


describe('Phase 4 session recovery', () => {
  it('keeps recovery visible while backend unavailable and recovers with Retry', async () => {
    navigationFailure = true;
    await boot();
    expect(el('#session-status').textContent).toContain('恢复');
    expect(el('#btn-start-navigation').disabled).toBe(true);
    navigationFailure = false;
    el('#btn-session-retry').click(); await flush();
    expect(el('#session-recovery').style.display).toBe('none');
  });
  it('does not enter navigation when create is rejected', async () => {
    await boot(); createFailure = true; await start();
    expect(el('#demo-playback-bar').style.display).toBe('none');
    expect(savedSession).toBeNull();
  });
  it('keeps navigation when confirmed End cannot reach backend', async () => {
    await boot(); await start(); endFailure = true;
    el('#btn-end-navigation').click(); el('#btn-confirm-end').click(); await flush();
    expect(savedSession).not.toBeNull();
    expect(el('#demo-playback-bar').style.display).toBe('flex');
  });
  it('restores saved Demo paused without planning or calling Vision', async () => {
    await boot(); await start(); vi.advanceTimersByTime(5000); await flush();
    const distance = savedSession.demo_distance_m;
    windowListeners.beforeunload?.forEach(fn => fn({}));
    vi.resetModules();
    await boot();
    expect(el('#demo-playback-status').textContent).toBe('已暂停');
    const searches = sdk.searches.length;
    vi.advanceTimersByTime(1000);
    expect(savedSession.demo_distance_m).toBe(distance);
    expect(sdk.searches.length).toBe(searches);
    expect(el('#vision-pane').style.display).toBe('none');
  });
});

it('restores live split with stale guidance until fresh GPS, independently of the URL mode', async () => {
  await startLive();
  const expected = savedSession.session_id;
  windowListeners.beforeunload?.forEach(fn => fn({})); vi.resetModules();
  await boot();
  expect(savedSession.session_id).toBe(expected);
  expect(el('#split-divider').style.display).toBe('flex');
  expect(el('#top-turn-secondary').textContent).toContain('定位不可用');
  expect(el('#btn-mode-demo').disabled).toBe(true);
});

it('resyncs another tab route revision before accepting GPS after reconnect', async () => {
  await startLive();
  const socket = sdk.sockets.find(s => String(s.url).includes('/ws/gps/live'));
  socket.onclose();
  savedSession.destination.name = '另一个标签的新目的地'; savedSession.revision++;
  el('#btn-session-retry').click(); await flush();
  expect(el('#active-dest-name').textContent).toBe('另一个标签的新目的地');
  expect(el('#split-divider').style.display).toBe('flex');
});

it('updates the page from the authoritative session after a conflicting route commit', async () => {
  await boot(); await start();
  el('#btn-change-destination').click();
  stage('本页目标').callback('complete', {routes: [route(113.62)]});
  savedSession.revision++; savedSession.destination.name = '权威目标';
  el('#btn-commit-staged').click(); await flush();
  expect(el('#active-dest-name').textContent).not.toBe('本页目标');
  el('#btn-session-retry').click(); await flush();
  expect(el('#active-dest-name').textContent).toBe('权威目标');
});



it('discovers a confirmed create after losing its response instead of creating twice', async () => {
  await boot(); lostCreateResponse = true; await start();
  const id = savedSession.session_id;
  expect(el('#session-recovery').style.display).toBe('flex');
  el('#btn-session-retry').click(); await flush();
  expect(savedSession.session_id).toBe(id);
  expect(el('#demo-playback-status').textContent).toBe('已暂停');
});
it('does not resurrect navigation after losing the End response', async () => {
  await boot(); await start(); lostEndResponse = true;
  el('#btn-end-navigation').click(); el('#btn-confirm-end').click(); await flush();
  expect(savedSession).toBeNull();
  el('#btn-session-retry').click(); await flush();
  expect(el('#demo-playback-bar').style.display).toBe('none');
  expect(el('#session-recovery').style.display).toBe('none');
});


it('starts idle Live GPS after delayed empty discovery finishes after map init', async () => {
  window.location.search = '?mode=live';
  let release!: () => void;
  discoveryGate = new Promise<void>(resolve => {release = resolve;});
  await boot();
  expect(sdk.sockets).toHaveLength(0);
  release(); await flush();
  expect(sdk.sockets.some(s => String(s.url).includes('/ws/gps/live'))).toBe(true);
});
it('allows map retry after a plugin constructor failed during mount', async () => {
  sdk.failScale = true; await boot();
  expect(el('#map-fault').style.display).toBe('flex');
  sdk.failScale = false; el('#btn-map-retry').click(); await flush();
  expect(el('#map-fault').style.display).toBe('none');
  expect(sdk.mapClick).toBeTypeOf('function');
});
it('starts on a LAN HTTP context without crypto.randomUUID', async () => {
  vi.stubGlobal('crypto', {getRandomValues: (values: Uint8Array) => {values.fill(7); return values;}});
  await boot(); await start();
  expect(savedSession).not.toBeNull();
});

it('locks staged cancellation while the acknowledged route commit is pending', async () => {
  await boot(); await start();
  el('#btn-change-destination').click();
  stage('提交中的目标').callback('complete', {routes: [route(113.62)]});
  el('#btn-commit-staged').click();
  expect(el('#btn-cancel-staged').disabled).toBe(true);
  el('#btn-cancel-staged').click(); await flush();
  expect(el('#active-dest-name').textContent).toBe('提交中的目标');
  expect(savedSession.destination.name).toBe('提交中的目标');
});

it('flushes user OCR changes immediately after an in-flight heartbeat completes', async () => {
  await startLive();
  let release!: () => void;
  stateGate = new Promise<void>(resolve => {release = resolve;});
  vi.advanceTimersByTime(5000); await flush();
  el('#btn-ocr-off').click();
  stateGate = null; release(); await flush();
  expect(savedSession.ocr_control).toBe('off');
});

it('keeps a resumed restored Demo playing when the delayed map becomes ready', async () => {
  let release!: () => void;
  sdk.loadGate = new Promise<void>(resolve => {release = resolve;});
  savedSession = {session_id: 'demo-1', revision: 1, target_revision: 1, mode: 'demo', lifecycle_state: 'paused_demo', demo_distance_m: 50, ocr_control: 'auto',
    destination: {poi_id: 'test', name: '保存的终点', position: {lat: 22.3, lon: 113.6}}, route_id: 'saved-route',
    route: {path: [{lat: 22.3, lon: 113.5}, {lat: 22.3, lon: 113.6}], steps: [{index: 0, instruction: '直行', start_distance_m: 0, end_distance_m: 10000}], total_distance_m: 10000, total_duration_s: 1000},
    progress: {remaining_distance_m: 9950, eta_seconds: 995, maneuver: null}};
  await boot(); el('#btn-demo-pause-resume').click(); await flush();
  expect(el('#demo-playback-status').textContent).toBe('演示中');
  release(); await flush(); vi.advanceTimersByTime(1000); await flush();
  expect(el('#demo-playback-status').textContent).toBe('演示中');
  expect(el('#top-turn-primary').textContent).toContain('直行');
});

describe('Phase 4 review regression fixes', () => {
  it('B1: preserves route preview across create failure recovery retry and Live ws.onopen reconnect', async () => {
    await boot();
    createFailure = true;
    await start();
    expect(el('#session-recovery').style.display).toBe('flex');
    expect(el('#btn-start-navigation').disabled).toBe(true);

    // Retry discovery while idle: MUST retain preview so Start succeeds next!
    createFailure = false;
    el('#btn-session-retry').click();
    await flush();
    expect(el('#session-recovery').style.display).toBe('none');
    expect(el('#btn-start-navigation').disabled).toBe(false);
    el('#btn-start-navigation').click();
    await flush();
    expect(savedSession).not.toBeNull();
    expect(el('#demo-playback-bar').style.display).toBe('flex');

    // Clean end, switch to Live preview, and fire ws.onopen() -> preview must stay ready to start
    el('#btn-end-navigation').click();
    el('#btn-confirm-end').click();
    await flush();
    el('#btn-mode-live').click();
    const { gcj02ToWgs84 } = await import('../coord-transform');
    const liveWs = sdk.sockets.filter((s) => String(s.url).includes('/ws/gps/live')).at(-1)!;
    liveWs.onmessage({
      data: JSON.stringify({
        device_id: 'synthetic', stream_id: 'test', sequence: 1,
        ...gcj02ToWgs84(22.37, 113.58), accuracy_m: 5, speed_mps: 10, heading_deg: 90,
        timestamp: new Date().toISOString(), received_at: new Date().toISOString(),
      }),
    });
    sdk.mapClick({ lnglat: { getLng: () => 113.59, getLat: () => 22.37 } });
    sdk.searches.at(-1).callback('complete', { routes: [route()] });
    expect(el('#btn-start-navigation').disabled).toBe(false);

    await liveWs.onopen?.();
    await flush();
    expect(el('#btn-start-navigation').disabled).toBe(false);
    el('#btn-start-navigation').click();
    await flush();
    expect(savedSession?.mode).toBe('live');
  });

  it('B2: off-route reroute overlapping with 5s state heartbeat does not poison repository or freeze navigation', async () => {
    await startLive();
    const { gcj02ToWgs84 } = await import('../coord-transform');
    const liveWs = sdk.sockets.filter((s) => String(s.url).includes('/ws/gps/live')).at(-1)!;
    let releaseRoute!: () => void;
    routeGate = new Promise<void>((r) => { releaseRoute = r; });

    // Send 3 off-route fixes (>50m south) to trigger recalculation
    for (let i = 2; i <= 4; i++) {
      liveWs.onmessage({
        data: JSON.stringify({
          device_id: 'synthetic', stream_id: 'test', sequence: i,
          ...gcj02ToWgs84(22.365, 113.58), accuracy_m: 5, speed_mps: 10, heading_deg: 90,
          timestamp: new Date().toISOString(), received_at: new Date().toISOString(),
        }),
      });
    }
    // Complete driving search -> updateRoute starts and hangs on routeGate
    sdk.searches.at(-1).callback('complete', { routes: [route(113.58)] });
    await Promise.resolve();

    // Overlap a 5s progress heartbeat while updateRoute is in-flight
    vi.advanceTimersByTime(5000);
    await Promise.resolve();

    routeGate = null;
    releaseRoute();
    await flush();

    // Repository must NOT enter sessionFault; recovery stays hidden & subsequent heartbeat updates revision
    expect(el('#session-recovery').style.display).toBe('none');
    const revBefore = savedSession.revision;
    vi.advanceTimersByTime(5000);
    await flush();
    expect(savedSession.revision).toBe(revBefore + 1);
  });

  it('M1 + M7 + M9 + M12: releases Vision on expired remote Live, preserves fresh GPS on start, syncs Demo restart, honors target_revision, and fences activate().then()', async () => {
    const visionCalls: { url: string; body: any }[] = [];
    let releaseSlowActivate!: () => void;
    let markActivateStarted!: () => void;
    let activateStarted = new Promise<void>((r) => { markActivateStarted = r; });
    let holdActivate = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/gps/latest')) return { ok: true, json: async () => ({ active: false }) };
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      visionCalls.push({ url, body });
      if (holdActivate && url.includes('/api/vision/activate')) {
        markActivateStarted();
        return new Promise((resolve) => {
          releaseSlowActivate = () => resolve({
            ok: true,
            json: async () => ({ camera_state: 'streaming', ocr_control: 'auto', ocr_active: false, ocr_healthy: true, vision_state: 'idle', session_id: body.session_id, target_revision: body.target_revision, target_name: '终点', frame_width: 1280, frame_height: 720, rotation_applied_deg: 0, error: null, ocr_error: null }),
          });
        });
      }
      return {
        ok: true,
        json: async () => ({ camera_state: url.includes('/release') ? 'off' : 'streaming', ocr_control: body.control ?? 'auto', ocr_active: false, ocr_healthy: true, vision_state: 'idle', session_id: 'live-1', target_revision: body.target_revision ?? 1, target_name: '终点', frame_width: 1280, frame_height: 720, rotation_applied_deg: 0, error: null, ocr_error: null }),
      };
    }));

    // M7 fresh Live Start MUST preserve normal GPS & not flash 定位不可用 on turn bar
    await startLive();
    expect(el('#top-turn-secondary').textContent).not.toContain('定位不可用');

    // M9 staged change with SAME poi_id keeps server-returned target_revision = 1 (not 2)
    el('#btn-change-destination').click();
    el('#input-staged-keyword').value = '地图选点终点';
    el('#btn-staged-search').click();
    const { gcj02ToWgs84 } = await import('../coord-transform');
    const sameGcjPos = { getLng: () => 113.59, getLat: () => 22.37 };
    sdk.pois.at(-1).callback('complete', {
      poiList: { pois: [{ id: savedSession.destination.poi_id, name: '地图选点终点', address: '同目标', location: sameGcjPos }] },
    });
    el('#staged-poi-results').children.at(-1)!.click();
    sdk.searches.at(-1).callback('complete', { routes: [route(113.59)] });
    visionCalls.length = 0;
    el('#btn-commit-staged').click();
    await flush();
    const targetCall = visionCalls.find((c) => c.url.includes('/api/vision/target'));
    expect(targetCall?.body?.target_revision).toBe(1);

    // M1 remote Live expiration in recoverSession releases Vision camera
    const expiredLiveId = savedSession.session_id;
    savedSession = null;
    visionCalls.length = 0;
    el('#btn-session-retry').click();
    await flush();
    expect(visionCalls.some((c) => c.url.includes('/api/vision/release') && c.body?.session_id === expiredLiveId)).toBe(true);

    // M12 Ending navigation while slow activate() is in-flight prevents follow-up ocr-control / nav-context calls
    holdActivate = true;
    visionCalls.length = 0;
    const liveWs = sdk.sockets.filter((s) => String(s.url).includes('/ws/gps/live')).at(-1)!;
    liveWs.onmessage({
      data: JSON.stringify({
        device_id: 'synthetic', stream_id: 'test', sequence: 99,
        ...gcj02ToWgs84(22.37, 113.58), accuracy_m: 5, speed_mps: 10, heading_deg: 90,
        timestamp: new Date().toISOString(), received_at: new Date().toISOString(),
      }),
    });
    sdk.mapClick({ lnglat: { getLng: () => 113.59, getLat: () => 22.37 } });
    sdk.searches.at(-1).callback('complete', { routes: [route()] });
    el('#btn-start-navigation').click();
    await activateStarted;
    el('#btn-end-navigation').click();
    el('#btn-confirm-end').click();
    await flush();
    expect(savedSession).toBeNull();
    visionCalls.length = 0;
    releaseSlowActivate();
    await flush();
    expect(visionCalls.some((c) => c.url.includes('/api/vision/ocr-control') || c.url.includes('/api/vision/nav-context'))).toBe(false);

    // M7 restored Demo restart syncs demo_distance_m = 0 AND remaining_distance_m > 0
    windowListeners.beforeunload?.forEach((fn) => fn({}));
    vi.resetModules();
    savedSession = {
      session_id: 'demo-restored', revision: 3, target_revision: 1, mode: 'demo',
      lifecycle_state: 'arrived_nearby', demo_distance_m: 1000, ocr_control: 'auto',
      destination: { poi_id: 'p1', name: '测试终点', position: { lat: 22.3, lon: 113.6 } },
      route_id: 'r1',
      route: { path: [{ lat: 22.3, lon: 113.5 }, { lat: 22.3, lon: 113.6 }], steps: [{ index: 0, instruction: '直行', start_distance_m: 0, end_distance_m: 1000 }], total_distance_m: 1000, total_duration_s: 100 },
      progress: { remaining_distance_m: 0, eta_seconds: 0, maneuver: { instruction: '直行', next_instruction: null, distance_m: 0, step_index: 0 } },
    };
    await boot();
    expect(el('#demo-playback-status').textContent).toBe('已到达');
    el('#btn-demo-restart').click();
    await flush();
    expect(savedSession.lifecycle_state).toBe('navigating');
    expect(savedSession.demo_distance_m).toBe(0);
    expect(savedSession.progress.remaining_distance_m).toBeGreaterThan(0);
  });

  it('M13 + M14 + m7: places banners outside #map-pane below modal z-index, gates buttons during fault, and cleans up on pagehide', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const root = path.resolve(__dirname, '../..');
    const html = fs.readFileSync(path.join(root, 'amap.html'), 'utf-8');
    const css = fs.readFileSync(path.join(root, 'src/amap-style.css'), 'utf-8');

    const mapPaneEnd = html.indexOf('id="split-divider"');
    expect(html.indexOf('id="session-recovery"')).toBeGreaterThan(mapPaneEnd);
    expect(html.indexOf('id="map-fault"')).toBeGreaterThan(mapPaneEnd);
    expect(html.indexOf('id="reroute-status"')).toBeGreaterThan(mapPaneEnd);
    expect(html).toContain('<span id="map-fault-text" role="alert"');
    expect(html).toContain('<span id="reroute-status-text" role="alert"');
    const bannerZ = Number(css.match(/\.recovery-banner[^}]*z-index:\s*(\d+)/)?.[1] ?? 999);
    const modalZ = Number(css.match(/\.modal-overlay[^}]*z-index:\s*(\d+)/)?.[1] ?? 100);
    expect(bannerZ).toBeLessThan(modalZ);

    // Outage disables playback/change-destination buttons & updates Demo status text from 演示中 to 已暂停
    await boot();
    await start();
    expect(el('#demo-playback-status').textContent).toBe('演示中');
    navigationFailure = true;
    vi.advanceTimersByTime(5000);
    await flush();
    expect(el('#session-recovery').style.display).toBe('flex');
    expect(el('#btn-demo-pause-resume').disabled).toBe(true);
    expect(el('#btn-demo-restart').disabled).toBe(true);
    expect(el('#btn-change-destination').disabled).toBe(true);
    expect(el('#demo-playback-status').textContent).toBe('已暂停');

    // pagehide stops timers completely
    windowListeners.pagehide?.forEach((fn) => fn({}));
    const fetchCountAfterUnload = (globalThis.fetch as any).mock?.calls?.length ?? 0;
    vi.advanceTimersByTime(60_000);
    await flush();
    // Should not fire new session sync / recovery timers after pagehide
    expect((globalThis.fetch as any).mock?.calls?.length ?? fetchCountAfterUnload).toBe(fetchCountAfterUnload);
  });
});

it('preserves arrived live navigation across reload without restarting off-route checks', async () => {
  await startLive();
  savedSession.lifecycle_state = 'arrived_nearby';
  savedSession.revision++;
  windowListeners.beforeunload?.forEach(fn => fn({}));
  vi.resetModules();
  await boot();
  const searchesBefore = sdk.searches.length;
  const socket = sdk.sockets.filter(s => String(s.url).includes('/ws/gps/live')).at(-1);
  const {gcj02ToWgs84} = await import('../coord-transform');
  for (let sequence = 1; sequence <= 3; sequence++) {
    socket.onmessage({data: JSON.stringify({
      device_id: 'synthetic', stream_id: 'restored-arrival', sequence,
      ...gcj02ToWgs84(22.38, 113.58), accuracy_m: 5, speed_mps: 10, heading_deg: 90,
      timestamp: new Date().toISOString(), received_at: new Date().toISOString(),
    })});
  }
  await flush();
  expect(el('#active-arrival-notice').style.display).toBe('block');
  expect(sdk.searches).toHaveLength(searchesBefore);
});

it('keeps a ready Demo preview when End selects the already-active mode tab', async () => {
  await boot(); preview();
  el('#btn-mode-demo').listeners.keydown[0]({key: 'End', preventDefault() {}});
  el('#btn-start-navigation').click(); await flush();
  expect(savedSession).not.toBeNull();
});

it('focuses the voice control when reopening a voice-mode drawer', async () => {
  await boot(); el('#btn-input-mode-voice').click();
  el('#btn-drawer-collapse').click(); el('#btn-drawer-reopen').click();
  expect(document.activeElement).toBe(el('#btn-voice-search'));
});

it('focuses the new destination field when reopening a staged-change drawer', async () => {
  await boot(); await start(); el('#btn-change-destination').click();
  el('#btn-drawer-collapse').click(); el('#btn-drawer-reopen').click();
  expect(document.activeElement).toBe(el('#input-staged-keyword'));
});
