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
    positions: {},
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
});
