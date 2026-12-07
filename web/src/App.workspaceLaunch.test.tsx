import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "./App";
import { useBoard } from "./store/board";

const desktop = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: desktop.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: desktop.listen }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }),
}));

it("acknowledges the first native snapshot once the board is rendered", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const initial = useBoard.getInitialState();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const snapshot = { type: "snapshot", canvas_id: "restored-board", agents: [], layout: {} };
  let deliverSnapshot!: (message: typeof snapshot) => void;
  const pendingSnapshot = new Promise<typeof snapshot>((resolve) => { deliverSnapshot = resolve; });
  const acknowledgements: Array<{ canvasId: string; rendered: boolean }> = [];
  desktop.listen.mockResolvedValue(() => {});
  desktop.invoke.mockImplementation(async (command: string, args: { canvasId: string }) => {
    if (command === "snapshot") return pendingSnapshot;
    if (command === "workspace_view_ready") {
      acknowledgements.push({
        canvasId: args.canvasId,
        rendered: host.querySelector('[data-testid="canvas-empty-state"]')?.isConnected === true,
      });
    }
  });

  try {
    // This workspace-launch test uses the empty canvas as its render probe;
    // first-run onboarding intentionally covers that state on a fresh client.
    act(() => useBoard.setState({ onboardingWelcomeDismissed: true }));
    await act(async () => root.render(<StrictMode><App /></StrictMode>));
    expect(desktop.invoke).toHaveBeenCalledWith("snapshot");
    expect(acknowledgements).toEqual([]);
    await act(async () => deliverSnapshot(snapshot));
    expect(acknowledgements).toEqual([{ canvasId: "restored-board", rendered: true }]);

    act(() => useBoard.setState({ connected: false }));
    act(() => useBoard.setState({ connected: true }));
    expect(acknowledgements).toHaveLength(1);
  } finally {
    act(() => root.unmount());
    host.remove();
    useBoard.setState(initial, true);
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
