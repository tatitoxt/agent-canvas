import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBoard } from "./board";

const encoder = new TextEncoder();

function reset() {
  localStorage.clear();
  useBoard.setState({
    agents: {
      a1: { id: "a1", name: "builder-1", command: "bash", status: "working", board_id: "main" } as never,
    },
    previewUrls: {},
    ptyBuffers: {},
    webNodes: {},
    webNodeSizes: {},
    positions: {},
    cardZ: {},
    agentSizes: {},
    viewportRect: null,
    viewportZoom: 1,
    zoomPct: 100,
    activeBoard: "main",
    canvasId: "test-canvas",
    sessionUse: {},
    acctLedger: { week: "", bytes: {}, fired: {}, caps: {} },
  });
}

describe("preview handoff state", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    reset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("detects and persists a localhost URL from PTY output", () => {
    useBoard.getState().receivePty("a1", encoder.encode("ready\n➜  Local: http://localhost:5173/\n"));
    vi.advanceTimersByTime(200);
    expect(useBoard.getState().previewUrls.a1).toBe("http://localhost:5173/");
    expect(Object.keys(localStorage).some((key) => key.startsWith("cv-previewurls"))).toBe(true);
  });

  it("keeps the newest local URL and ignores external links", () => {
    useBoard.getState().receivePty("a1", encoder.encode("docs https://example.com\nLocal: http://127.0.0.1:3000/app\n"));
    vi.advanceTimersByTime(200);
    expect(useBoard.getState().previewUrls.a1).toBe("http://127.0.0.1:3000/app");
  });

  it("reuses an existing web node for the same URL", () => {
    useBoard.getState().webNodeAdd("http://localhost:5173/");
    useBoard.getState().webNodeAdd("http://localhost:5173/");
    expect(Object.keys(useBoard.getState().webNodes.main ?? {})).toHaveLength(1);
  });

  it("opens a new preview in a visible slot that does not overlap the source agent", () => {
    useBoard.setState({
      viewportRect: { left: 0, top: 0, right: 1280, bottom: 800 },
      positions: { a1: { x: 420, y: 120 } },
    });
    useBoard.getState().webNodeAdd("http://localhost:5173/");
    const webId = Object.keys(useBoard.getState().webNodes.main ?? {})[0];
    const agent = { x: 420, y: 120, w: 520, h: 360 };
    const preview = { ...useBoard.getState().positions[webId], ...useBoard.getState().webNodeSizes[`main:${webId}`] };
    const overlapX = Math.max(0, Math.min(agent.x + agent.w, preview.x + preview.w) - Math.max(agent.x, preview.x));
    const overlapY = Math.max(0, Math.min(agent.y + agent.h, preview.y + preview.h) - Math.max(agent.y, preview.y));
    expect(overlapX * overlapY).toBe(0);
    expect(useBoard.getState().cardZ[webId]).toBeGreaterThan(0);
  });
});
