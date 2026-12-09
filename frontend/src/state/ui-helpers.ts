import { canStartNavigation, canSwitchAppMode, isNavigationActive } from "./navigation-reducer";
import {
  DEFAULT_SPLIT_RATIO,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  type AppState,
} from "./navigation-types";

export { DEFAULT_SPLIT_RATIO };

export const VOICE_PREF_STORAGE_KEY = "nav_voice_guidance_enabled";
export const SPLIT_RATIO_STORAGE_KEY = "nav_split_ratio";

const MIN_PANE_WIDTH_PX = 240;

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function clampSplitRatio(ratio: number, containerWidthPx = 1200): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
  let minR = MIN_SPLIT_RATIO;
  let maxR = MAX_SPLIT_RATIO;
  if (Number.isFinite(containerWidthPx) && containerWidthPx > 0) {
    const pxRatio = MIN_PANE_WIDTH_PX / containerWidthPx;
    if (containerWidthPx >= MIN_PANE_WIDTH_PX * 2 + 10) {
      minR = Math.max(minR, pxRatio);
      maxR = Math.min(maxR, 1 - pxRatio - 10 / containerWidthPx);
    } else {
      minR = 0.4;
      maxR = 0.6;
    }
  }
  return Math.min(maxR, Math.max(minR, ratio));
}

export function loadSplitRatioPreference(
  storage: Pick<Storage, "getItem"> | null | undefined,
): number {
  if (!storage) return DEFAULT_SPLIT_RATIO;
  try {
    const raw = storage.getItem(SPLIT_RATIO_STORAGE_KEY);
    if (!raw) return DEFAULT_SPLIT_RATIO;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? clampSplitRatio(parsed) : DEFAULT_SPLIT_RATIO;
  } catch {
    return DEFAULT_SPLIT_RATIO;
  }
}

export function saveSplitRatioPreference(
  storage: Pick<Storage, "setItem"> | null | undefined,
  ratio: number,
): void {
  if (!storage || !Number.isFinite(ratio)) return;
  try {
    storage.setItem(SPLIT_RATIO_STORAGE_KEY, clampSplitRatio(ratio).toFixed(4));
  } catch {
    // Ignore storage errors
  }
}

export function loadVoicePreference(
  storage: Pick<Storage, "getItem"> | null | undefined,
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(VOICE_PREF_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveVoicePreference(
  storage: Pick<Storage, "setItem"> | null | undefined,
  enabled: boolean,
): void {
  if (!storage) return;
  try {
    storage.setItem(VOICE_PREF_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export interface PointerPoint {
  x: number;
  y: number;
}

/**
 * UI-57: Dismiss expanded drawer on blank-map tap/click only.
 * Dragging, pinching (multi-touch), or clicking while End confirmation modal is open must NOT dismiss.
 */
export function shouldDismissDrawerOnMapPointer(
  downPos: PointerPoint,
  upPos: PointerPoint,
  maxDragPx = 6,
  isMultiTouch = false,
  isDrawerExpanded = false,
  isEndConfirmOpen = false,
): boolean {
  if (!isDrawerExpanded || isEndConfirmOpen || isMultiTouch) {
    return false;
  }
  const dx = upPos.x - downPos.x;
  const dy = upPos.y - downPos.y;
  return Math.hypot(dx, dy) <= maxDragPx;
}

export function formatRemainingDistance(meters: number | null): string {
  if (meters === null || !Number.isFinite(meters)) return "--";
  if (meters >= 1000) {
    return `${(meters / 1000).toFixed(2)} 公里`;
  }
  return `${Math.max(0, Math.round(meters))} 米`;
}

export function formatEtaMinutes(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "--";
  if (seconds <= 0) return "0 分钟";
  return `约 ${Math.max(1, Math.round(seconds / 60))} 分钟`;
}

export interface TopTurnBarModel {
  visible: boolean;
  isArrived: boolean;
  primaryText: string;
  secondaryText: string;
}

export function deriveTopTurnBarModel(state: AppState): TopTurnBarModel {
  if (!isNavigationActive(state) || !state.activeSession) {
    return {
      visible: false,
      isArrived: false,
      primaryText: "",
      secondaryText: "",
    };
  }

  const isLive = state.appMode === "live";
  const isStale = isLive && state.gpsHealth.level === "unavailable";
  const isLowAccuracy = isLive && state.gpsHealth.level === "low_accuracy";
  const isArrived = state.lifecycle === "arrived_nearby" || state.activeSession.arrivedNoticeVisible;

  if (isArrived) {
    const arrivedSecondary = isStale
      ? "定位不可用 · 导航仍保持运行，可在左侧控制卡点击“结束导航”退出"
      : isLowAccuracy
        ? "定位精度偏低 · 导航仍保持运行，可在左侧控制卡点击“结束导航”退出"
        : "导航仍保持运行，可在左侧控制卡点击“结束导航”退出";
    return {
      visible: true,
      isArrived: true,
      primaryText: `已到达「${state.activeSession.destination.name}」附近`,
      secondaryText: arrivedSecondary,
    };
  }

  if (isStale) {
    return {
      visible: true,
      isArrived: false,
      primaryText: state.activeSession.maneuver?.instruction ?? "等待定位恢复",
      secondaryText: "定位不可用 · 导航信息已冻结，等待有效 GPS 信号",
    };
  }

  const maneuver = state.activeSession.maneuver;
  const primaryText = maneuver?.instruction
    ? maneuver.instruction
    : `前往 ${state.activeSession.destination.name}`;
  const secondaryParts: string[] = [];
  if (isLowAccuracy) {
    secondaryParts.push("定位精度偏低");
  }
  if (state.activeSession.remainingDistanceM !== null) {
    secondaryParts.push(`剩余 ${formatRemainingDistance(state.activeSession.remainingDistanceM)}`);
  }
  if (state.activeSession.etaSeconds !== null) {
    secondaryParts.push(formatEtaMinutes(state.activeSession.etaSeconds));
  }
  if (maneuver?.nextInstruction) {
    secondaryParts.push(`下一步：${maneuver.nextInstruction}`);
  }

  return {
    visible: true,
    isArrived: false,
    primaryText,
    secondaryText: secondaryParts.join(" · "),
  };
}

export interface DemoPlaybackBarModel {
  visible: boolean;
  statusLabel: string;
  canPause: boolean;
  canResume: boolean;
  canRestart: boolean;
}

export function deriveDemoPlaybackBarModel(state: AppState): DemoPlaybackBarModel {
  if (state.appMode !== "demo" || !isNavigationActive(state) || !state.activeSession) {
    return {
      visible: false,
      statusLabel: "",
      canPause: false,
      canResume: false,
      canRestart: false,
    };
  }

  const status = state.demoPlayback.status;
  const statusLabel =
    status === "playing"
      ? "演示中"
      : status === "paused"
        ? "已暂停"
        : status === "arrived"
          ? "已到达"
          : "就绪";

  return {
    visible: true,
    statusLabel,
    canPause: status === "playing",
    canResume: status === "paused",
    canRestart: true,
  };
}

export interface DrawerViewModel {
  panelMode: "pre_nav" | "active_nav" | "staged_change";
  modeSwitchDisabled: boolean;
  startAllowed: boolean;
  startDisabledReason: string | null;
  isCollapsed: boolean;
}

export function deriveDrawerViewModel(state: AppState): DrawerViewModel {
  const startGate = canStartNavigation(state);
  let panelMode: DrawerViewModel["panelMode"] = "pre_nav";
  if (isNavigationActive(state)) {
    panelMode = state.stagedChange.active ? "staged_change" : "active_nav";
  }

  return {
    panelMode,
    modeSwitchDisabled: !canSwitchAppMode(state),
    startAllowed: startGate.allowed,
    startDisabledReason: startGate.reason,
    isCollapsed: state.layout.drawer === "collapsed",
  };
}

export interface VideoHudModel {
  visible: boolean;
  stale: boolean;
  isArrived: boolean;
  maneuverPrimary: string;
  maneuverSecondary: string;
  destinationName: string;
  remainingText: string;
  etaText: string;
}

export function deriveVideoHudModel(state: AppState): VideoHudModel {
  if (state.appMode !== "live" || !isNavigationActive(state) || !state.activeSession) {
    return {
      visible: false,
      stale: false,
      isArrived: false,
      maneuverPrimary: "",
      maneuverSecondary: "",
      destinationName: "",
      remainingText: "",
      etaText: "",
    };
  }

  const stale = state.gpsHealth.level === "unavailable";
  const isArrived = state.lifecycle === "arrived_nearby" || state.activeSession.arrivedNoticeVisible;
  const maneuver = state.activeSession.maneuver;
  const maneuverPrimary = isArrived
    ? `已到达「${state.activeSession.destination.name}」附近`
    : maneuver?.instruction || `前往 ${state.activeSession.destination.name}`;

  const secondaryParts: string[] = [];
  if (stale) {
    secondaryParts.push("定位不可用（数据已冻结）");
  } else if (state.gpsHealth.level === "low_accuracy") {
    secondaryParts.push("定位精度偏低");
  }
  if (maneuver?.nextInstruction && !isArrived) {
    secondaryParts.push(`下一步：${maneuver.nextInstruction}`);
  }

  return {
    visible: true,
    stale,
    isArrived,
    maneuverPrimary,
    maneuverSecondary: secondaryParts.join(" · "),
    destinationName: state.activeSession.destination.name,
    remainingText: `剩余 ${formatRemainingDistance(state.activeSession.remainingDistanceM)}`,
    etaText: formatEtaMinutes(state.activeSession.etaSeconds),
  };
}

export type StatusTone = "ok" | "warn" | "error" | "muted";

export interface SystemIndicatorPill {
  label: string;
  tone: StatusTone;
}

export interface SystemStatusIndicatorsModel {
  visible: boolean;
  gps: SystemIndicatorPill;
  camera: SystemIndicatorPill;
  ocr: SystemIndicatorPill;
}

export function deriveSystemStatusIndicators(state: AppState): SystemStatusIndicatorsModel {
  if (state.appMode !== "live" || !isNavigationActive(state)) {
    return {
      visible: false,
      gps: { label: "GPS 未知", tone: "muted" },
      camera: { label: "摄像头 关闭", tone: "muted" },
      ocr: { label: "OCR 待命", tone: "muted" },
    };
  }

  const gps: SystemIndicatorPill =
    state.gpsHealth.level === "normal"
      ? { label: "● GPS 正常", tone: "ok" }
      : state.gpsHealth.level === "low_accuracy"
        ? { label: "▲ GPS 弱精度", tone: "warn" }
        : { label: "✕ GPS 不可用", tone: "error" };

  const camera: SystemIndicatorPill =
    state.camera.state === "streaming"
      ? { label: "📷 摄像头 在线", tone: "ok" }
      : state.camera.state === "prewarming" || state.camera.state === "connecting"
        ? { label: "⏳ 摄像头 连接中", tone: "warn" }
        : state.camera.state === "unavailable"
          ? { label: "✕ 摄像头 不可用", tone: "error" }
          : { label: "○ 摄像头 关闭", tone: "muted" };

  let ocr: SystemIndicatorPill;
  if (state.ocr.control === "off") {
    ocr = { label: "⏸ OCR 关闭", tone: "muted" };
  } else if (!state.ocr.ocrHealthy) {
    ocr = { label: "✕ OCR 异常", tone: "error" };
  } else if (state.ocr.visionState === "locked") {
    ocr = { label: "✓ OCR 已锁定", tone: "ok" };
  } else if (state.ocr.ocrActive) {
    ocr = { label: "◎ OCR 识别中", tone: "warn" };
  } else {
    ocr = {
      label: state.ocr.control === "auto" ? "○ OCR 自动待命" : "◎ OCR 已开启",
      tone: "muted",
    };
  }

  return { visible: true, gps, camera, ocr };
}
