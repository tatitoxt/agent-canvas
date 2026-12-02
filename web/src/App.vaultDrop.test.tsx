import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { useBoard } from "./store/board";

const initial = useBoard.getInitialState();
const origin = { vaultDir: "/vault-a", canvasId: "canvas-a", activeBoard: "main" };
const body = "imported ideas";
const position = { x: 42, y: 53 };
const write = vi.fn<typeof initial.vaultWrite>();
const pin = vi.fn(initial.mdNodeAdd);
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let finishRead: () => void;

beforeEach(async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  write.mockReset().mockResolvedValue(true);
  pin.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("FileReader", class {
    result = body;
    onload?: () => void;
    readAsText() { finishRead = () => this.onload?.(); }
  });
  useBoard.setState({
    ...origin,
    connect: vi.fn(),
    vaultEntries: [],
    vaultWrite: write,
    mdNodeAdd: pin,
  });
  await act(async () => root.render(<App />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useBoard.setState(initial, true);
  localStorage.clear();
  vi.unstubAllGlobals();
});

function drop() {
  const event = new MouseEvent("drop", { clientX: position.x, clientY: position.y, bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { files: [new File([body], "Ideas.md", { type: "text/markdown" })] } });
  act(() => host.querySelector(".react-flow")!.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(true);
}

it("does not write when the Vault changes while the dropped file is being read", async () => {
  drop();
  act(() => useBoard.setState({ vaultDir: "/vault-b" }));
  expect(useBoard.getState().vaultDir).toBe("/vault-b");
  await act(async () => finishRead());
  expect(write).not.toHaveBeenCalled();
  expect(pin).not.toHaveBeenCalled();
  expect(useBoard.getState().notice).toContain("Drop stopped");
});

it.each([
  ["vault", { vaultDir: "/vault-b" }],
  ["canvas", { canvasId: "canvas-b" }],
  ["board", { activeBoard: "qa" }],
] as const)("does not pin after the %s changes while the write is pending", async (_context, next) => {
  let confirm!: (ok: boolean) => void;
  write.mockImplementationOnce(() => new Promise((resolve) => { confirm = resolve; }));
  drop();
  await act(async () => finishRead());
  expect(pin).not.toHaveBeenCalled();
  act(() => useBoard.setState(next));
  await act(async () => confirm(true));
  expect(pin).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledExactlyOnceWith("Ideas.md", body, undefined, true, "/vault-a");
  expect(useBoard.getState().notice).toContain("Drop stopped");
});

it("does not overwrite a note omitted from a stale listing", async () => {
  let disk = "existing ideas";
  write.mockImplementationOnce(async (_path, text, _base, createOnly) => {
    if (createOnly) {
      useBoard.getState().notify("Vault save failed: file already exists; reload before creating");
      return false;
    }
    disk = text;
    return true;
  });
  drop();
  await act(async () => finishRead());
  expect(disk).toBe("existing ideas");
  expect(write).toHaveBeenCalledExactlyOnceWith("Ideas.md", body, undefined, true, "/vault-a");
  expect(pin).not.toHaveBeenCalled();
  expect(useBoard.getState().notice).toContain("already exists");
});

it("creates and pins a dropped note when the destination has not changed", async () => {
  drop();
  await act(async () => finishRead());
  expect(write).toHaveBeenCalledExactlyOnceWith("Ideas.md", body, undefined, true, "/vault-a");
  expect(pin).toHaveBeenCalledExactlyOnceWith("Ideas.md", undefined, position);
  const state = useBoard.getState();
  const [id] = Object.keys(state.mdNodes.main);
  expect(state.mdNodes.main[id]).toBe("Ideas.md");
  expect(state.mdNodeVaults.main[id]).toBe("/vault-a");
});
