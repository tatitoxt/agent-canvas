import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasClient, obsidianOpenUri, type Handlers } from "./client";

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instance: MockWebSocket;
  static url = "";
  readyState = MockWebSocket.CONNECTING;
  send = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  onmessage: ((event: MessageEvent) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(url: string) {
    MockWebSocket.url = url;
    MockWebSocket.instance = this;
  }
}


describe("obsidianOpenUri", () => {
  it("uses an encoded absolute note path so duplicate vault names cannot collide", () => {
    expect(obsidianOpenUri("/home/tester/Team Notes", "folder/visión & plan.md")).toBe(
      "obsidian://open?path=%2Fhome%2Ftester%2FTeam%20Notes%2Ffolder%2Fvisi%C3%B3n%20%26%20plan.md",
    );
  });

  it("preserves Windows separators in absolute note paths", () => {
    expect(obsidianOpenUri("C:\\Users\\tester\\Team Notes", "folder\\note.md")).toBe(
      "obsidian://open?path=C%3A%5CUsers%5Ctester%5CTeam%20Notes%5Cfolder%5Cnote.md",
    );
  });
});

describe("CanvasClient coordinator input receipts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function setup(open = true) {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const onControl = vi.fn();
    const client = new CanvasClient("test-token", { onControl, onPty: () => {} });
    const socket = MockWebSocket.instance;
    if (open) socket.readyState = MockWebSocket.OPEN;
    const requests = () => socket.send.mock.calls.map(([raw]) => JSON.parse(raw as string));
    const receipt = (data: object) => socket.onmessage?.({
      data: JSON.stringify({ type: "coordinator_input_result", ...data }),
    } as MessageEvent);
    return { client, socket, onControl, requests, receipt };
  }

  it("matches both request and agent IDs and keeps receipts local to the request", async () => {
    const { client, onControl, requests, receipt } = setup();
    const payload = new TextEncoder().encode("hé\r");
    const first = client.coordinatorInput("agent-a", "canvas-a", "board-a", payload);
    const second = client.coordinatorInput("agent-b", "canvas-a", "board-a", payload);
    const [requestA, requestB] = requests();
    expect(requestA).toEqual({
      cmd: "coordinator_input", canvas_id: "canvas-a", board_id: "board-a",
      agent_id: "agent-a", request_id: expect.any(String), data: "aMOpDQ==", input_mode: "terminal_pty",
    });
    expect(requestA.request_id).not.toBe(requestB.request_id);

    receipt({ request_id: requestA.request_id, agent_id: "agent-b", status: "written" });
    receipt({ request_id: requestB.request_id, agent_id: "agent-b", status: "held", message: "Waiting for approval." });
    await expect(second).resolves.toEqual({ status: "held", message: "Waiting for approval." });
    receipt({ request_id: requestA.request_id, agent_id: "agent-a", status: "denied", message: null });
    await expect(first).resolves.toEqual({ status: "denied" });
    expect(onControl).not.toHaveBeenCalled();
  });


  it("serializes structured prompt input without terminal mode", async () => {
    const { client, requests } = setup();
    const payload = new TextEncoder().encode("explain the diff");
    void client.coordinatorInput("agent-a", "canvas-a", "board-a", payload, "request-acp", "prompt_text");
    expect(requests()[0]).toMatchObject({
      request_id: "request-acp",
      input_mode: "prompt_text",
      data: "ZXhwbGFpbiB0aGUgZGlmZg==",
    });
  });

  it("never sends a Slack bot token to a plaintext remote daemon", async () => {
    const { client, socket } = setup();
    (client as unknown as { daemonHost: string }).daemonHost = "192.168.1.20:4242";
    await expect(client.slackConnect("Team", "xoxb-secret", "main")).rejects.toThrow(
      "plaintext remote connection",
    );
    expect(socket.send).not.toHaveBeenCalled();

    (client as unknown as { daemonHost: string }).daemonHost = "127.attacker.example:4242";
    await expect(client.slackConnect("Team", "xoxb-secret", "main")).rejects.toThrow(
      "plaintext remote connection",
    );
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("reports requests it couldn't send as rejected", async () => {
    const { client, socket } = setup(false);
    const input = new Uint8Array([13]);
    await expect(client.coordinatorInput("agent-a", "canvas-a", "main", input)).resolves.toMatchObject({ status: "rejected" });
    expect(socket.send).not.toHaveBeenCalled();
    socket.readyState = MockWebSocket.OPEN;
    socket.send.mockImplementationOnce(() => { throw new Error("Socket write failed."); });
    await expect(client.coordinatorInput("agent-a", "canvas-a", "main", input)).resolves.toMatchObject({ status: "rejected" });
  });

  it("settles a timeout and an interrupted request without re-sending or adopting a late receipt", async () => {
    vi.useFakeTimers();
    const { client, socket, requests, receipt } = setup();
    const input = new Uint8Array([13]);
    const timedOut = client.coordinatorInput("agent-a", "canvas-a", "main", input);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(timedOut).resolves.toMatchObject({ status: "unconfirmed" });
    receipt({ request_id: requests()[0].request_id, agent_id: "agent-a", status: "written" });

    const interrupted = client.coordinatorInput("agent-a", "canvas-a", "main", input);
    socket.readyState = MockWebSocket.CLOSED;
    socket.onclose?.();
    await expect(interrupted).resolves.toMatchObject({ status: "unconfirmed" });
    expect(socket.send).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("CanvasClient PTY transport errors", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createClient() {
    const errors: string[] = [];
    const handlers: Handlers = {
      onControl: () => {},
      onPty: () => {},
      onError: (message) => errors.push(message),
    };
    const client = new CanvasClient("test-token", handlers);
    return { client, errors };
  }

  it("drops offline input, queues only the latest resize, and reports once until reconnect", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, errors } = createClient();

    client.ptyInput("agent-a", new TextEncoder().encode("ls\n"));
    client.ptyInput("agent-a", new TextEncoder().encode("pwd\n"));
    client.resize("agent-a", 120, 40);
    expect(errors).toEqual([
      "Terminal connection is offline. Typed input was not sent; the latest resize will apply after reconnection.",
    ]);
    expect(MockWebSocket.instance.send).not.toHaveBeenCalled();

    MockWebSocket.instance.readyState = MockWebSocket.OPEN;
    MockWebSocket.instance.onopen?.();
    expect(MockWebSocket.url.endsWith("/ws")).toBe(true);
    expect(MockWebSocket.url).not.toContain("token=");
    expect(MockWebSocket.instance.send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(MockWebSocket.instance.send.mock.calls[0][0] as string)).toEqual({
      cmd: "authenticate",
      token: "test-token",
    });
    expect(JSON.parse(MockWebSocket.instance.send.mock.calls[1][0] as string)).toEqual({
      cmd: "pty_resize",
      agent_id: "agent-a",
      cols: 120,
      rows: 40,
    });

    MockWebSocket.instance.readyState = MockWebSocket.CLOSED;
    client.resize("agent-a", 120, 40);
    client.resize("agent-a", 132, 44);
    expect(errors).toEqual([
      "Terminal connection is offline. Typed input was not sent; the latest resize will apply after reconnection.",
      "Terminal connection is offline. Typed input was not sent; the latest resize will apply after reconnection.",
    ]);
    expect(MockWebSocket.instance.send).toHaveBeenCalledTimes(2);

    MockWebSocket.instance.readyState = MockWebSocket.OPEN;
    MockWebSocket.instance.onopen?.();
    expect(MockWebSocket.instance.send).toHaveBeenCalledTimes(4);
    expect(JSON.parse(MockWebSocket.instance.send.mock.calls[2][0] as string)).toEqual({
      cmd: "authenticate",
      token: "test-token",
    });
    expect(JSON.parse(MockWebSocket.instance.send.mock.calls[3][0] as string)).toEqual({
      cmd: "pty_resize",
      agent_id: "agent-a",
      cols: 132,
      rows: 44,
    });
  });

  it("upgrades daemon websocket traffic to wss when the app is loaded over https", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.stubGlobal("location", { protocol: "https:", host: "canvas.example.com" });
    createClient();
    expect(MockWebSocket.url).toBe("wss://canvas.example.com/ws");
  });

  it("reports a dropped offline control action once until reconnect", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, errors } = createClient();

    client.deleteBoard("board-a");
    client.deleteBoard("board-b");
    expect(errors).toEqual([
      "Control connection is offline. The action was not sent; try again after reconnection.",
    ]);

    MockWebSocket.instance.readyState = MockWebSocket.OPEN;
    MockWebSocket.instance.onopen?.();
    client.deleteBoard("board-a");
    expect(MockWebSocket.instance.send).toHaveBeenCalledTimes(2);

    MockWebSocket.instance.readyState = MockWebSocket.CLOSED;
    client.deleteBoard("board-b");
    expect(errors).toEqual([
      "Control connection is offline. The action was not sent; try again after reconnection.",
      "Control connection is offline. The action was not sent; try again after reconnection.",
    ]);
  });

  it("reports control send exceptions", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, errors } = createClient();
    MockWebSocket.instance.readyState = MockWebSocket.OPEN;
    MockWebSocket.instance.send.mockImplementation(() => {
      throw new Error("socket closed during send");
    });

    client.deleteBoard("board-a");

    expect(errors).toEqual([
      "Control connection is offline. The action was not sent; try again after reconnection.",
    ]);
  });
});

describe("CanvasClient delegated spawn correlation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends a request id so rejected worker spawns return to the right Dex command", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const handlers: Handlers = { onControl: () => {}, onPty: () => {} };
    const client = new CanvasClient("test-token", handlers);
    const socket = MockWebSocket.instance;
    socket.readyState = MockWebSocket.OPEN;

    expect(client.delegate("orch-1", "codex-1", "codex", "audit", ".", undefined, undefined, undefined, "main", undefined, "delegate-42")).toBe(true);
    expect(JSON.parse(socket.send.mock.calls[0][0] as string)).toMatchObject({
      cmd: "delegate",
      from: "orch-1",
      name: "codex-1",
      request_id: "delegate-42",
    });
  });
});

describe("CanvasClient vault attachment protocol compatibility", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createClient() {
    const handlers: Handlers = { onControl: () => {}, onPty: () => {} };
    const client = new CanvasClient("test-token", handlers);
    const socket = MockWebSocket.instance;
    socket.readyState = MockWebSocket.OPEN;
    return { client, socket };
  }

  it("sends compatible writes without waiting for an ack from an older daemon", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot" }) } as MessageEvent);

    await expect(client.vaultWriteAsset("/vault", "image.png", "cG5n")).resolves.toEqual({
      path: "image.png",
      confirmed: false,
    });
    expect(JSON.parse(socket.send.mock.calls[0][0] as string)).toEqual({
      cmd: "vault_write_asset", dir: "/vault", path: "image.png", data: "cG5n",
    });
  });

  it("waits for the correlated ack when the daemon advertises support", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["vault_asset_ack"] }) } as MessageEvent);

    const saved = client.vaultWriteAsset("/vault", "image.png", "cG5n");
    await Promise.resolve();
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    expect(request.request_id).toBeTruthy();
    socket.onmessage?.({ data: JSON.stringify({ type: "vault_asset_saved", request_id: request.request_id, path: "image.png" }) } as MessageEvent);
    await expect(saved).resolves.toEqual({ path: "image.png", confirmed: true });
  });
});

describe("CanvasClient vault markdown write acknowledgements", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function createClient() {
    const client = new CanvasClient("test-token", { onControl: () => {}, onPty: () => {} });
    const socket = MockWebSocket.instance;
    socket.readyState = MockWebSocket.OPEN;
    return { client, socket };
  }

  it("reports legacy daemon writes as unconfirmed", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: [] }) } as MessageEvent);

    await expect(client.vaultWrite("/vault", "note.md", "draft")).resolves.toBe(false);
    expect(JSON.parse(socket.send.mock.calls[0][0] as string)).toEqual({
      cmd: "vault_write", dir: "/vault", path: "note.md", text: "draft",
    });
  });

  it("rejects a legacy write that could not be sent", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: [] }) } as MessageEvent);
    socket.readyState = MockWebSocket.CLOSED;

    await expect(client.vaultWrite("/vault", "note.md", "draft")).rejects.toThrow("note was not sent");
  });

  it("refuses a guarded overwrite when the daemon lacks conflict protection", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["vault_write_ack"] }) } as MessageEvent);

    await expect(client.vaultWrite("/vault", "note.md", "draft", "original")).rejects.toThrow("cannot protect notes from external edits");
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("refuses an exclusive create when the daemon cannot prevent replacement", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["vault_write_ack"] }) } as MessageEvent);

    await expect(client.vaultWrite("/vault", "note.md", "# note\n", undefined, true)).rejects.toThrow("cannot safely create notes");
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("sends exclusive-create mode only to a capable daemon", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({
      data: JSON.stringify({ type: "snapshot", features: ["vault_write_ack", "vault_create_exclusive"] }),
    } as MessageEvent);

    const saved = client.vaultWrite("/vault", "note.md", "# note\n", undefined, true);
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    expect(JSON.parse(socket.send.mock.calls[0][0] as string)).toMatchObject({ create_only: true });
    socket.onmessage?.({ data: JSON.stringify({ type: "vault_write_result", request_id: request.request_id, success: true, error: null }) } as MessageEvent);
    await expect(saved).resolves.toBe(true);
  });

  it("resolves only after the matching daemon write acknowledgement", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["vault_write_ack", "vault_write_conflict_check"] }) } as MessageEvent);

    const saved = client.vaultWrite("/vault", "note.md", "draft", "original");
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    expect(request.request_id).toBeTruthy();
    expect(JSON.parse(socket.send.mock.calls[0][0] as string)).toMatchObject({ base_text: "original" });
    expect(JSON.parse(socket.send.mock.calls[0][0] as string)).not.toHaveProperty("recreate_missing");
    socket.onmessage?.({ data: JSON.stringify({ type: "vault_write_result", request_id: request.request_id, success: true, error: null }) } as MessageEvent);
    await expect(saved).resolves.toBe(true);
  });

  it("sends a compact digest instead of a second copy of the base when supported", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({
      data: JSON.stringify({ type: "snapshot", features: ["vault_write_ack", "vault_write_conflict_check", "vault_write_digest"] }),
    } as MessageEvent);

    const saved = client.vaultWrite("/vault", "note.md", "draft", "original");
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalled());
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    expect(request).toMatchObject({
      base_sha256: "0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5",
      request_id: expect.any(String),
    });
    expect(request).not.toHaveProperty("base_text");
    socket.onmessage?.({ data: JSON.stringify({ type: "vault_write_result", request_id: request.request_id, success: true, error: null }) } as MessageEvent);
    await expect(saved).resolves.toBe(true);
  });

  it("uses the authenticated HTTP write path for large notes instead of a control frame", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { client, socket } = createClient();
    socket.onmessage?.({
      data: JSON.stringify({
        type: "snapshot",
        features: ["vault_write_ack", "vault_write_conflict_check", "vault_write_digest", "vault_write_http", "vault_create_exclusive"],
      }),
    } as MessageEvent);

    const text = "x".repeat(1024 * 1024 + 1);
    await expect(client.vaultWrite("/vault", "large.md", text, "original")).resolves.toBe(true);
    expect(socket.send).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/api/vault-write");
    expect(parsed.searchParams.get("dir")).toBe("/vault");
    expect(parsed.searchParams.get("path")).toBe("large.md");
    expect(parsed.searchParams.get("base_sha256")).toBe("0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-token");
    expect((init.body as Uint8Array).byteLength).toBe(text.length);
  });

  it("uses HTTP creation metadata for a large new note", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { client } = createClient();
    MockWebSocket.instance.readyState = MockWebSocket.OPEN;
    MockWebSocket.instance.onmessage?.({
      data: JSON.stringify({ type: "snapshot", features: ["vault_write_ack", "vault_write_http", "vault_create_exclusive"] }),
    } as MessageEvent);

    const text = `# note\n${"body".repeat(300_000)}`;
    await expect(client.vaultWrite("/vault", "new.md", text, undefined, true)).resolves.toBe(true);
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.searchParams.get("create_only")).toBe("true");
    expect(parsed.searchParams.get("base_sha256")).toBeNull();
  });

  it("refuses a large write when the daemon cannot accept it without dropping the socket", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { client, socket } = createClient();
    socket.onmessage?.({
      data: JSON.stringify({ type: "snapshot", features: ["vault_write_ack", "vault_write_conflict_check", "vault_write_digest"] }),
    } as MessageEvent);

    await expect(client.vaultWrite("/vault", "large.md", "x".repeat(1024 * 1024 + 1), "original")).rejects.toThrow("cannot safely save notes over 1 MiB");
    expect(socket.send).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces daemon conflicts from the HTTP write path", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const fetchMock = vi.fn().mockResolvedValue(new Response("file changed on disk; reload before saving", { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);
    const { client } = createClient();
    MockWebSocket.instance.readyState = MockWebSocket.OPEN;
    MockWebSocket.instance.onmessage?.({
      data: JSON.stringify({ type: "snapshot", features: ["vault_write_ack", "vault_write_conflict_check", "vault_write_digest", "vault_write_http"] }),
    } as MessageEvent);

    await expect(client.vaultWrite("/vault", "large.md", "x".repeat(1024 * 1024 + 1), "original")).rejects.toThrow("file changed on disk; reload before saving");
  });

  it("still sends a digest when WebCrypto is unavailable on a plain-http LAN page", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.stubGlobal("crypto", {});
    const { client, socket } = createClient();
    socket.onmessage?.({
      data: JSON.stringify({ type: "snapshot", features: ["vault_write_ack", "vault_write_conflict_check", "vault_write_digest"] }),
    } as MessageEvent);

    const saved = client.vaultWrite("/vault", "note.md", "draft", "original");
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalled());
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    expect(request).toMatchObject({ base_sha256: "0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5" });
    expect(request).not.toHaveProperty("base_text");
    socket.onmessage?.({ data: JSON.stringify({ type: "vault_write_result", request_id: request.request_id, success: true }) } as MessageEvent);
    await expect(saved).resolves.toBe(true);
  });

  it("sends snapshot recreation with the guarded base and waits for acknowledgement", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["vault_write_ack", "vault_write_conflict_check"] }) } as MessageEvent);

    const saved = client.vaultWrite("/vault", "snapshot.md", "snapshot", "original", false, true);
    const request = JSON.parse(socket.send.mock.calls[0][0] as string);
    expect(request).toMatchObject({ base_text: "original", recreate_missing: true, request_id: expect.any(String) });
    expect(request).not.toHaveProperty("create_only");
    socket.onmessage?.({ data: JSON.stringify({ type: "vault_write_result", request_id: request.request_id, success: true }) } as MessageEvent);
    await expect(saved).resolves.toBe(true);
  });

  it("surfaces an external-edit conflict from the daemon", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["vault_write_ack", "vault_write_conflict_check"] }) } as MessageEvent);

    const saved = client.vaultWrite("/vault", "note.md", "draft", "original");
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    socket.onmessage?.({ data: JSON.stringify({ type: "vault_write_result", request_id: request.request_id, success: false, error: "file changed on disk; reload before saving" }) } as MessageEvent);
    await expect(saved).rejects.toThrow("file changed on disk; reload before saving");
  });
});

describe("CanvasClient vault rename/delete acknowledgements", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function createClient() {
    const client = new CanvasClient("test-token", { onControl: () => {}, onPty: () => {} });
    const socket = MockWebSocket.instance;
    socket.readyState = MockWebSocket.OPEN;
    return { client, socket };
  }

  it("waits for a correlated delete result", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["vault_mutation_ack"] }) } as MessageEvent);

    const deleted = client.vaultDelete("/vault", "note.md");
    await Promise.resolve();
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    expect(request).toMatchObject({ cmd: "vault_delete", dir: "/vault", path: "note.md" });
    socket.onmessage?.({ data: JSON.stringify({
      type: "vault_mutation_result", request_id: request.request_id, operation: "delete", success: true, path: "note.md",
    }) } as MessageEvent);
    await expect(deleted).resolves.toBeUndefined();
  });

  it("rejects rename when the daemon refuses it and requires capability before sending", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["vault_mutation_ack"] }) } as MessageEvent);

    const renamed = client.vaultRename("/vault", "old.md", "new.md");
    await Promise.resolve();
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    socket.onmessage?.({ data: JSON.stringify({
      type: "vault_mutation_result", request_id: request.request_id, operation: "rename", success: false,
      path: "old.md", new_path: "new.md", error: "destination exists",
    }) } as MessageEvent);
    await expect(renamed).rejects.toThrow("destination exists");

    const oldClient = new CanvasClient("test-token", { onControl: () => {}, onPty: () => {} });
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: [] }) } as MessageEvent);
    const sentBefore = socket.send.mock.calls.length;
    await expect(oldClient.vaultDelete("/vault", "other.md")).rejects.toThrow("cannot confirm");
    expect(socket.send).toHaveBeenCalledTimes(sentBefore);
  });
});

describe("CanvasClient vault attachment transport", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function createClient() {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const messages: unknown[] = [];
    const errors: string[] = [];
    const handlers: Handlers = {
      onControl: (message) => messages.push(message),
      onPty: () => {},
      onError: (message) => errors.push(message),
    };
    const client = new CanvasClient("test-token", handlers);
    const socket = MockWebSocket.instance;
    socket.readyState = MockWebSocket.OPEN;
    return { client, socket, messages, errors };
  }

  it("streams attachments over authenticated HTTP and emits an object URL", async () => {
    const { client, messages, errors } = createClient();
    const response = {
      status: 200,
      ok: true,
      blob: async () => ({ type: "application/pdf" }),
      text: async () => "",
    } as unknown as Response;
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-pdf");

    client.vaultAsset("/vault", "assets/report.pdf");
    await vi.waitFor(() => expect(messages).toContainEqual({
      type: "vault_asset_data",
      dir: "/vault",
      path: "assets/report.pdf",
      mime: "application/pdf",
      data: "blob:mock-pdf",
      encoding: "url",
    }), { timeout: 5_000, interval: 10 });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/api/vault-asset?");
    expect(url).toContain("dir=%2Fvault");
    expect(url).toContain("path=assets%2Freport.pdf");
    expect(init.headers).toEqual({ Authorization: "Bearer test-token" });
    expect(errors).toEqual([]);
  });

  it("falls back to the websocket asset command on a daemon without the HTTP endpoint", async () => {
    const { client, socket } = createClient();
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 404, ok: false, text: async () => "" }) as unknown as Response));

    client.vaultAsset("/vault", "assets/report.pdf");
    await vi.waitFor(() => {
      expect(socket.send.mock.calls.some(([raw]) => JSON.parse(raw as string).cmd === "vault_asset")).toBe(true);
    }, { timeout: 5_000, interval: 10 });
  });
});

describe("CanvasClient vault markdown HTTP reads", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createClient(features: string[] = ["vault_read_http", "vault_peek_digest"]) {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const messages: unknown[] = [];
    const errors: string[] = [];
    const handlers: Handlers = {
      onControl: (message) => messages.push(message),
      onPty: () => {},
      onError: (message) => errors.push(message),
    };
    const client = new CanvasClient("test-token", handlers);
    const socket = MockWebSocket.instance;
    socket.readyState = MockWebSocket.OPEN;
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features }) } as MessageEvent);
    messages.length = 0;
    return { client, socket, messages, errors };
  }

  it("reads correlated markdown over authenticated HTTP instead of the control socket", async () => {
    const { client, socket, messages } = createClient();
    const fetchMock = vi.fn(async () => ({ status: 200, ok: true, headers: new Headers({ "x-canvas-vault-sha256": "4874464a2b14eef4bf671cccfe7fbbfb60bc99c5fd166c320299c59f5e1061f6" }), text: async () => "# note\n" }) as unknown as Response);
    vi.stubGlobal("fetch", fetchMock);

    expect(client.vaultRead("/vault", "notes/big.md", "read-1")).toBe(true);
    await vi.waitFor(() => expect(messages).toContainEqual({
      type: "vault_read_result", request_id: "read-1", dir: "/vault", path: "notes/big.md", text: "# note\n", error: null,
    }), { timeout: 5_000, interval: 10 });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/api/vault-read?");
    expect(url).toContain("path=notes%2Fbig.md");
    expect(init.headers).toEqual({ Authorization: "Bearer test-token" });
    expect(socket.send.mock.calls.some(([raw]) => JSON.parse(raw as string).cmd === "vault_read")).toBe(false);
  });

  it("uses HTTP for vault peeks and keeps the websocket fallback for older daemons", async () => {
    const { client, socket, messages } = createClient();
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 200, ok: true, headers: new Headers({ "x-canvas-vault-sha256": "984db0b7dbc4dab40ff4e0e7569c814e14ca5d1aa7af9226047d69d16c301721" }), text: async () => "peeked" }) as unknown as Response));
    client.vaultPeek("/vault", "note.md");
    await vi.waitFor(() => expect(messages).toContainEqual({ type: "vault_peeked", dir: "/vault", path: "note.md", text: "peeked", sha256: "984db0b7dbc4dab40ff4e0e7569c814e14ca5d1aa7af9226047d69d16c301721" }), { timeout: 5_000, interval: 10 });
    expect(socket.send.mock.calls.some(([raw]) => JSON.parse(raw as string).cmd === "vault_peek")).toBe(false);

    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 404, ok: false, text: async () => "" }) as unknown as Response));
    client.vaultPeek("/vault", "old.md");
    await vi.waitFor(() => {
      expect(socket.send.mock.calls.some(([raw]) => JSON.parse(raw as string).cmd === "vault_peek" && JSON.parse(raw as string).path === "old.md")).toBe(true);
    }, { timeout: 5_000, interval: 10 });
  });

  it("hydrates a pin even when the same note was explicitly read first", async () => {
    const { client, messages } = createClient();
    const digest = "4874464a2b14eef4bf671cccfe7fbbfb60bc99c5fd166c320299c59f5e1061f6";
    const fetchMock = vi.fn(async () => ({ status: 200, ok: true, headers: new Headers({ "x-canvas-vault-sha256": digest }), text: async () => "# note\n" }) as unknown as Response);
    vi.stubGlobal("fetch", fetchMock);

    expect(client.vaultRead("/vault", "note.md", "read-1")).toBe(true);
    await vi.waitFor(() => expect(messages.some((msg) => (msg as { type?: string }).type === "vault_read_result")).toBe(true), { timeout: 5_000, interval: 10 });
    fetchMock.mockClear();
    messages.length = 0;

    client.vaultPeek("/vault", "note.md");
    await vi.waitFor(() => expect(messages).toContainEqual({ type: "vault_peeked", dir: "/vault", path: "note.md", text: "# note\n", sha256: digest }), { timeout: 5_000, interval: 10 });
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).not.toContain("base_sha256");
  });

  it("validates unchanged vault peeks by digest without emitting markdown again", async () => {
    const { client, messages } = createClient();
    const digest = "984db0b7dbc4dab40ff4e0e7569c814e14ca5d1aa7af9226047d69d16c301721";
    const firstFetch = vi.fn(async () => ({ status: 200, ok: true, headers: new Headers({ "x-canvas-vault-sha256": digest }), text: async () => "peeked" }) as unknown as Response);
    vi.stubGlobal("fetch", firstFetch);
    client.vaultPeek("/vault", "note.md");
    await vi.waitFor(() => expect(messages).toHaveLength(1), { timeout: 5_000, interval: 10 });
    messages.length = 0;

    const secondFetch = vi.fn(async () => ({ status: 204, ok: true, headers: new Headers({ "x-canvas-vault-sha256": digest }), text: async () => "" }) as unknown as Response);
    vi.stubGlobal("fetch", secondFetch);
    client.vaultPeek("/vault", "note.md");
    await vi.waitFor(() => expect(secondFetch).toHaveBeenCalled(), { timeout: 5_000, interval: 10 });
    const [url] = secondFetch.mock.calls[0] as unknown as [string];
    expect(url).toContain(`base_sha256=${digest}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(messages).toEqual([]);
  });

  it("deduplicates simultaneous initial peeks for the same note", async () => {
    const { client, messages } = createClient();
    const digest = "984db0b7dbc4dab40ff4e0e7569c814e14ca5d1aa7af9226047d69d16c301721";
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; }));
    vi.stubGlobal("fetch", fetchMock);

    client.vaultPeek("/vault", "note.md");
    client.vaultPeek("/vault", "note.md");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch({ status: 200, ok: true, headers: new Headers({ "x-canvas-vault-sha256": digest }), text: async () => "peeked" } as unknown as Response);
    await vi.waitFor(() => expect(messages).toHaveLength(1), { timeout: 5_000, interval: 10 });

    client.vaultPeek("/vault", "note.md");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: 5_000, interval: 10 });
    const [secondUrl] = fetchMock.mock.calls[1] as unknown as [string];
    expect(secondUrl).toContain(`base_sha256=${digest}`);
  });

  it("carries known digests on websocket peek fallbacks", () => {
    const { client, socket } = createClient(["vault_peek_digest"]);
    const digest = "984db0b7dbc4dab40ff4e0e7569c814e14ca5d1aa7af9226047d69d16c301721";
    socket.onmessage?.({ data: JSON.stringify({ type: "vault_peeked", dir: "/vault", path: "note.md", text: "peeked", sha256: digest }) } as MessageEvent);
    socket.send.mockClear();

    client.vaultPeek("/vault", "note.md");

    const peek = socket.send.mock.calls.map(([raw]) => JSON.parse(raw as string)).find((msg) => msg.cmd === "vault_peek");
    expect(peek).toMatchObject({ dir: "/vault", path: "note.md", base_sha256: digest });
  });

  it("uses websocket reads when the daemon does not advertise HTTP reads", () => {
    const { client, socket } = createClient([]);
    expect(client.vaultRead("/vault", "note.md", "read-1")).toBe(true);
    expect(socket.send.mock.calls.some(([raw]) => JSON.parse(raw as string).cmd === "vault_read")).toBe(true);
  });
});

describe("CanvasClient project memory acknowledgements", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createClient() {
    const messages: unknown[] = [];
    const handlers: Handlers = { onControl: (message) => messages.push(message), onPty: () => {} };
    const client = new CanvasClient("test-token", handlers);
    const socket = MockWebSocket.instance;
    socket.readyState = MockWebSocket.OPEN;
    return { client, socket, messages };
  }

  it("resolves only after the daemon confirms the matching memory write", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket, messages } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["memory_write_ack"] }) } as MessageEvent);

    const saved = client.memoryWrite("workspace-a", "remember this");
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    expect(request.request_id).toBeTruthy();
    socket.onmessage?.({ data: JSON.stringify({ type: "memory", node_id: "workspace-a", text: "remember this" }) } as MessageEvent);
    socket.onmessage?.({ data: JSON.stringify({ type: "memory_write_result", request_id: request.request_id, node_id: "workspace-a", success: true, error: null }) } as MessageEvent);

    await expect(saved).resolves.toBeUndefined();
    expect(messages).toContainEqual({ type: "memory", node_id: "workspace-a", text: "remember this" });
  });

  it("rejects a failed write with the daemon's reason", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["memory_write_ack"] }) } as MessageEvent);

    const saved = client.memoryWrite("workspace-a", "remember this");
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    socket.onmessage?.({ data: JSON.stringify({ type: "memory_write_result", request_id: request.request_id, node_id: "workspace-a", success: false, error: "permission denied" }) } as MessageEvent);

    await expect(saved).rejects.toThrow("permission denied");
  });

  it("uses the legacy Memory response when connected to an older daemon", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: [] }) } as MessageEvent);

    const saved = client.memoryWrite("workspace-a", "legacy memory");
    socket.onmessage?.({ data: JSON.stringify({ type: "memory", node_id: "workspace-a", text: "legacy memory" }) } as MessageEvent);
    await expect(saved).resolves.toBeUndefined();
  });
});

describe("CanvasClient Obsidian bridge", () => {
  afterEach(() => vi.unstubAllGlobals());

  function createClient(features: string[]) {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const client = new CanvasClient("test-token", { onControl: () => {}, onPty: () => {} });
    const socket = MockWebSocket.instance;
    socket.readyState = MockWebSocket.OPEN;
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features }) } as MessageEvent);
    socket.send.mockClear();
    const sent = () => socket.send.mock.calls.map(([raw]) => JSON.parse(raw as string));
    return { client, sent };
  }

  it("sends install, status and open-note commands only when the daemon advertises the bridge", () => {
    const { client, sent } = createClient(["obsidian_bridge"]);

    expect(client.obsidianBridgeInstall("/vault")).toBe(true);
    expect(client.obsidianBridgeStatus("/vault")).toBe(true);
    expect(client.obsidianBridgeCommand("/vault", "cmd-1", "open_note", "folder/note.md")).toBe(true);

    expect(sent()).toEqual([
      { cmd: "obsidian_bridge_install", dir: "/vault" },
      { cmd: "obsidian_bridge_status", dir: "/vault" },
      { cmd: "obsidian_bridge_command", dir: "/vault", id: "cmd-1", command_type: "open_note", path: "folder/note.md", create: false },
    ]);
  });

  it("stays quiet with an older daemon instead of waiting for impossible bridge events", () => {
    const { client, sent } = createClient([]);

    expect(client.obsidianBridgeInstall("/vault")).toBe(false);
    expect(client.obsidianBridgeStatus("/vault")).toBe(false);
    expect(client.obsidianBridgeCommand("/vault", "cmd-1", "sync_now")).toBe(false);
    expect(sent()).toEqual([]);
  });
});

describe("CanvasClient git ship", () => {
  afterEach(() => vi.unstubAllGlobals());

  function createClient(features: string[]) {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const client = new CanvasClient("test-token", { onControl: () => {}, onPty: () => {} });
    const socket = MockWebSocket.instance;
    socket.readyState = MockWebSocket.OPEN;
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features }) } as MessageEvent);
    socket.send.mockClear();
    return { client, socket };
  }

  it("sends a correlated ship request and resolves its matching result", async () => {
    const { client, socket } = createClient(["git_ship"]);
    const shipped = client.gitShip("agent-a", "push", "ship feature");
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id?: string };
    expect(request).toMatchObject({ cmd: "git_ship", agent_id: "agent-a", target: "push", message: "ship feature" });
    expect(request.request_id).toBeTruthy();

    socket.onmessage?.({
      data: JSON.stringify({
        type: "git_ship_result",
        request_id: request.request_id,
        agent_id: "agent-a",
        target: "push",
        success: true,
        stage: "push",
        committed: true,
        pushed: true,
        output: "done",
        commit_sha: "abc",
        pr_url: null,
        error: null,
      }),
    } as MessageEvent);

    await expect(shipped).resolves.toMatchObject({ success: true, committed: true, pushed: true, output: "done" });
  });

  it("rejects git ship before sending when the daemon does not advertise it", async () => {
    const { client, socket } = createClient([]);
    await expect(client.gitShip("agent-a", "commit", "message")).rejects.toThrow("does not support git ship");
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("sends explicit path selections only when the daemon advertises them", async () => {
    const { client, socket } = createClient(["git_ship", "git_ship_paths"]);
    const shipped = client.gitShip("agent-a", "commit", "ship selected", ["src/a.ts"]);
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id?: string; paths?: string[] };
    expect(request).toMatchObject({ cmd: "git_ship", paths: ["src/a.ts"] });
    socket.onmessage?.({
      data: JSON.stringify({
        type: "git_ship_result",
        request_id: request.request_id,
        agent_id: "agent-a",
        target: "commit",
        success: true,
        stage: "commit",
        committed: true,
        pushed: false,
        output: "done",
        commit_sha: "abc",
        pr_url: null,
        remaining_paths: ["src/b.ts"],
        error: null,
      }),
    } as MessageEvent);
    await expect(shipped).resolves.toMatchObject({ remaining_paths: ["src/b.ts"] });
  });

  it("rejects explicit path selections against an older git ship daemon", async () => {
    const { client, socket } = createClient(["git_ship"]);
    await expect(client.gitShip("agent-a", "commit", "message", ["src/a.ts"])).rejects.toThrow("selective git ship");
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("sends a correlated fork output request and resolves its matching result", async () => {
    const { client, socket } = createClient(["fork_output"]);
    const forked = client.forkOutput("agent-a");
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id?: string };
    expect(request).toMatchObject({ cmd: "fork_output", agent_id: "agent-a" });
    expect(request.request_id).toBeTruthy();

    socket.onmessage?.({
      data: JSON.stringify({
        type: "fork_output_result",
        request_id: request.request_id,
        agent_id: "agent-a",
        forked_agent_id: "agent-b",
        success: true,
        output: "copied",
        error: null,
      }),
    } as MessageEvent);

    await expect(forked).resolves.toMatchObject({ success: true, forked_agent_id: "agent-b", output: "copied" });
  });

  it("rejects fork output before sending when the daemon does not advertise it", async () => {
    const { client, socket } = createClient([]);
    await expect(client.forkOutput("agent-a")).rejects.toThrow("does not support fork output");
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("sends a correlated conversation fork request and resolves its matching result", async () => {
    const { client, socket } = createClient(["conversation_fork", "conversation_fork_before_seq", "conversation_fork_checkpoint_event"]);
    const forked = client.forkConversation("agent-a", "continue carefully", true, 7, "event-checkpoint");
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id?: string };
    expect(request).toMatchObject({
      cmd: "fork_conversation",
      agent_id: "agent-a",
      goal: "continue carefully",
      include_terminal: true,
      before_seq: 7,
      checkpoint_event_id: "event-checkpoint",
    });
    expect(request.request_id).toBeTruthy();

    socket.onmessage?.({
      data: JSON.stringify({
        type: "fork_conversation_result",
        request_id: request.request_id,
        agent_id: "agent-a",
        forked_agent_id: "agent-b",
        success: true,
        output: "copied",
        error: null,
        fork_mode: "provider_exact",
      }),
    } as MessageEvent);

    await expect(forked).resolves.toMatchObject({ success: true, forked_agent_id: "agent-b", fork_mode: "provider_exact" });
  });

  it("omits checkpoint event identity when an older daemon only supports numeric cutoffs", async () => {
    const { client, socket } = createClient(["conversation_fork", "conversation_fork_before_seq"]);
    void client.forkConversation("agent-a", "continue carefully", true, 7, "event-checkpoint");
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { checkpoint_event_id?: string };
    expect(request).toMatchObject({ before_seq: 7 });
    expect(request.checkpoint_event_id).toBeUndefined();
  });

  it("rejects conversation fork before sending when the daemon does not advertise it", async () => {
    const { client, socket } = createClient([]);
    await expect(client.forkConversation("agent-a", "continue", true)).rejects.toThrow("does not support conversation fork");
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("rejects checkpointed conversation fork when the daemon cannot pin the cutoff", async () => {
    const { client, socket } = createClient(["conversation_fork"]);
    await expect(client.forkConversation("agent-a", "continue", true, 7)).rejects.toThrow("cannot pin a conversation checkpoint");
    expect(socket.send).not.toHaveBeenCalled();
  });
});

describe("CanvasClient plan task launch capability", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setup(features: string[]) {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const client = new CanvasClient("test-token", { onControl: () => {}, onPty: () => {} });
    const socket = MockWebSocket.instance;
    socket.readyState = MockWebSocket.OPEN;
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features }) } as MessageEvent);
    socket.send.mockClear();
    return { client, socket };
  }

  it("does not send a plan launch to an older daemon that would ignore it", () => {
    const { client, socket } = setup([]);
    expect(client.spawnAgent("plan-7", "claude", ".", undefined, "supervised", "main", undefined, undefined, undefined, undefined, 7)).toBe(false);
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("sends a plan launch when the daemon advertises support", () => {
    const { client, socket } = setup(["plan_task_launch"]);
    expect(client.spawnAgent("plan-7", "claude", ".", undefined, "supervised", "main", undefined, undefined, undefined, undefined, 7)).toBe(true);
    expect(JSON.parse(socket.send.mock.calls[0][0] as string)).toMatchObject({ cmd: "spawn_agent", plan_task_id: 7 });
  });

  it("does not send an atomic bot launch to an older daemon", () => {
    const { client, socket } = setup([]);
    const bot = { id: "bot-1", name: "Scout", workspace: "", cli: "claude", instructions: "Review", memory: "" };
    expect(client.spawnAgent("Task scout", "claude", ".", undefined, "supervised", "main", undefined, undefined, undefined, "panel-task-1", undefined, { bot })).toBe(false);
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("sends bot profile and ticket inside an atomic launch when supported", () => {
    const { client, socket } = setup(["bot_atomic_launch"]);
    const bot = { id: "bot-1", name: "Scout", workspace: "", cli: "claude", instructions: "Review", memory: "" };
    expect(client.spawnAgent("Task scout", "claude", ".", undefined, "supervised", "main", undefined, undefined, undefined, "panel-task-1", undefined, { bot, ticket: "ticket-1" })).toBe(true);
    expect(JSON.parse(socket.send.mock.calls[0][0] as string)).toMatchObject({
      cmd: "spawn_agent", bot_task_id: "panel-task-1", bot, bot_ticket: "ticket-1",
    });
  });
});

describe("CanvasClient durable conversation threads", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createClient() {
    const client = new CanvasClient("test-token", { onControl: () => {}, onPty: () => {} });
    const socket = MockWebSocket.instance;
    socket.readyState = MockWebSocket.OPEN;
    return { client, socket };
  }

  it("rejects thread reads when the daemon does not advertise the spine", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: [] }) } as MessageEvent);

    await expect(client.threadEvents("agent-a")).rejects.toThrow("does not support durable conversation threads");
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("correlates paged thread reads", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["agent_threads"] }) } as MessageEvent);

    const loading = client.threadEvents("agent-a", 4, 50, "thread-archived");
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    expect(JSON.parse(socket.send.mock.calls[0][0] as string)).toMatchObject({
      cmd: "thread_events_read", agent_id: "agent-a", after_seq: 4, limit: 50, thread_id: "thread-archived",
    });
    socket.onmessage?.({
      data: JSON.stringify({
        type: "thread_events", request_id: request.request_id, agent_id: "agent-a",
        data: { thread: { thread_id: "thread-agent-a" }, events: [{ event_id: "event-1", seq: 5 }] },
        error: null,
      }),
    } as MessageEvent);
    await expect(loading).resolves.toMatchObject({ events: [{ event_id: "event-1", seq: 5 }] });

    const tailing = client.threadEvents("agent-a", 0, 50, undefined, true);
    const tailRequest = JSON.parse(socket.send.mock.calls[1][0] as string) as { request_id: string };
    expect(JSON.parse(socket.send.mock.calls[1][0] as string)).toMatchObject({
      cmd: "thread_events_read", agent_id: "agent-a", limit: 50, tail: true,
    });
    socket.onmessage?.({
      data: JSON.stringify({
        type: "thread_events", request_id: tailRequest.request_id, agent_id: "agent-a",
        data: { thread: { thread_id: "thread-agent-a" }, events: [] }, error: null,
      }),
    } as MessageEvent);
    await expect(tailing).resolves.toMatchObject({ events: [] });
  });

  it("correlates explicit thread clears", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, socket } = createClient();
    socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", features: ["agent_threads"] }) } as MessageEvent);

    const clearing = client.threadClear("agent-a");
    const request = JSON.parse(socket.send.mock.calls[0][0] as string) as { request_id: string };
    socket.onmessage?.({
      data: JSON.stringify({ type: "thread_cleared", request_id: request.request_id, agent_id: "agent-a", deleted: 3, error: null }),
    } as MessageEvent);
    await expect(clearing).resolves.toBe(3);
  });
});
