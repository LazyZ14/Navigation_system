import type { IndexedAmapRoute } from "../amap-route-matcher";
import type { StoredRoute } from "./navigation-session-repository";
import { gcj02ToWgs84, wgs84ToGcj02 } from "../coord-transform";
import type { Gcj02Position, Wgs84Position } from "../state/navigation-types";
import { escapeHtml } from "../state/ui-helpers";

/**
 * Single WGS-84 <-> GCJ-02 boundary conversion helpers (ADR-002).
 * All Amap SDK [lon, lat] tuples stay confined to this adapter layer.
 */

export function toAmapGcj02(wgs: Wgs84Position): Gcj02Position {
  const gcj = wgs84ToGcj02(wgs.lat, wgs.lon);
  return { crs: "GCJ-02", lat: gcj.lat, lon: gcj.lon };
}

export function fromAmapGcj02(gcj: Gcj02Position): Wgs84Position {
  const wgs = gcj02ToWgs84(gcj.lat, gcj.lon);
  return { crs: "WGS-84", lat: wgs.lat, lon: wgs.lon };
}

export function gcj02ToTuple(gcj: Gcj02Position): [number, number] {
  return [gcj.lon, gcj.lat];
}

export function tupleToGcj02(tuple: [number, number]): Gcj02Position {
  return { crs: "GCJ-02", lon: tuple[0], lat: tuple[1] };
}

export function toAmapLngLatTuple(wgs: Wgs84Position): [number, number] {
  return gcj02ToTuple(toAmapGcj02(wgs));
}

export function fromAmapLngLatTuple(tuple: [number, number]): Wgs84Position {
  return fromAmapGcj02(tupleToGcj02(tuple));
}

function circularAngleDiffDeg(a: number, b: number): number {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180);
}

/**
 * Thin impure wrapper isolating Amap JS API v2 map, marker, driving, and search instances.
 * Preserves Phase 1A behavior while keeping SDK calls decoupled from state transitions.
 */
export class AmapMapAdapter {
  private AMap: any = null;
  private map: any = null;
  private geolocation: any = null;
  private driving: any = null;
  private placeSearch: any = null;

  private originMarker: any = null;
  private destMarker: any = null;
  private carMarker: any = null;
  private poiMarkers: any[] = [];
  private activeRoutePolyline: any = null;
  private interactionAbortController: AbortController | null = null;
  private domListenerCleanups: (() => void)[] = [];
  private lastFollowCamera: {
    lon: number;
    lat: number;
    zoom: number;
    pitchDeg: number;
    rotationDeg: number;
  } | null = null;

  mount(AMap: any, containerId: string): void {
    if (this.map) {
      this.dispose();
    }
    this.lastFollowCamera = null;
    try {
      this.AMap = AMap;
      this.map = new AMap.Map(containerId, {
        center: [113.5786, 22.3734],
        zoom: 13,
        viewMode: "3D",
        pitch: 35,
      });

      this.map.addControl(new AMap.Scale());
      this.map.addControl(new AMap.ToolBar({ position: "RT" }));

      this.geolocation = new AMap.Geolocation({
        enableHighAccuracy: true,
        timeout: 10000,
        zoomToAccuracy: true,
        buttonPosition: "RB",
        showMarker: true,
        showCircle: true,
      });
      this.map.addControl(this.geolocation);

      this.driving = new AMap.Driving({
        showTraffic: true,
        policy: AMap.DrivingPolicy.LEAST_TIME,
      });

      this.placeSearch = new AMap.PlaceSearch({
        pageSize: 8,
        pageIndex: 1,
        city: "全国",
      });
    } catch (err) {
      this.dispose();
      throw err;
    }
  }

  dispose(): void {
    try {
      this.interactionAbortController?.abort();
      this.interactionAbortController = null;
      for (const cleanup of this.domListenerCleanups.splice(0)) {
        cleanup();
      }
      this.map?.destroy?.();
    } finally {
      this.map = null;
      this.AMap = null;
      this.driving = null;
      this.placeSearch = null;
      this.geolocation = null;
      this.originMarker = null;
      this.destMarker = null;
      this.carMarker = null;
      this.poiMarkers = [];
      this.activeRoutePolyline = null;
      this.lastFollowCamera = null;
    }
  }

  isMounted(): boolean {
    return this.map !== null && this.AMap !== null;
  }

  hasDriving(): boolean {
    return this.driving !== null && this.map !== null;
  }

  hasPlaceSearch(): boolean {
    return this.placeSearch !== null;
  }

  onMapClick(handler: (lngLat: [number, number]) => void): void {
    if (!this.map) return;
    this.map.on("click", (e: any) => {
      handler([e.lnglat.getLng(), e.lnglat.getLat()]);
    });
  }

  onUserMapInteraction(handler: () => void): void {
    if (!this.map) return;
    this.interactionAbortController?.abort();
    for (const cleanup of this.domListenerCleanups.splice(0)) {
      cleanup();
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    this.interactionAbortController = controller;
    const activeHandler = () => {
      if (controller?.signal.aborted) return;
      this.lastFollowCamera = null;
      handler();
    };
    this.map.on("dragstart", activeHandler);
    // SDK zoomstart also fires for programmatic animations, including deferred events.
    const container = this.map.getContainer?.() as HTMLElement | undefined;
    if (!container) return;

    const addContainerListener = <K extends keyof HTMLElementEventMap>(
      type: K,
      fn: (event: any) => void,
      options?: AddEventListenerOptions | boolean,
    ) => {
      const opts =
        typeof options === "boolean"
          ? controller
            ? { capture: options, signal: controller.signal }
            : options
          : controller
            ? { ...(options ?? {}), signal: controller.signal }
            : options;
      container.addEventListener(type, fn, opts);
      this.domListenerCleanups.push(() => container.removeEventListener?.(type, fn, opts));
    };

    addContainerListener("wheel", activeHandler, { passive: true });
    addContainerListener("dblclick", activeHandler);
    addContainerListener(
      "click",
      (event: MouseEvent) => {
        // shortcut: SDK toolbar DOM classes are private; recheck when upgrading AMap.
        if ((event.target as Element | null)?.closest?.(".amap-toolbar, .amap-touch-toolbar")) {
          activeHandler();
        }
      },
      true,
    );
    addContainerListener(
      "touchmove",
      (event: TouchEvent) => {
        if (event.touches.length > 1) activeHandler();
      },
      { passive: true },
    );
    addContainerListener("keydown", (event: KeyboardEvent) => {
      if (["+", "=", "-", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
        activeHandler();
      }
    });
  }

  applyFollowCamera(
    center: [number, number],
    zoom: number,
    pitchDeg: number,
    rotationDeg: number,
    _viewportHeightPx?: number,
    force = false,
  ): void {
    if (!this.map) return;
    const prev = this.lastFollowCamera;
    const centerChanged =
      prev === null ||
      Math.abs(center[0] - prev.lon) >= 1e-6 ||
      Math.abs(center[1] - prev.lat) >= 1e-6;
    const zoomChanged = prev === null || Math.abs(zoom - prev.zoom) >= 0.01;
    const pitchChanged = prev === null || Math.abs(pitchDeg - prev.pitchDeg) >= 0.1;
    const rotationChanged =
      prev === null || circularAngleDiffDeg(rotationDeg, prev.rotationDeg) >= 0.2;

    if (!force && !centerChanged && !zoomChanged && !pitchChanged && !rotationChanged) {
      return;
    }

    if (force || centerChanged || zoomChanged) {
      if (typeof this.map.setZoomAndCenter === "function") {
        this.map.setZoomAndCenter(zoom, center, true);
      } else if (typeof this.map.panTo === "function") {
        this.map.panTo(center, 0);
      }
    }
    if ((force || pitchChanged) && typeof this.map.setPitch === "function") {
      this.map.setPitch(pitchDeg, true);
    }
    if ((force || rotationChanged) && typeof this.map.setRotation === "function") {
      this.map.setRotation(rotationDeg, true);
    }

    this.lastFollowCamera = {
      lon: center[0],
      lat: center[1],
      zoom,
      pitchDeg,
      rotationDeg,
    };
  }

  applyOverviewCamera(): void {
    if (!this.map) return;
    this.lastFollowCamera = null;
    if (typeof this.map.setPitch === "function") {
      this.map.setPitch(0, false, 200);
    }
    if (typeof this.map.setRotation === "function") {
      this.map.setRotation(0, false, 200);
    }
    if (typeof this.map.setFitView === "function") {
      const overlays = [this.activeRoutePolyline, this.originMarker, this.destMarker, this.carMarker].filter(Boolean);
      if (overlays.length > 0) {
        this.map.setFitView(overlays);
      } else {
        this.map.setFitView();
      }
    }
  }

  setPitch(pitchDeg: number): void {
    if (!this.map) return;
    this.lastFollowCamera = null;
    if (typeof this.map.setPitch === "function") {
      this.map.setPitch(pitchDeg, false, 200);
    }
  }

  zoomIn(): void {
    if (!this.map) return;
    this.lastFollowCamera = null;
    if (typeof this.map.zoomIn === "function") {
      this.map.zoomIn();
    }
  }

  zoomOut(): void {
    if (!this.map) return;
    this.lastFollowCamera = null;
    if (typeof this.map.zoomOut === "function") {
      this.map.zoomOut();
    }
  }

  resize(): void {
    this.lastFollowCamera = null;
    if (this.map && typeof this.map.resize === "function") {
      this.map.resize();
    }
  }

  getCenterTuple(): [number, number] | null {
    if (!this.map) return null;
    const center = this.map.getCenter();
    return [center.getLng(), center.getLat()];
  }

  panTo(lngLat: [number, number]): void {
    this.lastFollowCamera = null;
    this.map?.panTo(lngLat);
  }

  setZoomAndCenter(zoom: number, lngLat: [number, number]): void {
    this.lastFollowCamera = null;
    this.map?.setZoomAndCenter(zoom, lngLat);
  }

  setFitView(includeOriginDestOnly = false): void {
    if (!this.map) return;
    this.lastFollowCamera = null;
    if (includeOriginDestOnly) {
      this.map.setFitView([this.originMarker, this.destMarker].filter(Boolean));
    } else {
      this.map.setFitView();
    }
  }

  setFitViewWithPois(): void {
    if (!this.map) return;
    this.lastFollowCamera = null;
    this.map.setFitView([this.carMarker, this.originMarker, ...this.poiMarkers].filter(Boolean));
  }

  setOriginMarker(lngLat: [number, number], title = "起点"): void {
    if (!this.map || !this.AMap) return;
    if (this.originMarker) {
      this.originMarker.setPosition(lngLat);
    } else {
      this.originMarker = new this.AMap.Marker({
        position: lngLat,
        title,
        label: { content: "起", offset: new this.AMap.Pixel(0, -20) },
        map: this.map,
      });
    }
  }

  setDestinationMarker(lngLat: [number, number], title = "终点"): void {
    if (!this.map || !this.AMap) return;
    if (this.destMarker) {
      this.destMarker.setPosition(lngLat);
    } else {
      this.destMarker = new this.AMap.Marker({
        position: lngLat,
        title,
        label: { content: "终", offset: new this.AMap.Pixel(0, -20) },
        map: this.map,
      });
    }
  }

  clearDestinationMarker(): void {
    if (this.destMarker) {
      this.destMarker.setMap(null);
      this.destMarker = null;
    }
  }

  upsertCarMarker(lngLat: [number, number], headingDeg: number | null): void {
    if (!this.map || !this.AMap) return;
    if (!this.carMarker) {
      this.carMarker = new this.AMap.Marker({
        map: this.map,
        position: lngLat,
        icon: "https://a.amap.com/jsapi_demos/static/demo-center-v2/car.png",
        offset: new this.AMap.Pixel(-13, -26),
        angle: headingDeg ?? 0,
      });
    } else {
      this.carMarker.setPosition(lngLat);
      if (headingDeg !== null && Number.isFinite(headingDeg) && typeof this.carMarker.setAngle === "function") {
        this.carMarker.setAngle(headingDeg);
      }
    }
  }

  startDemoMoveAlong(path: [number, number][]): void {
    if (!this.map || !this.AMap || path.length === 0) return;
    if (this.carMarker) {
      if (typeof this.carMarker.stopMove === "function") {
        this.carMarker.stopMove();
      }
      this.carMarker.setMap(null);
    }
    this.carMarker = new this.AMap.Marker({
      map: this.map,
      position: path[0],
      icon: "https://a.amap.com/jsapi_demos/static/demo-center-v2/car.png",
      offset: new this.AMap.Pixel(-13, -26),
      autoRotation: true,
      angle: -90,
    });
    this.carMarker.moveAlong(path, {
      duration: 200,
      autoRotation: true,
    });
    this.carMarker.on("moving", (e: any) => {
      this.map?.setCenter(e.target.getPosition());
    });
  }

  clearPoiMarkers(): void {
    this.poiMarkers.forEach((m) => m.setMap(null));
    this.poiMarkers = [];
  }

  addPoiMarker(lngLat: [number, number], title: string, labelContent: string, onClick: () => void): void {
    if (!this.map || !this.AMap) return;
    const marker = new this.AMap.Marker({
      map: this.map,
      position: lngLat,
      title,
      label: {
        content: escapeHtml(labelContent),
        offset: new this.AMap.Pixel(0, -20),
      },
    });
    marker.on("click", onClick);
    this.poiMarkers.push(marker);
  }

  renderRoutePolyline(path: [number, number][]): void {
    this.clearRoutePolyline();
    if (!this.map || !this.AMap || path.length < 2) return;
    this.activeRoutePolyline = new this.AMap.Polyline({
      map: this.map,
      path,
      strokeColor: "#2563eb",
      strokeWeight: 6,
      strokeOpacity: 0.9,
      lineJoin: "round",
      showDir: true,
    });
  }

  clearRoutePolyline(): void {
    if (this.activeRoutePolyline) {
      this.activeRoutePolyline.setMap(null);
      this.activeRoutePolyline = null;
    }
  }

  clearDrivingOverlay(): void {
    this.clearRoutePolyline();
    this.driving?.clear();
  }

  clearSessionOverlays(): void {
    this.lastFollowCamera = null;
    if (this.carMarker) {
      if (typeof this.carMarker.stopMove === "function") {
        this.carMarker.stopMove();
      }
      this.carMarker.setMap(null);
      this.carMarker = null;
    }
    if (this.originMarker) {
      this.originMarker.setMap(null);
      this.originMarker = null;
    }
    if (this.destMarker) {
      this.destMarker.setMap(null);
      this.destMarker = null;
    }
    this.clearDrivingOverlay();
  }

  searchDriving(
    origin: [number, number],
    dest: [number, number],
    callback: (status: string, result: any) => void,
  ): void {
    if (!this.driving || !this.AMap) return;
    this.driving.search(
      new this.AMap.LngLat(origin[0], origin[1]),
      new this.AMap.LngLat(dest[0], dest[1]),
      callback,
    );
  }

  searchNearBy(
    keyword: string,
    center: [number, number],
    radiusM: number,
    callback: (status: string, result: any) => void,
  ): void {
    if (!this.placeSearch) return;
    this.placeSearch.searchNearBy(keyword, center, radiusM, callback);
  }

  getCurrentPosition(callback: (status: string, result: any) => void): void {
    if (!this.geolocation) return;
    this.geolocation.getCurrentPosition(callback);
  }
}


export function persistRoute(route: IndexedAmapRoute): StoredRoute {
  return {
    path: route.path.map(p => { const wgs = fromAmapGcj02({...p, crs: "GCJ-02"}); return {lat: wgs.lat, lon: wgs.lon}; }),
    steps: route.steps.map(s => ({index: s.index, instruction: s.instruction, start_distance_m: s.startDistanceM, end_distance_m: s.endDistanceM})),
    total_distance_m: route.totalDistanceM,
    total_duration_s: route.totalDurationS,
  };
}

export function restoreRoute(route: StoredRoute): IndexedAmapRoute {
  return {
    path: route.path.map(p => toAmapGcj02(p)),
    steps: route.steps.map(s => ({index: s.index, instruction: s.instruction, startDistanceM: s.start_distance_m, endDistanceM: s.end_distance_m})),
    totalDistanceM: route.total_distance_m,
    totalDurationS: route.total_duration_s,
  };
}
