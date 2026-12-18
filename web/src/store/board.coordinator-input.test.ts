import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBoard } from "./board";
import { rememberCoordinatorReceipt } from "./coordinatorRequests";

const encoder = new TextEncoder();

type CoordinatorRequest = {
  cmd: string;
  canvas_id: string;
  board_id: string;
  agent_id: string;
  request_id: string;
  data: string;
  input_mode?: string;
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
}

type SnapshotPayload = {
  type: string;
  canvas_id: string;
  features: string[];
  agents: Array<{
    agent_id: string;
    name: string;
    command: string;
    permission: string;
    board_id: string;
    status: string;
    output_bytes: number;
  }>;
  boards: never[];
  layout: Record<string, never>;
  coordinator_input_receipts?: Array<{
    request_id: string;
    agent_id: string;
    board_id: string;
    status: string;
  }>;
};

function snapshot(canvasId: string, agentId: string): SnapshotPayload {
  return {
    type: "snapshot", canvas_id: canvasId,
    features: ["coordinator_input_ack", "coordinator_input_recovery", "acp_prompt_input"],
    agents: [{
      agent_id: agentId, name: "Builder", command: "bash", permission: "supervised",
      board_id: "main", status: "working", output_bytes: 0,
    }],
    boards: [], layout: {},
  };
}

async function connect(boardSnapshot: ReturnType<typeof snapshot>) {
  useBoard.getState().connect("coordinator-test-token");
  const socket = MockWS.current;
  socket.open();
  socket.control(boardSnapshot);
  await vi.advanceTimersByTimeAsync(0);
  return socket;
}

function threadText() {
  return useBoard.getState().threadLog.map((line) => line.text).join("\n");
}

describe("coordinator terminal delivery", () => {
  const initial = useBoard.getInitialState();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockWS);
    localStorage.clear();
    useBoard.setState(initial, true);
  });

  afterEach(() => {
    MockWS.current?.close();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    useBoard.setState(initial, true);
    localStorage.clear();
  });

  it("starts collecting the reply when a held coordinator input is approved", async () => {
    const socket = await connect(snapshot("coordinator-approval", "held-builder"));
    useBoard.getState().threadSend("@Builder inspect the release");
    const [request] = socket.coordinatorRequests();
    socket.control({
      type: "coordinator_input_result", request_id: request.request_id,
      agent_id: "held-builder", status: "held", message: "Waiting for operator approval.",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(threadText()).toContain("awaiting approval");

    socket.pty("held-builder", "release inspection answer\n");
    socket.control({ type: "approval_resolved", agent_id: "held-builder", approved: true });
    socket.control({ type: "status", agent_id: "held-builder", status: "done", source: "canvas" });
    await vi.advanceTimersByTimeAsync(2_100);

    expect(threadText()).toContain("release inspection answer");
  });

  it("reports held direct input as written only after operator approval", async () => {
    const socket = await connect(snapshot("coordinator-direct-held", "held-builder"));
    const receipts: string[] = [];
    expect(useBoard.getState().sendAgentMessage("held-builder", "review this output", (receipt) => receipts.push(receipt.status))).toBe(true);
    const [request] = socket.coordinatorRequests();
    socket.control({
      type: "coordinator_input_result", request_id: request.request_id,
      agent_id: "held-builder", status: "held", message: "Waiting for operator approval.",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(receipts).toEqual(["held"]);

    socket.control({ type: "approval_resolved", agent_id: "held-builder", approved: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(receipts).toEqual(["held", "written"]);
  });

  it("corrects a recovered unconfirmed receipt when reconnect confirms delivery", async () => {
    const canvasId = "coordinator-confirmed-after-reconnect";
    rememberCoordinatorReceipt(canvasId, {
      requestId: "confirm-after-reconnect", agentId: "repeat-builder", boardId: "main", label: "Builder",
    });

    let socket = await connect({
      ...snapshot(canvasId, "repeat-builder"),
      coordinator_input_receipts: [
        { request_id: "confirm-after-reconnect", agent_id: "repeat-builder", board_id: "main", status: "pending" },
      ],
    });
    expect(threadText()).toContain("delivery unconfirmed after reopening");
    socket.close();
    await vi.advanceTimersByTimeAsync(0);

    socket = await connect({
      ...snapshot(canvasId, "repeat-builder"),
      coordinator_input_receipts: [
        { request_id: "confirm-after-reconnect", agent_id: "repeat-builder", board_id: "main", status: "written" },
      ],
    });

    expect(threadText()).toContain("delivery unconfirmed after reopening");
    expect(threadText()).toContain("input queued by Canvas before reopening");
  });

  it("recovers identical outcomes from separate sends as separate receipt lines", async () => {
    const canvasId = "coordinator-repeat-recovery";
    rememberCoordinatorReceipt(canvasId, {
      requestId: "repeat-1", agentId: "repeat-builder", boardId: "main", label: "Builder",
    });
    rememberCoordinatorReceipt(canvasId, {
      requestId: "repeat-2", agentId: "repeat-builder", boardId: "main", label: "Builder",
    });

    await connect({
      ...snapshot(canvasId, "repeat-builder"),
      coordinator_input_receipts: [
        { request_id: "repeat-1", agent_id: "repeat-builder", board_id: "main", status: "written" },
        { request_id: "repeat-2", agent_id: "repeat-builder", board_id: "main", status: "written" },
      ],
    });

    const recovered = useBoard.getState().threadLog.filter((line) =>
      line.text === "Builder: input queued by Canvas before reopening. Open the terminal to check the result."
    );
    expect(recovered).toHaveLength(2);
    expect(recovered.map((line) => line.coordinatorReceiptId)).toEqual(["repeat-1", "repeat-2"]);
  });

  it("tracks daemon invalidations for durable conversation views", async () => {
    const socket = await connect(snapshot("thread-invalidations", "builder"));
    expect(useBoard.getState().threadRevisions.builder ?? 0).toBe(0);
    socket.control({ type: "thread_changed", agent_id: "builder" });
    socket.control({ type: "thread_changed", agent_id: "builder" });
    socket.control({ type: "thread_changed", agent_id: "other" });
    await vi.advanceTimersByTimeAsync(0);
    expect(useBoard.getState().threadRevisions.builder).toBe(2);
    expect(useBoard.getState().threadRevisions.other).toBe(1);
  });

  it("routes a project message once and keeps both sides of the exchange scoped", async () => {
    const data = snapshot("project", "builder");
    data.agents[0].command = "codex";
    const socket = await connect(data);
    const send = useBoard.getState().sendProjectMessage;
    expect(send("project", "builder", "Review the README")).toBe(true);
    expect(send("project", "builder", "Double send")).toBe(false);
    expect(socket.coordinatorRequests()).toHaveLength(1);
    const [request] = socket.coordinatorRequests();
    expect(atob(request.data)).toBe("Review the README\r");
    socket.control({ type: "coordinator_input_result", request_id: request.request_id,
      agent_id: "builder", status: "denied" });
    await vi.advanceTimersByTimeAsync(0);
    expect(useBoard.getState().threadLog.filter(line => line.role === "you"))
      .toEqual([{ agentId: "builder", role: "you", text: "Review the README" }]);
    expect(useBoard.getState().threadLog.at(-1)).toMatchObject({
      agentId: "builder", text: expect.stringContaining("denied"),
    });
  });

  it("never sends a project message to a shell or stale session", async () => {
    const socket = await connect(snapshot("project", "builder"));
    const send = useBoard.getState().sendProjectMessage;
    expect(send("project", "builder", "test")).toBe(false);
    const agent = { ...useBoard.getState().agents.builder, command: "claude" };
    useBoard.setState({ agents: { builder: agent } });
    expect(send("other", "builder", "test")).toBe(false);
    for (const input of ["  ", "one\ntwo", "one\rtwo", "\x1b[A", "🧭".repeat(901)]) {
      expect(send("project", "builder", input)).toBe(false);
    }
    for (const patch of [{ paused: true }, { status: "exited" }, { status: "done" }, { board_id: "other" }] as const) {
      useBoard.setState({ agents: { builder: { ...agent, ...patch } } });
      expect(send("project", "builder", "test")).toBe(false);
    }
    useBoard.setState({ agents: { builder: agent }, approvals: { builder: "pending" } });
    expect(send("project", "builder", "test")).toBe(false);
    useBoard.setState({ approvals: {}, connected: false });
    expect(send("project", "builder", "test")).toBe(false);
    expect(socket.coordinatorRequests()).toHaveLength(0);
    expect(threadText()).not.toContain("test");
  });

  it("sendAgentMessage delivers operator text through the acknowledged coordinator path", async () => {
    const socket = await connect(snapshot("coordinator-direct-send", "direct-builder"));
    const receipts: string[] = [];
    expect(useBoard.getState().sendAgentMessage("direct-builder", "review this output", (receipt) => receipts.push(receipt.status))).toBe(true);
    expect(useBoard.getState().sendAgentMessage("direct-builder", "second review")).toBe(false);
    expect(socket.coordinatorRequests()).toHaveLength(1);
    const [request] = socket.coordinatorRequests();
    expect(request.agent_id).toBe("direct-builder");
    expect(request.board_id).toBe("main");
    expect(atob(request.data)).toBe("review this output\r");

    socket.control({
      type: "coordinator_input_result", request_id: request.request_id,
      agent_id: "direct-builder", status: "written",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(receipts).toEqual(["written"]);
    expect(threadText()).toContain("input queued by Canvas");
  });

  it("sendAgentMessage reports asynchronous daemon rejection to the receipt callback", async () => {
    const socket = await connect(snapshot("coordinator-direct-reject", "direct-builder"));
    const receipts: string[] = [];
    expect(useBoard.getState().sendAgentMessage("direct-builder", "review this output", (receipt) => receipts.push(receipt.status))).toBe(true);
    const [request] = socket.coordinatorRequests();

    socket.control({
      type: "coordinator_input_result", request_id: request.request_id,
      agent_id: "direct-builder", status: "rejected", message: "approval already pending",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(receipts).toEqual(["rejected"]);
    expect(threadText()).toContain("input rejected");
  });

  it("sendAgentMessage uses prompt text mode for structured ACP agents", async () => {
    const data = snapshot("coordinator-acp-send", "acp-builder");
    data.agents[0].command = "acp:fixture-agent";
    const socket = await connect(data);
    const receipts: string[] = [];
    expect(useBoard.getState().sendAgentMessage("acp-builder", "review this output", (receipt) => receipts.push(receipt.status))).toBe(true);
    const [request] = socket.coordinatorRequests();
    expect(atob(request.data)).toBe("review this output");
    expect(request.input_mode).toBe("prompt_text");

    socket.control({
      type: "coordinator_input_result", request_id: request.request_id,
      agent_id: "acp-builder", status: "written",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(receipts).toEqual(["written"]);
    expect(threadText()).toContain("structured replies appear in the durable thread");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(threadText()).not.toContain("no reply");
  });

});
