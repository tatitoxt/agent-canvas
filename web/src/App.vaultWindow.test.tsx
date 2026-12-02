import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { useBoard } from "./store/board";

const native = vi.hoisted(() => ({
  enabled: false,
  onCloseRequested: vi.fn<(handler: (event: { preventDefault(): void }) => Promise<void>) => Promise<() => void>>(),
  close: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => native }));
vi.mock("./daemon/tauriClient", async (importOriginal) => ({
  ...await importOriginal<typeof import("./daemon/tauriClient")>(),
  isTauri: () => native.enabled,
}));

describe("window transitions with Vault drafts", () => {
  const initial = useBoard.getInitialState();
  const write = vi.fn<typeof initial.vaultWrite>();
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    native.enabled = false;
    native.onCloseRequested.mockReset().mockResolvedValue(vi.fn());
    native.close.mockClear();
    write.mockReset().mockResolvedValue(true);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    useBoard.setState({
      connect: vi.fn(), vaultWrite: write, canvasId: "canvas", vaultDir: "/vault",
      vaultFile: { path: "Ideas.md", text: "base" }, mdContents: { "Pin.md": "pinned base" },
      panelNodes: { main: { "panel-vault": { panel: "vault", x: 0, y: 0, w: 440, h: 420 } } },
      mdNodes: { main: { "md-pin": "Pin.md" } }, mdNodeVaults: { main: { "md-pin": "/vault" } },
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useBoard.setState(initial, true);
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  async function mount(tauri = false) {
    native.enabled = tauri;
    await act(async () => root.render(<App />));
    await act(async () => { await vi.dynamicImportSettled(); });
  }

  function edit(mode: "Source" | "Split" | "Edit", draft: string) {
    const id = mode === "Edit" ? "md-pin" : "panel-vault";
    const card = host.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
    act(() => [...card.querySelectorAll("button")].find((button) => button.textContent === mode)!.click());
    const editor = card.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return editor;
  }

  function unload() {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  }

  it.each(["Source", "Split", "Edit"] as const)("prompts on browser unload only with a dirty %s draft", async (mode) => {
    await mount();
    expect(unload()).toBe(false);
    edit(mode, "unsaved draft");
    expect(unload()).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([true, false])("waits for both Source and pin saves before allowing native close without agents (pin confirmed: %s)", async (confirmed) => {
    await mount(true);
    edit("Source", "source draft");
    const pinEditor = edit("Edit", "pin draft");
    let confirmPin!: (saved: boolean) => void;
    write.mockResolvedValueOnce(true).mockImplementationOnce(() => new Promise((resolve) => { confirmPin = resolve; }));
    const onClose = native.onCloseRequested.mock.calls[0][0];
    const preventDefault = vi.fn();
    let closing!: Promise<void>;
    await act(async () => { closing = onClose({ preventDefault }); });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(native.close).not.toHaveBeenCalled();
    expect(write.mock.calls).toEqual([
      ["Ideas.md", "source draft", "base", false, "/vault"],
      ["Pin.md", "pin draft", "pinned base", false, "/vault"],
    ]);
    const preventRepeatedClose = vi.fn();
    await act(async () => { await onClose({ preventDefault: preventRepeatedClose }); });
    expect(preventRepeatedClose).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledTimes(2);
    expect(native.close).not.toHaveBeenCalled();
    await act(async () => { confirmPin(confirmed); await closing; });
    if (confirmed) {
      expect(native.close).toHaveBeenCalledOnce();
    } else {
      expect(native.close).not.toHaveBeenCalled();
      expect(host.contains(pinEditor)).toBe(true);
      expect(pinEditor.value).toBe("pin draft");
      expect(useBoard.getState().notice).toContain("Window left open");
      await act(async () => { await onClose({ preventDefault: vi.fn() }); });
      expect(write.mock.calls.slice(2)).toEqual([["Pin.md", "pin draft", "pinned base", false, "/vault"]]);
      expect(native.close).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ["Split", "Ideas.md", "base"],
    ["Edit", "Pin.md", "pinned base"],
  ] as const)("keeps a rejected %s draft visible and vetoes native close", async (mode, path, base) => {
    await mount(true);
    const editor = edit(mode, "unsaved draft");
    if (mode === "Edit") write.mockRejectedValueOnce(new Error("write could not be confirmed"));
    else write.mockResolvedValueOnce(false);
    const preventDefault = vi.fn();
    await act(async () => { await native.onCloseRequested.mock.calls[0][0]({ preventDefault }); });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(native.close).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledExactlyOnceWith(path, "unsaved draft", base, false, "/vault");
    expect(editor.value).toBe("unsaved draft");
    expect(useBoard.getState().notice).toContain("draft");
  });
});
