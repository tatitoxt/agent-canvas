import { describe, expect, it, vi } from "vitest";
import { useBoard } from "./board";
import { createVaultSlice } from "./board-vault";

describe("vault create and open", () => {
  it("opens a new note only after the exclusive write is confirmed", async () => {
    const originalWrite = useBoard.getState().vaultWrite;
    const originalRead = useBoard.getState().vaultRead;
    const order: string[] = [];
    const write = vi.fn(async () => {
      order.push("write");
      return true;
    });
    const read = vi.fn(async (path: string) => {
      order.push(`read:${path}`);
      return true;
    });
    useBoard.setState({ vaultWrite: write, vaultRead: read });

    const created = await useBoard.getState().vaultCreateAndOpen("Daily/2026-12-01.md", "# Today\n");

    expect(created).toBe(true);
    expect(order).toEqual(["write", "read:Daily/2026-12-01.md"]);
    expect(write).toHaveBeenCalledWith("Daily/2026-12-01.md", "# Today\n", undefined, true);
    useBoard.setState({ vaultWrite: originalWrite, vaultRead: originalRead });
  });

  it("does not change the selected note when exclusive creation fails", async () => {
    const originalWrite = useBoard.getState().vaultWrite;
    const originalRead = useBoard.getState().vaultRead;
    const write = vi.fn(async () => false);
    const read = vi.fn();
    useBoard.setState({ vaultWrite: write, vaultRead: read });

    const created = await useBoard.getState().vaultCreateAndOpen("note.md", "# note\n");

    expect(created).toBe(false);
    expect(read).not.toHaveBeenCalled();
    useBoard.setState({ vaultWrite: originalWrite, vaultRead: originalRead });
  });
});

describe("Obsidian bridge actions", () => {
  function setup() {
    const client = {
      obsidianBridgeInstall: vi.fn(() => true),
      obsidianBridgeStatus: vi.fn(() => true),
      obsidianBridgeCommand: vi.fn(() => true),
    };
    let state: Record<string, unknown> = {
      activeBoard: "main",
      canvasId: "canvas",
      vaultDir: "/vault",
      notify: vi.fn(),
    };
    const set = (patch: unknown) => {
      const value = typeof patch === "function"
        ? (patch as (current: typeof state) => Partial<typeof state>)(state)
        : patch;
      state = { ...state, ...(value as Record<string, unknown>) };
    };
    const slice = createVaultSlice(
      set as never,
      (() => state) as never,
      { getClient: () => client, getPendingCanvasClient: () => null, persistCanvasValue: vi.fn() } as never,
    );
    state = { ...slice, ...state };
    return { client, slice, state };
  }

  it("queues create-or-open commands through the mounted vault", () => {
    const { client, slice } = setup();

    expect(slice.obsidianBridgeOpen("folder/note.md", true)).toBe(true);

    expect(client.obsidianBridgeCommand).toHaveBeenCalledWith(
      "/vault",
      expect.any(String),
      "create_or_open_note",
      "folder/note.md",
      true,
    );
  });

  it("requests bridge status and sync for the mounted vault only", () => {
    const { client, slice } = setup();

    expect(slice.obsidianBridgeStatus()).toBe(true);
    expect(slice.obsidianBridgeSync()).toBe(true);

    expect(client.obsidianBridgeStatus).toHaveBeenCalledWith("/vault");
    expect(client.obsidianBridgeCommand).toHaveBeenCalledWith(
      "/vault",
      expect.any(String),
      "sync_now",
      undefined,
      false,
    );
  });

  it("follow mode persists and immediately opens the active Obsidian note", () => {
    const original = useBoard.getState();
    const open = vi.fn(async () => true);
    localStorage.removeItem("cv-obsidian-follow");
    useBoard.setState({
      obsidianBridge: {
        dir: "/vault",
        installed: true,
        version: "0.1.2",
        state: { protocol: 1, activeFile: "Obsidian Note.md" },
        graph: null,
        outbox: [],
      },
      vaultFile: { path: "Current.md", text: "current" },
      vaultOpenNote: open,
    });
    try {
      useBoard.getState().setObsidianFollow(true);
      expect(localStorage.getItem("cv-obsidian-follow")).toBe("1");
      expect(useBoard.getState().obsidianFollow).toBe(true);
      expect(open).toHaveBeenCalledWith("Obsidian Note.md");

      useBoard.getState().setObsidianFollow(false);
      expect(localStorage.getItem("cv-obsidian-follow")).toBeNull();
    } finally {
      useBoard.setState({
        obsidianBridge: original.obsidianBridge,
        obsidianFollow: original.obsidianFollow,
        vaultFile: original.vaultFile,
        vaultOpenNote: original.vaultOpenNote,
      });
      localStorage.removeItem("cv-obsidian-follow");
    }
  });
});

describe("vault pin hydration", () => {
  it("loads a newly pinned note with peek transport instead of an uncorrelated read", () => {
    const client = {
      moveNode: vi.fn(),
      vaultRead: vi.fn(),
      vaultPeek: vi.fn(),
    };
    let state: Record<string, unknown> = {
      activeBoard: "main",
      canvasId: "canvas",
      vaultDir: "/vault",
      bringCardToFront: vi.fn(),
    };
    const set = (patch: unknown) => {
      const value = typeof patch === "function"
        ? (patch as (current: typeof state) => Partial<typeof state>)(state)
        : patch;
      state = { ...state, ...(value as Record<string, unknown>) };
    };
    const slice = createVaultSlice(
      set as never,
      (() => state) as never,
      { getClient: () => client, getPendingCanvasClient: () => null, persistCanvasValue: vi.fn() } as never,
    );
    state = { ...slice, ...state };

    slice.mdNodeAdd("notes/pinned.md", undefined, { x: 10, y: 20 });

    expect(client.vaultPeek).toHaveBeenCalledWith("/vault", "notes/pinned.md");
    expect(client.vaultRead).not.toHaveBeenCalled();
  });
});
