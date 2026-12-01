import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBoard } from "./board";

describe("Dex handoff failure feedback", () => {
  beforeEach(() => {
    localStorage.clear();
    useBoard.setState({
      activeBoard: "main",
      agents: {
        worker: {
          id: "worker",
          name: "Worker",
          command: "codex",
          status: "exited",
          board_id: "main",
        },
      },
      connected: true,
      canvasId: "test-canvas",
      handoff: vi.fn(() => false),
      threadLog: [],
    } as never);
  });

  it("does not confirm a handoff when its dispatch fails", () => {
    useBoard.getState().threadSend("handoff Worker");

    expect(useBoard.getState().handoff).toHaveBeenCalledWith("worker", undefined);
    const response = useBoard.getState().threadLog.at(-1)?.text ?? "";
    expect(response).toMatch(/handoff request was not sent/i);
    expect(response).not.toMatch(/handoff request sent/i);
  });
});
