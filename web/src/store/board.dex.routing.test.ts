import { afterEach, describe, expect, it, vi } from "vitest";
import { orderedAgents, useBoard } from "./board";

describe("Dex terminal reference routing", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("orders restored agents identically even when a resumed agent is re-seen", () => {
    const insertionOrder = [
      { id: "resumed", name: "Codex", status: "working" as const, seenAt: 30 },
      { id: "middle", name: "Claude", status: "working" as const, seenAt: 20 },
      { id: "oldest", name: "Gemini", status: "working" as const, seenAt: 10 },
    ];

    expect(orderedAgents(insertionOrder).map((agent) => agent.id)).toEqual([
      "oldest", "middle", "resumed",
    ]);
  });

  it("keeps Dex Terminal N aligned with the drawer after resume reorders seenAt", () => {
    vi.useFakeTimers();
    const sendInput = vi.fn((_agentId: string, _bytes: Uint8Array) => true);
    useBoard.setState({
      activeBoard: "main",
      agents: {
        first: { id: "first", name: "Gemini", command: "gemini", status: "working", board_id: "main", seenAt: 30 },
        second: { id: "second", name: "Codex", command: "codex", status: "working", board_id: "main", seenAt: 40 },
        third: { id: "third", name: "Claude", command: "claude", status: "working", board_id: "main", seenAt: 20 },
      },
      connected: true,
      canvasId: "test-canvas",
      ptyBuffers: {},
      sendInput,
      threadLog: [],
    } as never);

    useBoard.getState().threadSend("@Terminal 2 please check the Terminal 2 build");

    expect(sendInput).toHaveBeenCalledTimes(1);
    expect(sendInput.mock.calls[0][0]).toBe("first");
    expect(Array.from(sendInput.mock.calls[0][1])).toEqual(
      Array.from(new TextEncoder().encode("please check the Terminal 2 build\r")),
    );
    vi.clearAllTimers();
  });

  it("confirms a successful broadcast to connected agents in the Dex thread", () => {
    vi.useFakeTimers();
    const sendInput = vi.fn((_agentId: string, _bytes: Uint8Array) => true);
    useBoard.setState({
      activeBoard: "main",
      agents: {
        first: { id: "first", name: "Codex", command: "codex", status: "working", board_id: "main" },
        second: { id: "second", name: "Claude", command: "claude", status: "working", board_id: "main" },
      },
      connected: true,
      canvasId: "test-canvas",
      edges: {},
      orchestrators: { orch: { name: "Dex", board: "main", wired: ["first", "second"] } },
      ptyBuffers: {},
      sendInput,
      threadLog: [],
    } as never);

    useBoard.getState().commandAgents("orch", "status update");

    expect(sendInput).toHaveBeenCalledTimes(2);
    expect(useBoard.getState().threadLog.at(-1)?.text).toBe("input enqueued for 2/2 connected agents; collecting replies");
    vi.clearAllTimers();
  });

  it("delegates a parallel task with the result protocol the daemon collects", () => {
    const delegate = vi.fn((
      _orchId: string,
      _name: string,
      _cli: string,
      _task: string,
      _permission?: string,
      _position?: { x: number; y: number },
      _board?: string,
    ) => true);
    useBoard.setState({
      connected: true,
      canvasId: "test-canvas",
      orchestrators: { orch: { name: "Dex", board: "main", wired: [] } },
      agents: {},
      delegate,
      threadLog: [],
    } as never);

    useBoard.getState().commandAgents("orch", "parallel 2 codex audit Obsidian reliability");
    useBoard.getState().commandAgents("orch", "parallel 2 codex check Dex response routing");

    expect(delegate).toHaveBeenCalledTimes(4);
    expect(new Set(delegate.mock.calls.map((call) => call[1].toLowerCase())).size).toBe(4);
    for (const call of delegate.mock.calls) {
      expect(call[2]).toBe("codex");
      expect(call[3]).toContain("CANVAS_RESULT: <concise findings or outcome>");
    }
    expect(delegate.mock.calls[0][3]).toContain("audit Obsidian reliability");
    expect(delegate.mock.calls[2][3]).toContain("check Dex response routing");
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("parallel task sent to 2 codex agents");
  });

  it("describes a targeted PTY input as queued while its reply is being collected", () => {
    vi.useFakeTimers();
    useBoard.setState({
      activeBoard: "main",
      agents: {
        first: { id: "first", name: "Codex", command: "codex", status: "working", board_id: "main" },
      },
      connected: true,
      canvasId: "test-canvas",
      ptyBuffers: {},
      sendInput: vi.fn(() => true),
      threadLog: [],
    } as never);

    useBoard.getState().threadSend("@Terminal 1 run cargo check");

    expect(useBoard.getState().threadLog.at(-1)?.text).toBe(
      "input enqueued for Terminal 1; collecting reply: run cargo check",
    );
    vi.clearAllTimers();
  });
});
