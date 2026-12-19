import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useBoard } from "../store/board";
import { MemoryPanel } from "./MemoryPanel";

let host: HTMLDivElement;
let root: Root;

const originalActions = {
  memoryRead: useBoard.getState().memoryRead,
  memoryWrite: useBoard.getState().memoryWrite,
  memoryCardsRead: useBoard.getState().memoryCardsRead,
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  useBoard.setState({
    workspaces: {},
    memories: {},
    memoryCards: {},
    memoryRead: vi.fn(),
    memoryWrite: vi.fn(async () => true),
    memoryCardsRead: vi.fn(),
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useBoard.setState({ workspaces: {}, memories: {}, memoryCards: {}, ...originalActions });
  vi.unstubAllGlobals();
});

async function renderFileTab() {
  await act(async () => root.render(<MemoryPanel />));
  const tab = [...host.querySelectorAll("button")].find((button) => button.textContent === "memory.md") as HTMLButtonElement;
  await act(async () => tab.click());
  return host.querySelector("textarea") as HTMLTextAreaElement;
}

function type(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

it("waits for the initial memory read and protects an edited draft from late echoes", async () => {
  const textarea = await renderFileTab();
  expect(textarea.disabled).toBe(true);

  await act(async () => {
    useBoard.setState((state) => ({ memories: { ...state.memories, main: "server memory" } }));
  });
  expect(textarea.disabled).toBe(false);
  expect(textarea.value).toBe("server memory");

  await act(async () => type(textarea, "local draft"));
  expect(textarea.value).toBe("local draft");

  await act(async () => {
    useBoard.setState((state) => ({ memories: { ...state.memories, main: "server memory changed elsewhere" } }));
  });
  expect(textarea.value).toBe("local draft");
});
