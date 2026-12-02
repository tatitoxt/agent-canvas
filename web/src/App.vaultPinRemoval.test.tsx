import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { useBoard } from "./store/board";

const initial = useBoard.getInitialState();
const write = vi.fn<typeof initial.vaultWrite>();
const draft = "unsaved ideas";
const notes = { "Ideas.md": "ideas base", "Other.md": "other base" };
const bindings = { ideas: "/vault-a", other: "/vault-a" };
const methods = ["Remove", "Delete", "Backspace"] as const;
type Method = typeof methods[number];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  write.mockReset().mockResolvedValue(true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  useBoard.setState({
    canvasId: "canvas-a", activeBoard: "main", vaultDir: "/vault-a", connect: vi.fn(),
    vaultWrite: write, mdContents: notes,
    mdNodes: { main: { ideas: "Ideas.md", other: "Other.md" } },
    mdNodeVaults: { main: bindings },
  });
  await act(async () => root.render(<App />));
  await act(async () => { await vi.dynamicImportSettled(); });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useBoard.setState(initial, true);
  localStorage.clear();
  vi.unstubAllGlobals();
});

const card = (id: string) => host.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
const editor = () => card("ideas").querySelector<HTMLTextAreaElement>("textarea")!;

function edit() {
  act(() => card("ideas").querySelector<HTMLButtonElement>('[aria-label="Edit Ideas.md"]')!.click());
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), draft);
    editor().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function select(id: string) {
  act(() => card(id).click());
  expect(card(id).classList.contains("selected")).toBe(true);
}

async function remove(method: Method, id = "ideas") {
  select(id);
  if (method === "Remove") {
    await act(async () => card(id).querySelector<HTMLButtonElement>('[title="Remove from board"]')!.click());
  } else {
    expect(document.activeElement).not.toBe(card(id).querySelector("textarea"));
    await act(async () => card(id).dispatchEvent(new KeyboardEvent("keydown", { key: method, code: method, bubbles: true, cancelable: true })));
    await act(async () => document.dispatchEvent(new KeyboardEvent("keyup", { key: method, code: method, bubbles: true })));
  }
}

it.each(methods)("%s keeps a dirty pin after a rejected save or vault change and removes it only after a confirmed origin save", async (method) => {
  edit();
  write.mockResolvedValueOnce(false);
  await remove(method);
  expect(useBoard.getState().mdNodes.main.ideas).toBe("Ideas.md");
  expect(editor().value).toBe(draft);
  expect(useBoard.getState().notice).toContain("Pin left on the board");
  expect(write).toHaveBeenCalledExactlyOnceWith("Ideas.md", draft, notes["Ideas.md"], false, "/vault-a");

  let confirm!: (ok: boolean) => void;
  write.mockImplementationOnce(() => new Promise((resolve) => { confirm = resolve; }));
  await remove(method);
  expect(editor().value).toBe(draft);
  act(() => useBoard.setState({ vaultDir: "/vault-b" }));
  await act(async () => confirm(true));
  await remove(method);
  expect(useBoard.getState().mdNodes.main.ideas).toBe("Ideas.md");
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls.every((call) => call[4] === "/vault-a")).toBe(true);

  act(() => useBoard.setState({ vaultDir: "/vault-a" }));
  expect(editor().value).toBe(draft);
  await remove(method);
  expect(useBoard.getState().mdNodes.main.ideas).toBeUndefined();
  expect(card("ideas")).toBeNull();
  expect(write).toHaveBeenCalledTimes(3);
  expect(write).toHaveBeenLastCalledWith("Ideas.md", draft, notes["Ideas.md"], false, "/vault-a");
});

it.each(methods)("%s removes a clean pin without saving or being blocked by another dirty pin", async (method) => {
  edit();
  await remove(method, "other");
  expect(useBoard.getState().mdNodes.main.other).toBeUndefined();
  expect(card("other")).toBeNull();
  expect(editor().value).toBe(draft);
  expect(write).not.toHaveBeenCalled();
});
