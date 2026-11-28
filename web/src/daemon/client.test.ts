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
});
