import { describe, expect, it, vi, afterEach } from "vitest";
import { useBoard } from "./board";
import { createVaultDraftLock, saveVaultDraftsBeforeUnmount, vaultDraftSavers } from "../board/vaultDraftRegistry";
import type { SnapshotPlanTask } from "../daemon/client";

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

describe("cross-canvas snapshot draft protection", () => {
  it.each([true, false])("waits for the outgoing draft save before applying a different canvas (saved: %s)", async (saved) => {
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
      socketB.control({
        ...snapshotMsg([]), canvas_id: "canvas-b", boards: [{ board_id: "incoming", name: "Incoming" }],
        features: ["vault_write_ack", "vault_write_conflict_check"],
      });
      socketB.control({ type: "board_created", board_id: "later", name: "After snapshot" });
      expect(useBoard.getState().canvasId).toBe("canvas-a");
      expect(useBoard.getState().activeBoard).toBe("main");
      expect(useBoard.getState().panelNodes).toBe(panelNodes);
      expect(save).toHaveBeenCalledOnce();
      expect(locked).toHaveBeenLastCalledWith(true);
      expect(useBoard.getState().boards.later).toBeUndefined();
      const write = socketB.commands().find((msg) => msg.cmd === "vault_write");
      expect(write).toMatchObject({ dir: "/vault", path: vaultFile.path, base_text: "base", text: "unsaved", request_id: expect.any(String) });
      socketB.control({ type: "vault_write_result", request_id: write.request_id, success: saved });
      await flush();
      expect(useBoard.getState().canvasId).toBe(saved ? "canvas-b" : "canvas-a");
      expect(useBoard.getState().activeBoard).toBe(saved ? "incoming" : "main");
      expect(useBoard.getState().panelNodes).toEqual(saved ? {} : panelNodes);
      expect(useBoard.getState().vaultFile).toEqual(vaultFile);
      expect(locked.mock.calls).toEqual([[true], [false]]);
      expect(useBoard.getState().boards.later).toBe(saved ? "After snapshot" : undefined);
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

  it("clears the deleted active board id from the URL when falling back to main", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const originalUrl = location.href;
    history.replaceState(null, "", "?board=qa");
    let socket: MockWS | undefined;
    try {
      useBoard.setState({ canvasId: "canvas-a", activeBoard: "qa", boards: { main: "Main", qa: "QA" } });
      useBoard.getState().connect("test-token");
      socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control({ ...snapshotMsg([]), canvas_id: "canvas-a" });
      socket.control({ type: "board_deleted", board_id: "qa" });
      expect(useBoard.getState().activeBoard).toBe("main");
      expect(new URLSearchParams(location.search).get("board")).toBe("main");
    } finally {
      if (socket?.readyState === MockWS.OPEN) socket.close();
      useBoard.setState(original, true);
      history.replaceState(null, "", originalUrl);
      MockWS.instances = [];
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });

  it("corrects an invalid board deep link to main after the snapshot", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    const originalUrl = location.href;
    history.replaceState(null, "", "?board=doesnotexist");
    let socket: MockWS | undefined;
    try {
      useBoard.setState({ canvasId: null, activeBoard: "main", boards: { main: "Main" } });
      useBoard.getState().connect("test-token");
      socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control({ ...snapshotMsg([]), canvas_id: "canvas-a" });
      expect(useBoard.getState().activeBoard).toBe("main");
      expect(new URLSearchParams(location.search).get("board")).toBe("main");
    } finally {
      if (socket?.readyState === MockWS.OPEN) socket.close();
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
      expect(useBoard.getState()).toMatchObject({ canvasId: "canvas-b", vaultFile });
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

  it("requeues a resize rejected by a socket that closed before its close event", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    useBoard.setState({ connected: false, offlinePtyResizes: {}, ptySize: {}, agents: {} });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();
    expect(useBoard.getState().connected).toBe(true);

    // Simulate the browser ordering gap: the transport is already CLOSED,
    // but the close event has not reached the store yet.
    socket.readyState = MockWS.CLOSED;
    useBoard.getState().resizePty("agent-x", 90, 25);

    expect(useBoard.getState().offlinePtyResizes).toEqual({
      "agent-x": { cols: 90, rows: 25 },
    });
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

  it("prefers a fresh Obsidian metadata graph and falls back when the bridge heartbeat goes stale", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    useBoard.setState({
      connected: false,
      vaultDir: "/vault",
      vaultEntries: [],
      vaultGraph: { nodes: [], edges: [] },
      obsidianBridge: null,
    });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();

    socket.control({
      type: "obsidian_bridge_status",
      dir: "/vault",
      installed: true,
      version: "0.1.0",
      state: { protocol: 1, heartbeatAt: new Date().toISOString(), reason: "heartbeat", activeFile: "A.md" },
      graph: { updatedAt: new Date().toISOString(), nodes: ["A.md", "B.md"], edges: [["A.md", "B.md"]] },
      outbox: [],
    });
    expect(useBoard.getState().vaultGraph?.edges).toEqual([["A.md", "B.md"]]);

    socket.control({ type: "vault_graph", dir: "/vault", nodes: ["scan.md"], edges: [["scan.md", "scan.md"]] });
    expect(useBoard.getState().vaultGraph?.edges).toEqual([["A.md", "B.md"]]);

    socket.control({
      type: "obsidian_bridge_status",
      dir: "/vault",
      installed: true,
      version: "0.1.0",
      state: { protocol: 1, heartbeatAt: new Date(Date.now() - 30_000).toISOString(), reason: "heartbeat", activeFile: "A.md" },
      graph: { updatedAt: new Date(Date.now() - 30_000).toISOString(), nodes: ["A.md", "B.md"], edges: [["A.md", "B.md"]] },
      outbox: [],
    });
    socket.control({ type: "vault_graph", dir: "/vault", nodes: ["scan.md"], edges: [["scan.md", "scan.md"]] });
    expect(useBoard.getState().vaultGraph?.edges).toEqual([["scan.md", "scan.md"]]);
  });

  it("mirrors a fresh Obsidian vault event only once", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    const original = useBoard.getState();
    const vaultList = vi.fn();
    const vaultRead = vi.fn(async () => true);
    const vaultPeek = vi.fn();
    useBoard.setState({
      connected: false,
      vaultDir: "/vault",
      vaultFile: { path: "open.md", text: "open" },
      mdContents: { "pin.md": "pin" },
      obsidianBridge: null,
      vaultList: vaultList as never,
      vaultRead: vaultRead as never,
      vaultPeek: vaultPeek as never,
    });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();
    vaultList.mockClear();

    const event = { kind: "modify", path: "open.md", at: "2026-12-09T00:00:00.000Z" };
    const status = {
      type: "obsidian_bridge_status",
      dir: "/vault",
      installed: true,
      version: "0.1.0",
      state: { protocol: 1, heartbeatAt: new Date().toISOString(), reason: "vault-modify", activeFile: "open.md", lastVaultEvent: event },
      graph: null,
      outbox: [],
    };
    try {
      socket.control(status);
      expect(vaultList).not.toHaveBeenCalled();
      expect(vaultRead).toHaveBeenCalledWith("open.md", false);
      expect(vaultPeek).not.toHaveBeenCalled();

      socket.control(status);
      expect(vaultList).not.toHaveBeenCalled();
      expect(vaultRead).toHaveBeenCalledTimes(1);

      const created = {
        ...status,
        state: {
          ...status.state,
          heartbeatAt: new Date().toISOString(),
          lastVaultEvent: { kind: "create", path: "new.md", at: "2026-12-09T00:00:01.000Z" },
        },
      };
      socket.control(created);
      expect(vaultList).toHaveBeenCalledTimes(1);
      expect(vaultRead).toHaveBeenCalledTimes(1);
    } finally {
      useBoard.setState({
        vaultList: original.vaultList,
        vaultRead: original.vaultRead,
        vaultPeek: original.vaultPeek,
      });
    }
  });

  it("notifies once when Obsidian acknowledges a manual metadata sync", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    useBoard.setState({ connected: false, vaultDir: "/vault", obsidianBridge: null, notices: [], notice: null });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();

    const status = {
      type: "obsidian_bridge_status",
      dir: "/vault",
      installed: true,
      version: "0.1.0",
      state: { protocol: 1, heartbeatAt: new Date().toISOString(), reason: "command" },
      graph: null,
      outbox: [{ id: "sync-1", type: "sync_now", ok: true, result: { synced: true }, at: new Date().toISOString() }],
    };
    try {
      socket.control(status);
      expect(useBoard.getState().notices.map((notice) => notice.text)).toContain("Obsidian metadata synced");
      useBoard.setState({ notices: [], notice: null });
      socket.control(status);
      expect(useBoard.getState().notices).toHaveLength(0);
    } finally {
      useBoard.setState({ notices: [], notice: null });
    }
  });

  it("opens changed Obsidian active notes only while follow mode is enabled", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    const original = useBoard.getState();
    const open = vi.fn(async () => true);
    useBoard.setState({
      connected: false,
      vaultDir: "/vault",
      obsidianBridge: null,
      obsidianFollow: true,
      vaultFile: { path: "current.md", text: "current" },
      vaultOpenNote: open as never,
    });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();

    const status = {
      type: "obsidian_bridge_status",
      dir: "/vault",
      installed: true,
      version: "0.1.2",
      state: { protocol: 1, heartbeatAt: new Date().toISOString(), reason: "file-open", activeFile: "obsidian.md" },
      graph: null,
      outbox: [],
    };
    try {
      socket.control(status);
      expect(open).toHaveBeenCalledWith("obsidian.md");
      socket.control(status);
      expect(open).toHaveBeenCalledTimes(1);

      open.mockClear();
      useBoard.setState({ obsidianFollow: false });
      socket.control({
        ...status,
        state: { ...status.state, heartbeatAt: new Date().toISOString(), activeFile: "next.md" },
      });
      expect(open).not.toHaveBeenCalled();

      const dirtyEditor = Symbol("dirty-vault-editor");
      vaultDraftSavers.set(dirtyEditor, {
        panelId: "panel-vault",
        vaultDir: "/vault",
        path: "current.md",
        save: async () => true,
        draft: () => "dirty",
        discard: () => {},
        reload: () => {},
        acquire: () => () => {},
      });
      useBoard.setState({ obsidianFollow: true, notices: [], notice: null });
      socket.control({
        ...status,
        state: { ...status.state, heartbeatAt: new Date().toISOString(), activeFile: "dirty-target.md" },
      });
      expect(open).not.toHaveBeenCalled();
      expect(useBoard.getState().notices.map((notice) => notice.text)).toContain(
        "Obsidian follow kept the current note open because it has unsaved changes.",
      );
      vaultDraftSavers.delete(dirtyEditor);
    } finally {
      useBoard.setState({
        obsidianBridge: original.obsidianBridge,
        obsidianFollow: original.obsidianFollow,
        vaultOpenNote: original.vaultOpenNote,
      });
    }
  });

  it("hydrates vault change references only for notes this client uses", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    const original = useBoard.getState();
    useBoard.setState({
      connected: false,
      vaultDir: "/vault",
      vaultFile: { path: "open.md", text: "open" },
      vaultFileRequestPath: null,
      mdContents: { "pin.md": "pin" },
    });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();
    const vaultRead = vi.fn(async () => true);
    const vaultPeek = vi.fn();
    useBoard.setState({ vaultRead: vaultRead as never, vaultPeek: vaultPeek as never });
    try {
      socket.control({ type: "vault_file_changed", dir: "/vault", path: "open.md", size: 20, sha256: "a" });
      expect(vaultRead).toHaveBeenCalledWith("open.md", false);
      expect(vaultPeek).not.toHaveBeenCalled();

      vaultRead.mockClear();
      socket.control({ type: "vault_file_changed", dir: "/vault", path: "pin.md", size: 20, sha256: "b" });
      expect(vaultPeek).toHaveBeenCalledWith("pin.md");
      expect(vaultRead).not.toHaveBeenCalled();

      vaultPeek.mockClear();
      socket.control({ type: "vault_file_changed", dir: "/vault", path: "other.md", size: 20, sha256: "c" });
      socket.control({ type: "vault_file_changed", dir: "/other-vault", path: "pin.md", size: 20, sha256: "d" });
      expect(vaultRead).not.toHaveBeenCalled();
      expect(vaultPeek).not.toHaveBeenCalled();
    } finally {
      socket.close();
      useBoard.setState(original, true);
    }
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

  it("freezes an unclaimed workspace spawn below an occupied sibling", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    MockWS.instances[MockWS.instances.length - 1]?.close();
    useBoard.setState({
      connected: false,
      agents: {},
      workspaces: {},
      positions: {},
      workspaceSizes: {},
      pendingSpawnPos: null,
      pendingSpawnPositions: {},
      canvasId: "test-canvas",
    });
    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[MockWS.instances.length - 1];
    socket.open();
    await flush();
    socket.control(snapshotMsg([]));
    await flush();

    useBoard.setState({
      workspaces: { ws: { id: "ws", name: "Repo", repo: "/repo", board_id: "main" } },
      workspaceSizes: { ws: { w: 900, h: 540 } },
      agents: {
        source: {
          id: "source",
          name: "amp",
          command: "amp",
          permission: "auto",
          status: "working",
          workspace_id: "ws",
          board_id: "main",
          seenAt: 1,
        },
      },
      positions: { source: { x: 24, y: 64 } },
    });

    socket.control({ type: "spawned", agent_id: "fork", name: "amp fork", command: "amp", board_id: "main", workspace_id: "ws" });

    expect(useBoard.getState().positions.fork).toEqual({ x: 24, y: 452 });
    expect(useBoard.getState().workspaceSizes.ws).toEqual({ w: 900, h: 876 });
    expect(socket.commands()).toContainEqual({ cmd: "move_node", agent_id: "fork", x: 24, y: 452 });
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
});

describe("local board draft protection", () => {
  it("does not delete a board that still has local cards or drafts", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    let socket: MockWS | undefined;
    try {
      useBoard.setState({
        canvasId: "canvas-a",
        activeBoard: "qa",
        boards: { main: "Main", qa: "QA" },
        panelNodes: { qa: { "panel-task-draft": { panel: "task", x: 0, y: 0, w: 420, h: 360 } } },
        termNodes: {}, mdNodes: {}, webNodes: {}, shapes: {}, orchestrators: {}, notices: [],
      });
      useBoard.getState().connect("test-token");
      socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control({ ...snapshotMsg([]), canvas_id: "canvas-a" });
      useBoard.getState().deleteBoard("qa");
      expect(socket.commands().some((msg) => msg.cmd === "delete_board")).toBe(false);
      expect(useBoard.getState().notices.at(-1)?.text).toContain("local cards or drafts");
      useBoard.setState({ panelNodes: { qa: {} } });
      useBoard.getState().deleteBoard("qa");
      expect(socket.commands().some((msg) => msg.cmd === "delete_board" && msg.board_id === "qa")).toBe(true);
    } finally {
      if (socket?.readyState === MockWS.OPEN) socket.close();
      useBoard.setState(original, true);
      MockWS.instances = [];
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });

  it("leaves a card in place when the destination board already has that card", () => {
    const original = useBoard.getState();
    try {
      useBoard.setState({
        canvasId: "canvas-a",
        activeBoard: "qa",
        boards: { main: "Main", qa: "QA", dst: "Destination" },
        panelNodes: {
          qa: { "panel-inbox": { panel: "inbox", x: 0, y: 0, w: 420, h: 360 } },
          dst: { "panel-inbox": { panel: "inbox", x: 100, y: 100, w: 420, h: 360 } },
        },
        notices: [],
      });
      useBoard.getState().moveCardToBoard("panel-inbox", "dst");
      expect(useBoard.getState().panelNodes.qa["panel-inbox"]).toBeDefined();
      expect(useBoard.getState().panelNodes.dst["panel-inbox"]).toMatchObject({ x: 100, y: 100 });
      expect(useBoard.getState().activeBoard).toBe("qa");
      expect(useBoard.getState().notices.at(-1)?.text).toContain("already has this card");
    } finally {
      useBoard.setState(original, true);
      localStorage.clear();
    }
  });

  it("duplicates unique local cards under fresh ids and copies tasks as drafts", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    let socket: MockWS | undefined;
    try {
      useBoard.setState({
        canvasId: "canvas-a",
        activeBoard: "main",
        boards: { main: "Main" },
        pendingBoardCopy: { src: "main" },
        shapes: { main: { "shape-old": { id: "shape-old", kind: "rect" as const, x: 1, y: 2, w: 100, h: 80, color: "#fff", text: "box" } } },
        mdNodes: { main: { "md-old": "note.md" } },
        mdNodeVaults: { main: { "md-old": "/vault" } },
        mdNodeSizes: { "main:md-old": { w: 500, h: 300 } },
        panelNodes: { main: { "panel-task-old": { panel: "task", x: 4, y: 5, w: 420, h: 360, task: {
          text: "draft copy", cli: "codex", workspace: "", permission: "supervised",
          run: "Task abc", started: 1, agentId: "agent-old", ticket: "ticket-old",
        } } } },
        webNodes: { main: { "web-old": "http://localhost:3000" } },
        webNodeSizes: { "main:web-old": { w: 640, h: 420 } },
        positions: {
          "shape-old": { x: 10, y: 20 },
          "md-old": { x: 30, y: 40 },
          "panel-task-old": { x: 50, y: 60 },
          "web-old": { x: 70, y: 80 },
        },
      });
      useBoard.getState().connect("test-token");
      socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control({ ...snapshotMsg([]), canvas_id: "canvas-a" });
      useBoard.setState({
        positions: {
          "shape-old": { x: 10, y: 20 },
          "md-old": { x: 30, y: 40 },
          "panel-task-old": { x: 50, y: 60 },
          "web-old": { x: 70, y: 80 },
        },
      });
      socket.control({ type: "board_created", board_id: "copy", name: "Main copy" });
      const state = useBoard.getState();
      const shapeId = Object.keys(state.shapes.copy ?? {})[0];
      const mdId = Object.keys(state.mdNodes.copy ?? {})[0];
      const taskId = Object.keys(state.panelNodes.copy ?? {})[0];
      const webId = Object.keys(state.webNodes.copy ?? {})[0];
      expect(shapeId).toMatch(/^shape-/);
      expect(mdId).toMatch(/^md-/);
      expect(taskId).toMatch(/^panel-task-/);
      expect(webId).toMatch(/^web-/);
      expect(new Set([shapeId, mdId, taskId, webId])).not.toContain("shape-old");
      expect(shapeId).not.toBe("shape-old");
      expect(mdId).not.toBe("md-old");
      expect(taskId).not.toBe("panel-task-old");
      expect(webId).not.toBe("web-old");
      expect(state.shapes.copy[shapeId]).toMatchObject({ id: shapeId, text: "box" });
      expect(state.mdNodeSizes[`copy:${mdId}`]).toEqual({ w: 500, h: 300 });
      expect(state.webNodeSizes[`copy:${webId}`]).toEqual({ w: 640, h: 420 });
      expect(state.panelNodes.copy[taskId].task).toMatchObject({ text: "draft copy", cli: "codex" });
      expect(state.panelNodes.copy[taskId].task?.run).toBeUndefined();
      expect(state.panelNodes.copy[taskId].task?.agentId).toBeUndefined();
      expect(state.panelNodes.copy[taskId].task?.ticket).toBeUndefined();
      expect(state.positions[shapeId]).toEqual({ x: 10, y: 20 });
      expect(state.positions[mdId]).toEqual({ x: 30, y: 40 });
      expect(state.positions[taskId]).toEqual({ x: 50, y: 60 });
      expect(state.positions[webId]).toEqual({ x: 70, y: 80 });
      expect(state.shapes.main["shape-old"]).toBeDefined();
    } finally {
      if (socket?.readyState === MockWS.OPEN) socket.close();
      useBoard.setState(original, true);
      MockWS.instances = [];
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });
});

describe("plan task workspace lifecycle cache", () => {
  const planTask = (overrides: Partial<SnapshotPlanTask> & { id: number }): SnapshotPlanTask => ({
    board_id: "main",
    workspace_id: null,
    task_key: null,
    title: `task ${overrides.id}`,
    brief: "",
    state: "todo",
    autonomy: "review",
    priority: 0,
    agent_id: null,
    pending_question: null,
    finish_summary: null,
    rejected_reason: null,
    created_by: "operator",
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:00:00Z",
    started_at: null,
    finished_at: null,
    depends_on: [],
    blocked_by: [],
    ready: true,
    artifact_ids: [],
    ...overrides,
  });

  it("moves workspace plan tasks with their board and detaches them on deletion", async () => {
    vi.stubGlobal("WebSocket", MockWS);
    const original = useBoard.getState();
    let socket: MockWS | undefined;
    try {
      useBoard.setState({ connected: false, canvasId: "test-canvas" });
      useBoard.getState().connect("test-token");
      socket = MockWS.instances.at(-1)!;
      socket.open();
      socket.control({ ...snapshotMsg([]), canvas_id: "test-canvas" });
      useBoard.setState({
        workspaces: { ws: { id: "ws", name: "Workspace", repo: "/repo", board_id: "main" } },
        agents: {},
        planTasks: {
          1: planTask({ id: 1, workspace_id: "ws", task_key: "scoped" }),
          2: planTask({ id: 2, title: "board local" }),
        },
      });

      socket.control({ type: "board_moved", node_id: "ws", board_id: "other" });
      expect(useBoard.getState().planTasks[1].board_id).toBe("other");
      expect(useBoard.getState().planTasks[2].board_id).toBe("main");

      socket.control({ type: "workspace_deleted", workspace_id: "ws" });
      expect(useBoard.getState().planTasks[1]).toMatchObject({ workspace_id: null, task_key: null });
      expect(useBoard.getState().planTasks[2].workspace_id).toBeNull();
    } finally {
      if (socket?.readyState === MockWS.OPEN) socket.close();
      useBoard.setState(original, true);
      MockWS.instances = [];
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });
});
