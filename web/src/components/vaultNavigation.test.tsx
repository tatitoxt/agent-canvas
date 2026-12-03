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
    localStorage.removeItem("cv-selected-vault-dir");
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

  it("will not create or open a note until the current Source draft is confirmed", async () => {
    const draft = "keep this draft";
    act(() => root.render(<VaultPanel />));
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Source")!.click());
    const editor = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    write.mockResolvedValueOnce(false);

    await act(async () => {
      expect(await useBoard.getState().vaultCreateAndOpen("new-note.md", "# new note\n")).toBe(false);
    });

    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith(original.path, draft, original.text, false, "/vault");
    expect(read).not.toHaveBeenCalled();
    expect(useBoard.getState().vaultFile).toEqual(original);
    expect(editor.value).toBe(draft);
  });

  it("saves the selected Source draft before creating and opening another note", async () => {
    const draft = "save before switching";
    act(() => root.render(<VaultPanel />));
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Source")!.click());
    const editor = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      expect(await useBoard.getState().vaultCreateAndOpen("new-note.md", "# new note\n")).toBe(true);
    });

    expect(write.mock.calls).toEqual([
      [original.path, draft, original.text, false, "/vault"],
      ["new-note.md", "# new note\n", undefined, true],
    ]);
    expect(read).toHaveBeenCalledWith("new-note.md");
    expect(useBoard.getState().vaultFile).toEqual({ path: "new-note.md", text: "target" });
  });

  it("coordinates a Reading task toggle with the editor and refreshes the saved note", async () => {
    const visibleText = "* [ ] review the release\n";
    const editedText = "* [ ] review the release\nAdded from Source\n";
    let diskText = visibleText;
    const readCurrent = vi.fn(async (path: string) => {
      useBoard.setState({ vaultFile: { path, text: diskText } });
      return true;
    });
    const writeCurrent = vi.fn(async (_path: string, next: string, base?: string) => {
      expect(base).toBe(diskText);
      diskText = next;
      return true;
    });
    useBoard.setState({
      vaultDir: "/vault", vaultFile: { path: "tasks.md", text: visibleText },
      vaultEntries: ["tasks.md"], vaultRead: readCurrent, vaultWrite: writeCurrent,
    });
    act(() => root.render(<VaultPanel />));
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Source")!.click());
    const editor = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, editedText);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Reading")!.click());

    await act(async () => host.querySelector<HTMLElement>('[title="Toggle task — writes the change to the vault file"]')!.click());

    expect(readCurrent).toHaveBeenCalledTimes(2);
    expect(writeCurrent.mock.calls).toEqual([
      ["tasks.md", editedText, visibleText, false, "/vault"],
      ["tasks.md", "* [x] review the release\nAdded from Source\n", editedText, false, "/vault"],
    ]);
    expect(useBoard.getState().vaultFile).toEqual({ path: "tasks.md", text: "* [x] review the release\nAdded from Source\n" });
  });

  it("refreshes instead of toggling a task when the vault changed since Reading rendered", async () => {
    const visibleText = "- [ ] review the release\n";
    let diskText = "- [ ] external change\n";
    const readCurrent = vi.fn(async (path: string) => {
      useBoard.setState({ vaultFile: { path, text: diskText } });
      return true;
    });
    const writeCurrent = vi.fn(async () => true);
    useBoard.setState({
      vaultDir: "/vault", vaultFile: { path: "tasks.md", text: visibleText },
      vaultEntries: ["tasks.md"], vaultRead: readCurrent, vaultWrite: writeCurrent,
    });
    act(() => root.render(<VaultPanel />));

    await act(async () => host.querySelector<HTMLElement>('[title="Toggle task — writes the change to the vault file"]')!.click());

    expect(writeCurrent).not.toHaveBeenCalled();
    expect(useBoard.getState().vaultFile).toEqual({ path: "tasks.md", text: diskText });
  });

  it("shows a navigation warning as status, separate from read failure", async () => {
    registerDraft(async () => false);
    useBoard.setState({
      vaultNavigationBlocked: { dir: "/vault", path: "another.md", message: "A new Vault draft was started while opening this note." },
      vaultReloadBlocked: { dir: "/vault", path: original.path, message: "A Vault draft changed while it was being copied." },
      vaultReadFailure: null,
    });
    act(() => root.render(<VaultPanel />));
    expect([...host.querySelectorAll('[role="status"]')].some((node) => node.textContent?.includes("Save or discard that draft"))).toBe(true);
    expect([...host.querySelectorAll('[role="status"]')].some((node) => node.textContent?.includes("changed while it was being copied"))).toBe(true);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain("Retry");
  });

  it("clears the navigation warning when the last draft is saved", async () => {
    const draft = "edited draft";
    act(() => root.render(<VaultPanel />));
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Source")!.click());
    const editor = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => useBoard.setState({
      vaultNavigationBlocked: { dir: "/vault", path: "another.md", message: "A new Vault draft was started while opening this note." },
      vaultReadFailure: null,
    }));
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Save or discard that draft");

    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "save to vault ⌘S")!.click());

    expect(write).toHaveBeenCalledWith(original.path, draft, original.text, false, "/vault");
    expect(useBoard.getState().vaultNavigationBlocked).toBeNull();
    expect(host.textContent).not.toContain("Save or discard that draft");
  });

  it("clears the navigation warning when the last draft is explicitly discarded", async () => {
    const draft = "edited draft";
    act(() => root.render(<VaultPanel />));
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Source")!.click());
    const editor = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => useBoard.setState({
      vaultNavigationBlocked: { dir: "/vault", path: "another.md", message: "A new Vault draft was started while opening this note." },
      vaultReadFailure: null,
    }));
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Save or discard that draft");
    expect(editor.value).toBe(draft);

    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "discard draft")!.click());

    expect(editor.value).toBe(original.text);
    expect(useBoard.getState().vaultNavigationBlocked).toBeNull();
    expect(host.textContent).not.toContain("Save or discard that draft");
    expect(write).not.toHaveBeenCalled();
    await act(async () => { expect(await useBoard.getState().vaultOpenNote("another.md")).toBe(true); });
    expect(read).toHaveBeenCalledWith("another.md", true);
    expect(useBoard.getState().vaultFile).toEqual({ path: "another.md", text: "target" });
  });

  it("refreshes after an external rename and offers an explicit same-name candidate", async () => {
    const list = vi.fn(async () => {
      useBoard.setState({ vaultEntries: ["Moved/source.md"] });
      return true;
    });
    useBoard.setState({
      vaultEntries: [original.path],
      vaultReadFailure: { dir: "/vault", path: original.path, message: "No such file or directory" },
      vaultList: list,
    });
    act(() => root.render(<VaultPanel />));
    expect(host.querySelector("button.vault-file")?.textContent).toContain("source");
    await act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>("[role=alert] button")]
        .find((button) => button.textContent === "Refresh notes")!.click();
    });
    expect(list).toHaveBeenCalledExactlyOnceWith("/vault");
    expect(useBoard.getState().vaultEntries).toEqual(["Moved/source.md"]);
    expect(useBoard.getState().vaultFile).toEqual(original);
    expect(useBoard.getState().vaultStaleNoteRecovery?.path).toBe(original.path);
    expect(host.querySelector("button.vault-file")?.textContent).toContain("source");

    const candidate = [...host.querySelectorAll<HTMLButtonElement>('[role="status"] button')]
      .find((button) => button.textContent === "Moved/source.md");
    expect(candidate).toBeDefined();
    await act(async () => candidate!.click());
    expect(read).toHaveBeenCalledWith("Moved/source.md", true);
    expect(useBoard.getState().vaultFile?.path).toBe("Moved/source.md");
  });

  it("keeps polling in Source and preserves the local draft when Obsidian changes the note", async () => {
    const externalText = "changed in Obsidian";
    const readCurrent = vi.fn(async (path: string) => {
      useBoard.setState({ vaultFile: { path, text: externalText } });
      return true;
    });
    useBoard.setState({
      vaultDir: "/vault", vaultFile: original, vaultEntries: [original.path], vaultRead: readCurrent,
    });
    vi.useFakeTimers();
    try {
      act(() => root.render(<VaultPanel />));
      act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Source")!.click());
      const editor = host.querySelector("textarea")!;
      const draft = "unsaved edits in Canvas";
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });

      await act(async () => { await vi.advanceTimersByTimeAsync(1800); });

      expect(readCurrent).toHaveBeenCalledTimes(1);
      expect(readCurrent).toHaveBeenCalledWith(original.path, false);
      expect(useBoard.getState().vaultFile).toEqual({ path: original.path, text: externalText });
      expect(editor.value).toBe(draft);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a missing note and its draft open without trying to save to the old path", async () => {
    const draft = "draft must remain available";
    const save = vi.fn(async () => false);
    const currentDraft = registerDraft(save);
    currentDraft.mockReturnValue(draft);
    const list = vi.fn(async () => {
      useBoard.setState({ vaultEntries: ["Moved/source.md"] });
      return true;
    });
    useBoard.setState({
      vaultEntries: [original.path],
      vaultReadFailure: { dir: "/vault", path: original.path, message: "No such file or directory" },
      vaultList: list,
    });
    act(() => root.render(<><VaultPanel panelId="vault-a" /><VaultPanel panelId="vault-b" /></>));
    await act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>("[role=alert] button")]
        .find((button) => button.textContent === "Refresh notes")!.click();
    });

    expect(list).toHaveBeenCalledExactlyOnceWith("/vault");
    expect(save).not.toHaveBeenCalled();
    expect(currentDraft()).toBe(draft);
    expect(useBoard.getState().vaultFile).toEqual(original);
    expect(host.querySelector("button.vault-file")?.textContent).toContain("source");
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Could not read source.md");
    const recoveryStatuses = [...host.querySelectorAll('[role="status"]')]
      .filter((node) => node.textContent?.includes("Its draft remains open"));
    expect(recoveryStatuses).toHaveLength(2);
    expect(recoveryStatuses[0].textContent).toContain("saving to the old path could recreate a duplicate");
    expect([...host.querySelectorAll<HTMLButtonElement>('[role="status"] button')]
      .find((button) => button.textContent === "Moved/source.md")?.disabled).toBe(true);

    await act(async () => useBoard.setState({ vaultFile: { path: "Moved/source.md", text: "renamed contents" } }));
    expect([...host.querySelectorAll('[role="status"]')].some((node) => node.textContent?.includes("Its draft remains open"))).toBe(false);
  });

  it("does not write a stale Source draft and enables the rename candidate after discard", async () => {
    const list = vi.fn(async () => {
      useBoard.setState({ vaultEntries: ["Moved/source.md"] });
      return true;
    });
    useBoard.setState({
      vaultEntries: [original.path],
      vaultReadFailure: { dir: "/vault", path: original.path, message: "No such file or directory" },
      vaultList: list,
    });
    act(() => root.render(<VaultPanel />));
    act(() => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Source")!.click());
    const editor = host.querySelector<HTMLTextAreaElement>("textarea")!;
    const draft = "changed content that must not recreate source.md";
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>("[role=alert] button")]
        .find((button) => button.textContent === "Refresh notes")!.click();
    });

    expect(list).toHaveBeenCalledExactlyOnceWith("/vault");
    expect(editor.value).toBe(draft);
    act(() => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "save to vault ⌘S")!.click());
    expect(write).not.toHaveBeenCalled();
    expect(useBoard.getState().vaultFile).toEqual(original);
    const candidate = [...host.querySelectorAll<HTMLButtonElement>('[role="status"] button')]
      .find((button) => button.textContent === "Moved/source.md")!;
    expect(candidate.disabled).toBe(true);

    act(() => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "discard draft")!.click());
    expect(editor.value).toBe(original.text);
    expect(candidate.disabled).toBe(false);
    await act(async () => candidate.click());
    expect(read).toHaveBeenCalledWith("Moved/source.md", true);
    expect(useBoard.getState().vaultFile?.path).toBe("Moved/source.md");
    expect(write).not.toHaveBeenCalled();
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
    ["Projects/Ideas", "Projects/Ideas.md", false],
    ["Projects/Ideas.md", "Projects/Ideas.md", false],
    ["Ideas", "Archive/Projects/Ideas.md", true],
  ])("opens [[%s]] at %s", async (link, expected, ambiguous) => {
    useBoard.setState({
      vaultEntries: ["Archive/Projects/Ideas.md", "Projects/Ideas.md", original.path],
      vaultFile: { ...original, text: `[[${link}]]` },
    });
    act(() => root.render(<VaultPanel />));
    await act(async () => host.querySelector<HTMLAnchorElement>(`a[title="${link}${ambiguous ? " (choose note)" : ""}"]`)!.click());
    if (ambiguous) {
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === expected)!.click());
    }
    expect(read).toHaveBeenCalledExactlyOnceWith(expected, true);
    expect(useBoard.getState().vaultFile?.path).toBe(expected);
    expect(write).not.toHaveBeenCalled();
  });

  it("explains a wikilink navigation block and keeps the current draft available", async () => {
    const notify = vi.fn();
    useBoard.setState({
      vaultEntries: [original.path, "Target.md"],
      vaultFile: { ...original, text: "[[Target]]" },
      notify,
    });
    act(() => root.render(<VaultPanel />));
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Source")!.click());
    const editor = host.querySelector("textarea")!;
    const draft = "unsaved source work";
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, draft);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Reading")!.click());
    write.mockResolvedValueOnce(false);

    await act(async () => host.querySelector<HTMLAnchorElement>('a[title="Target"]')!.click());

    expect(read).not.toHaveBeenCalled();
    expect(useBoard.getState().vaultFile).toEqual({ ...original, text: "[[Target]]" });
    expect(editor.value).toBe(draft);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('Couldn\'t open "Target.md". "source.md" is still open with its draft preserved.'),
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("retry saving");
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
