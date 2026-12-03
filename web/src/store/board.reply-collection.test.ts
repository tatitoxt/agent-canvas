import { afterEach, describe, expect, it, vi } from "vitest";
import { useBoard } from "./board";
import { parallelRetryHint } from "./delegationRequests";

describe("Dex terminal reply collection", () => {
  afterEach(() => {
    vi.useRealTimers();
    useBoard.setState({ ptyBuffers: {}, agents: {} });
  });

  it.each([
    ["status", "status: clean"],
    ["test", "test results: pass"],
  ])("keeps legitimate output containing the submitted command (%s)", async (sent, answer) => {
    vi.useFakeTimers();
    const before = new TextEncoder().encode("$ ");
    useBoard.setState({
      connected: true,
      activeBoard: "main",
      agents: { "dex-reply-test-agent": { id: "dex-reply-test-agent", name: "Agent", status: "working" } },
      ptyBuffers: { "dex-reply-test-agent": before },
      sendInput: () => true,
      threadLog: [],
    });
    useBoard.getState().threadSend(`@Terminal 1 ${sent}`);
    useBoard.setState({ ptyBuffers: { "dex-reply-test-agent": new TextEncoder().encode(`$ ${answer}\n$ `) } });
    await vi.advanceTimersByTimeAsync(2_000);
    const message = useBoard.getState().threadLog.map((line) => line.text).join("\n");
    expect(message).toContain(answer);
    expect(message).not.toContain("no reply was captured");
  });

  it("marks long Dex previews as partial and points to the terminal", async () => {
    vi.useFakeTimers();
    const before = new TextEncoder().encode("$ ");
    useBoard.setState({
      connected: true,
      activeBoard: "main",
      agents: { "dex-reply-test-agent": { id: "dex-reply-test-agent", name: "Agent", status: "working" } },
      ptyBuffers: { "dex-reply-test-agent": before },
      sendInput: () => true,
      threadLog: [],
    });
    useBoard.getState().threadSend("@Terminal 1 inspect");
    const lines = Array.from({ length: 5 }, (_, i) => `result line ${i + 1}`).join("\n");
    useBoard.setState({ ptyBuffers: { "dex-reply-test-agent": new TextEncoder().encode(`$ ${lines}\n$ `) } });
    await vi.advanceTimersByTimeAsync(2_000);
    const message = useBoard.getState().threadLog.map((line) => line.text).join("\n");
    expect(message).toContain("reply clipped; open terminal for full output");
  });

  it("keeps monitoring instead of treating an approval prompt as a completed reply", async () => {
    vi.useFakeTimers();
    const before = new TextEncoder().encode("$ ");
    useBoard.setState({
      connected: true,
      activeBoard: "main",
      agents: { "dex-reply-test-agent": { id: "dex-reply-test-agent", name: "Agent", status: "working" } },
      ptyBuffers: { "dex-reply-test-agent": before },
      sendInput: () => true,
      threadLog: [],
    });
    useBoard.getState().threadSend("@Terminal 1 run the requested command");
    const prompt = "Do you want to proceed? (y/n)";
    useBoard.setState({
      agents: { "dex-reply-test-agent": { id: "dex-reply-test-agent", name: "Agent", status: "waiting" } },
      ptyBuffers: { "dex-reply-test-agent": new TextEncoder().encode(`$ ${prompt}\n`) },
    });

    await vi.advanceTimersByTimeAsync(5_000);

    const message = useBoard.getState().threadLog.map((line) => line.text).join("\n");
    expect(message).toContain("still monitoring; latest output (partial): Do you want to proceed? (y/n)");
    expect(message).not.toContain("no reply was captured");
  });

  it("offers a one-worker retry hint only for a rejected parallel worker", () => {
    expect(parallelRetryHint({
      from: "dex-orchestrator",
      name: "Worker 1",
      purpose: "parallel",
      retryCommand: "parallel 1 codex review release plan",
      expiresAt: Date.now() + 1_000,
    })).toBe(" Retry only this worker with: parallel 1 codex review release plan");
    expect(parallelRetryHint(undefined)).toBe("");
    expect(parallelRetryHint({
      from: "dex",
      name: "Handoff",
      purpose: "handoff",
      retryCommand: "parallel 1 codex wrong-context",
      expiresAt: Date.now() + 1_000,
    })).toBe("");
  });
});
