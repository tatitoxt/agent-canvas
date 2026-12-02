import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "./App";
import { useBoard } from "./store/board";

it.each([
  ["Delete", "Source"],
  ["Backspace", "Split"],
])("keeps the last dirty Vault view open when %s cannot save %s", async (key, mode) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const initial = useBoard.getInitialState();
  const write = vi.fn<typeof initial.vaultWrite>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const draft = "unsaved note";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  useBoard.setState({
    connect: vi.fn(),
    vaultDir: "/vault",
    vaultFile: { path: "Ideas.md", text: "base" },
    vaultWrite: write,
    panelNodes: { main: { "panel-vault": { panel: "vault", x: 0, y: 0, w: 440, h: 420 } } },
  });
  try {
    await act(async () => root.render(<App />));
    await act(async () => { await vi.dynamicImportSettled(); });
    const card = host.querySelector<HTMLElement>('.react-flow__node[data-id="panel-vault"]')!;
    act(() => [...card.querySelectorAll("button")].find((button) => button.textContent === mode)!.click());
    const editor = card.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => card.click());
    expect(card.classList.contains("selected")).toBe(true);
    const pressDelete = async () => {
      await act(async () => card.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true })));
      await act(async () => document.dispatchEvent(new KeyboardEvent("keyup", { key, code: key, bubbles: true })));
    };
    await pressDelete();
    expect(useBoard.getState().panelNodes.main["panel-vault"]).toBeDefined();
    expect(host.contains(editor)).toBe(true);
    expect(editor.value).toBe(draft);
    expect(editor.readOnly).toBe(false);
    expect(write).toHaveBeenCalledExactlyOnceWith("Ideas.md", draft, "base", false, "/vault");

    await pressDelete();
    expect(write).toHaveBeenCalledTimes(2);
    expect(useBoard.getState().panelNodes.main["panel-vault"]).toBeUndefined();
    expect(host.contains(editor)).toBe(false);
  } finally {
    act(() => root.unmount());
    host.remove();
    useBoard.setState(initial, true);
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
