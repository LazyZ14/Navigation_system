import type { CameraState, OcrControlMode, VisionObservationState } from "../state/navigation-types";

export interface NormalizedBBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface FrameDimensions {
  width: number;
  height: number;
}

export interface ContainerDimensions {
  width: number;
  height: number;
}

export interface ScreenBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VisionStreamEventPayload {
  session_id: string;
  target_revision: number;
  frame_index: number;
  timestamp_ms: number;
  captured_at: string;
  state: VisionObservationState;
  target_poi_id: string | null;
  target_name: string | null;
  bbox: NormalizedBBox | null;
  frame_width: number;
  frame_height: number;
  rotation_applied_deg: 0 | 90 | 180 | 270;
  frame_available: boolean;
  camera_state: CameraState;
  ocr_control: OcrControlMode;
  ocr_active: boolean;
  ocr_healthy: boolean;
}

function isValidFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export function isValidNormalizedBbox(bbox: NormalizedBBox): boolean {
  return (
    Number.isFinite(bbox.x1) &&
    Number.isFinite(bbox.y1) &&
    Number.isFinite(bbox.x2) &&
    Number.isFinite(bbox.y2) &&
    bbox.x1 >= 0 &&
    bbox.y1 >= 0 &&
    bbox.x2 <= 1 &&
    bbox.y2 <= 1 &&
    bbox.x1 < bbox.x2 &&
    bbox.y1 < bbox.y2
  );
}

/**
 * Projects a normalized [0, 1] post-rotation bbox into container pixels under
 * `object-fit: contain`, excluding letterbox or pillarbox margins (UI-16, ADR-003).
 */
export function projectNormalizedBboxToContain(
  bbox: NormalizedBBox,
  frame: FrameDimensions,
  container: ContainerDimensions,
): ScreenBox | null {
  if (
    !isValidNormalizedBbox(bbox) ||
    !isValidFinitePositive(frame.width) ||
    !isValidFinitePositive(frame.height) ||
    !isValidFinitePositive(container.width) ||
    !isValidFinitePositive(container.height)
  ) {
    return null;
  }

  const scale = Math.min(container.width / frame.width, container.height / frame.height);
  const displayWidth = frame.width * scale;
  const displayHeight = frame.height * scale;
  const xOffset = (container.width - displayWidth) / 2;
  const yOffset = (container.height - displayHeight) / 2;

  return {
    x: xOffset + bbox.x1 * displayWidth,
    y: yOffset + bbox.y1 * displayHeight,
    width: (bbox.x2 - bbox.x1) * displayWidth,
    height: (bbox.y2 - bbox.y1) * displayHeight,
  };
}

/**
 * Enforces UI-27 fencing: only locked events for the active (sessionId, targetRevision)
 * with an available frame, valid bbox, and OCR not manually OFF may render a green bbox.
 */
export function shouldRenderVisionBbox(
  event: Pick<
    VisionStreamEventPayload,
    "session_id" | "target_revision" | "state" | "frame_available" | "bbox"
  > | null,
  activeSession: { sessionId: string; targetRevision: number } | null,
  ocrControl: OcrControlMode,
): boolean {
  if (!activeSession || ocrControl === "off" || !event || !event.bbox) {
    return false;
  }
  if (!isValidNormalizedBbox(event.bbox)) {
    return false;
  }
  return (
    event.session_id === activeSession.sessionId &&
    event.target_revision === activeSession.targetRevision &&
    event.state === "locked" &&
    event.frame_available === true
  );
}

export interface VideoViewportImageLike {
  src: string;
  removeAttribute?: (name: string) => void;
}

export interface VideoViewportStageLike {
  clientWidth: number;
  clientHeight: number;
}

export interface MjpegVideoViewportOptions {
  imgEl: VideoViewportImageLike;
  stageEl: VideoViewportStageLike;
  fallbackPaneEl?: VideoViewportStageLike;
  onResize?: () => void;
}

/**
 * Transport-agnostic MJPEG video viewport abstraction (ADR-003 §4, §7).
 * Owns `<img>` stream attachment/teardown (`removeAttribute("src")` to avoid browser
 * empty-src document refetches) and observes stage resize without per-frame DOM reflows.
 */
export class MjpegVideoViewport {
  private readonly imgEl: VideoViewportImageLike;
  private readonly stageEl: VideoViewportStageLike;
  private readonly fallbackPaneEl?: VideoViewportStageLike;
  private readonly onResize?: () => void;
  private attached = false;
  private observedWidth = 0;
  private observedHeight = 0;
  private resizeObserver: { disconnect(): void } | null = null;

  constructor(opts: MjpegVideoViewportOptions) {
    this.imgEl = opts.imgEl;
    this.stageEl = opts.stageEl;
    this.fallbackPaneEl = opts.fallbackPaneEl;
    this.onResize = opts.onResize;

    if (typeof ResizeObserver === "function") {
      try {
        const ro = new ResizeObserver((entries) => {
          const rect = entries[0]?.contentRect;
          if (rect && rect.width > 0 && rect.height > 0) {
            this.observedWidth = rect.width;
            this.observedHeight = rect.height;
            this.onResize?.();
          }
        });
        ro.observe(this.stageEl as unknown as Element);
        this.resizeObserver = ro;
      } catch {
        this.resizeObserver = null;
      }
    }
  }

  isAttached(): boolean {
    return this.attached;
  }

  attach(streamUrl: string): void {
    if (!streamUrl) return;
    this.attached = true;
    this.imgEl.src = streamUrl;
  }

  detach(): void {
    if (!this.attached && !this.imgEl.src) {
      return;
    }
    this.attached = false;
    if (typeof this.imgEl.removeAttribute === "function") {
      this.imgEl.removeAttribute("src");
    } else {
      this.imgEl.src = "";
    }
  }

  invalidateSize(): void {
    this.observedWidth = 0;
    this.observedHeight = 0;
  }

  getContainerSize(): ContainerDimensions {
    if (this.observedWidth > 0 && this.observedHeight > 0) {
      return { width: this.observedWidth, height: this.observedHeight };
    }
    const width = this.stageEl.clientWidth || this.fallbackPaneEl?.clientWidth || 0;
    const height = this.stageEl.clientHeight || this.fallbackPaneEl?.clientHeight || 0;
    return { width, height };
  }

  dispose(): void {
    this.detach();
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
  }
}
