import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { orderedAgents, useBoard } from "./board";

describe("Dex command recovery", () => {
  const initial = useBoard.getInitialState();
  const actions = {
    closeAllCards: vi.fn(async () => true),
    setActiveBoard: vi.fn(() => true),
    openPanelNode: vi.fn(),
    vaultAppend: vi.fn(),
    sendInput: vi.fn(() => true),
    gatherLoose: vi.fn(() => 1),
    noteUpsert: vi.fn(() => true),
    approveInput: vi.fn(async () => true),
    denyInput: vi.fn(async () => true),
    kill: vi.fn(() => true),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    useBoard.setState({
      ...actions,
      canvasId: "dex-recovery", activeBoard: "main", boards: { main: "Main", qa: "QA" },
      connected: true, threadLog: [],
      agents: { builder: { id: "builder", name: "Builder", status: "working" } },
      approvals: { builder: "pending input" },
    });
  });

  afterEach(() => {
    useBoard.setState(initial);
    localStorage.removeItem("cv-thread-log:dex-recovery");
  });

  it.each([
    ["  Clsoe Cards  ", "close cards"],
    ["swtich to QA", "switch to QA"],
    ["switch to", "switch to QA"],
    ["open setings", "open settings"],
    ["go to setings", "open settings"],
    ["open constructor", "status"],
    ["close", "close cards"],
    ["close the cards", "close cards"],
    ["gathering notes", "gather"],
    ["noteable", "note <text>"],
    ["approveBuilder", "approve <agent>"],
    ["@Buidler check the build", "@Builder <message>"],
  ])("suggests a supported command for %j without running anything", (input, suggestion) => {
    useBoard.getState().threadSend(input);
    const [request, reply] = useBoard.getState().threadLog;
    for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
    expect(reply.text).toContain(`"${suggestion}"`);
    expect(reply.text).toContain('"help"');
    expect(request).toEqual({ role: "you", text: input });
    expect(JSON.parse(localStorage.getItem("cv-thread-log:dex-recovery")!)[0].text).toBe(input);
    if (input === "close") {
      expect(reply.text).toContain('"close panels"');
      expect(reply.text).toContain("Be more specific");
    }
  });

  it.each([
    ["@Bu", "Bug-bot", "@Builder <message>", "@Bug-bot <message>"],
    ["@Builder check the build", "Builder", "@Terminal 1 <message>", "@Terminal 2 <message>"],
  ])("does not pick a recipient for %j when two agents match", (input, name, first, second) => {
    useBoard.setState((state) => ({
      agents: { ...state.agents, second: { id: "second", name, status: "working" } },
    }));

    useBoard.getState().threadSend(input);
    const [request, reply] = useBoard.getState().threadLog;
    expect(request.text).toBe(input);
    expect(reply.text).toContain("Be more specific");
    expect(reply.text).toContain(`"${first}"`);
    expect(reply.text).toContain(`"${second}"`);
    for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
  });

  it("ignores blank input without changing history or dispatching", () => {
    useBoard.getState().threadSend(" \t\n ");
    expect(useBoard.getState().threadLog).toEqual([]);
    expect(localStorage.getItem("cv-thread-log:dex-recovery")).toBeNull();
    for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
  });

  it("still runs exact commands and reports their actual result", async () => {
    useBoard.getState().threadSend("close cards");
    await Promise.resolve();
    expect(actions.closeAllCards).toHaveBeenCalledOnce();
    expect(useBoard.getState().threadLog.at(-1)?.text).toBe("closed all cards");
    useBoard.getState().threadSend("switch to QA");
    expect(actions.setActiveBoard).toHaveBeenCalledWith("qa");
    expect(useBoard.getState().threadLog.at(-1)?.text).toBe("switched to QA");
    useBoard.getState().threadSend("note: Check the build");
    expect(actions.noteUpsert).toHaveBeenCalledWith(null, "todo", "Check the build");
    useBoard.getState().threadSend("approve Builder");
    expect(actions.approveInput).toHaveBeenCalledWith("builder");
  });

  it.each([
    ["deny", 2, "second"],
    ["approve", 2, "second"],
    ["approve", 1, null],
    ["deny", 1, null],
  ] as const)("routes %s Terminal %i using visible card numbering", (decision, number, expected) => {
    useBoard.setState({
      agents: {
        first: { id: "first", name: "Finished", status: "exited", board_id: "main", seenAt: 1 },
        second: { id: "second", name: "Builder", status: "waiting", board_id: "main", seenAt: 2 },
        third: { id: "third", name: "Reviewer", status: "waiting", board_id: "main", seenAt: 3 },
      },
      approvals: { second: "Builder's pending input", third: "Reviewer's pending input" },
    });

    useBoard.getState().threadSend(`${decision} Terminal ${number}`);

    const [dispatch, opposite] = decision === "approve"
      ? [actions.approveInput, actions.denyInput]
      : [actions.denyInput, actions.approveInput];
    if (expected === null) {
      expect(dispatch).not.toHaveBeenCalled();
      expect(useBoard.getState().threadLog.at(-1)?.text).toBe("Terminal 1 already exited");
    } else {
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(expected);
    }
    expect(opposite).not.toHaveBeenCalled();
  });
});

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

  it.each([
    ["deadline with partial output", "partial findings", false, 10 * 60_000, "… Builder: no completion signal after 10 minutes; latest output (partial): partial findings"],
    ["deadline without output", "", false, 10 * 60_000, "… Builder: no reply was captured within 10 minutes."],
    ["deadline before a completed reply settles", "partial findings", true, 10 * 60_000, "… Builder: completion was signaled, but terminal output did not settle within 10 minutes; latest output (partial): partial findings"],
    ["an active watcher", "partial findings", false, 500, null],
  ] as const)("resending to the same agent after %s only interrupts a live reply", (_scenario, output, lateCompletion, elapsed, finalReply) => {
    vi.useFakeTimers();
    const initial = useBoard.getState();
    const canvasId = "dex-reply-timeout";
    const agent = { id: "reply-watcher", name: "Builder", status: "working", board_id: "main" } as const;
    const sendInput = vi.fn(() => true);
    useBoard.setState({
      canvasId, activeBoard: "main", connected: true, threadLog: [],
      agents: { [agent.id]: agent }, ptyBuffers: {}, sendInput,
    });
    try {
      useBoard.getState().threadSend("@Builder first request");
      if (output) useBoard.setState({ ptyBuffers: { [agent.id]: new TextEncoder().encode(output) } });
      if (lateCompletion) {
        vi.advanceTimersByTime(elapsed - 500);
        useBoard.setState({ agents: { [agent.id]: { ...agent, status: "done", statusSource: "hook" } } });
        vi.advanceTimersByTime(500);
      } else {
        vi.advanceTimersByTime(elapsed);
      }
      const beforeResend = useBoard.getState().threadLog.map((line) => line.text);
      if (finalReply) expect(beforeResend.at(-1)).toBe(finalReply);

      useBoard.getState().threadSend("@Builder second request");
      expect(sendInput).toHaveBeenCalledTimes(2);
      expect(useBoard.getState().threadLog.map((line) => line.text)).toEqual([
        ...beforeResend,
        "@Builder second request",
        ...(finalReply ? [] : ["← Builder: partial findings (partial; a new message was sent before this reply finished)"]),
        "input enqueued for Builder; collecting reply: second request",
      ]);
    } finally {
      useBoard.setState({ agents: {} });
      vi.advanceTimersByTime(500);
      useBoard.setState(initial);
      localStorage.removeItem(`cv-thread-log:${canvasId}`);
    }
  });
});
