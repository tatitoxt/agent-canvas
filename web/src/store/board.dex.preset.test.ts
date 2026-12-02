import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBoard } from "./board";

describe("Dex preset spawn reporting", () => {
  beforeEach(() => {
    localStorage.clear();
    useBoard.setState({
      activeBoard: "main",
      agents: {},
      canvasId: "test-canvas",
      presets: {
        main: {
          "Support crew": {
            agents: [{ name: "Support", command: "codex", x: 100, y: 120 }],
          },
        },
      },
      spawn: vi.fn(() => false),
    } as never);
  });

  it("reports zero accepted spawn requests when spawning fails", () => {
    const result = useBoard.getState().applyPreset("Support crew");

    expect(useBoard.getState().spawn).toHaveBeenCalledWith("Support", "codex");
    expect(result).toEqual({ found: true, requested: 1, sent: 0 });
  });
});
