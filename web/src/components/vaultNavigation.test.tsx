import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVaultDraftLock, vaultDraftSavers } from "../board/vaultDraftRegistry";
import { useBoard } from "../store/board";
import { BoardTabs } from "./BoardTabs";
import { CalendarPanel } from "./CalendarPanel";
import { VaultPanel } from "./VaultPanel";

const initial = useBoard.getInitialState();
const original = { path: "source.md", text: "base" };
const snapshotPath = "Canvas/Snapshot - Main.md";

it("keeps the current vault tree usable when a vault switch fails offline", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const read = vi.fn(async () => true);
  useBoard.setState({ vaultDir: "/vault-a", vaultEntries: ["shared.md"], vaultRead: read });
  try {
    act(() => root.render(<VaultPanel />));
    const row = () => host.querySelector<HTMLButtonElement>("button.vault-file");
    expect(row()?.textContent).toContain("shared");
    await act(async () => { await useBoard.getState().vaultList("/vault-b"); });
    await act(async () => row()?.click());
    expect(read).toHaveBeenCalledExactlyOnceWith("shared.md", true);
    expect(row()?.textContent).toContain("shared");
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Vault unavailable");
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Canvas is offline");
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("[role=alert] button")].find((button) => button.textContent === "Retry")!.click());
    expect(useBoard.getState().vaultDir).toBe("/vault-a");
    expect(useBoard.getState().vaultListing?.dir).toBe("/vault-b");
    expect(host.textContent).not.toContain("This vault is empty");
  } finally {
    act(() => root.unmount());
    host.remove();
    useBoard.setState(initial, true);
    localStorage.removeItem("cv-vault-dir");
    vi.unstubAllGlobals();
  }
});

describe("Vault note navigation outside the Vault panel", () => {
  let host: HTMLDivElement;
  let root: Root;
  let readSucceeds: boolean;
  const read = vi.fn(async (path: string) => {
    if (readSucceeds) useBoard.setState({ vaultFile: { path, text: "target" } });
    return readSucceeds;
  });
  const write = vi.fn(async () => true);

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    readSucceeds = true;
    read.mockClear();
    write.mockClear();
    useBoard.setState({ vaultDir: "/vault", vaultFile: original, vaultRead: read, vaultWrite: write, vaultEntries: [], mdContents: {} });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vaultDraftSavers.clear();
    useBoard.setState(initial, true);
    vi.unstubAllGlobals();
  });

  function registerDraft(save: () => Promise<boolean>) {
    const draft = vi.fn(() => "unsaved Source draft");
    const lock = createVaultDraftLock(() => {});
    vaultDraftSavers.set(Symbol(), {
      panelId: "panel-vault", vaultDir: "/vault", path: original.path,
      acquire: lock.acquire, save, draft, reload: vi.fn(), discard: vi.fn(),
    });
    return draft;
  }

  function clickCalendarDate() {
    const day = host.querySelector<HTMLButtonElement>('button[title$="-01.md"]')!;
    const path = day.title.replace(/^open /, "");
    day.click();
    return path;
  }

  it("does not replace a dirty Source note when a calendar date click cannot save it", async () => {
    const save = vi.fn(async () => false);
    const draft = registerDraft(save);
    act(() => root.render(<CalendarPanel />));
    await act(async () => { clickCalendarDate(); });
    expect(useBoard.getState().vaultFile).toEqual(original);
    expect(save).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(draft()).toBe("unsaved Source draft");
  });

  it.each([true, false])("reads a calendar date only after saving, without creating it (exists: %s)", async (exists) => {
    let finish!: (saved: boolean) => void;
    const save = vi.fn(() => new Promise<boolean>((done) => { finish = done; }));
    registerDraft(save);
    readSucceeds = exists;
    act(() => root.render(<CalendarPanel />));
    let path!: string;
    act(() => { path = clickCalendarDate(); });
    expect(save).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    await act(async () => finish(true));
    expect(read).toHaveBeenCalledWith(path, true);
    expect(write).not.toHaveBeenCalled();
    expect(useBoard.getState().vaultFile).toEqual(exists ? { path, text: "target" } : original);
  });

  it.each([true, false])("loads a board snapshot only if the current draft saves (saved: %s)", async (saved) => {
    const save = vi.fn(async () => saved);
    registerDraft(save);
    useBoard.setState({ vaultEntries: [snapshotPath], activeBoard: "main", boards: { main: "Main" } });
    act(() => root.render(<BoardTabs />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[title^="save this board"]')!.click());
    expect(useBoard.getState().vaultFile).toEqual(saved ? { path: snapshotPath, text: "target" } : original);
    expect(save).toHaveBeenCalledOnce();
    if (saved) expect(read).toHaveBeenCalledWith(snapshotPath, true);
    else expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("allows a deleted generated snapshot to be recreated even when its listing and base are stale", async () => {
    useBoard.setState({
      vaultEntries: [snapshotPath], activeBoard: "main", boards: { main: "Main" },
      mdContents: { [snapshotPath]: "cached snapshot" },
    });
    act(() => root.render(<BoardTabs />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[title^="save this board"]')!.click());
    expect(write).toHaveBeenCalledWith(snapshotPath, expect.stringContaining("# Board snapshot — Main"), "cached snapshot", false, "/vault", true);
    expect(read).not.toHaveBeenCalled();
  });

  it("uses exclusive creation for a new snapshot with no cached base", async () => {
    useBoard.setState({ activeBoard: "main", boards: { main: "Main" } });
    act(() => root.render(<BoardTabs />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[title^="save this board"]')!.click());
    expect(write).toHaveBeenCalledWith(snapshotPath, expect.stringContaining("# Board snapshot — Main"), undefined, true, "/vault", false);
  });

  it.each(["Source", "Split"])("keeps a %s draft on an unconfirmed save and permits navigation after a confirmed retry", async (mode) => {
    const draft = "edited draft";
    act(() => root.render(<VaultPanel />));
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === mode)!.click());
    const editor = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });

    write.mockResolvedValueOnce(false);
    await act(async () => { expect(await useBoard.getState().vaultOpenNote("another.md")).toBe(false); });
    expect(editor.value).toBe(draft);
    expect(read).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")?.textContent).toContain("retry saving");
    expect(host.textContent).toContain("Copy drafts & reload");

    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "save to vault ⌘S")!.click());
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(write.mock.calls).toEqual(Array(2).fill([original.path, draft, original.text, false, "/vault"]));
    await act(async () => { expect(await useBoard.getState().vaultOpenNote("another.md")).toBe(true); });
    expect(write).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledWith("another.md", true);
  });

  it("jumps to the draft heading in the Split preview that owns the wikilink", async () => {
    useBoard.setState({
      vaultEntries: [original.path],
      vaultFile: { path: original.path, text: "# Target\n\n# Saved third line\n\n[[source#Target]]" },
    });
    act(() => root.render(<>
      <section data-view="reading"><VaultPanel panelId="reading" /></section>
      <section data-view="split"><VaultPanel panelId="split" /></section>
    </>));
    const reading = host.querySelector<HTMLElement>('[data-view="reading"]')!;
    const split = host.querySelector<HTMLElement>('[data-view="split"]')!;
    act(() => [...split.querySelectorAll("button")].find((button) => button.textContent === "Split")!.click());
    const editor = split.querySelector("textarea")!;
    const draft = "# Other draft heading\n\n# Target\n\n[[source#Target]]";
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const spyOnHeading = (panel: HTMLElement, line: number, text: string) => {
      const heading = panel.querySelector<HTMLElement>(`[id="vh-${line}"]`)!;
      expect(heading.textContent).toContain(text);
      return Object.assign(heading, { scrollIntoView: vi.fn() }).scrollIntoView;
    };
    const savedTarget = spyOnHeading(reading, 0, "Target");
    const savedOther = spyOnHeading(reading, 2, "Saved third line");
    const draftOther = spyOnHeading(split, 0, "Other draft heading");
    const draftTarget = spyOnHeading(split, 2, "Target");
    await act(async () => split.querySelector<HTMLElement>('a[title="source#Target"]')!.click());
    const expectDraftPreserved = () => {
      const currentEditor = split.querySelector("textarea");
      expect(currentEditor).toBe(editor);
      expect(currentEditor?.value).toBe(draft);
    };
    expectDraftPreserved();
    expect(draftTarget).toHaveBeenCalledExactlyOnceWith({ block: "start" });
    expect(savedTarget).not.toHaveBeenCalled();
    expect(savedOther).not.toHaveBeenCalled();
    expect(draftOther).not.toHaveBeenCalled();

    act(() => reading.querySelector<HTMLButtonElement>('button[title^="Outline"]')!.click());
    act(() => [...reading.querySelectorAll("button")].find((button) => button.textContent === "Target")!.click());
    expect(savedTarget).toHaveBeenCalledExactlyOnceWith({ block: "start" });
    expect(draftTarget).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expectDraftPreserved();
  });

  it.each([
    ["Projects/Ideas", "Projects/Ideas.md"],
    ["Projects/Ideas.md", "Projects/Ideas.md"],
    ["Ideas", "Archive/Projects/Ideas.md"],
  ])("opens [[%s]] at %s", async (link, expected) => {
    useBoard.setState({
      vaultEntries: ["Archive/Projects/Ideas.md", "Projects/Ideas.md", original.path],
      vaultFile: { ...original, text: `[[${link}]]` },
    });
    act(() => root.render(<VaultPanel />));
    await act(async () => host.querySelector<HTMLAnchorElement>(`a[title="${link}"]`)!.click());
    expect(read).toHaveBeenCalledExactlyOnceWith(expected, true);
    expect(useBoard.getState().vaultFile?.path).toBe(expected);
    expect(write).not.toHaveBeenCalled();
  });

  it.each(["cancel", "confirm", "no backlinks"] as const)("warns before renaming a linked note (%s)", async (action) => {
    const rename = vi.fn(async () => {
      useBoard.setState({ vaultFile: { ...original, path: "Renamed.md" } });
      return true;
    });
    const incoming: [string, string][] = action === "no backlinks" ? [] : [
      ["Plan.md", original.path], ["Budget.md", original.path],
    ];
    useBoard.setState({
      vaultEntries: [original.path, "Plan.md", "Budget.md"],
      vaultGraph: { nodes: [original.path, "Plan.md", "Budget.md"], edges: [...incoming, [original.path, "Plan.md"]] },
      vaultRename: rename,
    });
    const title = () => host.querySelector<HTMLElement>('[title="click to rename / move (use folder/name)"]');
    const prompt = () => host.querySelector('[role="alertdialog"]');
    act(() => root.render(<VaultPanel />));
    act(() => title()!.click());
    const input = host.querySelector<HTMLInputElement>("[data-vault-rename-input]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Renamed");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });

    if (action === "no backlinks") {
      expect(prompt()).toBeNull();
    } else {
      expect(rename).not.toHaveBeenCalled();
      expect(prompt()?.textContent).toContain("2 notes link here.");
      expect(prompt()?.textContent).toContain("Incoming wikilinks won't be updated.");
      expect(prompt()?.textContent).toContain("Clicking them can create an empty note with the old name.");
      const button = [...prompt()!.querySelectorAll("button")].find((el) => el.textContent === (action === "cancel" ? "Cancel" : "Confirm rename"))!;
      await act(async () => button.click());
    }
    expect(prompt()).toBeNull();
    if (action === "cancel") {
      expect(rename).not.toHaveBeenCalled();
      expect(useBoard.getState().vaultFile).toEqual(original);
      expect(title()?.textContent).toBe("source");
      expect(host.textContent).toContain(original.text);
    } else {
      expect(rename).toHaveBeenCalledExactlyOnceWith(original.path, "Renamed.md");
      expect(useBoard.getState().vaultFile).toEqual({ ...original, path: "Renamed.md" });
    }
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps a Split draft opened while a board tab switch waits for the Source editor", async () => {
    const first = "panel-vault";
    const second = "panel-vault-2";
    const panel = { panel: "vault" as const, x: 0, y: 0, w: 440, h: 420 };
    useBoard.setState({
      activeBoard: "main", boards: { main: "Main", qa: "QA" },
      panelNodes: { main: { [first]: panel, [second]: { ...panel, collapsed: true } } },
    });
    function BoardWithVaultCards() {
      const active = useBoard((s) => s.activeBoard);
      const panels = useBoard((s) => s.panelNodes[active]);
      return <><BoardTabs />{Object.entries(panels ?? {}).map(([id, card]) =>
        !card.collapsed && <section key={id} data-card={id}><VaultPanel panelId={id} /></section>,
      )}</>;
    }
    const edit = (id: string, mode: string, draft: string) => {
      const card = host.querySelector(`[data-card="${id}"]`)!;
      act(() => [...card.querySelectorAll("button")].find((button) => button.textContent === mode)!.click());
      const editor = card.querySelector("textarea")!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
      return editor;
    };
    const url = location.href;
    const activeBoard = () => useBoard.getState().activeBoard;
    let finish!: (saved: boolean) => void;
    write.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    try {
      act(() => root.render(<BoardWithVaultCards />));
      const source = edit(first, "Source", "first unsaved draft");
      act(() => host.querySelector<HTMLButtonElement>('[data-board-tab="qa"]')!.click());
      expect(activeBoard()).toBe("main");
      expect(source.readOnly).toBe(true);
      expect(write).toHaveBeenCalledOnce();

      act(() => useBoard.getState().collapsePanelNode(second));
      const split = edit(second, "Split", "new unsaved draft");
      await act(async () => finish(true));
      expect(activeBoard()).toBe("main");
      expect(host.contains(split)).toBe(true);
      expect(split.value).toBe("new unsaved draft");
      expect(source.readOnly).toBe(false);
      expect(write).toHaveBeenCalledTimes(1);

      write.mockResolvedValueOnce(false);
      await act(async () => host.querySelector<HTMLButtonElement>('[data-board-tab="qa"]')!.click());
      expect(write).toHaveBeenLastCalledWith(original.path, "new unsaved draft", original.text, false, "/vault");
      expect(activeBoard()).toBe("main");
      expect(host.contains(split)).toBe(true);
      expect(split.value).toBe("new unsaved draft");
    } finally {
      history.replaceState(null, "", url);
    }
  });
});
