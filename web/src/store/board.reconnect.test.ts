import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it, vi, afterEach } from "vitest";
import { VaultPanel } from "../components/VaultPanel";
import { NoticePill } from "../components/NoticePill";
import { SettingsPanel } from "../components/SettingsPanel";
import { useBoard } from "./board";
import { takeDelegationRequest } from "./delegationRequests";
import { createVaultDraftLock, saveVaultDraftsBeforeUnmount, vaultDraftSavers } from "../board/vaultDraftRegistry";

/** Two-socket reconnect regression: a resize queued while the socket is
 * down must survive the client replacement and flush into the PTYs the
 * daemon reports alive in the first snapshot of the NEXT socket — and only
 * those. Covers the loss reviewed in PR #109 where pendingPtyResizes lived
 * inside the discarded client. */

class MockWS {
  static instances: MockWS[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = 0;
  sent: unknown[] = [];
  binaryType = "";
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  private listeners: Record<string, Array<() => void>> = {};

  constructor(public url: string) {
    MockWS.instances.push(this);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  addEventListener(type: string, cb: () => void) {
    (this.listeners[type] ??= []).push(cb);
  }
  removeEventListener() {}
  open() {
    this.readyState = 1;
    this.onopen?.();
    (this.listeners["open"] ?? []).forEach((cb) => cb());
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  control(msg: object) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  readResult(path: string, text: string | null) {
    const request = [...this.sent].reverse().map((raw) => JSON.parse(String(raw))).find((msg) => msg.cmd === "vault_read" && msg.path === path);
    if (!request?.request_id) throw new Error(`No correlated read sent for ${path}`);
    this.control({ type: "vault_read_result", dir: request.dir, path, request_id: request.request_id, text, error: text === null ? "could not read note" : null });
  }
  commands() {
    return this.sent.map((raw) => JSON.parse(String(raw)));
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const snapshotMsg = (agents: Array<Record<string, unknown>>) => ({
  type: "snapshot",
  agents: agents.map((a) => ({
    name: "t",
    command: "bash",
    permission: "auto",
    status: "running",
    workspace_id: null,
    board_id: "main",
    output_bytes: 0,
    ...a,
  })),
  accounts: [],
  artifacts: [],
  notes: [],
  workspaces: [],
  automations: [],
  loops: [],
  boards: [],
  layout: {},
  approvals: {},
});

it("shows the saved recovery filename and remembers dismissal by canvas and incident", async () => {
  vi.stubGlobal("WebSocket", MockWS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const original = useBoard.getState();
  const canvas = "board-recovery-notice";
  const otherCanvas = "other-board-recovery-notice";
  const firstFile = "board.db.corrupt-1770000000";
  const secondFile = "board.db.corrupt-1770000000-2";
  const host = document.createElement("div");
  const root = createRoot(host);
  const banner = () => host.querySelector('[aria-label="Board recovery"]');
  const sendSnapshot = (socket: MockWS, identity: string, file?: string) =>
    act(() => socket.control({ ...snapshotMsg([]), canvas_id: identity, ...(file ? { recovery_backup_file: file } : {}) }));

  try {
    useBoard.setState({ connected: false, canvasId: null, recoveryBackupFile: null, dismissedRecoveryBackups: {} });
    act(() => root.render(createElement("div", null, createElement(NoticePill), createElement(SettingsPanel))));
    await act(async () => {
      useBoard.getState().connect("test-token");
      MockWS.instances.at(-1)!.open();
      await flush();
    });
    const firstSocket = MockWS.instances.at(-1)!;
    sendSnapshot(firstSocket, canvas, firstFile);
    expect(banner()?.textContent).toContain(`.canvas/${firstFile}`);
    act(() => banner()!.querySelector("button")!.click());
    expect(banner()).toBeNull();
    expect(host.textContent).toContain(`.canvas/${firstFile}`);

    await act(async () => {
      firstSocket.close();
      // Reset notice state as a fresh client would before its first snapshot.
      useBoard.setState({ canvasId: null, recoveryBackupFile: null, dismissedRecoveryBackups: {} });
      useBoard.getState().connect("test-token");
      MockWS.instances.at(-1)!.open();
      await flush();
    });
    const reconnect = MockWS.instances.at(-1)!;
    sendSnapshot(reconnect, canvas, firstFile);
    expect(banner()).toBeNull();
    sendSnapshot(reconnect, canvas, secondFile);
    expect(banner()?.textContent).toContain(`.canvas/${secondFile}`);
    sendSnapshot(reconnect, otherCanvas, firstFile);
    expect(banner()?.textContent).toContain(`.canvas/${firstFile}`);
    sendSnapshot(reconnect, canvas, "../board.db.corrupt-1770000000");
    expect(banner()).toBeNull();
    sendSnapshot(reconnect, otherCanvas);
    expect(banner()).toBeNull();
  } finally {
    act(() => {
      MockWS.instances.at(-1)?.close();
      root.unmount();
      useBoard.setState(original, true);
    });
    localStorage.removeItem(`cv-dismissed-recovery-backups:${canvas}`);
    MockWS.instances = [];
    vi.unstubAllGlobals();
  }
});

describe("cross-canvas snapshot draft protection", () => {
  it("shows recovered notes and text artifacts on their new board without switching away", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    useBoard.setState({ connected: false, activeBoard: "main", notes: {}, artifacts: {} });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    try {
      socket.open();
      await flush();
      const board = { board_id: "recovered-1", name: "Delivery · Recovered" };
      const note = { note_id: "recovered-note", board_id: board.board_id, col: "done", text: "Review", pos: 0 };
      const artifact = { artifact_id: "recovered-report", board_id: board.board_id, title: "QA report", text: "Passed", kind: "report", created_at: "2026-12-02" };
      socket.control({ type: "snapshot_notes_recovered", boards: [board], notes: [note], artifacts: [artifact] });
      const state = useBoard.getState();
      expect(state.boards[board.board_id]).toBe(board.name);
      expect(state.activeBoard).toBe("main");
      expect(state.notes[note.note_id]).toEqual(note);
      expect(state.artifacts[artifact.artifact_id]).toEqual(artifact);
    } finally {
      socket.close();
      useBoard.setState(original, true);
      MockWS.instances = [];
      vi.unstubAllGlobals();
    }
  });

  it("waits for an explicit vault choice when only a legacy default is saved", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    localStorage.setItem("cv-vault-dir", "/legacy/Documents");
    const identity = "vault-choice-canvas";
    useBoard.setState({ connected: false, vaultDir: "" });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    try {
      socket.open();
      socket.control({ ...snapshotMsg([]), canvas_id: identity });
      await flush();
      expect(socket.commands().some((msg) => msg.cmd.startsWith("vault_"))).toBe(false);

      useBoard.getState().vaultDiscover();
      expect(socket.commands().at(-1)).toEqual({ cmd: "vault_discover" });
      socket.control({ type: "vault_discovered", vaults: [{ name: "Notes", path: "/vault" }] });
      expect(useBoard.getState().vaultDir).toBe("");

      const mounted = useBoard.getState().vaultList("/vault");
      const request = socket.commands().at(-1);
      expect(request).toMatchObject({ cmd: "vault_list", dir: "/vault" });
      socket.control({ type: "vault_list_result", request_id: request.request_id, dir: "/vault", entries: [] });
      expect(await mounted).toBe(true);
      expect(localStorage.getItem(`cv-vault-selection:${identity}`)).toBe(JSON.stringify("/vault"));

      socket.close();
      useBoard.setState({ vaultDir: "" });
      useBoard.getState().connect("test-token");
      const reconnect = MockWS.instances.at(-1)!;
      reconnect.open();
      await flush();
      expect(reconnect.commands().filter((msg) => msg.cmd.startsWith("vault_"))).toEqual([]);
      reconnect.control({ ...snapshotMsg([]), canvas_id: identity });
      expect(reconnect.commands().filter((msg) => msg.cmd.startsWith("vault_"))).toEqual([
        expect.objectContaining({ cmd: "vault_list", dir: "/vault" }),
      ]);
      useBoard.setState({ vaultFile: { path: "private.md", text: "old canvas" } });
      reconnect.close();
      useBoard.getState().connect("test-token");
      const other = MockWS.instances.at(-1)!;
      other.open();
      other.control({ ...snapshotMsg([]), canvas_id: "different-vault-canvas" });
      expect(other.commands().some((msg) => msg.cmd.startsWith("vault_"))).toBe(false);
      expect(useBoard.getState().vaultDir).toBe("");
      expect(useBoard.getState().vaultFile).toBeNull();
    } finally {
      MockWS.instances.at(-1)?.close();
      useBoard.setState(original, true);
      localStorage.removeItem("cv-vault-dir");
      localStorage.removeItem(`cv-vault-selection:${identity}`);
      MockWS.instances = [];
      vi.unstubAllGlobals();
    }
  });

  it("keeps finished agents and their cards when the socket rejects clear requests", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const agents = {
      doneMain: { id: "doneMain", name: "Done Main", status: "exited" as const, board_id: "main" },
      activeMain: { id: "activeMain", name: "Active Main", status: "working" as const, board_id: "main" },
      doneOther: { id: "doneOther", name: "Done Other", status: "exited" as const, board_id: "qa" },
    };
    const termNodes = {
      main: {
        "term-doneMain": { x: 0, y: 0, w: 300, h: 200 },
        "term-activeMain": { x: 320, y: 0, w: 300, h: 200 },
        "term-orphan": { x: 640, y: 0, w: 300, h: 200 },
      },
    };
    useBoard.setState({ connected: false, activeBoard: "main", agents, termNodes });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    try {
      socket.open();
      await flush();
      socket.close();
      useBoard.setState({ connected: true }); // stale UI connection state; transport is closed

      expect(await useBoard.getState().clearDone()).toBe(0);
      expect(useBoard.getState().agents).toEqual(agents);
      expect(useBoard.getState().termNodes).toEqual(termNodes);
      expect(useBoard.getState().notice).toContain("left in place");
    } finally {
      socket.close();
      MockWS.instances = [];
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });

  it("waits for daemon confirmation before clearing exited agents and terminal cards", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const agents = {
      doneMain: { id: "doneMain", name: "Done Main", status: "exited" as const, board_id: "main" },
      activeMain: { id: "activeMain", name: "Active Main", status: "working" as const, board_id: "main" },
      doneOther: { id: "doneOther", name: "Done Other", status: "exited" as const, board_id: "qa" },
    };
    const termNodes = {
      main: {
        "term-doneMain": { x: 0, y: 0, w: 300, h: 200 },
        "term-activeMain": { x: 320, y: 0, w: 300, h: 200 },
        "term-orphan": { x: 640, y: 0, w: 300, h: 200 },
      },
    };
    useBoard.setState({ connected: false, activeBoard: "main", agents, termNodes });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    try {
      socket.open();
      await flush();

      socket.control({ ...snapshotMsg(Object.values(agents).map((agent) => ({ ...agent, agent_id: agent.id }))), features: ["agent_forget_ack"] });
      useBoard.setState({ termNodes });
      const clearing = useBoard.getState().clearDone();
      const request = socket.commands().find((msg) => msg.cmd === "forget_agent");
      expect(request).toMatchObject({ cmd: "forget_agent", agent_id: "doneMain" });
      expect(useBoard.getState().agents.doneMain).toBeDefined();
      useBoard.setState({
        agents: {
          ...useBoard.getState().agents,
          arrivedWhileWaiting: { id: "arrivedWhileWaiting", name: "Fresh agent", status: "working", board_id: "main" },
        },
        termNodes: {
          ...useBoard.getState().termNodes,
          main: { ...useBoard.getState().termNodes.main, "term-arrivedWhileWaiting": { x: 10, y: 10, w: 300, h: 200 } },
        },
      });
      socket.control({ type: "agent_forgotten", request_id: request.request_id, agent_id: "doneMain", success: true, error: null });
      expect(await clearing).toBe(1);
      expect(Object.keys(useBoard.getState().agents)).toEqual(["activeMain", "doneOther", "arrivedWhileWaiting"]);
      expect(Object.keys(useBoard.getState().termNodes.main)).toEqual(["term-activeMain", "term-orphan", "term-arrivedWhileWaiting"]);
    } finally {
      socket.close();
      MockWS.instances = [];
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });

  it("preserves an exited agent when the daemon rejects the persistent removal", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const agents = { done: { id: "done", name: "Done", status: "exited" as const, board_id: "main" } };
    useBoard.setState({ connected: false, activeBoard: "main", agents, termNodes: { main: { "term-done": { x: 0, y: 0, w: 300, h: 200 } } } });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    try {
      socket.open();
      await flush();
      socket.control({ ...snapshotMsg(Object.values(agents).map((agent) => ({ ...agent, agent_id: agent.id }))), features: ["agent_forget_ack"] });
      const clearing = useBoard.getState().clearDone();
      const request = socket.commands().find((msg) => msg.cmd === "forget_agent");
      socket.control({ type: "agent_forgotten", request_id: request.request_id, agent_id: "done", success: false, error: "disk is read-only" });
      expect(await clearing).toBe(0);
      expect(useBoard.getState().agents.done).toBeDefined();
      expect(useBoard.getState().termNodes.main["term-done"]).toBeDefined();
    } finally {
      socket.close();
      MockWS.instances = [];
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });

  it("keeps the legacy forget command for daemons without acknowledgement support", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const agents = { done: { id: "done", name: "Done", status: "exited" as const, board_id: "main" } };
    useBoard.setState({ connected: false, activeBoard: "main", agents, termNodes: { main: {} } });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    try {
      socket.open();
      await flush();
      socket.control({ ...snapshotMsg([{ agent_id: "done", status: "exited" }]), features: [] });
      const clearing = useBoard.getState().clearDone();
      expect(socket.commands()).toContainEqual({ cmd: "confirm_destructive", agent_id: "done", action: "forget" });
      expect(await clearing).toBe(1);
    } finally {
      socket.close();
      MockWS.instances = [];
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });

  it("only starts the latest note navigation when open requests overlap", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    useBoard.setState({ vaultDir: "/vault", vaultFile: { path: "current.md", text: "current" } });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    try {
      socket.open();
      await flush();
      const board = useBoard.getState();
      const first = board.vaultOpenNote("first.md");
      const latest = board.vaultOpenNote("latest.md");
      await flush();

      expect(await first).toBe(false);
      expect(socket.commands().filter((msg) => msg.cmd === "vault_read").map((msg) => msg.path)).toEqual(["latest.md"]);
      socket.readResult("latest.md", "latest contents");
      expect(await latest).toBe(true);
      expect(useBoard.getState().vaultFile).toEqual({ path: "latest.md", text: "latest contents" });
    } finally {
      socket.close();
      MockWS.instances = [];
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });

  it("ignores an in-flight note read after a newer navigation starts saving", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const originalEditors = [...vaultDraftSavers.entries()];
    useBoard.setState({ vaultDir: "/vault", vaultFile: { path: "current.md", text: "current" } });
    const lock = createVaultDraftLock(() => {});
    const editor = Symbol();
    const finishSaves: Array<(saved: boolean) => void> = [];
    const save = vi.fn(() => new Promise<boolean>((resolve) => finishSaves.push(resolve)));
    vaultDraftSavers.set(editor, {
      panelId: "panel-vault", vaultDir: "/vault", path: "current.md", acquire: lock.acquire,
      save, draft: () => "draft", discard: vi.fn(), reload: vi.fn(),
    });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    try {
      socket.open();
      await flush();
      const board = useBoard.getState();
      const first = board.vaultOpenNote("first.md");
      await flush();
      finishSaves[0](true);
      await flush();
      expect(socket.commands().some((msg) => msg.cmd === "vault_read" && msg.path === "first.md")).toBe(true);

      const latest = board.vaultOpenNote("latest.md");
      await flush();
      expect(save).toHaveBeenCalledTimes(2);
      socket.readResult("first.md", "stale contents");
      expect(await first).toBe(false);
      expect(useBoard.getState().vaultFile).toEqual({ path: "current.md", text: "current" });

      finishSaves[1](true);
      await flush();
      expect(socket.commands().filter((msg) => msg.cmd === "vault_read").map((msg) => msg.path)).toEqual(["first.md", "latest.md"]);
      socket.readResult("latest.md", "latest contents");
      expect(await latest).toBe(true);
      expect(useBoard.getState().vaultFile).toEqual({ path: "latest.md", text: "latest contents" });
    } finally {
      socket.close();
      vaultDraftSavers.delete(editor);
      lock.dispose();
      for (const [id, registration] of originalEditors) vaultDraftSavers.set(id, registration);
      MockWS.instances = [];
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });

  it("keeps the draft in its original canvas without writing to a different daemon", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const originalUrl = location.href;
    history.replaceState(null, "", "?board=incoming");
    const panelNodes = { main: { "panel-vault": { panel: "vault" as const, x: 0, y: 0, w: 400, h: 300 } } };
    const vaultFile = { path: "current.md", text: "base" };
    const locked = vi.fn();
    const lock = createVaultDraftLock(locked);
    const editor = Symbol();
    const save = vi.fn(() => useBoard.getState().vaultWrite(vaultFile.path, "unsaved", vaultFile.text, false, "/vault"));
    useBoard.setState({ canvasId: "canvas-a", activeBoard: "main", panelNodes, vaultDir: "/vault", vaultFile });
    vaultDraftSavers.set(editor, { panelId: "panel-vault", vaultDir: "/vault", path: vaultFile.path, save, acquire: lock.acquire, draft: () => "unsaved", reload: vi.fn(), discard: vi.fn() });
    let socketB: MockWS | undefined;
    try {
      useBoard.getState().connect("test-token");
      const socketA = MockWS.instances.at(-1)!;
      socketA.open();
      socketA.control({ ...snapshotMsg([]), canvas_id: "canvas-a" });
      await flush();
      expect(save).not.toHaveBeenCalled();
      socketA.close();

      useBoard.getState().connect("test-token");
      socketB = MockWS.instances.at(-1)!;
      socketB.open();
      expect(await useBoard.getState().vaultWrite(vaultFile.path, "unsaved", vaultFile.text, false)).toBe(false);
      socketB.control({
        ...snapshotMsg([]), canvas_id: "canvas-b", boards: [{ board_id: "incoming", name: "Incoming" }],
        features: ["vault_write_ack", "vault_write_conflict_check"],
      });
      socketB.control({ type: "board_created", board_id: "later", name: "After snapshot" });
      expect(useBoard.getState().canvasId).toBe("canvas-a");
      expect(useBoard.getState().activeBoard).toBe("main");
      expect(useBoard.getState().panelNodes).toBe(panelNodes);
      expect(save).not.toHaveBeenCalled();
      expect(locked).not.toHaveBeenCalled();
      expect(useBoard.getState().boards.later).toBeUndefined();
      expect(socketB.commands().some((msg) => msg.cmd.startsWith("vault_"))).toBe(false);
      expect(socketB.readyState).toBe(MockWS.CLOSED);
      expect(useBoard.getState().vaultFile).toEqual(vaultFile);
    } finally {
      if (socketB?.readyState === MockWS.OPEN) socketB.close();
      vaultDraftSavers.delete(editor);
      useBoard.setState(original, true);
      history.replaceState(null, "", originalUrl);
      MockWS.instances = [];
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });

  it("does not continue a note open when its originating socket closes with a save pending", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const vaultFile = { path: "current.md", text: "base" };
    const locked = vi.fn();
    const lock = createVaultDraftLock(locked);
    const editor = Symbol();
    useBoard.setState({ canvasId: "canvas-a", vaultDir: "/vault", vaultFile, panelNodes: {} });
    vaultDraftSavers.set(editor, {
      panelId: "panel-vault", vaultDir: "/vault", path: vaultFile.path, acquire: lock.acquire,
      save: () => useBoard.getState().vaultWrite(vaultFile.path, "draft", vaultFile.text, false, "/vault"),
      draft: () => "draft", reload: vi.fn(), discard: vi.fn(),
    });
    let socket: MockWS | undefined;
    try {
      useBoard.getState().connect("test-token");
      const socketA = MockWS.instances.at(-1)!;
      socket = socketA;
      socketA.open();
      socketA.control({ ...snapshotMsg([]), canvas_id: "canvas-a", features: ["vault_write_ack", "vault_write_conflict_check"] });
      const open = useBoard.getState().vaultOpenNote("old-snapshot.md");
      const write = socketA.commands().find((msg) => msg.cmd === "vault_write");
      expect(locked).toHaveBeenLastCalledWith(true);
      socketA.close();
      useBoard.getState().connect("test-token");
      socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control({ ...snapshotMsg([]), canvas_id: "canvas-b" });
      socketA.control({ type: "vault_write_result", request_id: write.request_id, success: true });
      expect(await open).toBe(false);
      expect(socket.commands().some((msg) => msg.cmd === "vault_read")).toBe(false);
      expect(useBoard.getState()).toMatchObject({ canvasId: "canvas-a", vaultFile });
      expect(locked.mock.calls).toEqual([[true], [false]]);
    } finally {
      if (socket?.readyState === MockWS.OPEN) socket.close();
      vaultDraftSavers.delete(editor);
      useBoard.setState(original, true);
      MockWS.instances = [];
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });

  it("keeps a new agent's task brief on its card state across the daemon snapshot", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const original = useBoard.getState();
    const canvasId = `task-brief-${crypto.randomUUID()}`;
    try {
      useBoard.setState({ connected: false, agents: {}, agentTasks: {}, canvasId: null });
      useBoard.getState().connect("test-token");
      const firstSocket = MockWS.instances.at(-1)!;
      firstSocket.open();
      firstSocket.control({ ...snapshotMsg([]), canvas_id: canvasId });
      expect(useBoard.getState().spawn("codex", "codex", undefined, "supervised", undefined, "Fix the reconnect race", "main", "Fix the reconnect race")).toBe(true);
      firstSocket.close();

      useBoard.setState(useBoard.getInitialState(), true);
      useBoard.getState().connect("test-token");
      const reconnect = MockWS.instances.at(-1)!;
      reconnect.open();
      reconnect.control({
        ...snapshotMsg([{ agent_id: "task-agent", name: "codex", command: "codex" }]),
        canvas_id: canvasId,
      });
      expect(useBoard.getState().agents["task-agent"]).toBeDefined();
      expect(useBoard.getState().agentTasks["task-agent"]).toBe("Fix the reconnect race");
      reconnect.close();

      useBoard.setState(useBoard.getInitialState(), true);
      useBoard.getState().connect("test-token");
      const restored = MockWS.instances.at(-1)!;
      restored.open();
      restored.control({
        ...snapshotMsg([{ agent_id: "task-agent", name: "codex", command: "codex" }]),
        canvas_id: canvasId,
      });
      expect(useBoard.getState().agentTasks["task-agent"]).toBe("Fix the reconnect race");
    } finally {
      MockWS.instances.at(-1)?.close();
      useBoard.setState(original, true);
      MockWS.instances = [];
      vi.unstubAllGlobals();
    }
  });

  it("carries a task brief to a CLI fallback and prunes it when the agent is gone", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const original = useBoard.getState();
    const canvasId = `fallback-task-${crypto.randomUUID()}`;
    try {
      useBoard.setState({ connected: false, agents: {}, agentTasks: {}, canvasId: null });
      useBoard.getState().connect("test-token");
      const socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control({ ...snapshotMsg([]), canvas_id: canvasId });
      socket.control({ type: "spawned", agent_id: "first-agent", name: "codex", command: "codex", board_id: "main" });
      useBoard.setState((state) => ({ agentTasks: { ...state.agentTasks, "first-agent": "Repair vault recovery" } }));

      socket.control({
        type: "spawned", agent_id: "fallback-agent", name: "codex", command: "claude", board_id: "main", fallback_from: "codex",
      });
      expect(useBoard.getState().agentTasks["fallback-agent"]).toBe("Repair vault recovery");

      socket.control({ ...snapshotMsg([]), canvas_id: canvasId });
      expect(useBoard.getState().agentTasks).toEqual({});
      expect(JSON.parse(localStorage.getItem(`cv-agenttasks:${encodeURIComponent(canvasId)}`) ?? "{}" )).toEqual({});
      socket.close();
    } finally {
      MockWS.instances.at(-1)?.close();
      useBoard.setState(original, true);
      MockWS.instances = [];
      vi.unstubAllGlobals();
    }
  });
});

describe("selected note mutations", () => {
  it("saves the selected Source draft before renaming and opening the new path", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const original = useBoard.getState();
    const vaultFile = { path: "old.md", text: "base" };
    const canvasId = `rename-draft-${crypto.randomUUID()}`;
    const editor = Symbol();
    let finishSave!: (saved: boolean) => void;
    const save = vi.fn(() => new Promise<boolean>((resolve) => { finishSave = resolve; }));
    useBoard.setState({ connected: false, canvasId, activeBoard: "main", vaultDir: "/vault", vaultFile });
    let socket: MockWS | undefined;
    try {
      useBoard.getState().connect("test-token");
      socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control({ ...snapshotMsg([]), canvas_id: canvasId, features: ["vault_mutation_ack"] });
      vaultDraftSavers.set(editor, {
        panelId: "panel-vault", vaultDir: "/vault", path: vaultFile.path,
        save, acquire: () => () => {}, draft: () => "edited contents", reload: vi.fn(), discard: vi.fn(),
      });

      const renaming = useBoard.getState().vaultRename(vaultFile.path, "new.md");
      await flush();
      expect(save).toHaveBeenCalledOnce();
      expect(socket.commands().some((msg) => msg.cmd === "vault_rename")).toBe(false);

      finishSave(true);
      await flush();
      const request = socket.commands().find((msg) => msg.cmd === "vault_rename");
      expect(request?.request_id).toEqual(expect.any(String));
      socket.control({
        type: "vault_mutation_result", request_id: request.request_id, operation: "rename",
        success: true, path: "old.md", new_path: "new.md",
      });
      await flush();
      socket.readResult("new.md", "edited contents");
      expect(await renaming).toBe(true);
      expect(useBoard.getState().vaultFile).toEqual({ path: "new.md", text: "edited contents" });
    } finally {
      socket?.close();
      vaultDraftSavers.delete(editor);
      useBoard.setState(original, true);
      MockWS.instances = [];
      vi.unstubAllGlobals();
    }
  });

  it("refuses to delete a selected note while its Source draft is dirty", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const original = useBoard.getState();
    const vaultFile = { path: "important.md", text: "base" };
    const canvasId = `delete-draft-${crypto.randomUUID()}`;
    const editor = Symbol();
    const notify = vi.fn();
    useBoard.setState({ connected: false, canvasId, activeBoard: "main", vaultDir: "/vault", vaultFile, notify });
    let socket: MockWS | undefined;
    try {
      useBoard.getState().connect("test-token");
      socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control({ ...snapshotMsg([]), canvas_id: canvasId, features: ["vault_mutation_ack"] });
      vaultDraftSavers.set(editor, {
        panelId: "panel-vault", vaultDir: "/vault", path: vaultFile.path,
        save: vi.fn(async () => true), acquire: () => () => {}, draft: () => "unsaved edits", reload: vi.fn(), discard: vi.fn(),
      });

      expect(await useBoard.getState().vaultDelete(vaultFile.path)).toBe(false);

      expect(socket.commands().some((msg) => msg.cmd === "vault_delete")).toBe(false);
      expect(useBoard.getState().vaultFile).toEqual(vaultFile);
      expect(notify).toHaveBeenCalledWith("Note not deleted. Save or discard its open Vault draft first.");
    } finally {
      socket?.close();
      vaultDraftSavers.delete(editor);
      useBoard.setState(original, true);
      MockWS.instances = [];
      vi.unstubAllGlobals();
    }
  });
});

describe("vault listing", () => {
  it("keeps a current foreground read and ignores a superseded read across a same-root Retry", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const original = useBoard.getState();
    const dir = "/vault";
    const vaultFile = { path: "original.md", text: "original text" };
    useBoard.setState({ vaultDir: dir, vaultFile, vaultReadFailure: null, vaultFileRequestPath: null });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    socket.open();
    await flush();
    const editor = Symbol();
    const locked = vi.fn();
    const lock = createVaultDraftLock(locked);
    const reload = vi.fn();
    vaultDraftSavers.set(editor, {
      panelId: "panel-vault", vaultDir: dir, path: vaultFile.path, acquire: lock.acquire,
      save: async () => true, draft: () => "draft", discard: vi.fn(), reload,
    });
    try {
      const board = useBoard.getState();
      const listResult = (entries: string[] | null, error: string | null) => {
        const request = socket.commands().filter((msg) => msg.cmd === "vault_list").at(-1);
        socket.control({ type: "vault_list_result", dir, request_id: request.request_id, entries, error });
      };
      void board.vaultList(dir);
      listResult(null, "listing temporarily unavailable");
      const oldRead = board.vaultRead("old.md");
      const open = board.vaultOpenNote("current.md");
      await flush();
      expect(await oldRead).toBe(false);
      board.vaultList(dir);
      listResult(["current.md"], null);
      socket.readResult("old.md", "stale text");
      expect(useBoard.getState()).toMatchObject({
        vaultFile, vaultFileRequestPath: "current.md", vaultReadFailure: null,
      });
      expect(locked.mock.calls).toEqual([[true]]);
      expect(reload).not.toHaveBeenCalled();

      socket.readResult("current.md", null);
      expect(await open).toBe(false);
      socket.readResult("old.md", "stale after failure");
      expect(useBoard.getState()).toMatchObject({
        vaultFile, vaultFileRequestPath: null, vaultReadFailure: { dir, path: "current.md" },
        vaultEntries: ["current.md"],
      });
      expect(locked.mock.calls).toEqual([[true], [false]]);
      expect(reload).not.toHaveBeenCalled();
      const retry = board.vaultOpenNote("current.md");
      await flush();
      board.vaultList(dir);
      listResult(["current.md"], null);
      socket.readResult("current.md", "current text");
      expect(await retry).toBe(true);
      expect(useBoard.getState()).toMatchObject({
        vaultFile: { path: "current.md", text: "current text" }, vaultReadFailure: null,
      });
      expect(locked.mock.calls).toEqual([[true], [false], [true], [false]]);
    } finally {
      socket.close();
      vaultDraftSavers.delete(editor);
      lock.dispose();
      MockWS.instances = [];
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });

  it.each(["correlated error", "legacy error", "no response"] as const)("scopes listing failures and retries to the requested root (%s)", async (outcome) => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const original = useBoard.getState();
    useBoard.setState({ vaultDir: "/vault-a", vaultEntries: [] });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    socket.open();
    socket.control({ ...snapshotMsg([]), features: outcome === "legacy error" ? [] : ["vault_list_result"] });
    await flush();
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const lastRequest = () => socket.commands().filter((msg) => msg.cmd === "vault_list").at(-1);
      const complete = (request: { dir: string; request_id: string }, entries: string[] | null, error: string | null = null) => {
        socket.control({ type: "vault_list_result", dir: request.dir, request_id: request.request_id, entries, error });
      };
      void useBoard.getState().vaultList("/vault-a");
      const requestA = lastRequest();
      if (outcome === "legacy error") socket.control({ type: "vault_listing", dir: "/vault-a", entries: ["shared.md"] });
      else complete(requestA, ["shared.md"]);
      expect(useBoard.getState().vaultEntries).toEqual(["shared.md"]);
      useBoard.getState().vaultList("/vault-b");
      const requestB = lastRequest();
      expect(requestB).toMatchObject({ dir: "/vault-b", request_id: expect.any(String) });
      expect(useBoard.getState().vaultListing).toEqual({ dir: "/vault-b", status: "loading" });
      socket.control({ type: "vault_listing", dir: "/vault-a", entries: ["old.md"] });
      complete(requestA, ["old.md"]);
      expect(useBoard.getState().vaultEntries).toEqual(["shared.md"]);
      const denied = "access denied: vault root not found: /vault-b";
      if (outcome === "correlated error") complete(requestB, null, denied);
      else {
        if (outcome === "legacy error") socket.control({ type: "error", agent_id: null, message: denied });
        vi.advanceTimersByTime(10_000);
      }
      expect(useBoard.getState().vaultListing).toEqual({
        dir: "/vault-b", status: "unavailable",
        error: outcome === "correlated error" ? denied : "Timed out waiting for the vault listing.",
      });
      useBoard.getState().vaultList("/vault-b");
      complete(requestB, ["late.md"]);
      expect(useBoard.getState().vaultEntries).toEqual(["shared.md"]);
      complete(lastRequest(), ["fresh.md"]);
      expect(useBoard.getState().vaultEntries).toEqual(["fresh.md"]);
      useBoard.getState().vaultList("/vault-b");
      expect(useBoard.getState().vaultEntries).toEqual(["fresh.md"]);
      complete(lastRequest(), []);
      expect(useBoard.getState()).toMatchObject({
        vaultEntries: [], vaultListing: { dir: "/vault-b", status: "ready" },
      });
    } finally {
      socket.close();
      MockWS.instances = [];
      vi.useRealTimers();
      consoleError.mockRestore();
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });
});

describe("pinned Vault binding", () => {
  it.each(["missing", "success", "vault switch", "pin removal"] as const)("only commits a validated binding to a still-current pin (%s)", async (outcome) => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const original = useBoard.getState();
    const bindings = { main: { pin: "/vault-a" } };
    const contents = { "note.md": "cached text" };
    const vaultFile = { path: "open.md", text: "foreground text" };
    useBoard.setState({
      canvasId: "canvas-pin", activeBoard: "main", vaultDir: "/vault-b",
      mdNodes: { main: { pin: "note.md" } }, mdNodeVaults: bindings, mdContents: contents, vaultFile,
    });
    localStorage.setItem("cv-mdnode-vaults:canvas-pin", JSON.stringify(bindings));
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    socket.open();
    socket.control({ ...snapshotMsg([]), canvas_id: "canvas-pin" });
    await flush();
    try {
      const board = useBoard.getState();
      const binding = board.mdNodeBindVault("pin");
      const request = socket.commands().find((msg) => msg.cmd === "vault_read" && msg.path === "note.md");
      expect(request).toMatchObject({ dir: "/vault-b", request_id: expect.any(String) });
      expect(useBoard.getState()).toMatchObject({ mdNodeVaults: bindings, mdContents: contents, vaultFile });
      expect(JSON.parse(localStorage.getItem("cv-mdnode-vaults:canvas-pin")!)).toEqual(bindings);
      socket.control({ type: "vault_read_result", dir: "/vault-a", path: "note.md", request_id: request.request_id, text: "wrong root", error: null });
      expect(useBoard.getState().mdNodeVaults).toEqual(bindings);
      if (outcome === "vault switch") {
        for (const dir of ["/vault-c", "/vault-b"]) {
          const listing = board.vaultList(dir);
          const { request_id } = socket.commands().filter((msg) => msg.cmd === "vault_list").at(-1);
          socket.control({ type: "vault_list_result", dir, request_id, entries: ["note.md"], error: null });
          expect(await listing).toBe(true);
        }
      } else if (outcome === "pin removal") {
        board.mdNodeRemove("pin");
      }
      socket.readResult("note.md", outcome === "missing" ? null : "verified text");
      expect(await binding).toBe(outcome === "success");
      const expectedBindings = outcome === "success" ? { main: { pin: "/vault-b" } } :
        outcome === "pin removal" ? { main: {} } : bindings;
      expect(useBoard.getState().mdNodeVaults).toEqual(expectedBindings);
      expect(JSON.parse(localStorage.getItem("cv-mdnode-vaults:canvas-pin")!)).toEqual(expectedBindings);
      expect(useBoard.getState().mdContents).toEqual(outcome === "success" ? { "note.md": "verified text" } :
        outcome === "vault switch" ? {} : contents);
      expect(useBoard.getState().vaultFile).toEqual(outcome === "vault switch" ? null : vaultFile);
      expect(useBoard.getState().vaultReadFailure).toBeNull();
      if (outcome === "missing") expect(useBoard.getState().notice).toContain("Could not bind note.md to /vault-b: could not read note");
    } finally {
      socket.close();
      MockWS.instances = [];
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });
});

describe("offline PTY resize survives client replacement", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("flushes the latest offline resize only into live PTYs after reconnect", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    useBoard.setState({ connected: false, offlinePtyResizes: {}, ptySize: {}, agents: {} });

    // Socket A: connect and come online.
    useBoard.getState().connect("test-token");
    const socketA = MockWS.instances[0];
    socketA.open();
    await flush();
    expect(useBoard.getState().connected).toBe(true);

    // Socket A dies — the board drops the client and goes offline.
    socketA.close();
    await flush();
    expect(useBoard.getState().connected).toBe(false);

    // Offline resizes: agent-live gets two (only the newest may survive),
    // agent-dead gets one.
    useBoard.getState().resizePty("agent-live", 100, 30);
    useBoard.getState().resizePty("agent-live", 120, 40);
    useBoard.getState().resizePty("agent-dead", 88, 22);
    expect(useBoard.getState().offlinePtyResizes).toEqual({
      "agent-live": { cols: 120, rows: 40 },
      "agent-dead": { cols: 88, rows: 22 },
    });

    // Reconnect: a brand-new client on a brand-new socket. The old client's
    // per-socket queue died with it — only the board-level mirror survives.
    useBoard.getState().connect("test-token");
    expect(MockWS.instances).toHaveLength(2);
    const socketB = MockWS.instances[1];
    socketB.open();
    await flush();

    // The drawer can still be moving after the new socket opens but before
    // its snapshot lands. This live size must supersede the older queued one.
    useBoard.getState().resizePty("agent-live", 150, 50);
    expect(useBoard.getState().offlinePtyResizes).toEqual({
      "agent-dead": { cols: 88, rows: 22 },
    });

    // First snapshot: agent-live is running, agent-dead is gone, and an
    // exited agent must not get resizes either.
    socketB.control(
      snapshotMsg([
        { agent_id: "agent-live", status: "running" },
        { agent_id: "agent-exited", status: "exited" },
      ]),
    );
    await flush();

    const resizes = socketB.sent
      .map((d) => (typeof d === "string" ? JSON.parse(d) : null))
      .filter((m) => m?.cmd === "pty_resize");
    expect(resizes).toEqual([{ cmd: "pty_resize", agent_id: "agent-live", cols: 150, rows: 50, request_id: expect.any(String) }]);
    expect(useBoard.getState().ptySize["agent-live"]).toEqual({ cols: 150, rows: 50 });
    expect(useBoard.getState().offlinePtyResizes).toEqual({});

    // No keystrokes are ever replayed — the flush sends resize commands only.
    const binarySent = socketB.sent.filter((d) => typeof d !== "string");
    expect(binarySent).toEqual([]);
  });

  it("does not queue resizes while connected — they go straight to the socket", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    // The module-level client survives across tests — close the previous
    // test's socket first so connect() builds a fresh one here.
    MockWS.instances[MockWS.instances.length - 1]?.close();
    useBoard.setState({ connected: false, offlinePtyResizes: {}, ptySize: {}, agents: {} });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();

    useBoard.getState().resizePty("agent-x", 90, 25);
    expect(useBoard.getState().offlinePtyResizes).toEqual({});
    const resizes = socket.sent
      .map((d) => (typeof d === "string" ? JSON.parse(d) : null))
      .filter((m) => m?.cmd === "pty_resize");
    expect(resizes).toEqual([{ cmd: "pty_resize", agent_id: "agent-x", cols: 90, rows: 25, request_id: expect.any(String) }]);
  });

  it("does not append exited PTY scrollback replay to its retained transcript", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    const retained = new TextEncoder().encode("finished output");
    useBoard.setState({
      connected: false,
      agents: { exited: { id: "exited", name: "done", command: "bash", status: "exited", board_id: "main" } },
      ptyBuffers: { exited: retained },
    });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();
    socket.control(snapshotMsg([{ agent_id: "exited", status: "exited", output_bytes: 5 }]));

    const id = new TextEncoder().encode("exited");
    const replay = new TextEncoder().encode("again");
    const frame = new Uint8Array(1 + id.length + replay.length);
    frame[0] = id.length;
    frame.set(id, 1);
    frame.set(replay, 1 + id.length);
    socket.onmessage?.({ data: frame.buffer });
    await flush();

    expect(new TextDecoder().decode(useBoard.getState().ptyBuffers.exited)).toBe("finished output");
  });

  it("uses the daemon snapshot capability to gate process pause and resume", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    useBoard.setState({ connected: false, processSuspendSupported: true, agents: {} });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();

    socket.control({ ...snapshotMsg([]), features: ["memory_write_ack"] });
    await flush();
    expect(useBoard.getState().processSuspendSupported).toBe(false);

    socket.control({ ...snapshotMsg([]), features: ["process_suspend"] });
    await flush();
    expect(useBoard.getState().processSuspendSupported).toBe(true);
  });

  it("does not let late vault file responses replace the file the user opened", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    useBoard.setState({
      connected: false,
      vaultDir: "/vault",
      vaultFile: { path: "notes/current.md", text: "current" },
      mdContents: {},
    });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();

    const open = useBoard.getState().vaultRead("notes/next.md");
    socket.control({ type: "vault_file", path: "notes/background.md", text: "background" });
    expect(useBoard.getState().vaultFile).toEqual({ path: "notes/current.md", text: "current" });
    expect(useBoard.getState().mdContents["notes/background.md"]).toBe("background");

    socket.control({ type: "vault_file", path: "notes/next.md", text: "next" });
    expect(useBoard.getState().vaultFile?.path).toBe("notes/current.md");
    socket.readResult("notes/next.md", "next");
    expect(await open).toBe(true);
    expect(useBoard.getState().vaultFile).toEqual({ path: "notes/next.md", text: "next" });

    socket.control({ ...snapshotMsg([]), features: ["vault_mutation_ack"] });
    const renamed = useBoard.getState().vaultRename("notes/next.md", "notes/renamed.md");
    await flush();
    const renameRequest = [...socket.sent].reverse()
      .map((raw) => JSON.parse(String(raw)) as { cmd?: string; request_id?: string })
      .find((m) => m.cmd === "vault_rename");
    if (!renameRequest?.request_id) throw new Error("rename request was not sent");
    socket.control({
      type: "vault_mutation_result", request_id: renameRequest.request_id, operation: "rename",
      success: true, path: "notes/next.md", new_path: "notes/renamed.md",
    });
    await flush();
    socket.control({ type: "vault_file", path: "notes/renamed.md", text: "next" });
    expect(useBoard.getState().vaultFile?.path).toBe("notes/next.md");
    socket.readResult("notes/renamed.md", "next");
    await renamed;
    expect(useBoard.getState().vaultFile).toEqual({ path: "notes/renamed.md", text: "next" });

    useBoard.setState({ vaultDir: "/vault-b", vaultEntries: ["current.md"], vaultHits: [], vaultGraph: { nodes: [], edges: [] } });
    socket.control({ type: "vault_listing", dir: "/vault-a", entries: ["stale.md"] });
    socket.control({ type: "vault_hits", dir: "/vault-a", query: "stale", hits: [{ path: "stale.md", line: 1, text: "old result" }] });
    socket.control({ type: "vault_graph", dir: "/vault-a", nodes: ["stale.md"], edges: [] });
    expect(useBoard.getState().vaultEntries).toEqual(["current.md"]);
    expect(useBoard.getState().vaultHits).toEqual([]);
    expect(useBoard.getState().vaultGraph).toEqual({ nodes: [], edges: [] });

    useBoard.setState({ vaultFileRequestPath: "same.md", vaultFile: { path: "same.md", text: "current B" } });
    socket.control({ type: "vault_file", dir: "/vault-a", path: "same.md", text: "stale A" });
    socket.control({ type: "vault_peeked", dir: "/vault-a", path: "same.md", text: "stale embed A" });
    socket.control({ type: "vault_asset_data", dir: "/vault-a", path: "same.png", mime: "image/png", data: "c3RhbGU=" });
    expect(useBoard.getState().vaultFile).toEqual({ path: "same.md", text: "current B" });
    expect(useBoard.getState().mdContents["same.md"]).toBeUndefined();
    expect(useBoard.getState().vaultAssets["same.png"]).toBeUndefined();

    socket.control({ type: "vault_file", dir: "/vault-b", path: "same.md", text: "current B" });
    expect(useBoard.getState().vaultFile).toEqual({ path: "same.md", text: "current B" });
  });

  it.each(["failed open", "failed direct read", "save veto", "background poll"] as const)(
    "scopes the rename follow-up to the latest navigation intent (%s)",
    async (intervening) => {
      vi.stubGlobal("WebSocket", MockWS);
      MockWS.instances.at(-1)?.close();
      const original = useBoard.getState();
      const vaultFile = { path: "a.md", text: "base" };
      const target = "renamed-a.md";
      const editorId = Symbol();
      useBoard.setState({ canvasId: "rename-canvas", activeBoard: "main", vaultDir: "/vault", vaultFile, vaultFileRequestPath: null, vaultReadFailure: null });
      const board = useBoard.getState();
      board.connect("test-token");
      const socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control({ ...snapshotMsg([]), canvas_id: "rename-canvas", features: ["vault_mutation_ack"] });
      try {
        const renamed = board.vaultRename(vaultFile.path, target);
        await flush();
        const request = socket.commands().find((msg) => msg.cmd === "vault_rename");
        expect(request?.request_id).toEqual(expect.any(String));

        if (intervening === "background poll") {
          const poll = board.vaultRead(vaultFile.path, false);
          socket.readResult(vaultFile.path, vaultFile.text);
          expect(await poll).toBe(true);
        } else if (intervening === "save veto") {
          const save = vi.fn(async () => false);
          vaultDraftSavers.set(editorId, {
            panelId: "panel-vault", vaultDir: "/vault", path: vaultFile.path, save,
            acquire: () => () => {}, draft: () => "unsaved", discard: vi.fn(), reload: vi.fn(),
          });
          expect(await board.vaultOpenNote("b.md")).toBe(false);
          expect(save).toHaveBeenCalledOnce();
        } else {
          const open = intervening === "failed open" ? board.vaultOpenNote("b.md") : board.vaultRead("b.md");
          await flush();
          socket.readResult("b.md", null);
          expect(await open).toBe(false);
          expect(useBoard.getState().vaultReadFailure?.path).toBe("b.md");
        }
        expect(useBoard.getState()).toMatchObject({ vaultFile, vaultFileRequestPath: null });

        socket.control({
          type: "vault_mutation_result", request_id: request.request_id, operation: "rename",
          success: true, path: vaultFile.path, new_path: target,
        });
        await flush();
        const targetRead = socket.commands().find((msg) => msg.cmd === "vault_read" && msg.path === target);
        if (intervening === "background poll") {
          expect(targetRead).toBeDefined();
          socket.readResult(target, vaultFile.text);
          expect(await renamed).toBe(true);
          expect(useBoard.getState().vaultFile?.path).toBe(target);
        } else {
          expect(targetRead).toBeUndefined();
          expect(await renamed).toBe(true);
          expect(useBoard.getState()).toMatchObject({ vaultFile, vaultFileRequestPath: null });
          if (intervening !== "save veto") expect(useBoard.getState().vaultReadFailure?.path).toBe("b.md");
        }
      } finally {
        socket.close();
        vaultDraftSavers.delete(editorId);
        useBoard.setState(original, true);
      }
    },
  );

  it("vetoes a successful pending read when another Vault card starts a draft", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const originalEditors = [...vaultDraftSavers.entries()];
    MockWS.instances.at(-1)?.close();
    useBoard.setState({
      connected: false, vaultDir: "/vault",
      vaultFile: { path: "notes/current.md", text: "current" },
      vaultReadFailure: null, vaultNavigationBlocked: null,
    });
    try {
      useBoard.getState().connect("test-token");
      const socket = MockWS.instances.at(-1)!;
      socket.open();
      await flush();
      const board = useBoard.getState();
      const open = board.vaultRead("notes/next.md");
      let draft: string | null = null;
      const lateEditorId = Symbol();
      const lock = createVaultDraftLock(() => {});
      vaultDraftSavers.set(lateEditorId, {
        panelId: "second-vault-card", vaultDir: "/vault", path: "notes/current.md",
        acquire: lock.acquire, save: vi.fn(async () => true), draft: () => draft,
        discard: vi.fn(), reload: vi.fn(),
      });
      draft = "typed in the second card while the read is pending";
      socket.readResult("notes/next.md", "next on disk");
      expect(await open).toBe(false);
      expect(useBoard.getState().vaultFile).toEqual({ path: "notes/current.md", text: "current" });
      expect(useBoard.getState().vaultFileRequestPath).toBeNull();
      expect(useBoard.getState().vaultReadFailure).toBeNull();
      expect(useBoard.getState().vaultNavigationBlocked).toMatchObject({ dir: "/vault", path: "notes/next.md" });
      expect(draft).toBe("typed in the second card while the read is pending");
      expect(socket.commands().filter((msg) => msg.cmd === "vault_write")).toHaveLength(0);

      vaultDraftSavers.delete(lateEditorId);
      lock.dispose();
      const sameNoteDraft = "draft kept while polling";
      const sameNoteId = Symbol();
      vaultDraftSavers.set(sameNoteId, {
        panelId: "second-vault-card", vaultDir: "/vault", path: "notes/current.md",
        acquire: () => () => {}, save: vi.fn(async () => true), draft: () => sameNoteDraft,
        discard: vi.fn(), reload: vi.fn(),
      });
      const poll = useBoard.getState().vaultRead("notes/current.md", false);
      socket.readResult("notes/current.md", "external update");
      expect(await poll).toBe(true);
      expect(useBoard.getState().vaultFile).toEqual({ path: "notes/current.md", text: "external update" });
      expect(useBoard.getState().vaultNavigationBlocked).toBeNull();
      expect(sameNoteDraft).toBe("draft kept while polling");
      socket.close();
    } finally {
      vaultDraftSavers.clear();
      for (const [id, editor] of originalEditors) vaultDraftSavers.set(id, editor);
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
    }
  });

  it.each(["close", "minimize"] as const)("keeps a second card draft mounted when %s overlaps a pending read", async (operation) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const originalEditors = [...vaultDraftSavers.entries()];
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);
    let finishWrite!: (saved: boolean) => void;
    const write = vi.fn(() => new Promise<boolean>((resolve) => { finishWrite = resolve; }));
    MockWS.instances.at(-1)?.close();
    useBoard.setState({
      connected: false, vaultDir: "/vault", vaultEntries: ["notes/current.md", "notes/next.md"],
      vaultFile: { path: "notes/current.md", text: "current" }, vaultWrite: write,
      panelNodes: { main: { "panel-second": { panel: "vault", x: 0, y: 0, w: 400, h: 400 } } },
    });
    let socket: MockWS | undefined;
    try {
      useBoard.getState().connect("test-token");
      socket = MockWS.instances.at(-1)!;
      socket.open();
      await flush();
      act(() => root.render(createElement("section", { "data-card": "first" }, createElement(VaultPanel, { panelId: "panel-first" }))));
      const opening = useBoard.getState().vaultRead("notes/next.md");
      expect(socket.commands().some((msg) => msg.cmd === "vault_read" && msg.path === "notes/next.md")).toBe(true);

      act(() => root.render(createElement("div", null,
        createElement("section", { "data-card": "first" }, createElement(VaultPanel, { panelId: "panel-first" })),
        createElement("section", { "data-card": "second" }, createElement(VaultPanel, { panelId: "panel-second" })),
      )));
      const second = host.querySelector<HTMLElement>('[data-card="second"]')!;
      act(() => [...second.querySelectorAll("button")].find((button) => button.textContent === "Source")!.click());
      const editor = second.querySelector<HTMLTextAreaElement>("textarea")!;
      const draft = "typed in second card while read is pending";
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(editor.value).toBe(draft);

      await act(async () => {
        if (operation === "close") useBoard.getState().closePanelNode("panel-second");
        else useBoard.getState().collapsePanelNode("panel-second");
        await flush();
      });
      expect(write).toHaveBeenCalledOnce();
      expect(useBoard.getState().panelNodes.main["panel-second"]).toBeDefined();
      expect(editor.value).toBe(draft);
      await act(async () => {
        socket!.readResult("notes/next.md", "next on disk");
        expect(await opening).toBe(false);
      });
      expect(useBoard.getState().vaultFile).toEqual({ path: "notes/current.md", text: "current" });
      expect(useBoard.getState().vaultFileRequestPath).toBeNull();
      expect(useBoard.getState().vaultReadFailure).toBeNull();
      expect(useBoard.getState().vaultNavigationBlocked?.path).toBe("notes/next.md");
      expect(host.querySelector('[data-card="second"] textarea')).toBe(editor);
      expect(editor.value).toBe(draft);
      expect([...host.querySelectorAll('[data-card="second"] [role="status"]')].some((node) => node.textContent?.includes("Save or discard"))).toBe(true);
      await act(async () => { finishWrite(false); await flush(); });
      expect(useBoard.getState().panelNodes.main["panel-second"]).toBeDefined();
      expect(editor.value).toBe(draft);
      expect(host.querySelector('[data-card="second"] [role="alert"]')?.textContent).toContain("Save not confirmed");
      expect(host.querySelector('[data-card="second"] [role="alert"]')?.textContent).not.toContain("Could not read");
      expect(write).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
      host.remove();
      socket?.close();
      vaultDraftSavers.clear();
      for (const [id, editor] of originalEditors) vaultDraftSavers.set(id, editor);
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
    }
  });

  it("keeps the draft from a newly mounted second card when the pending note read succeeds", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const originalEditors = [...vaultDraftSavers.entries()];
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);
    const write = vi.fn(async () => true);
    MockWS.instances.at(-1)?.close();
    useBoard.setState({
      connected: false, vaultDir: "/vault", vaultEntries: ["notes/current.md", "notes/next.md"],
      vaultFile: { path: "notes/current.md", text: "current" }, vaultWrite: write,
    });
    let socket: MockWS | undefined;
    try {
      useBoard.getState().connect("test-token");
      socket = MockWS.instances.at(-1)!;
      socket.open();
      await flush();
      act(() => root.render(createElement("section", { "data-card": "first" }, createElement(VaultPanel, { panelId: "panel-first" }))));
      let opening!: Promise<boolean>;
      await act(async () => { opening = useBoard.getState().vaultOpenNote("notes/next.md"); await flush(); });
      expect(socket.commands().some((msg) => msg.cmd === "vault_read" && msg.path === "notes/next.md")).toBe(true);

      act(() => root.render(createElement("div", null,
        createElement("section", { "data-card": "first" }, createElement(VaultPanel, { panelId: "panel-first" })),
        createElement("section", { "data-card": "second" }, createElement(VaultPanel, { panelId: "panel-second" })),
      )));
      const second = host.querySelector<HTMLElement>('[data-card="second"]')!;
      act(() => [...second.querySelectorAll("button")].find((button) => button.textContent === "Source")!.click());
      const editor = second.querySelector<HTMLTextAreaElement>("textarea")!;
      const draft = "draft on a card mounted while opening another note";
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });

      let opened = true;
      await act(async () => { socket!.readResult("notes/next.md", "next on disk"); opened = await opening; });
      expect(opened).toBe(false);
      expect(useBoard.getState().vaultFile).toEqual({ path: "notes/current.md", text: "current" });
      expect(useBoard.getState().vaultFileRequestPath).toBeNull();
      expect(useBoard.getState().vaultReadFailure).toBeNull();
      expect(useBoard.getState().vaultNavigationBlocked?.path).toBe("notes/next.md");
      expect(host.querySelector('[data-card="second"] textarea')).toBe(editor);
      expect(editor.value).toBe(draft);
      expect(socket.commands().filter((msg) => msg.cmd === "vault_write")).toHaveLength(0);

      await act(async () => { [...second.querySelectorAll("button")]
        .find((button) => button.textContent?.startsWith("save to vault"))!.click(); await flush(); });
      expect(write).toHaveBeenCalledExactlyOnceWith("notes/current.md", draft, "current", false, "/vault");
      expect(useBoard.getState().vaultNavigationBlocked).toBeNull();
      let retry!: Promise<boolean>;
      await act(async () => { retry = useBoard.getState().vaultOpenNote("notes/next.md"); await flush(); });
      let retryOpened = false;
      await act(async () => { socket!.readResult("notes/next.md", "next on disk"); retryOpened = await retry; });
      expect(retryOpened).toBe(true);
      expect(useBoard.getState().vaultFile).toEqual({ path: "notes/next.md", text: "next on disk" });
      expect(editor.value).toBe(draft);
      socket.close();
    } finally {
      act(() => root.unmount());
      host.remove();
      socket?.close();
      vaultDraftSavers.clear();
      for (const [id, editor] of originalEditors) vaultDraftSavers.set(id, editor);
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
    }
  });

  it("does not reload when a new draft appears while clipboard copying is pending", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const originalEditors = [...vaultDraftSavers.entries()];
    MockWS.instances.at(-1)?.close();
    useBoard.setState({
      connected: false, vaultDir: "/vault", vaultFile: { path: "notes/draft.md", text: "on disk" },
      vaultReadFailure: null, vaultReloadBlocked: null,
    });
    let socket: MockWS | undefined;
    const firstLockState: boolean[] = [];
    const firstLock = createVaultDraftLock((locked) => firstLockState.push(locked));
    const firstEditor = Symbol();
    const firstDraft = "draft copied to clipboard";
    vaultDraftSavers.set(firstEditor, {
      panelId: "first-card", vaultDir: "/vault", path: "notes/draft.md",
      acquire: firstLock.acquire, save: vi.fn(async () => true), draft: () => firstDraft,
      discard: vi.fn(), reload: vi.fn(),
    });
    try {
      useBoard.getState().connect("test-token");
      socket = MockWS.instances.at(-1)!;
      socket.open();
      await flush();
      let finishCopy!: () => void;
      const copy = vi.fn(() => new Promise<void>((resolve) => { finishCopy = resolve; }));
      const reload = useBoard.getState().vaultReloadNote("notes/draft.md", copy);
      expect(copy).toHaveBeenCalledExactlyOnceWith([firstDraft]);
      expect(firstLockState).toEqual([true]);

      const secondLock = createVaultDraftLock(() => {});
      const secondEditor = Symbol();
      const secondDraft = "draft typed while clipboard was opening";
      vaultDraftSavers.set(secondEditor, {
        panelId: "second-card", vaultDir: "/vault", path: "notes/draft.md",
        acquire: secondLock.acquire, save: vi.fn(async () => true), draft: () => secondDraft,
        discard: vi.fn(), reload: vi.fn(),
      });
      finishCopy();
      expect(await reload).toBe(false);
      expect(useBoard.getState().vaultFile).toEqual({ path: "notes/draft.md", text: "on disk" });
      expect(useBoard.getState().vaultReloadBlocked?.message).toContain("Copy drafts & reload again");
      expect(firstDraft).toBe("draft copied to clipboard");
      expect(secondDraft).toBe("draft typed while clipboard was opening");
      expect(socket.commands().filter((msg) => msg.cmd === "vault_read")).toHaveLength(0);
      expect(firstLockState).toEqual([true, false]);
      secondLock.dispose();
    } finally {
      firstLock.dispose();
      socket?.close();
      vaultDraftSavers.clear();
      for (const [id, editor] of originalEditors) vaultDraftSavers.set(id, editor);
      useBoard.setState(original, true);
      vi.unstubAllGlobals();
    }
  });

  it("keeps only the owning lock across failed Retry, polling, and Copy & Reload", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    const path = "draft.md";
    useBoard.setState({ connected: false, vaultDir: "/vault", vaultFile: { path, text: "base" }, vaultReadFailure: null });
    const board = useBoard.getState();
    board.connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();

    const locked = vi.fn();
    const lock = createVaultDraftLock(locked);
    const editorId = Symbol();
    const reload = vi.fn();
    const save = vi.fn(async () => true);
    vaultDraftSavers.set(editorId, { panelId: "panel-vault", vaultDir: "/vault", path, acquire: lock.acquire, save, reload, draft: () => "unsaved", discard: () => {} });
    try {
      for (const text of [null, null, "base"]) {
        const retry = board.vaultOpenNote(path);
        await flush();
        expect(locked).toHaveBeenLastCalledWith(true);
        socket.readResult(path, text);
        expect(await retry).toBe(text !== null);
        expect(locked).toHaveBeenLastCalledWith(false);
      }
      expect(reload).not.toHaveBeenCalled();

      let copied!: () => void;
      const copy = vi.fn(() => new Promise<void>((resolve) => { copied = resolve; }));
      const recovery = board.vaultReloadNote(path, copy);
      expect(copy).toHaveBeenCalledWith(["unsaved"]);
      const poll = board.vaultRead(path, false);
      socket.readResult(path, "poll");
      expect(await poll).toBe(true);
      expect(locked).toHaveBeenLastCalledWith(true);
      expect(reload).not.toHaveBeenCalled();

      save.mockResolvedValueOnce(false);
      expect(await saveVaultDraftsBeforeUnmount("panel-vault")).toBeNull();
      expect(locked).toHaveBeenLastCalledWith(true);
      copied();
      await flush();
      socket.control({ type: "vault_file", dir: "/vault", path, text: "unrelated" });
      expect(reload).not.toHaveBeenCalled();
      socket.readResult(path, "fresh");
      expect(await recovery).toBe(true);
      expect(reload.mock.calls).toEqual([["fresh"]]);
      expect(locked.mock.calls).toEqual([[true], [false], [true], [false], [true], [false], [true], [false]]);

      const rejectedClipboard = board.vaultReloadNote(path, async () => { throw new Error("denied"); });
      await expect(rejectedClipboard).rejects.toThrow("denied");
      expect(locked).toHaveBeenLastCalledWith(false);
      expect(reload).toHaveBeenCalledTimes(1);

      const failedReload = board.vaultReloadNote(path, async () => {});
      await flush();
      socket.readResult(path, null);
      expect(await failedReload).toBe(false);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(locked).toHaveBeenLastCalledWith(false);
    } finally {
      vaultDraftSavers.delete(editorId);
      lock.dispose();
    }
  });

  it("announces a delegated worker after the daemon's spawned-then-delegation event order", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    useBoard.setState({
      connected: false,
      agents: {},
      edges: {},
      orchestrators: { orch: { name: "Dex", board: "main", wired: [] } },
      threadLog: [],
      canvasId: "test-canvas",
    });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();

    socket.control(snapshotMsg([]));
    socket.control({ type: "spawned", agent_id: "child-1", name: "codex-1", command: "codex", board_id: "main" });
    expect(useBoard.getState().threadLog).toHaveLength(0);
    socket.control({
      type: "delegation",
      edge_id: "edge-child-1",
      from: "orch",
      to: "child-1",
      task: "audit Obsidian reliability",
    });

    expect(useBoard.getState().threadLog.at(-1)?.text).toContain(
      "parallel worker codex-1 started for: audit Obsidian reliability; waiting for CANVAS_RESULT",
    );
    socket.control({
      type: "result",
      edge_id: "edge-child-1",
      summary: "vault conflict handling is sound",
      files: 2,
    });
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain(
      "parallel worker codex-1 returned: vault conflict handling is sound (2 changed files)",
    );
    expect(useBoard.getState().edges["edge-child-1"]?.state).toBe("returned");
  });

  it("keeps pending Dex terminal replies isolated when two canvases share an agent ID", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const original = useBoard.getState();
    const originId = "dex-reply-origin";
    const destinationId = "dex-reply-destination";
    const originKey = `cv-thread-log:${originId}`;
    const destinationKey = `cv-thread-log:${destinationId}`;
    const agentId = "shared-restored-agent";
    const builder = { agent_id: agentId, name: "Builder", status: "working" };
    const originalPty = "Origin-only terminal output";
    const destinationPty = "Destination-only terminal output";
    const sendPty = (socket: MockWS, output: string) => {
      const encoder = new TextEncoder();
      const id = encoder.encode(agentId);
      const payload = encoder.encode(output);
      const frame = new Uint8Array(1 + id.length + payload.length);
      frame[0] = id.length;
      frame.set(id, 1);
      frame.set(payload, 1 + id.length);
      socket.onmessage?.({ data: frame.buffer });
    };
    const connect = async (snapshot: object) => {
      useBoard.getState().connect("test-token");
      const socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control(snapshot);
      await vi.advanceTimersByTimeAsync(0);
      return socket;
    };

    try {
      useBoard.setState(useBoard.getInitialState(), true);
      const origin = await connect({ ...snapshotMsg([builder]), canvas_id: originId });
      useBoard.getState().threadSend("@Builder Check the origin-only task");
      expect(origin.sent.some((frame) => frame instanceof ArrayBuffer || ArrayBuffer.isView(frame))).toBe(true);
      expect(useBoard.getState().spawn("Builder", "codex", undefined, undefined, undefined, undefined, "main", "Origin-only spawn context")).toBe(true);
      sendPty(origin, originalPty);
      origin.control({ type: "activity", agent_id: agentId, line: "Origin-only activity" });
      const beforeSwitch = useBoard.getState().ptyBuffer(agentId);
      expect(new TextDecoder().decode(beforeSwitch)).toContain(originalPty);

      origin.close();
      useBoard.getState().connect("test-token");
      const destination = MockWS.instances.at(-1)!;
      destination.open();
      await vi.advanceTimersByTimeAsync(0);
      useBoard.getState().threadSend("@Builder Message before board identity");
      expect(destination.sent.some((frame) => frame instanceof ArrayBuffer || ArrayBuffer.isView(frame))).toBe(false);
      sendPty(destination, "Unidentified terminal output");
      destination.control({
        ...snapshotMsg([{ ...builder, status: "exited" }]),
        canvas_id: destinationId,
      });
      expect(useBoard.getState().ptyBuffer(agentId)).toBeUndefined();
      expect(useBoard.getState().agentTasks[agentId]).toBeUndefined();
      sendPty(destination, destinationPty);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(new TextDecoder().decode(useBoard.getState().ptyBuffer(agentId))).toBe(destinationPty);
      expect(useBoard.getState().activityLines[agentId]).toBeUndefined();
      const originLog = localStorage.getItem(originKey) ?? "";
      expect(originLog).toContain("Check the origin-only task");
      expect(originLog).toMatch(/canvas switch|switched canvas|another canvas/i);
      expect(originLog).not.toContain(destinationPty);
      expect(originLog).not.toContain("Unidentified terminal output");
      expect(useBoard.getState().threadLog).toEqual([]);
      expect(localStorage.getItem(destinationKey) ?? "").not.toContain("origin-only");
    } finally {
      MockWS.instances.at(-1)?.close();
      useBoard.setState(original, true);
      localStorage.removeItem(originKey);
      localStorage.removeItem(destinationKey);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each([true, false])("recovers a parallel result once after reopening, with live acknowledgment %s", async (acknowledged) => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const original = useBoard.getState();
    const canvasId = `dex-return-after-reopen-${acknowledged}`;
    const threadKey = `cv-thread-log:${canvasId}`;
    const task = "Check the note export";
    const summary = "Export contains the requested notes";
    const agentId = "parallel-return-worker";
    const edgeId = "parallel-return-ticket";
    const connect = async (snapshot: object) => {
      useBoard.getState().connect("test-token");
      const socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control(snapshot);
      await vi.advanceTimersByTimeAsync(0);
      return socket;
    };
    const visibleResults = () => useBoard.getState().threadLog.filter((line) => line.text.includes(summary));

    try {
      useBoard.setState(useBoard.getInitialState(), true);
      const first = await connect({ ...snapshotMsg([]), canvas_id: canvasId });
      useBoard.getState().threadSend(`parallel 1 codex ${task}`);
      const request = first.commands().find((command) => command.cmd === "delegate")!;
      const worker = { agent_id: agentId, name: request.name, command: "codex", board_id: "main" };
      const ticket = { edge_id: edgeId, from: request.from, to: agentId, task, request_id: request.request_id };
      if (acknowledged) {
        first.control({ type: "spawned", ...worker });
        first.control({ type: "delegation", ...ticket });
      }
      expect(useBoard.getState().threadLog.at(-1)?.text).toContain(acknowledged
        ? "waiting for CANVAS_RESULT" : "waiting for daemon confirmation");
      expect(visibleResults()).toEqual([]);

      first.close();
      takeDelegationRequest(request.request_id); // A new app process only has the saved receipt.
      useBoard.setState(useBoard.getInitialState(), true);
      const restored = {
        ...snapshotMsg([{ ...worker, status: "exited" }]),
        canvas_id: canvasId,
        delegations: [{ ...ticket, state: "returned", result: summary, files: 2 }],
      };
      const reopened = await connect(restored);
      expect(visibleResults()).toHaveLength(1);
      expect(visibleResults()[0].text).toContain("2 changed files");
      expect(localStorage.getItem(threadKey)).toContain(summary);
      reopened.control(restored);
      reopened.control({ type: "result", edge_id: edgeId, summary, files: 2 });
      expect(visibleResults()).toHaveLength(1);
      expect(reopened.commands().some((command) => command.cmd === "delegate")).toBe(false);
    } finally {
      MockWS.instances.at(-1)?.close();
      useBoard.setState(original, true);
      localStorage.removeItem(threadKey);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("reports matched and unconfirmed parallel workers after reconnect without resending", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const canvasId = "parallel-interrupted";
    const task = "Review the sample UI";
    useBoard.setState({ connected: false, canvasId, agents: {}, edges: {}, orchestrators: {}, threadLog: [] });
    useBoard.getState().connect("test-token");
    const first = MockWS.instances.at(-1)!;
    first.open();
    first.control({ ...snapshotMsg([]), canvas_id: canvasId });
    await flush();
    useBoard.getState().threadSend(`parallel 4 codex ${task}`);
    const requests = first.commands().filter((command) => command.cmd === "delegate");
    expect(requests).toHaveLength(4);

    first.close();
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("4 delegation dispatches");
    useBoard.getState().connect("test-token");
    const reconnect = MockWS.instances.at(-1)!;
    reconnect.open();
    const recovered = {
      ...snapshotMsg([
        { agent_id: "recovered-worker", name: "replacement-worker" },
        { agent_id: "legacy-worker", name: requests[1].name },
      ]),
      canvas_id: canvasId,
      delegations: [
        { edge_id: "recovered-ticket", request_id: requests[0].request_id, from: requests[0].from, to: "recovered-worker", task, state: "delegated" },
        { edge_id: "legacy-ticket", from: requests[1].from, to: "legacy-worker", task, state: "delegated" },
      ],
      delegation_dispatches: [
        { from: requests[2].from, request_id: requests[2].request_id },
        { from: requests[3].from, request_id: requests[3].request_id, edge_id: "removed-ticket" },
        { from: "another-parent", request_id: requests[1].request_id, edge_id: "unrelated-ticket" },
      ],
    };
    reconnect.control(recovered);
    await flush();
    const report = useBoard.getState().threadLog.at(-1)?.text;
    expect(report).toContain(`delegation tickets confirmed for ${requests[0].name}`);
    expect(report).toContain(`still unconfirmed: ${requests[1].name}`);
    expect(report).toContain(`dispatch recorded without a confirmed ticket: ${requests[2].name}`);
    expect(report).toContain(`accepted earlier but ticket no longer on the board: ${requests[3].name}`);
    expect(report).toContain("avoid duplicate work");
    expect(useBoard.getState().edges["recovered-ticket"]?.state).toBe("delegated");
    expect(reconnect.commands().some((command) => command.cmd === "delegate")).toBe(false);
    reconnect.control(recovered);
    expect(useBoard.getState().threadLog.filter((line) => line.text === report)).toHaveLength(1);
    const afterReport = useBoard.getState().threadLog;
    reconnect.control({ ...recovered, delegation_dispatches: [] });
    expect(useBoard.getState().threadLog).toEqual(afterReport);
    reconnect.control({ type: "result", edge_id: "legacy-ticket", summary: "Already finished", files: 2 });
    reconnect.control({
      type: "delegation_already_accepted", request_id: requests[1].request_id,
      edge_id: "legacy-ticket", from: requests[1].from, to: "legacy-worker",
    });
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain("already accepted as ticket legacy-ticket");
    expect(useBoard.getState().edges["legacy-ticket"]).toMatchObject({ state: "returned", result: "Already finished" });
    useBoard.getState().threadSend("parallel 1 codex Review the final status");
    const pending = reconnect.commands().filter((command) => command.cmd === "delegate").at(-1)!;
    reconnect.control({
      type: "delegation_dispatch_uncertain", request_id: pending.request_id,
      from: pending.from, name: pending.name, message: "The previous attempt has no confirmed ticket.",
    });
    const uncertainty = useBoard.getState().threadLog.at(-1)?.text;
    expect(uncertainty).toContain("Check the board before sending a new request.");
    expect(uncertainty).not.toContain("Retry only");
    expect(localStorage.getItem(`cv-dex-dispatches:${canvasId}:${pending.request_id}`)).not.toBeNull();
    const afterUncertainty = useBoard.getState().threadLog;
    reconnect.control({ ...recovered, delegation_dispatches: [] });
    expect(useBoard.getState().threadLog).toEqual(afterUncertainty);
    const finallyConfirmed = {
      ...recovered,
      delegations: [
        ...recovered.delegations,
        { edge_id: "late-ticket", request_id: requests[2].request_id, from: requests[2].from, to: "late-worker", task, state: "delegated" },
      ],
      delegation_dispatches: [
        { from: pending.from, request_id: pending.request_id, edge_id: "late-removed-ticket" },
      ],
    };
    reconnect.control(finallyConfirmed);
    const resolution = useBoard.getState().threadLog.at(-1)?.text;
    expect(resolution).toContain(`delegation tickets confirmed for ${requests[2].name}`);
    expect(resolution).toContain(`accepted earlier but ticket no longer on the board: ${pending.name}`);
    for (const request of [requests[2], pending]) {
      expect(localStorage.getItem(`cv-dex-dispatches:${canvasId}:${request.request_id}`)).toBeNull();
    }
    reconnect.control(finallyConfirmed);
    expect(useBoard.getState().threadLog.filter((line) => line.text === resolution)).toHaveLength(1);
    expect(reconnect.commands().filter((command) => command.cmd === "delegate")).toHaveLength(1);
  });

  it("keeps an existing delegation ticket during fallback and ignores outdated ownership events", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const canvasId = "dex-reassignment";
    const ticket = {
      edge_id: "ticket",
      request_id: "dispatch",
      from: "orch",
      to: "original",
      task: "Review sample layout",
      state: "delegated",
      created_at: "2026-12-02T11:12:13Z",
    };
    useBoard.setState({ connected: false, canvasId, agents: {}, edges: {}, orchestrators: {}, threadLog: [] });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    socket.open();
    socket.control({ ...snapshotMsg([]), canvas_id: canvasId, delegations: [ticket] });
    await flush();

    const initial = useBoard.getState().edges[ticket.edge_id];
    const reassign = (previous_to: string, to: string, edge_id = ticket.edge_id) =>
      socket.control({ type: "delegation_reassigned", edge_id, previous_to, to });
    reassign("original", "replacement");
    expect(useBoard.getState().edges[ticket.edge_id]).toEqual({ ...initial, to: "replacement" });
    reassign("replacement", "newer");
    reassign("original", "outdated");
    reassign("original", "ghost", "missing-ticket");
    socket.control({ type: "delegation", ...ticket });
    expect(useBoard.getState().edges).toEqual({ [ticket.edge_id]: { ...initial, to: "newer" } });
    expect(useBoard.getState().threadLog).toEqual([]);

    socket.control({ type: "result", edge_id: ticket.edge_id, summary: "Result", files: 2 });
    reassign("newer", "too late");
    expect(useBoard.getState().edges[ticket.edge_id]).toMatchObject({ to: "newer", state: "returned", result: "Result", files: 2 });
  });

  it("recovers an unconfirmed delivery in the Dex log once and clears it on an authoritative result", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const canvasId = "dex-unconfirmed-delivery";
    const ticket = { edge_id: "ticket", from: "orch", to: "child", task: "Review the findings", state: "delegated" };
    const reason = "input_delivery_unconfirmed";
    const uncertainty = { type: "delegation_failed", edge_id: ticket.edge_id, failure_reason: reason };
    const snapshot = {
      ...snapshotMsg([{ agent_id: "child", name: "Codex worker", status: "exited" }]),
      canvas_id: canvasId,
      delegations: [ticket],
    };
    const orchestrators = { orch: { name: "Dex", board: "main", wired: [] } };
    localStorage.setItem(`canvas:orchestrators:${canvasId}`, JSON.stringify(orchestrators));
    useBoard.setState({ connected: false, canvasId, edges: {}, orchestrators, threadLog: [] });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances.at(-1)!;
    socket.open();
    socket.control(snapshot);
    await flush();

    socket.control(uncertainty);
    socket.control({ type: "delegation_failed", edge_id: ticket.edge_id });
    socket.control(uncertainty);
    expect(useBoard.getState().edges[ticket.edge_id]).toMatchObject({ state: "failed", failure_reason: reason });
    const caution = () => useBoard.getState().threadLog.filter((line) => line.text.includes("Review its terminal and worktree"));
    expect(caution()).toHaveLength(1);

    socket.close();
    useBoard.setState(useBoard.getInitialState(), true);
    useBoard.getState().connect("test-token");
    const reopened = MockWS.instances.at(-1)!;
    reopened.open();
    reopened.control({ ...snapshot, delegations: [{ ...ticket, state: "failed", failure_reason: reason }] });
    expect(useBoard.getState().edges[ticket.edge_id]).toMatchObject({ state: "failed", failure_reason: reason });
    expect(caution()).toHaveLength(1);

    reopened.control({ type: "result", edge_id: ticket.edge_id, summary: "Result", files: 2 });
    reopened.control(uncertainty);
    expect(useBoard.getState().edges[ticket.edge_id]).toMatchObject({ state: "returned", result: "Result" });
    expect(useBoard.getState().edges[ticket.edge_id].failure_reason).toBeUndefined();
    expect(caution()).toHaveLength(1);

    // A failure reported only in a snapshot still reaches the Dex log,
    // even if this task came from a worker rather than an Orchestrator card.
    const next = { ...ticket, edge_id: "other-ticket", from: "agent", state: "failed", failure_reason: reason };
    reopened.control({ ...snapshot, delegations: [next] });
    reopened.control({ ...snapshot, delegations: [next] });
    expect(useBoard.getState().edges[next.edge_id]).toMatchObject({ state: "failed", failure_reason: reason });
    expect(caution()).toHaveLength(2);
    expect(reopened.commands().some((command) => command.cmd === "delegate")).toBe(false);
    reopened.close();
  });

  it("recovers a remembered DEX dispatch after its client state is lost", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances.at(-1)?.close();
    const canvasId = "dex-reopen";
    const task = "Review sample toolbar";
    useBoard.setState({ connected: false, canvasId, agents: {}, edges: {}, orchestrators: {}, threadLog: [] });
    useBoard.getState().connect("test-token");
    const first = MockWS.instances.at(-1)!;
    first.open();
    first.control({ ...snapshotMsg([]), canvas_id: canvasId });
    await flush();
    useBoard.getState().threadSend(`parallel 1 codex ${task}`);
    const request = first.commands().find((command) => command.cmd === "delegate")!;
    const storageKey = `cv-dex-dispatches:${canvasId}:${request.request_id}`;
    const saved = localStorage.getItem(storageKey)!;
    expect(saved).toContain(request.request_id);
    expect(saved).not.toContain(task);

    takeDelegationRequest(request.request_id);
    first.close();
    useBoard.setState(useBoard.getInitialState(), true);
    useBoard.getState().connect("test-token");
    const reopened = MockWS.instances.at(-1)!;
    reopened.open();
    reopened.control({ ...snapshotMsg([]), canvas_id: "different-dex-canvas" });
    expect(useBoard.getState().threadLog).toEqual([]);
    reopened.control({
      ...snapshotMsg([]), canvas_id: canvasId,
      delegation_dispatches: [{ from: request.from, request_id: request.request_id, edge_id: "retained-ticket" }],
    });
    await flush();
    expect(useBoard.getState().threadLog.at(-1)?.text).toContain(`accepted earlier but ticket no longer on the board: ${request.name}`);
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(reopened.commands().some((command) => command.cmd === "delegate")).toBe(false);
  });

  it("cleans up a rejected parallel worker and gives Dex a one-worker retry command", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    useBoard.setState({
      connected: false,
      canvasId: "parallel-rejection",
      activeBoard: "main",
      agents: {},
      edges: {},
      orchestrators: {},
      threadLog: [],
    });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();
    socket.control(snapshotMsg([]));

    useBoard.getState().threadSend("parallel 2 codex audit the backup workflow");
    const requests = socket.commands().filter((command) => command.cmd === "delegate");
    expect(requests).toHaveLength(2);
    const rejected = requests[0];
    expect(rejected.task).toBe("audit the backup workflow");
    expect(useBoard.getState().edges).toEqual({});

    socket.control({
      type: "delegation_rejected",
      request_id: rejected.request_id,
      from: rejected.from,
      name: rejected.name,
      message: "worktree is unavailable",
    });

    const log = useBoard.getState().threadLog.map((line) => line.text).join("\n");
    expect(log).toContain("parallel worker");
    expect(log).toContain("worktree is unavailable");
    expect(log).toContain("Retry only this worker with: parallel 1 codex audit the backup workflow");
    expect(useBoard.getState().edges).toEqual({});
    expect(useBoard.getState().agents).toEqual({});
  });
});
