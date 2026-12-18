import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));

import { TauriCanvasClient } from "./tauriClient";

describe("Tauri coordinator input receipts", () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => vi.useRealTimers());

  async function setup(receipt: () => Promise<unknown>) {
    tauriMocks.listen.mockResolvedValue(() => {});
    tauriMocks.invoke.mockImplementation((command: string) => command === "coordinator_input"
      ? receipt() : Promise.resolve({ type: "snapshot" }));
    const client = new TauriCanvasClient({ onControl: () => {}, onPty: () => {} });
    await client.whenOpen();
    return client;
  }

  it.each(["written", "held", "denied", "rejected"])("returns the native outcome %s and sends the scoped request", async (status) => {
    const client = await setup(async () => ({ status, message: "Receipt from Canvas." }));
    const bytes = new TextEncoder().encode("hé\r");
    await expect(client.coordinatorInput("agent-a", "canvas-a", "board-a", bytes)).resolves.toEqual({ status, message: "Receipt from Canvas." });
    expect(tauriMocks.invoke).toHaveBeenCalledWith("coordinator_input", {
      agentId: "agent-a", canvasId: "canvas-a", boardId: "board-a", requestId: expect.any(String), data: "aMOpDQ==", inputMode: "terminal_pty",
    });
    client.dispose();
  });

  it("passes structured prompt mode through the native bridge", async () => {
    const client = await setup(async () => ({ status: "written" }));
    await expect(client.coordinatorInput("agent-a", "canvas-a", "board-a", new TextEncoder().encode("explain"), "request-acp", "prompt_text")).resolves.toEqual({ status: "written" });
    expect(tauriMocks.invoke).toHaveBeenCalledWith("coordinator_input", expect.objectContaining({
      requestId: "request-acp", inputMode: "prompt_text",
    }));
    client.dispose();
  });

  it("reports a native bridge failure as unconfirmed and doesn't retry", async () => {
    const client = await setup(async () => { throw new Error("Bridge lost the response."); });
    await expect(client.coordinatorInput("agent-a", "canvas-a", "main", new Uint8Array([13]))).resolves.toMatchObject({ status: "unconfirmed" });
    expect(tauriMocks.invoke.mock.calls.filter(([command]) => command === "coordinator_input")).toHaveLength(1);
    client.dispose();
  });

  it("bounds the receipt wait and settles an outstanding invoke at disposal", async () => {
    vi.useFakeTimers();
    const client = await setup(() => new Promise(() => {}));
    const input = new Uint8Array([13]);
    const timedOut = client.coordinatorInput("agent-a", "canvas-a", "main", input);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(timedOut).resolves.toMatchObject({ status: "unconfirmed" });

    const interrupted = client.coordinatorInput("agent-a", "canvas-a", "main", input);
    client.dispose();
    await expect(interrupted).resolves.toMatchObject({ status: "unconfirmed" });
    await expect(client.coordinatorInput("agent-a", "canvas-a", "main", input)).resolves.toMatchObject({ status: "rejected" });
    expect(tauriMocks.invoke.mock.calls.filter(([command]) => command === "coordinator_input")).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Tauri PTY startup replay", () => {
  beforeEach(() => vi.resetAllMocks());

  it("reports a rejected Vault listing for the exact requested root and request", async () => {
    tauriMocks.listen.mockResolvedValue(() => {});
    tauriMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "vault_list") throw new Error("directory is unavailable");
      return { type: "snapshot" };
    });
    const onControl = vi.fn();
    const client = new TauriCanvasClient({ onControl, onPty: () => {} });
    await client.whenOpen();
    try {
      client.vaultList("/vault-b", "listing-b");
      await Promise.resolve();
      await Promise.resolve();
      expect(onControl).toHaveBeenCalledWith({
        type: "vault_list_result", dir: "/vault-b", request_id: "listing-b",
        entries: null, error: "Error: directory is unavailable",
      });
    } finally {
      client.dispose();
    }
  });

  it("resolves vault mutations only on invoke success and propagates failures", async () => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "vault_delete") return Promise.resolve();
      if (cmd === "vault_rename") return Promise.reject(new Error("destination exists"));
      return Promise.resolve(null);
    });
    const client = new TauriCanvasClient({ onControl: () => {}, onPty: () => {} });

    await expect(client.vaultDelete("/vault", "note.md")).resolves.toBeUndefined();
    await expect(client.vaultRename("/vault", "old.md", "new.md")).rejects.toThrow("destination exists");
    expect(tauriMocks.invoke).toHaveBeenCalledWith("vault_delete", { dir: "/vault", path: "note.md" });
    expect(tauriMocks.invoke).toHaveBeenCalledWith("vault_rename", { dir: "/vault", path: "old.md", newPath: "new.md" });
  });


  it("settles a native resize only after the command succeeds", async () => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    let resolveResize!: () => void;
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "pty_resize") return new Promise<void>((resolve) => { resolveResize = resolve; });
      return Promise.resolve(null);
    });
    const controls: unknown[] = [];
    const client = new TauriCanvasClient({ onControl: (message) => controls.push(message), onPty: () => {} });

    const resize = client.resize("agent-a", 91, 23, "resize-1");
    await vi.waitFor(() => expect(tauriMocks.invoke).toHaveBeenCalledWith("pty_resize", { agentId: "agent-a", cols: 91, rows: 23 }));
    expect(controls).toEqual([]);

    resolveResize();
    await expect(resize).resolves.toBe(true);
    expect(controls).toContainEqual({ type: "pty_resized", agent_id: "agent-a", request_id: "resize-1" });
  });

  it("streams vault attachments through one-time native localhost tickets", async () => {
    tauriMocks.listen.mockResolvedValue(() => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "vault_asset_ticket") return Promise.resolve({ port: 48991, token: "ticket-1" });
      return Promise.resolve(null);
    });
    const response = {
      ok: true,
      blob: async () => ({ type: "application/pdf" }),
      text: async () => "",
    } as unknown as Response;
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal("fetch", fetchMock);
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:tauri-pdf");
    const controls: unknown[] = [];
    const errors: string[] = [];
    const client = new TauriCanvasClient({ onControl: (message) => controls.push(message), onPty: () => {}, onError: (message) => errors.push(message) });
    await client.whenOpen();
    try {
      client.vaultAsset("/vault", "assets/report.pdf");
      await vi.waitFor(() => expect(controls).toContainEqual({
        type: "vault_asset_data",
        dir: "/vault",
        path: "assets/report.pdf",
        mime: "application/pdf",
        data: "blob:tauri-pdf",
        encoding: "url",
      }));
      expect(tauriMocks.invoke).toHaveBeenCalledWith("vault_asset_ticket", { dir: "/vault", path: "assets/report.pdf" });
      expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:48991/api/vault-asset?ticket=ticket-1");
      expect(errors).toEqual([]);
    } finally {
      client.dispose();
      createObjectUrl.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the base64 asset fallback when the embedded stream server is unavailable", async () => {
    tauriMocks.listen.mockResolvedValue(() => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "vault_asset_ticket") return Promise.reject(new Error("embedded vault asset server unavailable — restart the app"));
      return Promise.resolve(null);
    });
    const client = new TauriCanvasClient({ onControl: () => {}, onPty: () => {} });
    await client.whenOpen();
    try {
      client.vaultAsset("/vault", "assets/image.png");
      await vi.waitFor(() => {
        expect(tauriMocks.invoke).toHaveBeenCalledWith("vault_asset", { dir: "/vault", path: "assets/image.png" });
      });
    } finally {
      client.dispose();
    }
  });

  it("reads vault markdown through one-time native localhost tickets", async () => {
    tauriMocks.listen.mockResolvedValue(() => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "vault_read_ticket") return Promise.resolve({ port: 48991, token: "read-ticket" });
      return Promise.resolve(null);
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, headers: new Headers({ "x-canvas-vault-sha256": "4874464a2b14eef4bf671cccfe7fbbfb60bc99c5fd166c320299c59f5e1061f6" }), text: async () => "# note\n" }) as unknown as Response));
    const controls: unknown[] = [];
    const client = new TauriCanvasClient({ onControl: (message) => controls.push(message), onPty: () => {} });
    await client.whenOpen();
    try {
      expect(client.vaultRead("/vault", "notes/big.md", "read-1")).toBe(true);
      await vi.waitFor(() => expect(controls).toContainEqual({
        type: "vault_read_result", request_id: "read-1", dir: "/vault", path: "notes/big.md", text: "# note\n", error: null,
      }));
      expect(tauriMocks.invoke).toHaveBeenCalledWith("vault_read_ticket", { dir: "/vault", path: "notes/big.md" });
      expect(vi.mocked(fetch)).toHaveBeenCalledWith("http://127.0.0.1:48991/api/vault-read?ticket=read-ticket");
      expect(tauriMocks.invoke.mock.calls.some(([cmd]) => cmd === "vault_read")).toBe(false);
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("hydrates a pin even when the same note was explicitly read first", async () => {
    tauriMocks.listen.mockResolvedValue(() => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "vault_read_ticket") return Promise.resolve({ port: 48991, token: "read-ticket" });
      return Promise.resolve(null);
    });
    const digest = "4874464a2b14eef4bf671cccfe7fbbfb60bc99c5fd166c320299c59f5e1061f6";
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, headers: new Headers({ "x-canvas-vault-sha256": digest }), text: async () => "# note\n" }) as unknown as Response));
    const controls: unknown[] = [];
    const client = new TauriCanvasClient({ onControl: (message) => controls.push(message), onPty: () => {} });
    await client.whenOpen();
    try {
      await client.vaultRead("/vault", "note.md", "read-1");
      await vi.waitFor(() => expect(controls.some((msg) => (msg as { type?: string }).type === "vault_read_result")).toBe(true));
      vi.mocked(fetch).mockClear();
      tauriMocks.invoke.mockClear();
      controls.length = 0;

      client.vaultPeek("/vault", "note.md");
      await vi.waitFor(() => expect(controls).toContainEqual({ type: "vault_peeked", dir: "/vault", path: "note.md", text: "# note\n", sha256: digest }));
      expect(tauriMocks.invoke).toHaveBeenCalledWith("vault_read_ticket", { dir: "/vault", path: "note.md" });
      expect(tauriMocks.invoke.mock.calls.some(([cmd]) => cmd === "vault_peek")).toBe(false);
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("uses digest-only invokes for unchanged pinned note refreshes", async () => {
    tauriMocks.listen.mockResolvedValue(() => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "vault_read_ticket") return Promise.resolve({ port: 48991, token: "read-ticket" });
      return Promise.resolve(null);
    });
    const digest = "984db0b7dbc4dab40ff4e0e7569c814e14ca5d1aa7af9226047d69d16c301721";
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, headers: new Headers({ "x-canvas-vault-sha256": digest }), text: async () => "peeked" }) as unknown as Response));
    const controls: unknown[] = [];
    const client = new TauriCanvasClient({ onControl: (message) => controls.push(message), onPty: () => {} });
    await client.whenOpen();
    try {
      client.vaultPeek("/vault", "note.md");
      await vi.waitFor(() => expect(controls).toContainEqual({ type: "vault_peeked", dir: "/vault", path: "note.md", text: "peeked", sha256: digest }));
      vi.mocked(fetch).mockClear();
      tauriMocks.invoke.mockClear();

      client.vaultPeek("/vault", "note.md");
      await vi.waitFor(() => expect(tauriMocks.invoke).toHaveBeenCalledWith("vault_peek", { dir: "/vault", path: "note.md", baseSha256: digest }));
      expect(tauriMocks.invoke.mock.calls.some(([cmd]) => cmd === "vault_read_ticket")).toBe(false);
      expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("deduplicates simultaneous initial peeks for the same note", async () => {
    tauriMocks.listen.mockResolvedValue(() => {});
    let resolveTicket!: (ticket: { port: number; token: string }) => void;
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "vault_read_ticket") return new Promise((resolve) => { resolveTicket = resolve; });
      return Promise.resolve(null);
    });
    const digest = "984db0b7dbc4dab40ff4e0e7569c814e14ca5d1aa7af9226047d69d16c301721";
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, headers: new Headers({ "x-canvas-vault-sha256": digest }), text: async () => "peeked" }) as unknown as Response));
    const controls: unknown[] = [];
    const client = new TauriCanvasClient({ onControl: (message) => controls.push(message), onPty: () => {} });
    await client.whenOpen();
    try {
      client.vaultPeek("/vault", "note.md");
      client.vaultPeek("/vault", "note.md");
      expect(tauriMocks.invoke.mock.calls.filter(([cmd]) => cmd === "vault_read_ticket")).toHaveLength(1);

      resolveTicket({ port: 48991, token: "read-ticket" });
      await vi.waitFor(() => expect(controls).toContainEqual({ type: "vault_peeked", dir: "/vault", path: "note.md", text: "peeked", sha256: digest }));
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("writes large vault markdown as raw HTTP with a compact conflict digest", async () => {
    tauriMocks.listen.mockResolvedValue(() => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "vault_write_ticket") return Promise.resolve({ port: 48991, token: "write-ticket" });
      return Promise.resolve(null);
    });
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, text: async () => "" }) as unknown as Response);
    vi.stubGlobal("fetch", fetchMock);
    const client = new TauriCanvasClient({ onControl: () => {}, onPty: () => {} });
    await client.whenOpen();
    try {
      const large = "x".repeat(1024 * 1024 + 1);
      await expect(client.vaultWrite("/vault", "large.md", large, "original")).resolves.toBe(true);
      expect(tauriMocks.invoke).toHaveBeenCalledWith("vault_write_ticket", {
        dir: "/vault", path: "large.md",
        baseSha256: "0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5",
        createOnly: false, recreateMissing: false,
      });
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:48991/api/vault-write?ticket=write-ticket");
      expect(init.method).toBe("POST");
      expect((init.body as Uint8Array).byteLength).toBe(1024 * 1024 + 1);
      expect(tauriMocks.invoke.mock.calls.some(([cmd]) => cmd === "vault_write")).toBe(false);
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("sends the snapshot recreation mode and base to the desktop write command", async () => {
    tauriMocks.listen.mockResolvedValue(() => {});
    tauriMocks.invoke.mockResolvedValue(null);
    const client = new TauriCanvasClient({ onControl: () => {}, onPty: () => {} });
    await client.whenOpen();
    try {
      await expect(client.vaultWrite("/vault", "snapshot.md", "snapshot", "original", false, true)).resolves.toBe(true);
      expect(tauriMocks.invoke).toHaveBeenCalledWith("vault_write", {
        dir: "/vault", path: "snapshot.md", text: "snapshot", baseText: "original", createOnly: false, recreateMissing: true,
      });
    } finally {
      client.dispose();
    }
  });

  it("waits for listeners, applies the snapshot, then delivers queued PTY history", async () => {
    const eventHandlers: Record<string, (event: { payload: any }) => void> = {};
    tauriMocks.listen.mockImplementation(async (name: string, handler: (event: { payload: any }) => void) => {
      eventHandlers[name] = handler;
      return () => {};
    });

    let resolveSnapshot!: (snapshot: unknown) => void;
    tauriMocks.invoke.mockReturnValue(new Promise((resolve) => { resolveSnapshot = resolve; }));
    const order: string[] = [];
    const client = new TauriCanvasClient({
      onControl: (message) => { if (message.type === "snapshot") order.push("snapshot"); },
      onPty: (_agentId, bytes) => { expect(new TextDecoder().decode(bytes)).toBe("history"); order.push("pty"); },
    });
    let ready = false;
    void client.whenOpen().then(() => { ready = true; });

    await vi.waitFor(() => expect(tauriMocks.invoke).toHaveBeenCalledWith("snapshot"));
    eventHandlers["canvas://pty"]({ payload: { agent_id: "agent-a", data: "aGlzdG9yeQ==" } });
    expect(order).toEqual([]);
    expect(ready).toBe(false);

    resolveSnapshot({ type: "snapshot" });
    await client.whenOpen();
    await vi.waitFor(() => expect(order).toEqual(["snapshot", "pty"]));
    await vi.waitFor(() => expect(ready).toBe(true));

    eventHandlers["canvas://pty"]({ payload: { agent_id: "agent-a", data: "aGlzdG9yeQ==" } });
    expect(order).toEqual(["snapshot", "pty", "pty"]);
  });

  it("keeps startup pending and retries when the initial snapshot invoke fails", async () => {
    const eventHandlers: Record<string, (event: { payload: any }) => void> = {};
    tauriMocks.listen.mockImplementation(async (name: string, handler: (event: { payload: any }) => void) => {
      eventHandlers[name] = handler;
      return () => {};
    });
    tauriMocks.invoke
      .mockRejectedValueOnce(new Error("temporary startup failure"))
      .mockResolvedValueOnce({ type: "snapshot" });

    const order: string[] = [];
    const errors: string[] = [];
    const client = new TauriCanvasClient({
      onControl: (message) => { if (message.type === "snapshot") order.push("snapshot"); },
      onPty: () => order.push("pty"),
      onError: (message) => errors.push(message),
    });
    await vi.waitFor(() => expect(tauriMocks.invoke).toHaveBeenCalledTimes(1));
    eventHandlers["canvas://pty"]({ payload: { agent_id: "agent-a", data: "aGlzdG9yeQ==" } });
    expect(order).toEqual([]);

    await client.whenOpen();
    expect(tauriMocks.invoke).toHaveBeenCalledTimes(2);
    expect(errors).toEqual(["Initial board snapshot failed; retrying: temporary startup failure"]);
    expect(order).toEqual(["snapshot", "pty"]);
  });

  it("allows a failed listener startup to clean up whichever listener registered", async () => {
    const unlisten = vi.fn();
    tauriMocks.listen.mockImplementation(async (name: string) => {
      if (name === "canvas://control") throw new Error("event bridge unavailable");
      return unlisten;
    });
    const client = new TauriCanvasClient({ onControl: () => {}, onPty: () => {} });

    await expect(client.whenOpen()).rejects.toThrow("event bridge unavailable");
    client.dispose();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("forwards a Plan task claim with the native spawn", async () => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      return Promise.resolve(null);
    });
    const client = new TauriCanvasClient({ onControl: () => {}, onPty: () => {} });
    await client.whenOpen();

    client.spawnAgent("plan-7", "claude", ".", "ws-1", "supervised", "main", undefined, undefined, undefined, undefined, 7);

    expect(tauriMocks.invoke).toHaveBeenCalledWith("spawn_agent", expect.objectContaining({
      name: "plan-7",
      command: "claude",
      workspaceId: "ws-1",
      boardId: "main",
      planTaskId: 7,
    }));
    client.dispose();
  });

  it("surfaces a rejected spawn_agent invoke through onError instead of silence", async () => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "spawn_agent") {
        return Promise.reject("git worktree add failed: fatal: Needed a single revision");
      }
      return Promise.resolve(null);
    });
    const errors: string[] = [];
    const client = new TauriCanvasClient({
      onControl: () => {},
      onPty: () => {},
      onError: (message) => errors.push(message),
    });

    client.spawnAgent("Terminal", "bash");
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toContain("git worktree add failed");
  });

  it("routes a rejected PTY input invoke to the terminal-specific control error", async () => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "pty_input") return Promise.reject(new Error("pty input queue is full (1024 KiB limit)"));
      return Promise.resolve(null);
    });
    const controls: any[] = [];
    const client = new TauriCanvasClient({
      onControl: (message) => controls.push(message),
      onPty: () => {},
    });

    await vi.waitFor(() => expect(controls.some((message) => message.type === "snapshot")).toBe(true));
    client.ptyInput("agent-7", new TextEncoder().encode("paste"));
    await vi.waitFor(() => expect(controls.some((message) => message.type === "error")).toBe(true));
    expect(controls.filter((message) => message.type === "error")).toEqual([{
      type: "error",
      agent_id: "agent-7",
      message: "pty input queue is full (1024 KiB limit)",
    }]);
  });

  it("surfaces delegate rejections and formats non-string rejection reasons", async () => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "delegate") return Promise.reject(new Error("pty open failed"));
      return Promise.resolve(null);
    });
    const errors: string[] = [];
    const client = new TauriCanvasClient({
      onControl: () => {},
      onPty: () => {},
      onError: (message) => errors.push(message),
    });

    client.delegate("node-a", "Terminal", "bash", "do the thing");
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toBe("pty open failed");
  });

  it("forwards setAgentChain to the native command with the workspace's chain", async () => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      return Promise.resolve(null);
    });
    const client = new TauriCanvasClient({ onControl: () => {}, onPty: () => {} });

    client.setAgentChain("ws-1", ["claude", "codex"]);
    await vi.waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("set_agent_chain", {
        workspaceId: "ws-1",
        chain: ["claude", "codex"],
      }),
    );
  });

  it("surfaces a rejected set_agent_chain invoke through onError", async () => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "set_agent_chain") return Promise.reject("no such workspace");
      return Promise.resolve(null);
    });
    const errors: string[] = [];
    const client = new TauriCanvasClient({
      onControl: () => {},
      onPty: () => {},
      onError: (message) => errors.push(message),
    });

    client.setAgentChain("ws-gone", ["codex"]);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toBe("no such workspace");
  });

  it.each([
    ["pause_all", "pauseAll"],
    ["resume_all", "resumeAll"],
  ] as const)("surfaces a rejected %s invoke through onError", async (command, method) => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === command) return Promise.reject("Pause and resume are not supported on Windows");
      return Promise.resolve(null);
    });
    const errors: string[] = [];
    const client = new TauriCanvasClient({
      onControl: () => {},
      onPty: () => {},
      onError: (message) => errors.push(message),
    });

    client[method]("main");
    await vi.waitFor(() => expect(errors).toEqual(["Pause and resume are not supported on Windows"]));
    expect(tauriMocks.invoke).toHaveBeenCalledWith(command, { boardId: "main" });
  });

  it("surfaces a rejected PTY resize invoke through onError", async () => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "pty_resize") return Promise.reject(new Error("PTY already exited"));
      return Promise.resolve(null);
    });
    const errors: string[] = [];
    const client = new TauriCanvasClient({
      onControl: () => {},
      onPty: () => {},
      onError: (message) => errors.push(message),
    });

    client.resize("agent-a", 120, 40);
    await vi.waitFor(() => expect(errors).toEqual(["PTY already exited"]));
    expect(tauriMocks.invoke).toHaveBeenCalledWith("pty_resize", {
      agentId: "agent-a",
      cols: 120,
      rows: 40,
    });
  });

  it("surfaces repeated PTY input failures once until a write succeeds", async () => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    let failInput = true;
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "pty_input") return failInput ? Promise.reject(new Error("PTY write failed")) : Promise.resolve(null);
      return Promise.resolve(null);
    });
    const errors: string[] = [];
    const client = new TauriCanvasClient({
      onControl: () => {},
      onPty: () => {},
      onError: (message) => errors.push(message),
    });

    client.ptyInput("agent-a", new TextEncoder().encode("ls\n"));
    await vi.waitFor(() => expect(errors).toEqual(["PTY write failed"]));
    client.ptyInput("agent-a", new TextEncoder().encode("pwd\n"));
    await vi.waitFor(() => expect(tauriMocks.invoke).toHaveBeenCalledTimes(3));
    expect(errors).toEqual(["PTY write failed"]);

    failInput = false;
    client.ptyInput("agent-a", new TextEncoder().encode("echo recovered\n"));
    await vi.waitFor(() => expect(tauriMocks.invoke).toHaveBeenCalledTimes(4));
    await Promise.resolve();
    failInput = true;
    client.ptyInput("agent-a", new TextEncoder().encode("ls\n"));
    await vi.waitFor(() => expect(errors).toEqual(["PTY write failed", "PTY write failed"]));
    expect(tauriMocks.invoke).toHaveBeenCalledWith("pty_input", {
      agentId: "agent-a",
      data: "bHMK",
    });
  });

  it("surfaces a rejected PTY input invoke through onError", async () => {
    tauriMocks.listen.mockImplementation(async () => () => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "snapshot") return Promise.resolve({ type: "snapshot" });
      if (cmd === "pty_input") return Promise.reject(new Error("PTY write failed"));
      return Promise.resolve(null);
    });
    const errors: string[] = [];
    const client = new TauriCanvasClient({
      onControl: () => {},
      onPty: () => {},
      onError: (message) => errors.push(message),
    });

    await expect(client.submitPtyInput("agent-a", new TextEncoder().encode("ls\n"))).resolves.toBe(false);
    await vi.waitFor(() => expect(errors).toEqual(["PTY write failed"]));
    expect(tauriMocks.invoke).toHaveBeenCalledWith("pty_input", {
      agentId: "agent-a",
      data: "bHMK",
    });
  });
});

describe("Tauri Obsidian bridge", () => {
  beforeEach(() => vi.resetAllMocks());

  it("uses native commands with the same bridge semantics as the daemon transport", async () => {
    tauriMocks.listen.mockResolvedValue(() => {});
    tauriMocks.invoke.mockImplementation((cmd: string) => cmd === "snapshot" ? Promise.resolve({ type: "snapshot" }) : Promise.resolve(null));
    const client = new TauriCanvasClient({ onControl: () => {}, onPty: () => {} });
    await client.whenOpen();

    expect(client.obsidianBridgeInstall("/vault")).toBe(true);
    expect(client.obsidianBridgeStatus("/vault")).toBe(true);
    expect(client.obsidianBridgeCommand("/vault", "cmd-1", "create_or_open_note", "folder/note.md", true)).toBe(true);

    expect(tauriMocks.invoke).toHaveBeenCalledWith("obsidian_bridge_install", { dir: "/vault" });
    expect(tauriMocks.invoke).toHaveBeenCalledWith("obsidian_bridge_status", { dir: "/vault" });
    expect(tauriMocks.invoke).toHaveBeenCalledWith("obsidian_bridge_command", {
      dir: "/vault", id: "cmd-1", commandType: "create_or_open_note", path: "folder/note.md", create: true,
    });
    client.dispose();
  });
});

describe("Tauri connector commands", () => {
  beforeEach(() => vi.resetAllMocks());

  it("uses native connector invokes with the same management surface as canvasd", async () => {
    tauriMocks.listen.mockResolvedValue(() => {});
    const inventory = { connectors: [], grants: [], audit: [] };
    const connector = { id: "slack:T1", service: "slack", label: "Slack", scopes: ["chat:write"], state: "active", created_at: "", updated_at: "" };
    const grant = { id: "grant-1", connector_id: "slack:T1", capability: "slack.post", resource: "C0123456789", holder_kind: "agent", holder_id: "agent-1", board_id: "main", mode: "allow_always", enabled: true, created_at: "", updated_at: "" };
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "connector_list") return Promise.resolve(inventory);
      if (command === "slack_connect" || command === "slack_disconnect") return Promise.resolve(connector);
      if (command === "slack_grant_create" || command === "slack_grant_set_enabled" || command === "slack_grant_delete") return Promise.resolve(grant);
      return Promise.resolve({ type: "snapshot" });
    });
    const client = new TauriCanvasClient({ onControl: () => {}, onPty: () => {} });
    await client.whenOpen();

    expect(client.slackConnectorsSupported).toBe(true);
    await expect(client.connectors("main")).resolves.toBe(inventory);
    await expect(client.slackConnect("Slack", "xoxb-test", "main")).resolves.toBe(connector);
    await expect(client.slackDisconnect("slack:T1", "main")).resolves.toBe(connector);
    await expect(client.slackGrantCreate({ connectorId: "slack:T1", channel: "C0123456789", holderKind: "agent", holderId: "agent-1", boardId: "main" })).resolves.toBe(grant);
    await expect(client.slackGrantSetEnabled("grant-1", false)).resolves.toBe(grant);
    expect(client.slackGrantDeleteSupported).toBe(true);
    await expect(client.slackGrantDelete("grant-1")).resolves.toBe(grant);

    expect(tauriMocks.invoke).toHaveBeenCalledWith("connector_list", { boardId: "main" });
    expect(tauriMocks.invoke).toHaveBeenCalledWith("slack_connect", { label: "Slack", token: "xoxb-test", boardId: "main" });
    expect(tauriMocks.invoke).toHaveBeenCalledWith("slack_disconnect", { connectorId: "slack:T1", boardId: "main" });
    expect(tauriMocks.invoke).toHaveBeenCalledWith("slack_grant_create", { connectorId: "slack:T1", channel: "C0123456789", holderKind: "agent", holderId: "agent-1", boardId: "main", mode: "allow_always" });
    expect(tauriMocks.invoke).toHaveBeenCalledWith("slack_grant_set_enabled", { grantId: "grant-1", enabled: false });
    expect(tauriMocks.invoke).toHaveBeenCalledWith("slack_grant_delete", { grantId: "grant-1" });
    client.dispose();
  });
});
