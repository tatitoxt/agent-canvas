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

  it("surfaces one terminal-offline notice for dropped input and resize until reconnect", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { client, errors } = createClient();

    client.ptyInput("agent-a", new TextEncoder().encode("ls\n"));
    client.ptyInput("agent-a", new TextEncoder().encode("pwd\n"));
    client.resize("agent-a", 120, 40);
    expect(errors).toEqual([
      "Terminal connection lost. Input and resizing will resume after reconnection.",
    ]);
    expect(MockWebSocket.instance.send).not.toHaveBeenCalled();

    MockWebSocket.instance.readyState = MockWebSocket.OPEN;
    MockWebSocket.instance.onopen?.();
    MockWebSocket.instance.readyState = MockWebSocket.CLOSED;
    client.resize("agent-a", 120, 40);
    expect(errors).toEqual([
      "Terminal connection lost. Input and resizing will resume after reconnection.",
      "Terminal connection lost. Input and resizing will resume after reconnection.",
    ]);
    expect(MockWebSocket.instance.send).not.toHaveBeenCalled();
  });
});
