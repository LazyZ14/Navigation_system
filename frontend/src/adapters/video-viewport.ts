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

function isValidNormalizedBbox(bbox: NormalizedBBox): boolean {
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
 * with an available frame and OCR not manually OFF may render a green bbox.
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
  return (
    event.session_id === activeSession.sessionId &&
    event.target_revision === activeSession.targetRevision &&
    event.state === "locked" &&
    event.frame_available === true
  );
}
