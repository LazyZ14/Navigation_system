import { describe, expect, it, vi } from "vitest";
import { AmapMapAdapter } from "../adapters/amap-map-adapter";

function setup() {
  const mapListeners: Record<string, (() => void)[]> = {};
  const domListeners: Record<string, ((event: any) => void)[]> = {};
  const emitMap = (type: string) => mapListeners[type]?.forEach(fn => fn());
  const makeZoomSpy = () =>
    vi.fn(() => {
      emitMap("zoomstart");
      queueMicrotask(() => emitMap("zoomstart"));
    });
  const removeDom = vi.fn((type: string, fn: (event: any) => void) => {
    domListeners[type] = (domListeners[type] ?? []).filter((entry) => entry !== fn);
  });
  const destroy = vi.fn();
  const map = {
    addControl() {},
    destroy,
    on(type: string, fn: () => void) { (mapListeners[type] ??= []).push(fn); },
    getContainer: () => ({
      addEventListener(type: string, fn: (event: any) => void) { (domListeners[type] ??= []).push(fn); },
      removeEventListener: removeDom,
    }),
    getSize: () => ({ height: 800 }),
    setZoomAndCenter: makeZoomSpy(),
    setFitView: makeZoomSpy(),
    zoomIn: makeZoomSpy(),
    zoomOut: makeZoomSpy(),
    panTo: makeZoomSpy(),
    setPitch: vi.fn(),
    setRotation: vi.fn(),
    panBy: vi.fn(),
  };
  const adapter = new AmapMapAdapter();
  adapter.mount({
    Map: class { constructor() { return map; } },
    Scale: class {}, ToolBar: class {}, Geolocation: class {},
    Driving: class {}, PlaceSearch: class {}, DrivingPolicy: { LEAST_TIME: 0 },
  }, "map");
  return {
    adapter, map, emitMap, destroy, removeDom,
    emitDom: (type: string, event = {}) => domListeners[type]?.forEach(fn => fn(event)),
  };
}

describe("AMap camera boundary", () => {
  it("ignores synchronous and deferred zoom events from every programmatic camera path", async () => {
    const { adapter, emitMap } = setup();
    const onUser = vi.fn();
    adapter.onUserMapInteraction(onUser);
    adapter.applyFollowCamera([113.58, 22.37], 17, 50, 270, 800);
    adapter.applyOverviewCamera();
    adapter.setZoomAndCenter(16, [113.58, 22.37]);
    adapter.setFitView();
    adapter.setFitView(true);
    adapter.setFitViewWithPois();
    adapter.panTo([113.58, 22.37]);
    adapter.zoomIn();
    adapter.zoomOut();
    await Promise.resolve();
    expect(onUser).not.toHaveBeenCalled();
    emitMap("dragstart");
    expect(onUser).toHaveBeenCalledOnce();
  });

  it("recognizes user zoom input even while a programmatic camera update is pending", async () => {
    const { adapter, emitDom } = setup();
    const onUser = vi.fn();
    adapter.onUserMapInteraction(onUser);
    adapter.applyOverviewCamera();
    emitDom("wheel");
    emitDom("dblclick");
    emitDom("touchmove", { touches: [{}, {}] });
    emitDom("keydown", { key: "+" });
    emitDom("keydown", { key: "ArrowLeft" });
    expect(onUser).toHaveBeenCalledTimes(5);
    emitDom("touchmove", { touches: [{}] });
    emitDom("keydown", { key: "Tab" });
    await Promise.resolve();
    expect(onUser).toHaveBeenCalledTimes(5);
  });

  it("recognizes native toolbar clicks while leaving ordinary map clicks in following mode", () => {
    const { adapter, emitDom } = setup();
    const onUser = vi.fn();
    adapter.onUserMapInteraction(onUser);
    const target = (inToolbar: boolean) => ({
      closest: (selector: string) => inToolbar && selector.includes(".amap-toolbar") ? {} : null,
    });
    emitDom("click", { target: target(false) });
    expect(onUser).not.toHaveBeenCalled();
    emitDom("click", { target: target(true) });
    expect(onUser).toHaveBeenCalledOnce();
  });

  it.each([0, 50])("sets follow camera directly with pre-anchored center at %s degree pitch without calling panBy", pitch => {
    const { adapter, map } = setup();
    adapter.applyFollowCamera([113.58, 22.37], 17, pitch, 270, 600);
    expect(map.setZoomAndCenter).toHaveBeenCalledWith(17, [113.58, 22.37], true);
    expect(map.setPitch).toHaveBeenCalledWith(pitch, true);
    expect(map.setRotation).toHaveBeenCalledWith(270, true);
    expect(map.panBy).not.toHaveBeenCalled();
  });

  it("skips redundant SDK camera calls when stationary follow camera is unchanged or within epsilon", () => {
    const { adapter, map } = setup();
    adapter.applyFollowCamera([113.58, 22.37], 17, 50, 270);
    adapter.applyFollowCamera([113.58, 22.37], 17, 50, 270);
    adapter.applyFollowCamera([113.5800001, 22.3700001], 17.002, 50.01, 270.05);

    expect(map.setZoomAndCenter).toHaveBeenCalledTimes(1);
    expect(map.setPitch).toHaveBeenCalledTimes(1);
    expect(map.setRotation).toHaveBeenCalledTimes(1);
    expect(map.panBy).not.toHaveBeenCalled();
  });

  it("updates only center/zoom when pitch and rotation are unchanged", () => {
    const { adapter, map } = setup();
    adapter.applyFollowCamera([113.58, 22.37], 17, 50, 270);
    adapter.applyFollowCamera([113.582, 22.371], 17, 50, 270);

    expect(map.setZoomAndCenter).toHaveBeenCalledTimes(2);
    expect(map.setPitch).toHaveBeenCalledTimes(1);
    expect(map.setRotation).toHaveBeenCalledTimes(1);
  });

  it("invalidates cached follow camera on overview, resize, and user interaction, and honors force=true", () => {
    const { adapter, map, emitDom, emitMap } = setup();
    adapter.onUserMapInteraction(() => {});

    adapter.applyFollowCamera([113.58, 22.37], 17, 50, 270);
    expect(map.setZoomAndCenter).toHaveBeenCalledTimes(1);

    adapter.applyOverviewCamera();
    adapter.applyFollowCamera([113.58, 22.37], 17, 50, 270);
    expect(map.setZoomAndCenter).toHaveBeenCalledTimes(2);

    adapter.resize();
    adapter.applyFollowCamera([113.58, 22.37], 17, 50, 270);
    expect(map.setZoomAndCenter).toHaveBeenCalledTimes(3);

    emitDom("wheel");
    adapter.applyFollowCamera([113.58, 22.37], 17, 50, 270);
    expect(map.setZoomAndCenter).toHaveBeenCalledTimes(4);

    emitMap("dragstart");
    adapter.applyFollowCamera([113.58, 22.37], 17, 50, 270);
    expect(map.setZoomAndCenter).toHaveBeenCalledTimes(5);

    adapter.applyFollowCamera([113.58, 22.37], 17, 50, 270, undefined, true);
    expect(map.setZoomAndCenter).toHaveBeenCalledTimes(6);
  });

  it("auto-cleans partial mount failure and removes DOM listeners & stale overlays on dispose", () => {
    const { adapter, destroy, removeDom, emitDom } = setup();
    const onUser = vi.fn();
    adapter.onUserMapInteraction(onUser);
    emitDom("wheel");
    expect(onUser).toHaveBeenCalledTimes(1);

    adapter.dispose();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(removeDom).toHaveBeenCalled();
    emitDom("wheel");
    emitDom("keydown", { key: "+" });
    expect(onUser).toHaveBeenCalledTimes(1);

    // Partial mount failure cleans up the partially constructed AMap.Map
    const partialDestroy = vi.fn();
    expect(() =>
      adapter.mount(
        {
          Map: class {
            addControl() {}
            destroy = partialDestroy;
          },
          Scale: class {
            constructor() {
              throw new Error("Scale init failed");
            }
          },
          ToolBar: class {},
          Geolocation: class {},
          Driving: class {},
          PlaceSearch: class {},
          DrivingPolicy: { LEAST_TIME: 0 },
        },
        "map",
      ),
    ).toThrow("Scale init failed");
    expect(partialDestroy).toHaveBeenCalledTimes(1);
    expect(adapter.isMounted()).toBe(false);
  });

  it("recreates car marker after dispose and remount instead of calling setPosition on destroyed marker", () => {
    const createdMarkers: any[] = [];
    class FakeMarker {
      setPosition = vi.fn();
      setAngle = vi.fn();
      setMap = vi.fn();
      stopMove = vi.fn();
      constructor(public readonly options: any) {
        createdMarkers.push(this);
      }
    }
    const fakeSdk = {
      Map: class {
        addControl() {}
        destroy() {}
      },
      Scale: class {},
      ToolBar: class {},
      Geolocation: class {},
      Driving: class {},
      PlaceSearch: class {},
      DrivingPolicy: { LEAST_TIME: 0 },
      Pixel: class {},
      Marker: FakeMarker,
    };

    const adapter = new AmapMapAdapter();
    adapter.mount(fakeSdk, "map");
    adapter.upsertCarMarker([113.58, 22.37], 90);
    expect(createdMarkers).toHaveLength(1);

    adapter.dispose();
    adapter.mount(fakeSdk, "map");
    adapter.upsertCarMarker([113.59, 22.38], 180);
    expect(createdMarkers).toHaveLength(2);
    expect(createdMarkers[0].setPosition).not.toHaveBeenCalled();
  });
});
