import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBoard } from "../store/board";
import { MdNode } from "./MdNode";
import { BoardTabs } from "./BoardTabs";
import { VaultPanel } from "./VaultPanel";

vi.mock("@xyflow/react", () => ({ NodeResizer: () => null }));
vi.mock("./noteView", () => ({ ReadingView: () => null }));

const pin = "md-pin";
const path = "Ideas.md";
const a = "/vault-a";
const b = "/vault-b";
const base = "# Shared base";
const draft = "# Draft from vault A";
const original = useBoard.getInitialState();

function PinnedNote() {
  const vaultDir = useBoard((state) => state.mdNodeVaults.main?.[pin]);
  return <MdNode id={pin} data={{ kind: "md", id: pin, path, vaultDir }} type="md" selected={false}
    dragging={false} draggable={true} selectable={true} deletable={true} isConnectable={false}
    positionAbsoluteX={0} positionAbsoluteY={0} zIndex={0} />;
}

function BoardWithPin() {
  const activeBoard = useBoard((state) => state.activeBoard);
  return <><BoardTabs />{activeBoard === "main" && <PinnedNote />}</>;
}

describe("pinned Vault drafts", () => {
  let root: Root;
  let host: HTMLDivElement;
  const write = vi.fn<typeof original.vaultWrite>();
  const bind = vi.fn<typeof original.mdNodeBindVault>();

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();
    write.mockReset().mockResolvedValue(true);
    bind.mockReset().mockImplementation(async () => {
      const vaultDir = useBoard.getState().vaultDir;
      useBoard.setState({ mdNodeVaults: { main: { [pin]: vaultDir } }, mdContents: { [path]: base } });
      return true;
    });
    useBoard.setState({
      activeBoard: "main", canvasId: "canvas", vaultDir: a, mdNodes: { main: { [pin]: path } },
      mdNodeVaults: { main: { [pin]: a } }, mdContents: { [path]: base }, vaultWrite: write, mdNodeBindVault: bind,
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(<PinnedNote />));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useBoard.setState(original, true);
    vi.unstubAllGlobals();
  });

  const button = (label: string) => [...host.querySelectorAll("button")].find((el) => el.textContent === label)!;
  const editor = () => host.querySelector("textarea")!;
  const click = (label: string) => act(() => button(label).click());
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), text);
    editor().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const replaceVaultState = (dir: string, text = base) => act(() => {
    useBoard.setState({ vaultDir: dir, mdContents: { [path]: text } });
  });

  it.each(["board tab", "Dex", "move card"])("keeps an unsaved pinned draft mounted when switching boards via %s", async (via) => {
    const url = location.href;
    act(() => {
      useBoard.setState({ boards: { main: "Main", qa: "QA" } });
      root.render(<BoardWithPin />);
    });
    const switchBoard = () => act(() => {
      if (via === "Dex") useBoard.getState().threadSend("switch to QA");
      else if (via === "move card") useBoard.getState().moveCardToBoard(pin, "qa");
      else host.querySelector<HTMLButtonElement>('[data-board-tab="qa"]')!.click();
    });
    try {
      click("Edit");
      type(draft);
      switchBoard();
      expect(useBoard.getState().activeBoard).toBe("main");
      expect(editor().value).toBe(draft);
      expect(useBoard.getState().mdNodes.main[pin]).toBe(path);
      expect(useBoard.getState().notice).toContain("Save or cancel");
      if (via === "Dex") expect(JSON.stringify(useBoard.getState().threadLog)).toContain("switch canceled; board was left open");
      expect(write).not.toHaveBeenCalled();

      write.mockResolvedValueOnce(false);
      await act(async () => button("Save").click());
      switchBoard();
      expect(useBoard.getState().activeBoard).toBe("main");
      expect(editor().value).toBe(draft);

      await act(async () => button("Save").click());
      switchBoard();
      expect(useBoard.getState().activeBoard).toBe("qa");
      expect(editor()).toBeNull();
      if (via === "Dex") expect(JSON.stringify(useBoard.getState().threadLog)).toContain("switched to QA");
    } finally {
      history.replaceState(null, "", url);
    }
  });

  it.each(["before Edit", "while editing a clean draft"])("saves against a revision received %s", async (timing) => {
    const external = "# Updated in Obsidian";
    const updatedDraft = `${external}\nCanvas addition`;
    write.mockImplementationOnce(async (_path, _text, saveBase) => saveBase === external);

    if (timing === "while editing a clean draft") click("Edit");
    act(() => useBoard.setState({ mdContents: { [path]: external } }));
    if (timing === "before Edit") click("Edit");

    expect(editor().value).toBe(external);
    type(updatedDraft);
    await act(async () => button("Save").click());
    expect(write).toHaveBeenCalledWith(path, updatedDraft, external, false, a);
    expect(editor()).toBeNull();
  });

  it("preserves a dirty draft and blocks saving when a different revision arrives", async () => {
    const external = "# Updated in Obsidian";
    click("Edit");
    type(draft);
    act(() => useBoard.setState({ mdContents: { [path]: external } }));

    expect(editor().value).toBe(draft);
    expect(host.querySelector("[role=status]")?.textContent).toBe("CHANGED IN OBSIDIAN");
    expect(button("Save").disabled).toBe(true);
    await act(async () => editor().dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true })));
    expect(write).not.toHaveBeenCalled();
  });

  it("lets the guarded save confirm a disk revision matching the dirty draft", async () => {
    click("Edit");
    type(draft);
    act(() => useBoard.setState({ mdContents: { [path]: draft } }));
    expect(editor().value).toBe(draft);
    expect(button("Save").disabled).toBe(false);
    write.mockResolvedValueOnce(false);
    await act(async () => button("Save").click());
    expect(editor().value).toBe(draft);
    expect(host.querySelector("[role=alert]")?.textContent).toContain("retry Save");
    await act(async () => button("Save").click());
    expect(write.mock.calls).toEqual([[path, draft, base, false, a], [path, draft, base, false, a]]);
    expect(editor()).toBeNull();
  });

  it("does not carry a dirty draft into another vault when rebinding a same-path pin", async () => {
    click("Edit");
    type(draft);
    expect(editor().value).toBe(draft);
    replaceVaultState(b);
    click("Rebind to current vault");
    await act(async () => useBoard.setState({ mdContents: { [path]: base } }));
    expect(bind).not.toHaveBeenCalled();
    if (button("Save")) await act(async () => button("Save").click());
    expect(write).not.toHaveBeenCalled();
    expect(useBoard.getState().mdNodeVaults.main[pin]).toBe(a);
    replaceVaultState(a);
    expect(editor().value).toBe(draft);
  });

  it("keeps unbound legacy pins read-only until explicitly bound", async () => {
    await act(async () => useBoard.setState({ mdNodeVaults: {} }));
    expect(host.textContent).toContain("VAULT UNRESOLVED");
    expect(button("Edit")).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    await act(async () => button("Bind to current vault").click());
    expect(bind).toHaveBeenCalledWith(pin);
    expect(useBoard.getState().mdNodeVaults.main[pin]).toBe(a);
    expect(button("Edit").disabled).toBe(false);
  });

  it("allows a clean pin to rebind without carrying its edit session", async () => {
    click("Edit");
    replaceVaultState(b);
    expect(button("Rebind to current vault").disabled).toBe(false);
    await act(async () => button("Rebind to current vault").click());
    expect(useBoard.getState().mdNodeVaults.main[pin]).toBe(b);
    expect(editor()).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it("allows retrying a failed validation without losing the original binding", async () => {
    let finish!: (valid: boolean) => void;
    bind.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    replaceVaultState(b);
    click("Rebind to current vault");
    expect(button("Checking note…").disabled).toBe(true);
    expect(useBoard.getState().mdNodeVaults.main[pin]).toBe(a);
    await act(async () => finish(false));
    expect(button("Rebind to current vault").disabled).toBe(false);
    expect(useBoard.getState().mdNodeVaults.main[pin]).toBe(a);
  });

  it("vetoes switching to vault B with a dirty Ideas.md pin in vault A, including during Save", async () => {
    const lists = vi.fn();
    let socket!: { onclose?: () => void; onmessage?: (event: { data: string }) => void };
    vi.stubGlobal("WebSocket", class {
      static OPEN = 1;
      readyState = 1;
      onmessage?: (event: { data: string }) => void;
      onclose?: () => void;
      constructor() { socket = this; }
      send(raw: string) {
        const { cmd, dir, request_id } = JSON.parse(raw);
        if (cmd !== "vault_list") return;
        lists(dir);
        this.onmessage?.({ data: JSON.stringify({
          type: "vault_list_result", dir, request_id, entries: [path], error: null,
        }) });
      }
    });
    let finish!: (success: boolean) => void;
    write.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => {
      useBoard.setState({ canvasId: "md-node-vault-canvas" });
      original.connect("test-token");
      socket.onmessage?.({ data: JSON.stringify({
        type: "snapshot", canvas_id: "md-node-vault-canvas", agents: [], layout: {},
      }) });
      await useBoard.getState().vaultList(a);
      useBoard.setState({ vaultKnown: [{ name: "Vault A", path: a }, { name: "Vault B", path: b }] });
      root.render(<><PinnedNote /><VaultPanel /></>);
    });
    click("Edit");
    type(draft);
    act(() => host.querySelector<HTMLButtonElement>('button[title="vault menu — switch vault, more actions"]')!.click());
    click("Switch vault…");
    const chooseB = () => act(async () => host.querySelector<HTMLButtonElement>(`button[title="${b} — registered Obsidian vault"]`)!.click());

    await chooseB();
    expect(useBoard.getState().vaultDir).toBe(a);
    expect(useBoard.getState().notice).toContain("Save or cancel");
    expect(editor().value).toBe(draft);
    expect(write).not.toHaveBeenCalled();
    expect(lists.mock.calls).toEqual([[a]]);

    click("Save");
    expect(editor().readOnly).toBe(true);
    await chooseB();
    expect(useBoard.getState().vaultDir).toBe(a);
    expect(editor().value).toBe(draft);
    expect(localStorage.getItem("cv-vault-selection:md-node-vault-canvas")).not.toBe(JSON.stringify(b));

    await act(async () => finish(false));
    expect(editor().value).toBe(draft);
    expect(host.querySelector("[role=alert]")?.textContent).toContain("retry Save");
    await act(async () => button("Save").click());
    await chooseB();
    expect(useBoard.getState().vaultDir).toBe(b);
    expect(lists.mock.calls).toEqual([[a], [b]]);
    expect(localStorage.getItem("cv-vault-selection:md-node-vault-canvas")).toBe(JSON.stringify(b));
    expect(host.textContent).toContain("OTHER VAULT");
    expect(editor()).toBeNull();
    expect(write.mock.calls).toEqual(Array(2).fill([path, draft, base, false, a]));
    vi.useFakeTimers();
    act(() => socket.onclose?.());
    vi.useRealTimers();
  });

  it.each([true, false])("keeps a pending Ideas.md save in vault A when vault B has the same path (confirmed: %s)", async (confirmed) => {
    const otherRevision = "# Separate Ideas in vault B";
    let finish!: (success: boolean) => void;
    write.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    click("Edit");
    type(draft);
    act(() => editor().dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true })));
    expect(write.mock.calls).toEqual([[path, draft, base, false, a]]);
    expect(editor().readOnly).toBe(true);
    replaceVaultState(b, otherRevision);
    expect(button("Rebind to current vault").disabled).toBe(true);
    expect(button("Save")).toBeUndefined();
    expect(host.textContent).toContain("Switch back to the original vault and save or cancel your draft");
    await act(async () => finish(confirmed));
    expect(useBoard.getState().mdNodeVaults.main[pin]).toBe(a);
    expect(useBoard.getState().mdContents[path]).toBe(otherRevision);
    expect(write).toHaveBeenCalledTimes(1);
    replaceVaultState(a, confirmed ? draft : base);
    if (confirmed) expect(editor()).toBeNull();
    else {
      expect(editor().value).toBe(draft);
      expect(host.querySelector("[role=alert]")?.textContent).toContain("retry Save");
      await act(async () => button("Save").click());
      expect(editor()).toBeNull();
    }
    expect(write.mock.calls).toEqual(Array(confirmed ? 1 : 2).fill([path, draft, base, false, a]));
  });

  it("does not poll Ideas.md in vault B with a timer started in vault A", () => {
    vi.useFakeTimers();
    const peek = vi.fn(() => useBoard.getState().vaultDir);
    try {
      act(() => root.render(null));
      useBoard.setState({ vaultPeek: peek });
      act(() => root.render(<PinnedNote />));
      expect(peek.mock.results.map(({ value }) => value)).toEqual([a]);

      act(() => {
        useBoard.setState({ vaultDir: b });
        // The old interval can tick before React observes the root change.
        vi.advanceTimersByTime(4000);
      });
      expect(peek.mock.results.map(({ value }) => value)).toEqual([a]);
      expect(write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let a Windows browser conflate distinct daemon roots", () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const pinnedDir = "/tmp/Obsidian\\vault";
    try {
      act(() => useBoard.setState({ vaultDir: pinnedDir, mdNodeVaults: { main: { [pin]: pinnedDir } } }));
      click("Edit");
      type(draft);
      replaceVaultState("/tmp/Obsidian/vault");
      expect(host.textContent).toContain("OTHER VAULT");
      expect(button("Save")).toBeUndefined();
      replaceVaultState(pinnedDir);
      expect(editor().value).toBe(draft);
    } finally {
      platform.mockRestore();
    }
  });
});
