import { describe, expect, it, vi, afterEach } from "vitest";
import { useBoard } from "./board";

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

    useBoard.getState().vaultRead("notes/next.md");
    socket.control({ type: "vault_file", path: "notes/background.md", text: "background" });
    expect(useBoard.getState().vaultFile).toEqual({ path: "notes/current.md", text: "current" });
    expect(useBoard.getState().mdContents["notes/background.md"]).toBe("background");

    socket.control({ type: "vault_file", path: "notes/next.md", text: "next" });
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
    await renamed;
    socket.control({ type: "vault_file", path: "notes/renamed.md", text: "next" });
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
