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

  it("queues control actions during connection startup and flushes them in order", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, errors } = createClient();

    client.vaultWrite("/vault", "new-note.md", "# New note\n");
    client.vaultList("/vault");
    expect(MockWebSocket.instance.send).not.toHaveBeenCalled();
    expect(errors).toEqual([]);

    MockWebSocket.instance.readyState = MockWebSocket.OPEN;
    MockWebSocket.instance.onopen?.();
    expect(MockWebSocket.instance.send.mock.calls.map(([message]) => JSON.parse(message as string))).toEqual([
      { cmd: "vault_write", dir: "/vault", path: "new-note.md", text: "# New note\n" },
      { cmd: "vault_list", dir: "/vault" },
    ]);
  });

  it("reports and discards queued control actions if the connection closes before opening", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, errors } = createClient();

    client.vaultWrite("/vault", "new-note.md", "# New note\n");
    MockWebSocket.instance.readyState = MockWebSocket.CLOSED;
    MockWebSocket.instance.onclose?.();

    expect(errors).toEqual([
      "Daemon connection is offline. This action was not sent; reconnect and retry.",
    ]);
    MockWebSocket.instance.readyState = MockWebSocket.OPEN;
    MockWebSocket.instance.onopen?.();
    expect(MockWebSocket.instance.send).not.toHaveBeenCalled();
  });

  it("reports a control action attempted after the socket is already closed", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, errors } = createClient();
    MockWebSocket.instance.readyState = MockWebSocket.CLOSED;

    client.vaultWrite("/vault", "new-note.md", "# New note\n");
    client.vaultList("/vault");

    expect(errors).toEqual([
      "Daemon connection is offline. This action was not sent; reconnect and retry.",
    ]);
    expect(MockWebSocket.instance.send).not.toHaveBeenCalled();
  });
});
