import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBoard } from "./board";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type CoordinatorRequest = {
  cmd: string;
  canvas_id: string;
  board_id: string;
  agent_id: string;
  request_id: string;
  data: string;
};

class MockWS {
  static current: MockWS;
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = MockWS.CONNECTING;
  binaryType = "";
  sent: Array<string | Uint8Array | ArrayBuffer> = [];
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  private openListeners: Array<() => void> = [];

  constructor() { MockWS.current = this; }
  addEventListener(type: string, handler: () => void) {
    if (type === "open") this.openListeners.push(handler);
  }
  removeEventListener() {}
  open() {
    this.readyState = MockWS.OPEN;
    this.onopen?.();
    this.openListeners.forEach((handler) => handler());
  }
  close() {
    if (this.readyState === MockWS.CLOSED) return;
    this.readyState = MockWS.CLOSED;
    this.onclose?.();
  }
  send(data: string | Uint8Array | ArrayBuffer) { this.sent.push(data); }
  control(payload: object) { this.onmessage?.({ data: JSON.stringify(payload) }); }
  pty(agentId: string, output: string) {
    const agent = encoder.encode(agentId);
    const data = encoder.encode(output);
    const frame = new ArrayBuffer(1 + agent.length + data.length);
    const bytes = new Uint8Array(frame);
    bytes[0] = agent.length;
    bytes.set(agent, 1);
    bytes.set(data, 1 + agent.length);
    this.onmessage?.({ data: frame });
  }
  coordinatorRequests(): CoordinatorRequest[] {
    return this.sent.flatMap((frame) => typeof frame === "string" ? [JSON.parse(frame)] : [])
      .filter((message) => message.cmd === "coordinator_input");
  }
  terminalTargets() {
    return this.sent.flatMap((frame) => {
      if (typeof frame === "string") return [];
      const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
      return [decoder.decode(bytes.subarray(1, 1 + bytes[0]))];
    });
  }
}

function snapshot(canvasId: string, agents: Array<{ id: string; name?: string; status?: string; board?: string; paused?: boolean }>, ack = true, approvals = {}) {
  return {
    type: "snapshot", canvas_id: canvasId, features: ack ? ["coordinator_input_ack"] : [],
    agents: agents.map(({ id, name, status, board, paused }) => ({
      agent_id: id, name: name ?? id, command: "bash", permission: "supervised",
      board_id: board ?? "main", status: status ?? "working", output_bytes: 0, paused,
    })),
    approvals, boards: [{ board_id: "qa", name: "QA" }], layout: {},
  };
}

async function connect(boardSnapshot: ReturnType<typeof snapshot>, board = useBoard) {
  board.getState().connect("coordinator-test-token");
  const socket = MockWS.current;
  socket.open();
  socket.control(boardSnapshot);
  await vi.advanceTimersByTimeAsync(0);
  return socket;
}

function threadText(board = useBoard) {
  return board.getState().threadLog.map((line) => line.text).join("\n");
}

function receipt(socket: MockWS, request: CoordinatorRequest, status: string, message?: string) {
  socket.control({ type: "coordinator_input_result", request_id: request.request_id, agent_id: request.agent_id, status, message });
}

type SavedReceipt = {
  request_id: string;
  agent_id: string;
  board_id: string;
  status: "pending" | "written" | "held";
};

function recoverySnapshot(canvasId: string, agentId: string, receipts: SavedReceipt[] = []) {
  return {
    ...snapshot(canvasId, [{ id: agentId, name: "Builder" }]),
    features: ["coordinator_input_ack", "coordinator_input_recovery"],
    coordinator_input_receipts: receipts,
  };
}

function savedReceipt(request: CoordinatorRequest, status: SavedReceipt["status"]): SavedReceipt {
  const { request_id, agent_id, board_id } = request;
  return { request_id, agent_id, board_id, status };
}

async function reopen(socket: MockWS, boardSnapshot: ReturnType<typeof recoverySnapshot>) {
  const persisted = Object.entries(localStorage);
  socket.close();
  await vi.advanceTimersByTimeAsync(0);
  vi.clearAllTimers();
  // Simulate a process exit before any close-handler callbacks could update
  // the stored thread, then load a fresh store with only the saved data.
  localStorage.clear();
  for (const [key, value] of persisted) localStorage.setItem(key, value);
  vi.resetModules();
  const { useBoard: reopenedBoard } = await import("./board");
  expect(reopenedBoard).not.toBe(useBoard);
  const nextSocket = await connect(boardSnapshot, reopenedBoard);
  return { board: reopenedBoard, socket: nextSocket };
}

function expectNoResend(socket: MockWS) {
  expect(socket.coordinatorRequests()).toEqual([]);
  expect(socket.terminalTargets()).toEqual([]);
}

describe("coordinator terminal delivery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockWS);
    localStorage.clear();
    useBoard.setState(useBoard.getInitialState(), true);
  });

  afterEach(() => {
    MockWS.current?.close();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    useBoard.setState(useBoard.getInitialState(), true);
  });

  it("blocks terminal writes and new sessions when the snapshot reports no local connection", async () => {
    const agentId = "unreachable-worker";
    const message = recoverySnapshot("unreachable-runtime", agentId);
    const socket = await connect({
      ...message,
      agents: message.agents.map((agent) => ({ ...agent, runtime_connection: "unavailable" as const })),
    });
    expect(useBoard.getState().agents[agentId].runtime_connection).toBe("unavailable");
    const sentBefore = socket.sent.length;
    const pendingKeysBefore = Object.keys(localStorage).filter(key => key.startsWith("cv-coordinator-receipt:"));
    expect(useBoard.getState().sendInput(agentId, encoder.encode("raw input"))).toBe(false);
    useBoard.getState().threadSend("@Builder inspect the project");
    useBoard.getState().resumeAgent(agentId);
    useBoard.getState().freshAgentSession(agentId);
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.sent).toHaveLength(sentBefore);
    expectNoResend(socket);
    expect(Object.keys(localStorage).filter(key => key.startsWith("cv-coordinator-receipt:"))).toEqual(pendingKeysBefore);
    expect(threadText()).toContain("no terminal connection in this window");
    expect(useBoard.getState().agents[agentId].status).toBe("working");
  });

  it.each([
    ["broadcast", false], ["wired orchestrator", false],
    ["broadcast", true], ["wired orchestrator", true],
  ] as const)("skips paused and approval-waiting agents in %s with acknowledgements=%s", async (mode, ack) => {
    const scope = `${mode}-${ack}`;
    const ready = `ready-${scope}`;
    const paused = `paused-${scope}`;
    const held = `held-${scope}`;
    const prompting = `prompting-${scope}`;
    const otherBoard = `other-${scope}`;
    const socket = await connect(snapshot(`canvas-${scope}`, [
      { id: ready, name: "Builder" },
      { id: paused, name: "Paused", paused: true },
      { id: held, name: "Held", status: "done" },
      { id: prompting, name: "Prompting" },
      { id: otherBoard, name: "Unrelated", board: "qa" },
    ], ack, { [held]: "Approve the previous input" }));
    socket.pty(prompting, "Do you want to proceed? (y/n)\n");
    await vi.advanceTimersByTimeAsync(200);
    useBoard.setState({
      orchestrators: { orch: { name: "Coordinador", board: "main", wired: [ready, paused, held, prompting, otherBoard] } },
    });

    if (mode === "broadcast") useBoard.getState().threadSend("@all check the build");
    else useBoard.getState().commandAgents("orch", "check the build");

    if (ack) {
      expect(socket.terminalTargets()).toEqual([]);
      const [request] = socket.coordinatorRequests();
      expect(socket.coordinatorRequests()).toHaveLength(1);
      expect(request).toMatchObject({
        agent_id: ready, canvas_id: `canvas-${scope}`, board_id: "main",
        data: btoa("check the build\r"), request_id: expect.any(String),
      });
      receipt(socket, request, "written");
      await vi.advanceTimersByTimeAsync(0);
    } else {
      expect(socket.coordinatorRequests()).toEqual([]);
      expect(socket.terminalTargets()).toEqual([ready]);
    }
    expect(threadText()).toMatch(/skip|paused|awaiting approval/i);
    for (const target of [paused, held, prompting, otherBoard]) socket.pty(target, "DO-NOT-COLLECT-THIS-OUTPUT\n");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(threadText()).not.toContain("DO-NOT-COLLECT-THIS-OUTPUT");
  });

  it.each([
    ["written", /queued by Canvas/i],
    ["held", /awaiting approval/i],
    ["denied", /denied/i],
    ["rejected", /rejected/i],
    ["unconfirmed", /delivery unconfirmed/i],
  ] as const)("reports %s distinctly and only watches a written receipt", async (status, copy) => {
    const agentId = `receipt-${status}`;
    const canvasId = `canvas-${status}`;
    const socket = await connect(snapshot(canvasId, [{ id: agentId, name: "Builder" }]));
    useBoard.getState().threadSend("@Builder check the build");

    const [request] = socket.coordinatorRequests();
    expect(request).toMatchObject({ agent_id: agentId, canvas_id: canvasId, board_id: "main" });
    expect(threadText()).toMatch(/waiting for Canvas to confirm/i);
    socket.pty(agentId, "OUTPUT-ONLY-A-WRITTEN-RECEIPT-CAPTURES\n");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(threadText()).not.toContain("OUTPUT-ONLY-A-WRITTEN-RECEIPT-CAPTURES");

    if (status !== "unconfirmed") {
      receipt(socket, request, status);
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(threadText()).toMatch(copy);
    expect(threadText().includes("OUTPUT-ONLY-A-WRITTEN-RECEIPT-CAPTURES")).toBe(status === "written");
    expect(socket.terminalTargets()).toEqual([]);
    expect(socket.coordinatorRequests()).toHaveLength(1);
  });

  it("does not let an old receipt start a reply watcher on a different canvas with the same agent ID", async () => {
    const agentId = "shared-receipt-agent";
    const agents = [{ id: agentId, name: "Builder" }];
    const socket = await connect(snapshot("origin-receipt", agents));
    useBoard.getState().threadSend("@Builder check the origin");
    const [request] = socket.coordinatorRequests();

    socket.control(snapshot("destination-receipt", agents));
    receipt(socket, request, "written");
    socket.pty(agentId, "DESTINATION-ONLY-OUTPUT\n");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(threadText()).not.toMatch(/queued by Canvas|DESTINATION-ONLY-OUTPUT/i);
    const origin = localStorage.getItem("cv-thread-log:origin-receipt");
    expect(origin).toContain("check the origin");
    expect(origin).not.toContain("DESTINATION-ONLY-OUTPUT");
    expect(socket.coordinatorRequests()).toHaveLength(1);
  });

  it("does not replace a pending request for the same terminal", async () => {
    const socket = await connect(snapshot("canvas-serialized", [{ id: "serial-builder", name: "Builder" }]));
    const board = useBoard.getState();
    board.threadSend("@Builder first change");
    board.threadSend("@Builder second change");

    expect(socket.coordinatorRequests()).toHaveLength(1);
    const [first] = socket.coordinatorRequests();
    expect(atob(first.data)).toBe("first change\r");
    expect(threadText()).toMatch(/awaiting a delivery receipt/i);

    receipt(socket, first, "rejected", "The terminal is offline.");
    await vi.advanceTimersByTimeAsync(0);
    expect(threadText()).toContain("The terminal is offline.");
    board.threadSend("@Builder check after rejection");
    expect(socket.coordinatorRequests()).toHaveLength(2);
    expect(atob(socket.coordinatorRequests()[1].data)).toBe("check after rejection\r");
  });

  it("recovers a queued receipt exactly once after reopening with only saved browser state", async () => {
    const canvas = "reopen-coordinator-written";
    const agent = "reopen-written-builder";
    const socket = await connect(recoverySnapshot(canvas, agent));
    useBoard.getState().threadSend("@Builder check the release fixture");
    const [request] = socket.coordinatorRequests();
    expect(request).toMatchObject({ canvas_id: canvas, agent_id: agent, board_id: "main" });
    expect(threadText()).toMatch(/waiting for Canvas to confirm/i);

    const durable = recoverySnapshot(canvas, agent, [savedReceipt(request, "written")]);
    const reopened = await reopen(socket, durable);
    expect(threadText(reopened.board)).toContain("check the release fixture");
    expect(threadText(reopened.board).match(/queued by Canvas/gi) ?? []).toHaveLength(1);

    reopened.socket.control(durable);
    reopened.socket.pty(agent, "UNRELATED-SHELL-OUTPUT-AFTER-REOPEN\n");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(threadText(reopened.board).match(/queued by Canvas/gi) ?? []).toHaveLength(1);
    expect(threadText(reopened.board)).not.toContain("UNRELATED-SHELL-OUTPUT-AFTER-REOPEN");
    expectNoResend(reopened.socket);
  });

  it.each(["pending", "missing"] as const)("keeps a %s receipt unconfirmed and reconciles a later outcome", async (missingState) => {
    const canvas = `reopen-coordinator-${missingState}`;
    const agent = `${missingState}-reopen-builder`;
    const socket = await connect(recoverySnapshot(canvas, agent));
    useBoard.getState().threadSend("@Builder check the staging notes");
    const [request] = socket.coordinatorRequests();
    const unsettled = recoverySnapshot(canvas, agent, missingState === "pending" ? [savedReceipt(request, "pending")] : []);
    const reopened = await reopen(socket, unsettled);

    expect(threadText(reopened.board).match(/delivery unconfirmed/gi) ?? []).toHaveLength(1);
    reopened.socket.control(unsettled);
    expect(threadText(reopened.board).match(/delivery unconfirmed/gi) ?? []).toHaveLength(1);
    expect(threadText(reopened.board)).not.toMatch(/queued by Canvas/i);

    const completed = recoverySnapshot(canvas, agent, [savedReceipt(request, "written")]);
    reopened.socket.control(completed);
    reopened.socket.control(completed);
    expect(threadText(reopened.board).match(/queued by Canvas/gi) ?? []).toHaveLength(1);
    expectNoResend(reopened.socket);
  });

  it("ignores recovered records that match the request ID but belong to another canvas, board, or agent", async () => {
    const canvas = "reopen-coordinator-origin";
    const agent = "reopen-shared-builder";
    const socket = await connect(recoverySnapshot(canvas, agent));
    useBoard.getState().threadSend("@Builder check the origin fixture");
    const [request] = socket.coordinatorRequests();
    const exact = savedReceipt(request, "written");

    const reopened = await reopen(socket, recoverySnapshot("reopen-coordinator-destination", agent, [exact]));
    expect(threadText(reopened.board)).not.toMatch(/queued by Canvas|check the origin fixture/i);
    reopened.socket.control(recoverySnapshot(canvas, agent, [{ ...exact, board_id: "qa" }]));
    expect(threadText(reopened.board)).not.toMatch(/queued by Canvas/i);
    reopened.socket.control(recoverySnapshot(canvas, agent, [{ ...exact, agent_id: "unrelated-builder" }]));
    expect(threadText(reopened.board)).not.toMatch(/queued by Canvas/i);

    reopened.socket.control(recoverySnapshot(canvas, agent, [exact]));
    expect(threadText(reopened.board).match(/queued by Canvas/gi) ?? []).toHaveLength(1);
    expectNoResend(reopened.socket);
  });

  it("distinguishes a previous hold from an approval still available after restart", async () => {
    const canvas = "reopen-coordinator-held";
    const agent = "reopen-held-builder";
    const socket = await connect(recoverySnapshot(canvas, agent));
    useBoard.getState().threadSend("@Builder check the approved fixture");
    const [request] = socket.coordinatorRequests();
    const reopened = await reopen(socket, recoverySnapshot(canvas, agent, [savedReceipt(request, "held")]));

    expect(threadText(reopened.board)).toMatch(/held|hold/i);
    expect(threadText(reopened.board)).toMatch(/no longer (available|pending|active)|expired|was lost/i);
    expect(reopened.board.getState().approvals[agent]).toBeUndefined();
    expect(threadText(reopened.board)).not.toMatch(/queued by Canvas/i);
    expectNoResend(reopened.socket);
  });

  it("preserves an explicit unconfirmed backend receipt for later reconciliation", async () => {
    const canvas = "reopen-coordinator-native-unconfirmed";
    const agent = "reopen-unconfirmed-builder";
    const socket = await connect(recoverySnapshot(canvas, agent));
    useBoard.getState().threadSend("@Builder check a recorded receipt");
    const [request] = socket.coordinatorRequests();
    receipt(socket, request, "unconfirmed", "Canvas did not finish recording this receipt.");
    await vi.advanceTimersByTimeAsync(0);
    expect(threadText()).toMatch(/delivery unconfirmed/i);
    expect(threadText()).toContain("Canvas did not finish recording this receipt.");
    const reopened = await reopen(socket, recoverySnapshot(canvas, agent, [savedReceipt(request, "written")]));

    expect(threadText(reopened.board).match(/delivery unconfirmed/gi) ?? []).toHaveLength(1);
    expect(threadText(reopened.board).match(/queued by Canvas/gi) ?? []).toHaveLength(1);
    expectNoResend(reopened.socket);
  });

  it("accepts definitive snapshot evidence while a live request still awaits its direct receipt", async () => {
    const canvas = "coordinator-snapshot-before-direct-receipt";
    const agent = "live-snapshot-builder";
    const socket = await connect(recoverySnapshot(canvas, agent));
    useBoard.getState().threadSend("@Builder check the live receipt");
    const [request] = socket.coordinatorRequests();

    socket.control(recoverySnapshot(canvas, agent, [savedReceipt(request, "pending")]));
    expect(threadText()).not.toMatch(/delivery unconfirmed/i);
    const confirmed = recoverySnapshot(canvas, agent, [savedReceipt(request, "written")]);
    socket.control(confirmed);
    socket.control(confirmed);
    expect(threadText().match(/queued by Canvas/gi) ?? []).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5_001);
    expect(threadText().match(/queued by Canvas/gi) ?? []).toHaveLength(1);
    expect(threadText()).not.toMatch(/delivery unconfirmed/i);
    expect(socket.coordinatorRequests()).toHaveLength(1);
    expect(socket.terminalTargets()).toEqual([]);
  });
});
