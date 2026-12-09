import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVaultDraftLock, vaultDraftSavers } from "../board/vaultDraftRegistry";
import { useBoard } from "../store/board";
import { VaultPanel } from "./VaultPanel";

const initial = useBoard.getInitialState();
const original = { path: "source.md", text: "base" };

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

  const dailyPath = "Daily/2026-01-01.md";

  it("does not replace a dirty Source note when opening a daily note cannot save it", async () => {
    const save = vi.fn(async () => false);
    const draft = registerDraft(save);
    await act(async () => { void useBoard.getState().vaultOpenNote(dailyPath); });
    expect(useBoard.getState().vaultFile).toEqual(original);
    expect(save).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(draft()).toBe("unsaved Source draft");
  });

  it.each([true, false])("reads a daily note only after saving, without creating it (exists: %s)", async (exists) => {
    let finish!: (saved: boolean) => void;
    const save = vi.fn(() => new Promise<boolean>((done) => { finish = done; }));
    registerDraft(save);
    readSucceeds = exists;
    let opening: Promise<boolean> | undefined;
    act(() => { opening = useBoard.getState().vaultOpenNote(dailyPath); });
    expect(save).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    await act(async () => finish(true));
    await act(async () => { await opening; });
    expect(read).toHaveBeenCalledWith(dailyPath, true);
    expect(write).not.toHaveBeenCalled();
    expect(useBoard.getState().vaultFile).toEqual(exists ? { path: dailyPath, text: "target" } : original);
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

  it("opens internal markdown links relative to the source note", async () => {
    useBoard.setState({
      vaultEntries: ["Projects/Overview.md", "Projects/Specs/Auth Spec.md", "Archive/Specs/Auth Spec.md"],
      vaultFile: { path: "Projects/Overview.md", text: "[Spec](Specs/Auth%20Spec.md#auth)" },
    });
    act(() => root.render(<VaultPanel />));
    await act(async () => host.querySelector<HTMLAnchorElement>('a[title="Specs/Auth%20Spec.md#auth"]')!.click());
    expect(read).toHaveBeenCalledExactlyOnceWith("Projects/Specs/Auth Spec.md", true);
    expect(write).not.toHaveBeenCalled();
  });

  it("does not create a note from a broken markdown link", async () => {
    useBoard.setState({
      vaultEntries: [original.path],
      vaultFile: { ...original, text: "[Missing](Missing.md)" },
    });
    act(() => root.render(<VaultPanel />));
    await act(async () => host.querySelector<HTMLAnchorElement>('a[title="Missing.md"]')!.click());
    expect(write).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("keeps external markdown URLs external even with a markdown fragment", async () => {
    const href = "https://example.org/README.md#setup";
    useBoard.setState({
      vaultEntries: [original.path],
      vaultFile: { ...original, text: `[Docs](${href})` },
    });
    act(() => root.render(<VaultPanel />));
    const link = host.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!;
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noreferrer");
    expect(write).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("renders markdown image attachments relative to the source note", async () => {
    const vaultAsset = vi.fn((path: string) => {
      useBoard.setState((state) => ({ vaultAssets: { ...state.vaultAssets, [path]: "data:image/png;base64,aaa" } }));
    });
    useBoard.setState({
      vaultEntries: ["Projects/Overview.md", "Projects/assets/diagram.png", "Archive/assets/diagram.png"],
      vaultFile: { path: "Projects/Overview.md", text: "![Diagram](assets/diagram.png)" },
      vaultAssets: {},
      vaultAsset,
    });
    act(() => root.render(<VaultPanel />));
    await act(async () => {});
    expect(vaultAsset).toHaveBeenCalledExactlyOnceWith("Projects/assets/diagram.png");
    const img = host.querySelector<HTMLImageElement>('img[title="Projects/assets/diagram.png"]');
    expect(img?.src).toBe("data:image/png;base64,aaa");
    expect(img?.alt).toBe("Diagram");
  });

  it("renders markdown PDF attachments with preview chrome and download", async () => {
    const vaultAsset = vi.fn((path: string) => {
      useBoard.setState((state) => ({ vaultAssets: { ...state.vaultAssets, [path]: "blob:pdf" } }));
    });
    useBoard.setState({
      vaultEntries: ["Projects/Overview.md", "Projects/assets/spec.pdf"],
      vaultFile: { path: "Projects/Overview.md", text: "![Spec](assets/spec.pdf)" },
      vaultAssets: {},
      vaultAsset,
    });
    act(() => root.render(<VaultPanel />));
    await act(async () => {});
    expect(vaultAsset).toHaveBeenCalledExactlyOnceWith("Projects/assets/spec.pdf");
    const object = host.querySelector<HTMLObjectElement>('object[type="application/pdf"]');
    expect(object?.getAttribute("data")).toBe("blob:pdf");
    expect(object?.getAttribute("aria-label")).toBe("Spec");
    expect(host.querySelector<HTMLAnchorElement>('a[download="spec.pdf"]')).not.toBeNull();
  });

  it.each([
    ["assets/voice.mp3", "audio"],
    ["assets/demo.webm", "video"],
  ])("renders wiki-embedded %s as media", async (path, tag) => {
    const vaultAsset = vi.fn((assetPath: string) => {
      useBoard.setState((state) => ({ vaultAssets: { ...state.vaultAssets, [assetPath]: "blob:media" } }));
    });
    useBoard.setState({
      vaultEntries: ["Projects/Overview.md", `Projects/${path}`],
      vaultFile: { path: "Projects/Overview.md", text: `![[${path}]]` },
      vaultAssets: {},
      vaultAsset,
    });
    act(() => root.render(<VaultPanel />));
    await act(async () => {});
    expect(vaultAsset).toHaveBeenCalledExactlyOnceWith(`Projects/${path}`);
    const media = host.querySelector(tag);
    expect(media?.getAttribute("src")).toBe("blob:media");
  });

  it("renders wiki-embedded generic attachments as download cards", async () => {
    const vaultAsset = vi.fn((path: string) => {
      useBoard.setState((state) => ({ vaultAssets: { ...state.vaultAssets, [path]: "blob:archive" } }));
    });
    useBoard.setState({
      vaultEntries: ["Projects/Overview.md", "Projects/assets/archive.zip"],
      vaultFile: { path: "Projects/Overview.md", text: "![[assets/archive.zip]]" },
      vaultAssets: {},
      vaultAsset,
    });
    act(() => root.render(<VaultPanel />));
    await act(async () => {});
    expect(vaultAsset).toHaveBeenCalledExactlyOnceWith("Projects/assets/archive.zip");
    const link = host.querySelector<HTMLAnchorElement>('a[download="archive.zip"]');
    expect(link?.getAttribute("href")).toBe("blob:archive");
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
      return <>{Object.entries(panels ?? {}).map(([id, card]) =>
        !card.collapsed && <section key={id} data-card={id}><VaultPanel panelId={id} /></section>,
      )}</>;
    }
    const switchToQa = () => useBoard.getState().setActiveBoard("qa");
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
      await act(async () => { void switchToQa(); });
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
      await act(async () => switchToQa());
      expect(write).toHaveBeenLastCalledWith(original.path, "new unsaved draft", original.text, false, "/vault");
      expect(activeBoard()).toBe("main");
      expect(host.contains(split)).toBe(true);
      expect(split.value).toBe("new unsaved draft");
    } finally {
      history.replaceState(null, "", url);
    }
  });
});
