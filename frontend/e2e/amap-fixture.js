/** Synthetic Amap boundary for offline acceptance only; never imported by production. */
export function installAmapFixture() {
  const state = window.__acceptance = {failRoutes: false, routeSearches: 0, map: null};
  class Map {
    constructor(id) {
      this.container = document.getElementById(id);
      this.handlers = {};
      state.map = this;
      this.container.style.background = '#e6ece8';
      this.container.innerHTML = '<svg aria-hidden="true" viewBox="0 0 1200 900" preserveAspectRatio="none" style="width:100%;height:100%"><path d="M-100 160L1300 500M-100 650L1300 210M200 -100L680 1000M700 -100L250 1000" fill="none" stroke="#fff" stroke-width="32"/><path d="M-100 160L1300 500M-100 650L1300 210M200 -100L680 1000M700 -100L250 1000" fill="none" stroke="#ccd8d2" stroke-width="2"/><path d="M470 800L390 450L760 270" fill="none" stroke="#2563eb" stroke-width="8" stroke-linecap="round"/></svg><div style="position:absolute;bottom:8px;left:12px;font:12px sans-serif;color:#475569">合成验收地图 · 非真实地理底图</div>';
    }
    addControl() {} on(type, fn) {this.handlers[type] = fn;}
    getContainer() {return this.container;}
    getCenter() {return {getLng: () => 113.58, getLat: () => 22.37};}
    getZoom() {return 16;} setZoom() {} setZoomAndCenter() {} setPitch() {} setRotation() {}
    setFitView() {} panTo() {} panBy() {} resize() {} destroy() {this.container.innerHTML = '';}
  }
  class Overlay {
    constructor(options = {}) {this.options = options; this.position = options.position;}
    setMap() {} setPosition(p) {this.position = p;} setAngle() {} on() {}
  }
  class LngLat {constructor(lon, lat) {this.lon = lon; this.lat = lat;} getLng() {return this.lon;} getLat() {return this.lat;}}
  class Driving {
    search(origin, destination, callback) {
      state.routeSearches++;
      queueMicrotask(() => {
        if (state.failRoutes) return callback('error', {info: '合成测试：无可达路线'});
        const mid = [origin.lon, (origin.lat + destination.lat) / 2];
        const recommended = {distance: 1000, time: 100, steps: [
          {instruction: '沿合成验收路直行', path: [[origin.lon, origin.lat], mid]},
          {instruction: '右转到达合成终点', path: [mid, [destination.lon, destination.lat]]},
        ]};
        const detour = [(origin.lon + destination.lon) / 2, mid[1]];
        const alternative = {distance: 1100, time: 120, steps: [
          {instruction: '沿合成备选路直行', path: [[origin.lon, origin.lat], detour]},
          {instruction: '左转到达合成终点', path: [detour, [destination.lon, destination.lat]]},
        ]};
        callback('complete', {routes: [recommended, alternative]});
      });
    }
    clear() {}
  }
  class PlaceSearch {
    searchNearBy(keyword, center, radius, callback) {
      queueMicrotask(() => callback('complete', {poiList: {pois: [{id: `synthetic-${keyword}`, name: keyword || '合成验收终点', address: '仅用于自动验收', location: new LngLat(113.59, 22.37)}]}}));
    }
  }
  window.AMap = {Map, Marker: Overlay, Polyline: Overlay, LngLat, Driving, PlaceSearch,
    DrivingPolicy: {LEAST_TIME: 0}, Scale: class {}, ToolBar: class {}, Pixel: class {},
    Geolocation: class {getCurrentPosition(callback) {callback('error', {message: '合成环境不读取真实位置'});}}};
}
