import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { CanvasClient } from "./daemon/client";
import { useBoard } from "./store/board";

const initial = useBoard.getInitialState();
const write = vi.fn<typeof initial.vaultWrite>();
const draft = "unsaved ideas";
const base = "ideas base";
const dir = "/vault-a";
const pin = "Ideas.md";
let files: Map<string, string>;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let socket: TestSocket;

class TestSocket {
  static CLOSED = 3;
  readyState = 0;
  constructor() { socket = this; }
  addEventListener() {}
}

beforeEach(async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  files = new Map([[pin, base]]);
  write.mockReset().mockImplementation(async (path, text, expected, _createOnly, root) => {
    if (root !== dir || files.get(path) !== expected) return false;
    files.set(path, text);
    return true;
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("WebSocket", TestSocket);
  initial.connect("test-token");
  useBoard.setState({
    connect: vi.fn(),
    canvasId: "canvas-a",
    vaultDir: dir,
    vaultEntries: [pin, "Other.md"],
    vaultFile: { path: "Other.md", text: "other base" },
    vaultWrite: write,
    mdContents: { [pin]: base },
    mdNodes: { main: { ideas: pin } },
    mdNodeVaults: { main: { ideas: dir } },
    panelNodes: { main: { "panel-vault": { panel: "vault", x: 0, y: 0, w: 440, h: 420 } } },
  });
  await act(async () => root.render(<App />));
  await act(async () => { await vi.dynamicImportSettled(); });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  socket.readyState = TestSocket.CLOSED;
  useBoard.setState(initial, true);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const click = async (button: HTMLElement) => { await act(async () => button.click()); };
const button = (label: string) => [...document.body.querySelectorAll("button")].find((el) => el.textContent === label)!;

function change(input: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function editPin() {
  await click(host.querySelector<HTMLButtonElement>('[aria-label="Edit Ideas.md"]')!);
  const editor = host.querySelector<HTMLTextAreaElement>('.react-flow__node[data-id="ideas"] textarea')!;
  act(() => change(editor, draft));
  return editor;
}

async function trash() {
  const row = [...host.querySelectorAll(".vault-file")].find((el) => el.querySelector(".vault-file-open")?.textContent?.includes("Ideas"))!;
  act(() => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  await click(button("Move to .trash"));
  await click(button("Confirm delete → .trash"));
}

async function rename() {
  const title = host.querySelector<HTMLElement>('[title="click to rename / move (use folder/name)"]');
  if (title) await click(title);
  const input = host.querySelector<HTMLInputElement>("[data-vault-rename-input]")!;
  await act(async () => {
    change(input, "Renamed");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

it("keeps the original file and dirty pin intact until the user saves and retries Trash", async () => {
  const remove = vi.spyOn(CanvasClient.prototype, "vaultDelete").mockImplementation(async (_dir, path) => {
    files.set(`.trash/${path}`, files.get(path)!);
    files.delete(path);
  });
  const editor = await editPin();
  await trash();
  expect(remove).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(files.get(pin)).toBe(base);
  expect(files.has(`.trash/${pin}`)).toBe(false);
  expect(useBoard.getState().mdNodes.main.ideas).toBe(pin);
  expect(useBoard.getState().notice).toContain("Save or cancel");
  expect(host.contains(editor)).toBe(true);
  expect(editor.value).toBe(draft);
  expect(editor.readOnly).toBe(false);

  write.mockResolvedValueOnce(false);
  await click(button("Save"));
  await trash();
  expect(remove).not.toHaveBeenCalled();
  expect(files.get(pin)).toBe(base);
  expect(editor.value).toBe(draft);
  expect(write).toHaveBeenCalledExactlyOnceWith(pin, draft, base, false, dir);

  await click(button("Save"));
  expect(files.get(pin)).toBe(draft);
  await trash();
  expect(remove).toHaveBeenCalledExactlyOnceWith(dir, pin);
  expect(files.has(pin)).toBe(false);
  expect(files.get(`.trash/${pin}`)).toBe(draft);
  expect(useBoard.getState().mdNodes.main.ideas).toBeUndefined();
  expect(host.querySelector('.react-flow__node[data-id="ideas"]')).toBeNull();
});

it("saves to the original root before renaming and retargets the pin after confirmation", async () => {
  const target = "Renamed.md";
  let confirmRename!: () => void;
  const move = vi.spyOn(CanvasClient.prototype, "vaultRename").mockImplementation(async (_dir, path, newPath) => {
    await new Promise<void>((resolve) => { confirmRename = resolve; });
    const text = files.get(path)!;
    files.set(newPath, text);
    files.delete(path);
    useBoard.setState((state) => ({ mdContents: { ...state.mdContents, [newPath]: text } }));
  });
  act(() => useBoard.setState({ vaultFile: { path: pin, text: base }, vaultRead: vi.fn(async () => true) }));
  const editor = await editPin();
  write.mockResolvedValueOnce(false);
  await rename();
  expect(move).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledExactlyOnceWith(pin, draft, base, false, dir);
  expect(files.get(pin)).toBe(base);
  expect(host.contains(editor)).toBe(true);
  expect(editor.value).toBe(draft);
  expect(editor.readOnly).toBe(false);

  await rename();
  expect(write).toHaveBeenCalledTimes(2);
  expect(move).toHaveBeenCalledExactlyOnceWith(dir, pin, target);
  expect(files.get(pin)).toBe(draft);
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Edit Ideas.md"]')?.disabled).toBe(true);
  await act(async () => confirmRename());
  expect(files.has(pin)).toBe(false);
  expect(files.get(target)).toBe(draft);
  expect(useBoard.getState().mdNodes.main.ideas).toBe(target);
  await click(host.querySelector<HTMLButtonElement>('button[aria-label="Edit Renamed.md"]')!);
  expect(host.querySelector<HTMLTextAreaElement>('.react-flow__node[data-id="ideas"] textarea')?.value).toBe(draft);
});

it("keeps a clean pin if Trash is rejected and permits a confirmed retry", async () => {
  const remove = vi.spyOn(CanvasClient.prototype, "vaultDelete")
    .mockRejectedValueOnce(new Error("could not move the file"))
    .mockImplementation(async (_dir, path) => {
      files.set(`.trash/${path}`, files.get(path)!);
      files.delete(path);
    });
  await trash();
  expect(write).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledExactlyOnceWith(dir, pin);
  expect(files.get(pin)).toBe(base);
  expect(useBoard.getState().mdNodes.main.ideas).toBe(pin);
  expect(useBoard.getState().notice).toContain("Vault delete failed");

  await trash();
  expect(write).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledTimes(2);
  expect(files.has(pin)).toBe(false);
  expect(files.get(`.trash/${pin}`)).toBe(base);
  expect(useBoard.getState().mdNodes.main.ideas).toBeUndefined();
});

it("does not send a pending rename after the vault changes", async () => {
  const move = vi.spyOn(CanvasClient.prototype, "vaultRename").mockResolvedValue();
  act(() => useBoard.setState({ vaultFile: { path: pin, text: base } }));
  const editor = await editPin();
  let confirmSave!: (saved: boolean) => void;
  write.mockReturnValueOnce(new Promise((resolve) => { confirmSave = resolve; }));
  await rename();
  expect(write).toHaveBeenCalledExactlyOnceWith(pin, draft, base, false, dir);
  expect(move).not.toHaveBeenCalled();

  await act(async () => {
    useBoard.setState({ vaultDir: "/vault-b" });
    confirmSave(true);
  });
  expect(move).not.toHaveBeenCalled();
  act(() => useBoard.setState({ vaultDir: dir }));
  const restored = host.querySelector<HTMLTextAreaElement>('.react-flow__node[data-id="ideas"] textarea')!;
  expect(restored).not.toBeNull();
  expect(restored.value).toBe(editor.value);
  expect(restored.readOnly).toBe(false);
});
