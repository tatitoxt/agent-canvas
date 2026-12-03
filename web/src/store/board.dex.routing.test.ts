import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { orderedAgents, useBoard } from "./board";

describe("Dex command recovery", () => {
  const initial = useBoard.getInitialState();
  const actions = {
    closeAllCards: vi.fn(async () => true),
    setActiveBoard: vi.fn(() => true),
    requestNav: vi.fn(),
    focusSpawn: vi.fn(),
    setSpawnOpen: vi.fn(),
    openPanelNode: vi.fn(),
    vaultAppend: vi.fn(),
    sendInput: vi.fn(() => true),
    gatherLoose: vi.fn(() => 1),
    noteUpsert: vi.fn(() => true),
    approveInput: vi.fn(async () => true),
    denyInput: vi.fn(async () => true),
    kill: vi.fn(() => true),
    clearDone: vi.fn(async () => 0),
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
    localStorage.removeItem("cv-inbox-dismissed-returns:dex-recovery");
  });

  it("answers Spanish help requests in Spanish without dispatching work", async () => {
    const quick = await useBoard.getState().quickRequest("ayuda");
    useBoard.getState().threadSend("comandos");
    const threadReply = useBoard.getState().threadLog.at(-1)?.text ?? "";
    for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
    for (const text of [quick, threadReply]) {
      expect(text).toContain("Agentes:");
      expect(text).toContain("Tableros:");
      expect(text).toContain("Paneles:");
      expect(text).toContain("CLIs disponibles:");
    }
  });

  it("routes common Spanish panel, board, and task commands without spawning agents", () => {
    useBoard.getState().threadSend("abrir bóveda");
    expect(actions.requestNav).toHaveBeenCalledWith("vault");
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("Abrí bóveda");

    useBoard.getState().threadSend("cambiar al tablero QA");
    expect(actions.setActiveBoard).toHaveBeenCalledExactlyOnceWith("qa");
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("Cambié al tablero QA");

    useBoard.getState().threadSend("crear una tarea");
    expect(actions.focusSpawn).toHaveBeenCalledExactlyOnceWith();
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("Selector de agentes abierto");
  });

  it("opens a Spanish panel alias from quick request", () => {
    expect(useBoard.getState().quickRequest("mostrar bandeja")).toBe("Abriendo bandeja.");
    expect(actions.openPanelNode).toHaveBeenCalledExactlyOnceWith("inbox");
  });

  it.each([
    ["  Clsoe Cards  ", "close cards"],
    ["swtich to QA", "switch to QA"],
    ["switch to", "switch to QA"],
    ["open setings", "open settings"],
    ["go to setings", "open settings"],
    ["open constructor", "open <panel>"],
    ["close", "close cards"],
    ["close the cards", "close cards"],
    ["gathering notes", "gather"],
    ["noteable", "note <text>"],
    ["approveBuilder", "approve <agent>"],
    ["@Buidler check the build", "@Builder <message>"],
    ["permision builder", "permission <agent> <level>"],
    ["handof builder", "handoff <agent> to <cli>"],
    ["obsidain roadmap", "Obsidian <note>"],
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

  it("reports a rejected local async command instead of leaving Dex with an unhandled promise", async () => {
    actions.clearDone.mockRejectedValueOnce(new Error("daemon request timed out"));

    useBoard.getState().threadSend("clear done");
    await vi.waitFor(() => expect(useBoard.getState().threadLog.at(-1)?.text).toBe("command failed: daemon request timed out"));
    expect(actions.clearDone).toHaveBeenCalledOnce();
  });

  it("includes per-terminal states aligned with visible Terminal N references", () => {
    useBoard.setState({
      activeBoard: "main",
      boards: { main: "Main", qa: "QA" },
      connected: true,
      agents: {
        late: { id: "late", name: "Codex", status: "paused", statusSource: "process", board_id: "main", seenAt: 20 },
        early: { id: "early", name: "Claude", status: "working", statusSource: "heuristic", board_id: "main", seenAt: 10 },
        other: { id: "other", name: "Gemini", status: "waiting", board_id: "qa", seenAt: 5 },
      },
      threadLog: [],
    } as never);

    useBoard.getState().threadSend("status");

    expect(useBoard.getState().threadLog.at(-1)?.text).toBe(
        "Main: 2 agents — 1 paused, 1 working (inferred from terminal)\nTerminal 1 — Claude: working (inferred from terminal)\nTerminal 2 — Codex: paused",
    );
  });

  it.each(["estado", "resumen", "que esta pasando"])("answers the Spanish %s status shortcut in Spanish", (command) => {
    useBoard.setState({
      activeBoard: "main", boards: { main: "Main" }, connected: true,
      agents: { builder: { id: "builder", name: "Builder", status: "working", statusSource: "process", board_id: "main", seenAt: 1 } },
      threadLog: [],
    } as never);

    useBoard.getState().threadSend(command);

    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("Main: 1 agente — 1 trabajando");
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("Terminal 1 — Builder: trabajando");
  });

  it("shows and clears returned delegation results only on the active board", () => {
    useBoard.setState({
      activeBoard: "main",
      canvasId: "dex-recovery",
      agents: {
        builder: { id: "builder", name: "Builder", status: "exited", board_id: "main" },
        reviewer: { id: "reviewer", name: "Reviewer", status: "exited", board_id: "qa" },
      },
      edges: {
        mainResult: { id: "mainResult", from: "builder", to: "done-main", task: "main", state: "returned", result: "ok" },
        qaResult: { id: "qaResult", from: "reviewer", to: "done-qa", task: "qa", state: "returned", result: "ok" },
      },
      dismissedReturns: {},
    } as never);

    expect(useBoard.getState().quickRequest("status")).toContain("1 returned results");
    expect(useBoard.getState().quickRequest("clear returned results")).toBe(
      "cleared 1 returned delegation result from the canvas",
    );
    expect(useBoard.getState().dismissedReturns).toEqual({ mainResult: true });
  });

  it("lists only live agents for the Spanish active-agents shortcut", () => {
    useBoard.setState({
      activeBoard: "main", connected: true,
      agents: {
        exited: { id: "exited", name: "Old task", status: "exited", board_id: "main", seenAt: 1 },
        live: { id: "live", name: "Builder", status: "working", board_id: "main", seenAt: 2 },
      },
      threadLog: [],
    } as never);

    useBoard.getState().threadSend("agentes activos");

    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("1 agente activo — 1 trabajando");
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("Builder");
    expect(useBoard.getState().threadLog.at(-1)?.text).not.toContain("Old task");
  });

  it("keeps Terminal N aligned when exited agents are omitted from running-only status", () => {
    useBoard.setState({
      activeBoard: "main", connected: true,
      agents: {
        exited: { id: "exited", name: "Old task", status: "exited", board_id: "main", seenAt: 1 },
        live: { id: "live", name: "Builder", status: "working", board_id: "main", seenAt: 2 },
      },
      threadLog: [],
    } as never);

    useBoard.getState().threadSend("what agents are running");

    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("Terminal 2 — Builder");
  });

  it.each([
    ["paused", false, "Builder is paused; resume it before sending a message"],
    ["waiting", true, "Builder has an approval pending; approve or deny it before sending a message"],
  ] as const)("does not enqueue a direct mention to a %s terminal with pending approval=%s", (status, approval, message) => {
    vi.useFakeTimers();
    const sendInput = vi.fn(() => true);
    useBoard.setState({
      activeBoard: "main", connected: true,
      agents: { builder: { id: "builder", name: "Builder", status, board_id: "main" } },
      approvals: approval ? { builder: "pending shell input" } : {},
      ptyBuffers: {}, sendInput, threadLog: [],
    } as never);

    useBoard.getState().threadSend("@Builder continue the task");

    expect(sendInput).not.toHaveBeenCalled();
    expect(useBoard.getState().threadLog.at(-1)?.text).toBe(message);
    vi.clearAllTimers();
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

    useBoard.getState().threadSend("@all status update");

    expect(sendInput).toHaveBeenCalledTimes(2);
    expect(useBoard.getState().threadLog.at(-1)?.text).toBe("input enqueued for 2 ready agents; collecting replies: status update");
    vi.clearAllTimers();
  });

  it("does not broadcast to exited, paused, or approval-waiting terminals", () => {
    vi.useFakeTimers();
    const sendInput = vi.fn((_agentId: string, _bytes: Uint8Array) => true);
    useBoard.setState({
      activeBoard: "main",
      agents: {
        ready: { id: "ready", name: "Codex", status: "working", board_id: "main" },
        paused: { id: "paused", name: "Claude", status: "paused", board_id: "main" },
        waiting: { id: "waiting", name: "Gemini", status: "waiting", board_id: "main" },
        blocked: { id: "blocked", name: "Aider", status: "blocked", board_id: "main" },
        idle: { id: "idle", name: "Shell", status: "idle", board_id: "main" },
        exited: { id: "exited", name: "Aider", status: "exited", board_id: "main" },
      },
      approvals: { waiting: "approval requested" },
      connected: true,
      canvasId: "test-canvas",
      ptyBuffers: {},
      sendInput,
      threadLog: [],
    } as never);

    useBoard.getState().threadSend("@all inspect the current branch");

    expect(sendInput).toHaveBeenCalledTimes(1);
    expect(sendInput.mock.calls[0][0]).toBe("ready");
    expect(useBoard.getState().threadLog.at(-1)?.text).toBe(
      "input enqueued for 1 ready agent; skipped paused: Terminal 2; awaiting approval: Terminal 3; blocked: Terminal 4; idle: Terminal 5; collecting replies: inspect the current branch",
    );
    vi.clearAllTimers();
  });

  it("reports exactly which Terminal failed during a partial @all broadcast", () => {
    vi.useFakeTimers();
    const sendInput = vi.fn((agentId: string, _bytes: Uint8Array) => agentId !== "first");
    useBoard.setState({
      activeBoard: "main",
      agents: {
        first: { id: "first", name: "Codex", status: "working", board_id: "main", seenAt: 1 },
        second: { id: "second", name: "Claude", status: "done", board_id: "main", seenAt: 2 },
        third: { id: "third", name: "Gemini", status: "working", board_id: "main", seenAt: 3 },
      },
      connected: true,
      canvasId: "test-canvas",
      ptyBuffers: {},
      sendInput,
      threadLog: [],
    } as never);

    useBoard.getState().threadSend("@all report your test results");

    expect(sendInput).toHaveBeenCalledTimes(3);
    expect(useBoard.getState().threadLog.at(-1)?.text).toBe(
      "input enqueued for 2/3 ready agents; couldn't reach: Terminal 1 (Codex); collecting replies: report your test results",
    );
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
      _requestId?: string,
      _initialInput?: string,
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
      expect(call[3]).toMatch(/audit Obsidian reliability|check Dex response routing/);
      expect(call[8]).toContain("CANVAS_RESULT: <concise findings or outcome>");
      expect(call[8]).toContain(call[3]);
    }
    expect(delegate.mock.calls[0][3]).toContain("audit Obsidian reliability");
    expect(delegate.mock.calls[2][3]).toContain("check Dex response routing");
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("parallel task sent to 2 codex agents");
  });

  it("identifies rejected parallel workers and gives a one-worker retry command", () => {
    const delegate = vi.fn((_from: string, _name: string) => delegate.mock.calls.length !== 2);
    useBoard.setState({
      connected: true, canvasId: "test-canvas",
      orchestrators: { orch: { name: "Dex", board: "main", wired: [] } },
      agents: {}, delegate, threadLog: [],
    } as never);

    useBoard.getState().commandAgents("orch", "parallel 3 codex audit the vault");

    expect(delegate).toHaveBeenCalledTimes(3);
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("parallel task sent to 2/3 codex agents");
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain(`not queued: ${delegate.mock.calls[1][1]}`);
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain('Retry with "parallel 1 codex audit the vault"');
    expect(new Set(delegate.mock.calls.map((call) => call[1])).size).toBe(3);
  });

  it("sends global parallel work as delegations with a result protocol", () => {
    const delegate = vi.fn((
      _from: string,
      _name: string,
      _cli: string,
      _task: string,
      _permission?: string,
      _position?: { x: number; y: number },
      _board?: string,
      _requestId?: string,
      _initialInput?: string,
    ) => true);
    useBoard.setState({
      activeBoard: "main",
      canvasId: "dex-global-parallel",
      connected: true,
      orchestrators: {},
      agents: {},
      delegate,
      threadLog: [],
    } as never);

    useBoard.getState().threadSend("parallel 2 codex Summarize README.md");

    expect(delegate).toHaveBeenCalledTimes(2);
    const orchestratorId = delegate.mock.calls[0][0];
    expect(orchestratorId).toMatch(/^orch-/);
    for (const call of delegate.mock.calls) {
      expect(call[0]).toBe(orchestratorId);
      expect(call[3]).toContain("Summarize README.md");
      expect(call[8]).toContain("CANVAS_RESULT: <concise findings or outcome>");
      expect(call[8]).toContain(call[3]);
      expect(call[6]).toBe("main");
    }
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("parallel delegation requests sent");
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
