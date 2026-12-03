import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBoard } from "./board";

const runHandoff = useBoard.getState().handoff;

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

  it("routes handoff through correlated delegation and retains the workspace", () => {
    const delegate = vi.fn(() => true);
    useBoard.setState({
      agents: {
        worker: {
          id: "worker",
          name: "Worker",
          command: "codex --yolo",
          status: "exited",
          workspace_id: "workspace-a",
          board_id: "board-a",
        },
      },
      delegate,
      notice: null,
      notices: [],
    } as never);

    expect(runHandoff("worker")).toBe(true);
    expect(delegate).toHaveBeenCalledWith(
      "worker",
      "Worker-next",
      "codex --yolo",
      "handoff from Worker",
      undefined,
      undefined,
      undefined,
      undefined,
      expect.stringContaining("HANDOFF — you are continuing the work of Worker"),
      "handoff",
      "workspace-a",
    );
    expect(useBoard.getState().notice ?? "").not.toMatch(/handoff:/i);
  });

  it("reserves unique successor names and resolves a handoff to the named successor", () => {
    const delegate = vi.fn(() => true);
    useBoard.setState({
      agents: {
        codex: {
          id: "codex",
          name: "codex",
          command: "codex",
          status: "exited",
          board_id: "main",
        },
      },
      delegate,
      handoff: runHandoff,
    } as never);

    useBoard.getState().threadSend("handoff codex");
    expect(delegate).toHaveBeenNthCalledWith(
      1,
      "codex",
      "codex-next",
      "codex",
      "handoff from codex",
      undefined,
      undefined,
      undefined,
      undefined,
      expect.stringContaining("HANDOFF — you are continuing the work of codex"),
      "handoff",
      undefined,
    );

    useBoard.setState((state) => ({
      agents: {
        ...state.agents,
        successor: {
          id: "successor",
          name: "codex-next",
          command: "codex",
          status: "exited",
          board_id: "main",
        },
      },
    }));
    useBoard.getState().threadSend("handoff codex-next");

    expect(delegate).toHaveBeenNthCalledWith(
      2,
      "successor",
      "codex-next-2",
      "codex",
      "handoff from codex-next",
      undefined,
      undefined,
      undefined,
      undefined,
      expect.stringContaining("HANDOFF — you are continuing the work of codex-next"),
      "handoff",
      undefined,
    );
    expect(useBoard.getState().threadLog.at(-1)?.text).toMatch(/handoff request sent for codex-next/i);
  });
});
