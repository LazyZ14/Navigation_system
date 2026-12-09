import { describe, expect, it } from "vitest";
import {
  projectNormalizedBboxToContain,
  shouldRenderVisionBbox,
  type VisionStreamEventPayload,
} from "../adapters/video-viewport";

describe("projectNormalizedBboxToContain (UI-16, ADR-003)", () => {
  it("projects exact full-frame coordinates when container and frame aspect ratios match", () => {
    const box = projectNormalizedBboxToContain(
      { x1: 0.25, y1: 0.5, x2: 0.75, y2: 0.75 },
      { width: 1280, height: 720 },
      { width: 640, height: 360 },
    );
    expect(box).toEqual({ x: 160, y: 180, width: 320, height: 90 });
  });

  it("excludes horizontal pillarbox margins for portrait video inside landscape container", () => {
    // Frame 900x1600 in container 1000x800 => scale = 800/1600 = 0.5 => display 450x800, xOffset = 275
    const box = projectNormalizedBboxToContain(
      { x1: 0.0, y1: 0.25, x2: 1.0, y2: 0.5 },
      { width: 900, height: 1600 },
      { width: 1000, height: 800 },
    );
    expect(box).toEqual({ x: 275, y: 200, width: 450, height: 200 });
  });

  it("excludes vertical letterbox margins for landscape video inside tall/fullscreen container", () => {
    // Frame 1600x900 in container 800x1000 => scale = 800/1600 = 0.5 => display 800x450, yOffset = 275
    const box = projectNormalizedBboxToContain(
      { x1: 0.1, y1: 0.0, x2: 0.6, y2: 1.0 },
      { width: 1600, height: 900 },
      { width: 800, height: 1000 },
    );
    expect(box).toEqual({ x: 80, y: 275, width: 400, height: 450 });
  });

  it("returns null for invalid dimensions or degenerate bbox", () => {
    expect(
      projectNormalizedBboxToContain(
        { x1: 0.2, y1: 0.2, x2: 0.4, y2: 0.4 },
        { width: 0, height: 720 },
        { width: 640, height: 360 },
      ),
    ).toBeNull();
    expect(
      projectNormalizedBboxToContain(
        { x1: 0.5, y1: 0.2, x2: 0.4, y2: 0.4 },
        { width: 1280, height: 720 },
        { width: 640, height: 360 },
      ),
    ).toBeNull();
  });
});

describe("shouldRenderVisionBbox (UI-27)", () => {
  const baseEvent: VisionStreamEventPayload = {
    session_id: "sess-1",
    target_revision: 2,
    frame_index: 10,
    timestamp_ms: 500,
    captured_at: "2026-12-09T04:00:00Z",
    state: "locked",
    target_poi_id: "poi-1",
    target_name: "百津汤包",
    bbox: { x1: 0.2, y1: 0.2, x2: 0.4, y2: 0.4 },
    frame_width: 1280,
    frame_height: 720,
    rotation_applied_deg: 0,
    frame_available: true,
    camera_state: "streaming",
    ocr_control: "auto",
    ocr_active: true,
    ocr_healthy: true,
  };

  it("renders only when session, target_revision, locked state, frame_available, and ocrControl match", () => {
    expect(shouldRenderVisionBbox(baseEvent, { sessionId: "sess-1", targetRevision: 2 }, "auto")).toBe(true);
    expect(shouldRenderVisionBbox(baseEvent, { sessionId: "sess-1", targetRevision: 3 }, "auto")).toBe(false);
    expect(shouldRenderVisionBbox(baseEvent, { sessionId: "sess-2", targetRevision: 2 }, "auto")).toBe(false);
    expect(shouldRenderVisionBbox(baseEvent, { sessionId: "sess-1", targetRevision: 2 }, "off")).toBe(false);
    expect(shouldRenderVisionBbox({ ...baseEvent, state: "searching" }, { sessionId: "sess-1", targetRevision: 2 }, "on")).toBe(false);
    expect(shouldRenderVisionBbox({ ...baseEvent, frame_available: false }, { sessionId: "sess-1", targetRevision: 2 }, "on")).toBe(false);
  });
});
