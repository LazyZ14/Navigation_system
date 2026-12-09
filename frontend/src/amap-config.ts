/**
 * 高德地图配置与动态加载器
 */

const STORAGE_KEY_AMAP_KEY = "amap_user_key";
const STORAGE_KEY_AMAP_SECURITY = "amap_security_key";

// 默认从本地环境变量读取（本地配置在 .env.local，已被 git 忽略）
export const DEFAULT_AMAP_KEY = (import.meta as any).env?.VITE_AMAP_KEY || "";
export const DEFAULT_AMAP_SECURITY_KEY = (import.meta as any).env?.VITE_AMAP_SECURITY_KEY || "";

export function getAmapCredentials(): { key: string; securityKey: string } {
  const envKey = (import.meta as any).env?.VITE_AMAP_KEY || "";
  const envSecurity = (import.meta as any).env?.VITE_AMAP_SECURITY_KEY || "";

  const key = (localStorage.getItem(STORAGE_KEY_AMAP_KEY) || envKey).trim();
  const securityKey = (localStorage.getItem(STORAGE_KEY_AMAP_SECURITY) || envSecurity).trim();
  return { key, securityKey };
}

export function saveAmapCredentials(key: string, securityKey: string): void {
  localStorage.setItem(STORAGE_KEY_AMAP_KEY, key.trim());
  localStorage.setItem(STORAGE_KEY_AMAP_SECURITY, securityKey.trim());
}

declare global {
  interface Window {
    _AMapSecurityConfig?: {
      securityJsCode?: string;
    };
    AMap?: any;
  }
}

export class AmapSdkLoadError extends Error {
  constructor(message: string, public readonly retryable: boolean) {
    super(message);
    this.name = "AmapSdkLoadError";
  }
}

let pendingSdk: Promise<any> | null = null;

/**
 * 动态加载高德 JS API v2.0 及核心导航与定位插件
 */
export function loadAmapSdk(
  credentialsOverride?: { key: string; securityKey: string },
): Promise<any> {
  if (window.AMap) return Promise.resolve(window.AMap);
  if (pendingSdk) return pendingSdk;
  const { key, securityKey } = credentialsOverride ?? getAmapCredentials();
  if (!key || !securityKey) {
    return Promise.reject(
      new AmapSdkLoadError("未检测到高德 Key 或安全密钥，请通过 Key 配置或 frontend/.env.local 设置", false),
    );
  }
  window._AMapSecurityConfig = { securityJsCode: securityKey };
  pendingSdk = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    const cleanupHandlers = () => {
      clearTimeout(timer);
      script.onload = null;
      script.onerror = null;
    };
    const fail = (message: string, retryable: boolean) => {
      cleanupHandlers();
      script.remove();
      reject(new AmapSdkLoadError(message, retryable));
    };
    const timer = setTimeout(() => fail("高德地图 SDK 加载超时", true), 15000);
    const plugins = [
      "AMap.Geolocation",
      "AMap.Driving",
      "AMap.ToolBar",
      "AMap.Scale",
      "AMap.MoveAnimation",
      "AMap.PlaceSearch",
      "AMap.AutoComplete",
    ].join(",");
    script.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(key)}&plugin=${plugins}`;
    script.async = true;
    script.onload = () => {
      if (!window.AMap) {
        fail("高德 SDK 不可用，请检查 Key 权限配置", false);
        return;
      }
      cleanupHandlers();
      resolve(window.AMap);
    };
    script.onerror = () => fail("加载高德地图 JS API 失败，请检查网络或 Key 权限配置", true);
    document.head.appendChild(script);
  }).finally(() => {
    pendingSdk = null;
  });
  return pendingSdk;
}
