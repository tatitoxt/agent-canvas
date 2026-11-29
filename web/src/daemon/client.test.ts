import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasClient, type Handlers } from "./client";

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instance: MockWebSocket;
  readyState = MockWebSocket.CONNECTING;
  send = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  onmessage: ((event: MessageEvent) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(_url: string) {
    MockWebSocket.instance = this;
  }
}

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
    expect(MockWebSocket.instance.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(MockWebSocket.instance.send.mock.calls[0][0] as string)).toEqual({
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
    expect(MockWebSocket.instance.send).toHaveBeenCalledTimes(1);

    MockWebSocket.instance.readyState = MockWebSocket.OPEN;
    MockWebSocket.instance.onopen?.();
    expect(MockWebSocket.instance.send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(MockWebSocket.instance.send.mock.calls[1][0] as string)).toEqual({
      cmd: "pty_resize",
      agent_id: "agent-a",
      cols: 132,
      rows: 44,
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
