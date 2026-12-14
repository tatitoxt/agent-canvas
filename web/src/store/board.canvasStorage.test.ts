import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DelegationPanel } from "../components/DelegationPanel";
import { HistoryPanel } from "../components/HistoryPanel";
import { InboxPanel } from "../components/InboxPanel";
import { NoticePill } from "../components/NoticePill";
import { useBoard } from "./board";

class MockWS {
  static instances: MockWS[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = MockWS.CONNECTING;
  binaryType = "";
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  private listeners: Record<string, Array<() => void>> = {};

  constructor(_url: string) {
    MockWS.instances.push(this);
  }
  send(_data: unknown) {}
  addEventListener(type: string, callback: () => void) {
    (this.listeners[type] ??= []).push(callback);
  }
  removeEventListener() {}
  open() {
    this.readyState = MockWS.OPEN;
    this.onopen?.();
    this.listeners.open?.forEach((callback) => callback());
  }
  close() {
    this.readyState = MockWS.CLOSED;
    this.onclose?.();
  }
  control(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const snapshot = (canvasId: string) => ({
  type: "snapshot",
  canvas_id: canvasId,
  features: [],
  boards: [{ board_id: "main", name: "Main" }],
  agents: [],
  delegations: [],
  workspaces: [],
  layout: {},
  approvals: {},
  automations: [],
  accounts: [],
  notes: [],
  artifacts: [],
  loops: [],
  repo_url: null,
  cli_identities: {},
});

describe("canvas storage migration fallback", () => {
  beforeEach(() => {
    localStorage.clear();
    MockWS.instances = [];
    useBoard.setState({ connected: false, canvasId: null, panelNodes: {}, activeBoard: "main" });
  });

  afterEach(() => {
    if (!vi.isFakeTimers()) vi.useFakeTimers();
    for (const socket of MockWS.instances) {
      if (socket.readyState === MockWS.OPEN) socket.close();
    }
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("shows a validated board recovery notice once per canvas and quarantined file", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const firstFile = "board.db.corrupt-1770000000";
    const secondFile = "board.db.corrupt-1770000000-2";
    const host = document.createElement("div");
    const root = createRoot(host);
    const banner = () => host.querySelector('[aria-label="Board recovery"]');
    const sendSnapshot = async (socket: MockWS, canvasId: string, file?: string) => {
      await act(async () => {
        socket.control({ ...snapshot(canvasId), ...(file ? { recovery_backup_file: file } : {}) });
        await flush();
      });
    };
    try {
      act(() => root.render(createElement(NoticePill)));
      useBoard.getState().connect("test-token");
      const socket = MockWS.instances[0];
      socket.open();
      await flush();

      await sendSnapshot(socket, "canvas-recovery", `../${firstFile}`);
      expect(banner()).toBeNull();
      await sendSnapshot(socket, "canvas-recovery", firstFile);
      expect(banner()?.textContent).toContain(`.canvas/${firstFile}`);
      act(() => banner()!.querySelector("button")!.click());
      expect(banner()).toBeNull();
      await sendSnapshot(socket, "canvas-recovery", firstFile);
      expect(banner()).toBeNull();
      await sendSnapshot(socket, "canvas-recovery", secondFile);
      expect(banner()?.textContent).toContain(`.canvas/${secondFile}`);
      await sendSnapshot(socket, "other-canvas-recovery", firstFile);
      expect(banner()?.textContent).toContain(`.canvas/${firstFile}`);
    } finally {
      act(() => root.unmount());
    }
  });

  it("keeps legacy layout visible on its claiming canvas when quota blocks migration", async () => {
    const legacyPanels = {
      main: { "panel-inbox": { panel: "inbox", x: 120, y: 80, w: 480, h: 320 } },
    };
    localStorage.setItem("cv-panelnodes", JSON.stringify(legacyPanels));
    const originalSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "cv-panelnodes:canvas-a") throw new DOMException("quota exceeded", "QuotaExceededError");
      originalSetItem.call(this, key, value);
    });
    vi.stubGlobal("WebSocket", MockWS);

    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[0];
    socket.open();
    await flush();
    socket.control(snapshot("canvas-a"));
    await flush();

    expect(useBoard.getState().panelNodes.main["panel-inbox"].x).toBe(120);
    expect(localStorage.getItem("cv-panelnodes")).toBe(JSON.stringify(legacyPanels));
    expect(localStorage.getItem("cv-panelnodes:canvas-a")).toBeNull();

    socket.control(snapshot("canvas-b"));
    await flush();
    expect(useBoard.getState().panelNodes).toEqual({});

    socket.control(snapshot("canvas-a"));
    await flush();
    expect(useBoard.getState().panelNodes.main["panel-inbox"].x).toBe(120);
  });

  it.each(["direct message", "orchestrator"])("keeps a pending Dex reply from a %s in its originating canvas after reconnecting", async (via) => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockWS);
    useBoard.setState({ threadLog: [], vaultDir: "" });
    const origin = snapshot("dex-origin");
    const destination = snapshot("dex-destination");
    const connect = async (message: object) => {
      useBoard.getState().connect("test-token");
      const socket = MockWS.instances.at(-1)!;
      socket.open();
      await vi.advanceTimersByTimeAsync(0);
      socket.control(message);
      return socket;
    };
    const agent = { agent_id: "agt_1", name: "Builder", command: "bash", status: "working", board_id: "main" };
    const socketA = await connect({ ...origin, agents: [agent] });
    if (via === "orchestrator") {
      useBoard.setState({ orchestrators: { orch: { name: "Dex", board: "main", wired: [agent.agent_id] } } });
      useBoard.getState().commandAgents("orch", "Origin-only task");
    } else {
      useBoard.getState().threadSend("@Builder Origin-only task");
    }
    const originLog = JSON.parse(localStorage.getItem("cv-thread-log:dex-origin")!);
    expect(originLog.at(-1)?.text).toMatch(/collecting repl/);

    socketA.close();
    const socketB = await connect(destination);
    useBoard.getState().threadSend("help");
    const destinationLog = useBoard.getState().threadLog;
    const destinationSaved = localStorage.getItem("cv-thread-log:dex-destination");
    await vi.advanceTimersByTimeAsync(500);
    expect(useBoard.getState().canvasId).toBe("dex-destination");
    expect(useBoard.getState().threadLog).toEqual(destinationLog);
    expect(localStorage.getItem("cv-thread-log:dex-destination")).toBe(destinationSaved);
    const originSaved = JSON.parse(localStorage.getItem("cv-thread-log:dex-origin")!);
    expect(originSaved.slice(0, -1)).toEqual(originLog);
    expect(originSaved.at(-1)?.text).toBe("… Builder: agent is no longer available before a reply was captured.");

    socketB.close();
    await connect(origin);
    expect(useBoard.getState().threadLog).toEqual(originSaved);
  });

  it("persists backend errors only for the linked task", async () => {
    useBoard.setState({ threadLog: [] });
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockWS);
    vi.spyOn(console, "error").mockImplementation(() => {});
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    socket.open();
    await vi.advanceTimersByTimeAsync(0);
    socket.control({ ...snapshot("task-board"), agents: [
      { agent_id: "a", name: "Task A", command: "codex", status: "working" },
      { agent_id: "b", name: "Shell", command: "bash", status: "working" },
    ] });
    useBoard.setState({ panelNodes: { main: { draft: {
      panel: "task", x: 0, y: 0, w: 520, h: 374,
      task: { text: "review", cli: "codex", workspace: "", permission: "supervised", agentId: "a", run: "Task A" },
    } } } });
    socket.control({ type: "error", agent_id: "a", message: "Needs attention" });
    socket.control({ type: "error", agent_id: "b", message: "Other session" });
    const log = JSON.parse(localStorage.getItem("cv-thread-log:task-board")!);
    expect(log).toEqual([{ role: "thread", agentId: "a", text: "Terminal error: Needs attention" }]);
  });

  it("clears returned Inbox rows without losing delegation history or replay across reload", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("WebSocket", MockWS);
    const send = vi.spyOn(MockWS.prototype, "send");
    const returned = {
      edge_id: "returned-edge", from: "parent", to: "child",
      task: "Review the result", result: "Review completed", state: "returned", files: 0,
    };
    const pending = {
      edge_id: "pending-edge", from: "parent", to: "child", task: "Waiting for review", state: "delegated", files: 0,
    };
    const agents = [
      { agent_id: "parent", name: "Parent", command: "bash", status: "working" },
      { agent_id: "child", name: "Child", command: "bash", permission: "supervised", status: "exited" },
    ];
    const connect = async (canvasId: string) => {
      useBoard.getState().connect("test-token");
      const socket = MockWS.instances.at(-1)!;
      socket.open();
      await vi.advanceTimersByTimeAsync(0);
      socket.control({ ...snapshot(canvasId), agents, delegations: [returned, pending] });
      return socket;
    };
    function Panels() {
      const edgeId = useBoard((s) => s.edgeDetail);
      const noop = () => {};
      return createElement(Fragment, null,
        createElement(InboxPanel, { onOpenAgent: noop }),
        createElement("section", { "aria-label": "History" },
          createElement(HistoryPanel, { onOpenEdge: useBoard.getState().setEdgeDetail })),
        edgeId && createElement(DelegationPanel, { edgeId, onClose: noop, onOpenAgent: noop }),
      );
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    const inbox = () => host.querySelector('[data-panel="inbox"]')!;
    const history = () => host.querySelector('[aria-label="History"]')!;
    const click = (within: ParentNode, name: string) => {
      const button = [...within.querySelectorAll("button")].find((node) => node.textContent?.includes(name))!;
      act(() => button.click());
    };
    try {
      const original = await connect("returned-test");
      act(() => root.render(createElement(Panels)));
      expect(inbox().textContent).toContain("Review completed");
      send.mockClear();
      click(inbox(), "clear");
      expect(inbox().textContent).not.toContain("Review completed");
      expect(inbox().textContent).toContain("Waiting for review");
      expect.soft(history().textContent).toContain("Review the result");
      expect(send).not.toHaveBeenCalled();

      await act(async () => {
        original.close();
        useBoard.setState(useBoard.getInitialState());
        await connect("returned-test");
      });
      expect(localStorage.getItem("cv-inbox-dismissed-returns:returned-test")).toBe(JSON.stringify({ [returned.edge_id]: true }));
      expect.soft(inbox().textContent).not.toContain("Review completed");
      expect(inbox().textContent).toContain("Waiting for review");
      click(history(), "Review the result");
      expect(host.textContent).toContain("Review completed");
      send.mockClear();
      click(host, "replay this delegation");
      const [frame] = send.mock.calls[0];
      expect(JSON.parse(String(frame))).toMatchObject({
        cmd: "delegate", from: "parent", name: "Child-retry", command: "bash", task: "Review the result",
      });
      act(() => MockWS.instances.at(-1)!.control({
        type: "result", edge_id: pending.edge_id, summary: "Another review completed", files: 0,
      }));
      expect(inbox().textContent).toContain("Another review completed");

      await act(async () => {
        MockWS.instances.at(-1)!.close();
        await connect("another-returned-test");
      });
      expect(inbox().textContent).toContain("Review completed");
    } finally {
      act(() => root.unmount());
    }
  });
});
