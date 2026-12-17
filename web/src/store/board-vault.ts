import { normalizeVaultRoot } from "../board/vaultIdentity";
import {
  acquireVaultDraftEditors,
  hasDirtyVaultPins,
  isVaultDraftRegistered,
  saveVaultDraftEditors,
  vaultDraftEditors,
  vaultDraftSavers,
  vaultPinDraft,
} from "../board/vaultDraftRegistry";
import type { CanvasClient, ObsidianBridgeAck, ObsidianBridgeGraph, ObsidianBridgeState } from "../daemon/client";
import type { TauriCanvasClient } from "../daemon/tauriClient";
import type { BoardState } from "./board";
import { readLayoutPoint } from "./layout-history";

export type VaultMutationState = {
  canvasId: string | null;
  activeBoard: string;
  vaultDir: string;
  vaultPinMutations: ReadonlySet<string>;
  mdNodes: Record<string, Record<string, string>>;
  mdNodeVaults: Record<string, Record<string, string>>;
};

type VaultMutationDeps = {
  get: () => VaultMutationState;
  set: (patch: Partial<VaultMutationState>) => void;
  persist: (key: string, canvasId: string | null, value: unknown) => void;
  notify: (text: string) => void;
};

type VaultConnection = {
  vaultDelete: (dir: string, path: string) => Promise<void>;
  vaultRename: (dir: string, path: string, newPath: string) => Promise<void>;
};

export function vaultPinMutationKey(dir: string, path: string): string {
  return JSON.stringify([normalizeVaultRoot(dir), path]);
}

export async function mutateVaultNote<C extends VaultConnection>(
  deps: VaultMutationDeps,
  connection: C | null,
  path: string,
  newPath: string | null,
  action: (connection: C, dir: string) => Promise<void>,
  isIntended = () => true,
): Promise<boolean> {
  const { get, set, persist, notify } = deps;
  const { canvasId, activeBoard: board, vaultDir: dir, vaultPinMutations } = get();
  if (!connection || !dir) return false;
  const root = normalizeVaultRoot(dir);
  const key = vaultPinMutationKey(dir, path);
  if (vaultPinMutations.has(key)) return false;
  const matches = (note: string, boundVault: string | undefined) =>
    note === path && !!boundVault && normalizeVaultRoot(boundVault) === root;
  const isCurrent = () => {
    const state = get();
    return state.vaultDir === dir && state.canvasId === canvasId && state.activeBoard === board && isIntended();
  };
  const dirtyPins = () => {
    const { mdNodes, mdNodeVaults } = get();
    return Object.entries(mdNodes[board] ?? {}).flatMap(([id, note]) => {
      const boundVault = mdNodeVaults[board]?.[id];
      if (!matches(note, boundVault)) return [];
      const pin = vaultPinDraft(canvasId, board, id);
      return pin?.isDirty() ? [{ id, pin, boundVault }] : [];
    });
  };
  const blocked = () => {
    notify("Note left unchanged. Save or cancel its pinned Vault draft before moving it.");
    return false;
  };
  const pins = dirtyPins();
  if (newPath === null && pins.length) return blocked();
  set({ vaultPinMutations: new Set([...vaultPinMutations, key]) });
  try {
    for (const { id, pin, boundVault } of pins) {
      const ownsPin = () => {
        const state = get();
        return isCurrent() && state.mdNodes[board]?.[id] === path &&
          state.mdNodeVaults[board]?.[id] === boundVault && vaultPinDraft(canvasId, board, id) === pin;
      };
      if (!ownsPin() || !(await pin.save(ownsPin).catch(() => false))) return blocked();
    }
    if (!isCurrent() || dirtyPins().length) return blocked();
    await action(connection, dir);

    const state = get();
    if (state.canvasId !== canvasId) return true;
    const mdNodes = { ...state.mdNodes };
    const mdNodeVaults = { ...state.mdNodeVaults };
    let changed = false;
    for (const [boardId, notes] of Object.entries(state.mdNodes)) {
      for (const [id, note] of Object.entries(notes)) {
        if (!matches(note, state.mdNodeVaults[boardId]?.[id])) continue;
        changed = true;
        if (mdNodes[boardId] === notes) mdNodes[boardId] = { ...notes };
        if (newPath !== null) mdNodes[boardId][id] = newPath;
        else {
          delete mdNodes[boardId][id];
          const bindings = state.mdNodeVaults[boardId];
          if (mdNodeVaults[boardId] === bindings) mdNodeVaults[boardId] = { ...bindings };
          delete mdNodeVaults[boardId][id];
        }
      }
    }
    if (changed) {
      persist("cv-mdnodes", canvasId, mdNodes);
      if (newPath === null) persist("cv-mdnode-vaults", canvasId, mdNodeVaults);
      set({ mdNodes, mdNodeVaults });
    }
    return true;
  } finally {
    const pending = new Set(get().vaultPinMutations);
    pending.delete(key);
    set({ vaultPinMutations: pending });
  }
}

type DaemonTransport = CanvasClient | TauriCanvasClient;

export type VaultSliceDeps = {
  getClient: () => DaemonTransport | null;
  getPendingCanvasClient: () => DaemonTransport | null;
  persistCanvasValue: <T>(baseKey: string, canvasId: string | null | undefined, value: T) => boolean;
};

type VaultSet = (partial: Partial<BoardState> | ((state: BoardState) => Partial<BoardState>)) => void;
type VaultGet = () => BoardState;

export type ObsidianBridgeSnapshot = {
  dir: string;
  installed: boolean;
  version: string | null;
  state: ObsidianBridgeState | null;
  graph: ObsidianBridgeGraph | null;
  outbox: ObsidianBridgeAck[];
};

export type VaultSliceState = {
  vaultDir: string;
  obsidianBridge: ObsidianBridgeSnapshot | null;
  obsidianFollow: boolean;
  vaultEntries: string[];
  vaultListing: { dir: string; status: "loading" | "ready" } | { dir: string; status: "unavailable"; error: string } | null;
  vaultFileTarget: string | null;
  vaultFile: { path: string; text: string } | null;
  vaultFileRequestPath: string | null;
  vaultReadFailure: { dir: string; path: string; message: string } | null;
  vaultHits: { path: string; line: number; text: string }[];
  vaultKnown: { name: string; path: string }[];
  vaultGraph: { nodes: string[]; edges: [string, string][] } | null;
  vaultAssets: Record<string, string>;
  mdNodes: Record<string, Record<string, string>>;
  mdNodeVaults: Record<string, Record<string, string>>;
  vaultPinMutations: ReadonlySet<string>;
  mdNodeSizes: Record<string, { w: number; h: number }>;
  mdHeadings: Record<string, Record<string, { line: number; title: string }>>;
  mdContents: Record<string, string>;
};

export type VaultSliceActions = {
  vaultList: (dir: string) => Promise<boolean>;
  vaultRead: (path: string, force?: boolean, onRead?: (text: string) => void) => Promise<boolean>;
  vaultReloadNote: (path: string, copy: (drafts: string[]) => Promise<void>) => Promise<boolean>;
  vaultOpenNote: (path: string, force?: boolean) => Promise<boolean>;
  vaultPeek: (path: string) => void;
  vaultAsset: (path: string) => void;
  vaultSearch: (query: string) => void;
  vaultAppend: (path: string, text: string) => boolean;
  vaultWrite: (path: string, text: string, baseText?: string, createOnly?: boolean, dir?: string, recreateMissing?: boolean) => Promise<boolean>;
  vaultCreateAndOpen: (path: string, text: string) => Promise<boolean>;
  vaultWriteAsset: (path: string, data: string, dir?: string) => Promise<{ path: string; confirmed: boolean }>;
  vaultDelete: (path: string) => Promise<boolean>;
  vaultRename: (path: string, newPath: string) => Promise<boolean>;
  vaultGraphReq: () => void;
  vaultDiscover: () => void;
  vaultRegister: (dir: string) => void;
  obsidianBridgeInstall: () => boolean;
  obsidianBridgeStatus: () => boolean;
  obsidianBridgeOpen: (path: string, create?: boolean) => boolean;
  obsidianBridgeSync: () => boolean;
  setObsidianFollow: (enabled: boolean) => void;
  openObsidian: (path: string) => Promise<void>;
  closeVaultFile: () => void;
  resizeMdNode: (id: string, w: number, h: number, persist?: boolean, boardId?: string, pos?: { x: number; y: number }, recordHistory?: boolean) => void;
  mdNodeAdd: (path: string, anchor?: string, at?: { x: number; y: number }, heading?: { line: number; title: string }) => void;
  mdNodeRemove: (id: string) => void;
  prepareMdNodeRemoval: (id: string) => boolean | Promise<boolean>;
  mdNodeBindVault: (id: string) => Promise<boolean>;
};

export function createVaultSlice(set: VaultSet, get: VaultGet, deps: VaultSliceDeps): VaultSliceState & VaultSliceActions {
  const initialState: VaultSliceState = {
    vaultDir: "",
    obsidianBridge: null,
    obsidianFollow: (() => {
      try { return localStorage.getItem("cv-obsidian-follow") === "1"; } catch { return false; }
    })(),
    vaultEntries: [],
    vaultListing: null,
    vaultFileTarget: null,
    vaultFile: null,
    vaultFileRequestPath: null,
    vaultReadFailure: null,
    vaultHits: [],
    vaultKnown: [],
    vaultGraph: null,
    vaultAssets: {},
    mdNodes: {},
    mdNodeVaults: {},
    vaultPinMutations: new Set(),
    mdNodeSizes: {},
    mdHeadings: (() => {
      try { return JSON.parse(localStorage.getItem("cv-mdheadings") ?? "{}"); } catch { return {}; }
    })(),
    mdContents: {},
  };

  return {
    ...initialState,

    vaultList: async (dir) => {
      const { vaultDir, canvasId, activeBoard } = get();
      const changingRoot = dir !== vaultDir;
      if (changingRoot && hasDirtyVaultPins(canvasId, activeBoard)) {
        get().notify("Vault left open. Save or cancel the pinned Vault note's draft before switching vaults.");
        return false;
      }
      pendingVaultListing?.finish(null);
      const id = globalThis.crypto?.randomUUID?.() ?? `vault-list-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      return new Promise<boolean>((resolve) => {
        const finish = (entries: string[] | null, error?: string | null) => {
          if (pendingVaultListing?.id !== id) return;
          pendingVaultListing = null;
          window.clearTimeout(timeout);
          const current = get();
          if (current.vaultDir !== vaultDir) {
            resolve(false);
            return;
          }
          if (changingRoot && entries !== null && (
            hasDirtyVaultPins(current.canvasId, current.activeBoard) ||
            [...vaultDraftSavers.values()].some((editor) => editor.vaultDir === vaultDir && editor.draft() !== null)
          )) {
            entries = null;
            error = "Vault left open. Save or cancel the current drafts before switching vaults.";
          }
          if (entries === null) {
            if (error) set({
              vaultListing: { dir, status: "unavailable", error },
              ...(!changingRoot ? { vaultEntries: [], vaultHits: [] } : {}),
            });
            resolve(false);
            return;
          }
          if (changingRoot) {
            vaultNoteSession++;
            pendingVaultRead?.finish(null);
            for (const read of pendingPinReads.values()) read.finish(null);
          }
          try { localStorage.setItem("cv-vault-dir", dir); } catch { /* noop */ }
          set({
            vaultDir: dir,
            vaultEntries: entries,
            vaultListing: { dir, status: "ready" },
            ...(changingRoot ? {
              vaultHits: [], vaultGraph: null, vaultFile: null, vaultFileRequestPath: null,
              vaultReadFailure: null, mdContents: {}, vaultAssets: {}, obsidianBridge: null,
            } : {}),
          });
          resolve(true);
        };
        const timeout = window.setTimeout(() => finish(null, "Timed out waiting for the vault listing."), 10_000);
        pendingVaultListing = { id, dir, finish };
        set({ vaultListing: { dir, status: "loading" } });
        if (!deps.getClient()?.vaultList(dir, id)) finish(null, "Canvas is offline; the vault could not be listed.");
      });
    },
    vaultRead: (path, force = true, onRead) => {
      if (force) vaultNavigationIntent++;
      const dir = get().vaultDir;
      const failure = get().vaultReadFailure;
      if (!onRead && pendingVaultRead?.dir === dir && pendingVaultRead.path === path) return pendingVaultRead.result;
      if (!force && (pendingVaultRead || (failure?.dir === dir && failure.path === path))) return Promise.resolve(false);
      pendingVaultRead?.finish(null);
      const id = globalThis.crypto?.randomUUID?.() ?? `vault-read-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      let resolve!: (ok: boolean) => void;
      const result = new Promise<boolean>((done) => { resolve = done; });
      const finish = (text: string | null, error?: string | null) => {
        if (pendingVaultRead?.id !== id) return;
        pendingVaultRead = null;
        window.clearTimeout(timeout);
        try {
          if (get().vaultDir !== dir) return;
          if (text !== null) {
            onRead?.(text);
            if (get().vaultFile?.path !== path) vaultNoteSession++;
            set((state) => ({
              vaultFile: { path, text },
              vaultFileRequestPath: null,
              vaultReadFailure: null,
              mdContents: { ...state.mdContents, [path]: text },
            }));
          } else {
            set({ vaultFileRequestPath: null, vaultReadFailure: error ? { dir, path, message: error } : null });
            if (error) get().notify(`Could not read ${path}: ${error}`);
          }
        } finally {
          resolve(text !== null && get().vaultDir === dir);
        }
      };
      const timeout = window.setTimeout(() => finish(null, "Timed out reading the note."), 10_000);
      pendingVaultRead = { id, dir, path, result, finish };
      set({ vaultFileRequestPath: path, vaultReadFailure: null });
      if (!deps.getClient()?.vaultRead(dir, path, id)) finish(null, "Canvas is offline; note could not be read.");
      return result;
    },
    vaultReloadNote: async (path, copy) => {
      const { vaultDir: dir, vaultFile } = get();
      if (vaultFile?.path !== path) return false;
      const session = vaultNoteSession;
      const editors = vaultDraftEditors(dir, path);
      if (!editors.length) return false;
      const release = acquireVaultDraftEditors(editors);
      try {
        const drafts = editors.map((editor) => editor.draft()).filter((draft): draft is string => draft !== null);
        if (drafts.length) await copy(drafts);
        if (vaultNoteSession !== session || get().vaultDir !== dir || get().vaultFile?.path !== path) return false;
        if (!editors.some(isVaultDraftRegistered) || (pendingVaultRead && pendingVaultRead.path !== path)) return false;
        return await get().vaultRead(path, true, (text) => {
          if (vaultNoteSession !== session) return;
          for (const editor of editors) if (isVaultDraftRegistered(editor)) editor.reload(text);
        });
      } finally {
        release();
      }
    },
    vaultOpenNote: async (path, force = true) => {
      vaultNavigationIntent++;
      const state = get();
      const { canvasId, activeBoard, vaultDir: dir } = state;
      const currentPath = state.vaultFile?.path;
      const session = vaultNoteSession;
      const isCurrent = () => vaultNoteSession === session && get().canvasId === canvasId && get().activeBoard === activeBoard &&
        get().vaultDir === dir && get().vaultFile?.path === currentPath;
      const release = await saveVaultDraftEditors(vaultDraftEditors(dir, currentPath), isCurrent);
      if (!release) return false;
      try {
        if (!isCurrent()) return false;
        return await get().vaultRead(path, force);
      } finally {
        release();
      }
    },
    vaultPeek: (path) => deps.getClient()?.vaultPeek(get().vaultDir, path),
    vaultAsset: (path) => deps.getClient()?.vaultAsset(get().vaultDir, path),
    vaultAppend: (path, text) => deps.getClient()?.vaultAppend(get().vaultDir, path, text) ?? false,
    vaultWrite: async (path, text, baseText, createOnly, dir = get().vaultDir, recreateMissing) => {
      const transport = deps.getClient() ?? deps.getPendingCanvasClient();
      if (!transport) {
        get().notify("Vault connection is offline; note was not sent.");
        return false;
      }
      try {
        const confirmed = await transport.vaultWrite(dir, path, text, baseText, createOnly, recreateMissing);
        if (!confirmed) {
          get().notify(`Vault write sent for ${path}, but this daemon could not confirm it reached disk.`);
        }
        return confirmed;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        get().notify(`Vault save failed: ${detail}`);
        return false;
      }
    },
    vaultCreateAndOpen: async (path, text) => {
      const created = await get().vaultWrite(path, text, undefined, true);
      if (created) await get().vaultRead(path);
      return created;
    },
    vaultWriteAsset: async (path, data, dir) => {
      const d = dir ?? get().vaultDir;
      if (!d) throw new Error("Open a vault before adding attachments.");
      const client = deps.getClient();
      if (!client) throw new Error("Canvas daemon is not connected; attachment was not sent.");
      return client.vaultWriteAsset(d, path, data);
    },
    vaultDelete: async (path) => {
      const connection = deps.getClient();
      if (!connection || !get().vaultDir) {
        get().notify("Vault is not connected; delete was not sent.");
        return false;
      }
      try {
        return await mutateVaultNote(
          { get, set, persist: deps.persistCanvasValue, notify: (text) => get().notify(text) },
          connection,
          path,
          null,
          (conn, dir) => conn.vaultDelete(dir, path),
          () => deps.getClient() === connection,
        );
      } catch (error) {
        get().notify(`Vault delete failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    vaultRename: async (path, newPath) => {
      const { canvasId, activeBoard, vaultDir: dir } = get();
      const connection = deps.getClient();
      if (!connection || !dir) {
        get().notify("Vault is not connected; rename was not sent.");
        return false;
      }
      const session = vaultNoteSession;
      const intent = vaultNavigationIntent;
      try {
        if (!await mutateVaultNote(
          { get, set, persist: deps.persistCanvasValue, notify: (text) => get().notify(text) },
          connection,
          path,
          newPath,
          (conn) => conn.vaultRename(dir, path, newPath),
          () => deps.getClient() === connection && vaultNavigationIntent === intent && vaultNoteSession === session,
        )) return false;
        const current = get();
        if (vaultNavigationIntent === intent && vaultNoteSession === session &&
            current.canvasId === canvasId && current.activeBoard === activeBoard && current.vaultDir === dir &&
            current.vaultFile?.path === path && current.vaultFileRequestPath == null) {
          await current.vaultRead(newPath);
        }
        return true;
      } catch (error) {
        get().notify(`Vault rename failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    vaultGraphReq: () => deps.getClient()?.vaultGraph(get().vaultDir),
    vaultSearch: (query) => deps.getClient()?.vaultSearch(get().vaultDir, query),
    vaultDiscover: () => deps.getClient()?.vaultDiscover(),
    vaultRegister: (dir) => deps.getClient()?.vaultRegister(dir),
    obsidianBridgeInstall: () => {
      const vaultDir = get().vaultDir;
      const client = deps.getClient();
      if (!client || !vaultDir) {
        get().notify("Open a vault before installing Canvas Bridge.");
        return false;
      }
      const sent = client.obsidianBridgeInstall(vaultDir);
      if (!sent) {
        get().notify("This Canvas backend does not support Canvas Bridge yet; restart or update it.");
        return false;
      }
      get().notify("Installing Canvas Bridge files…");
      window.setTimeout(() => get().obsidianBridgeStatus(), 350);
      return true;
    },
    obsidianBridgeStatus: () => {
      const vaultDir = get().vaultDir;
      const client = deps.getClient();
      return Boolean(client && vaultDir && client.obsidianBridgeStatus(vaultDir));
    },
    obsidianBridgeOpen: (path, create = false) => {
      const vaultDir = get().vaultDir;
      const client = deps.getClient();
      if (!client || !vaultDir) {
        get().notify("Open a vault before using Canvas Bridge.");
        return false;
      }
      const id = globalThis.crypto?.randomUUID?.() ?? `bridge-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const commandType = create ? "create_or_open_note" : "open_note";
      const sent = client.obsidianBridgeCommand(vaultDir, id, commandType, path, create);
      if (!sent) {
        get().notify("Canvas Bridge command was not sent; update the Canvas backend or install the bridge first.");
        return false;
      }
      get().notify("Command sent to Obsidian through Canvas Bridge.");
      window.setTimeout(() => get().obsidianBridgeStatus(), 500);
      window.setTimeout(() => get().obsidianBridgeStatus(), 1_500);
      window.setTimeout(() => get().obsidianBridgeStatus(), 3_500);
      return true;
    },
    obsidianBridgeSync: () => {
      const vaultDir = get().vaultDir;
      const client = deps.getClient();
      if (!client || !vaultDir) return false;
      const id = globalThis.crypto?.randomUUID?.() ?? `bridge-sync-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const sent = client.obsidianBridgeCommand(vaultDir, id, "sync_now", undefined, false);
      if (sent) {
        window.setTimeout(() => get().obsidianBridgeStatus(), 500);
        window.setTimeout(() => get().obsidianBridgeStatus(), 2_000);
      }
      return sent;
    },
    setObsidianFollow: (enabled) => {
      try {
        if (enabled) localStorage.setItem("cv-obsidian-follow", "1");
        else localStorage.removeItem("cv-obsidian-follow");
      } catch { /* noop */ }
      set({ obsidianFollow: enabled });
      const activeFile = get().obsidianBridge?.state?.activeFile;
      if (enabled && activeFile && get().vaultFile?.path !== activeFile) void get().vaultOpenNote(activeFile);
    },
    openObsidian: async (path) => {
      const vaultDir = get().vaultDir;
      const client = deps.getClient();
      if (!client || !vaultDir) {
        get().notify("Open a vault before launching Obsidian.");
        return;
      }
      try {
        await client.openObsidian(vaultDir, path);
        get().notify("Opened the note in Obsidian.");
      } catch (error) {
        get().notify(error instanceof Error ? error.message : String(error));
      }
    },
    closeVaultFile: () => {
      vaultNoteSession++;
      pendingVaultRead?.finish(null);
      set({ vaultFile: null, vaultFileRequestPath: null, vaultReadFailure: null });
    },
    resizeMdNode: (id, w, h, persist = true, boardId = get().activeBoard, pos, recordHistory = true) => {
      const entity = { kind: "node" as const, id, board: boardId, nodeKind: "md" as const };
      const before = readLayoutPoint(get(), entity);
      const next = { ...get().mdNodeSizes, [`${boardId}:${id}`]: { w: Math.max(260, w), h: Math.max(180, h) } };
      if (persist) deps.persistCanvasValue("cv-mdnodesizes", get().canvasId, next);
      set({ mdNodeSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
      if (persist && pos) deps.getClient()?.moveNode(id, pos.x, pos.y);
      if (recordHistory) {
        get().recordLayoutTransaction("resize", "note resize", [{
          entity,
          before,
          after: readLayoutPoint(get(), entity),
        }]);
      }
    },
    mdNodeAdd: (path, anchor, at, heading) => {
      const board = get().activeBoard;
      const vaultDir = get().vaultDir || undefined;
      const existing = Object.entries(get().mdNodes[board] ?? {}).find(([id, notePath]) => {
        const boundVault = get().mdNodeVaults[board]?.[id];
        return notePath === path && Boolean(vaultDir && boundVault) && normalizeVaultRoot(boundVault ?? "") === normalizeVaultRoot(vaultDir ?? "");
      })?.[0];
      if (existing) {
        get().requestFocus(existing);
        return;
      }
      const id = `md-${Math.random().toString(16).slice(2, 10)}`;
      const next = { ...get().mdNodes, [board]: { ...(get().mdNodes[board] ?? {}), [id]: path } };
      deps.persistCanvasValue("cv-mdnodes", get().canvasId, next);
      const vaults = { ...get().mdNodeVaults, [board]: { ...(get().mdNodeVaults[board] ?? {}), ...(vaultDir ? { [id]: vaultDir } : {}) } };
      deps.persistCanvasValue("cv-mdnode-vaults", get().canvasId, vaults);
      const contents = { ...get().mdContents };
      delete contents[path];
      set({ mdNodeVaults: vaults, mdContents: contents });
      if (anchor) {
        const a = { ...get().anchors, [board]: { ...(get().anchors[board] ?? {}), [id]: anchor } };
        deps.persistCanvasValue("cv-anchors", get().canvasId, a);
        set({ anchors: a });
      }
      if (heading) {
        const hs = { ...get().mdHeadings, [board]: { ...(get().mdHeadings[board] ?? {}), [id]: heading } };
        localStorage.setItem("cv-mdheadings", JSON.stringify(hs));
        set({ mdHeadings: hs });
      }
      // Echo the position locally the same instant — web nodes already do this;
      // waiting for the daemon's layout replay left pinned notes at the fallback
      // spot until a reload.
      const px = at?.x ?? 300 + Math.random() * 200;
      const py = at?.y ?? 140 + Math.random() * 160;
      set({ mdNodes: next, positions: { ...get().positions, [id]: { x: px, y: py } } });
      deps.getClient()?.moveNode(id, px, py);
      deps.getClient()?.vaultPeek(get().vaultDir, path);
      // Pinning a note is an explicit user action — the card must surface
      // above the board instead of landing underneath existing agent cards,
      // same as panel/term cards already do.
      get().bringCardToFront(id);
    },
    prepareMdNodeRemoval: (id) => {
      const { canvasId, activeBoard: board, vaultDir, mdNodes, mdNodeVaults } = get();
      const pin = vaultPinDraft(canvasId, board, id);
      if (!pin?.isDirty()) return true;
      const isCurrent = () => {
        const state = get();
        return state.canvasId === canvasId && state.activeBoard === board && state.vaultDir === vaultDir &&
          state.mdNodes[board]?.[id] === mdNodes[board]?.[id] &&
          state.mdNodeVaults[board]?.[id] === mdNodeVaults[board]?.[id] && vaultPinDraft(canvasId, board, id) === pin;
      };
      return pin.save(isCurrent).catch(() => false).then((saved) => {
        if (saved && isCurrent() && !pin.isDirty()) return true;
        get().notify("Pin left on the board. Save or cancel its Vault draft before removing it.");
        return false;
      });
    },
    mdNodeRemove: (id) => {
      const { activeBoard: board, canvasId, vaultDir } = get();
      const remove = (approved: boolean) => {
        if (!approved || get().activeBoard !== board || get().canvasId !== canvasId || get().vaultDir !== vaultDir) return;
        for (const read of pendingPinReads.values()) {
          if (read.canvasId === canvasId && read.board === board && read.pin === id) read.finish(null);
        }
        const m = { ...(get().mdNodes[board] ?? {}) };
        delete m[id];
        const next = { ...get().mdNodes, [board]: m };
        deps.persistCanvasValue("cv-mdnodes", canvasId, next);
        const vaults = { ...(get().mdNodeVaults[board] ?? {}) };
        delete vaults[id];
        const nextVaults = { ...get().mdNodeVaults, [board]: vaults };
        deps.persistCanvasValue("cv-mdnode-vaults", canvasId, nextVaults);
        set({ mdNodes: next, mdNodeVaults: nextVaults });
      };
      const approved = get().prepareMdNodeRemoval(id);
      if (typeof approved === "boolean") remove(approved);
      else void approved.then(remove);
    },
    mdNodeBindVault: async (id) => {
      const { activeBoard: board, canvasId, vaultDir: dir, mdNodes, mdNodeVaults } = get();
      const path = mdNodes[board]?.[id];
      if (!dir || !path) return false;
      const binding = mdNodeVaults[board]?.[id];
      if ([...pendingPinReads.values()].some((read) => read.canvasId === canvasId && read.board === board && read.pin === id)) return false;

      const requestId = globalThis.crypto?.randomUUID?.() ?? `pin-read-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      return new Promise<boolean>((resolve) => {
        const finish = (text: string | null, error?: string | null) => {
          if (!pendingPinReads.delete(requestId)) return;
          window.clearTimeout(timeout);
          const current = get();
          if (current.canvasId !== canvasId || current.activeBoard !== board || current.vaultDir !== dir ||
            current.mdNodes[board]?.[id] !== path || current.mdNodeVaults[board]?.[id] !== binding) {
            resolve(false);
            return;
          }
          if (text === null) {
            if (error) current.notify(`Could not bind ${path} to ${dir}: ${error}`);
            resolve(false);
            return;
          }
          const nextVaults = { ...current.mdNodeVaults, [board]: { ...(current.mdNodeVaults[board] ?? {}), [id]: dir } };
          deps.persistCanvasValue("cv-mdnode-vaults", canvasId, nextVaults);
          set({ mdNodeVaults: nextVaults, mdContents: { ...current.mdContents, [path]: text } });
          resolve(true);
        };
        const timeout = window.setTimeout(() => finish(null, "Timed out reading the note."), 10_000);
        pendingPinReads.set(requestId, { canvasId, board, pin: id, dir, path, finish });
        if (!deps.getClient()?.vaultRead(dir, path, requestId)) finish(null, "Canvas is offline; note could not be read.");
      });
    },
  };
}

let vaultNoteSession = 0;
let vaultNavigationIntent = 0;

/** Current vault-editor session counter. Board/canvas switches and note
 * closes bump it so stale async reads and draft saves lose their guard. */
export function vaultSessionNow(): number {
  return vaultNoteSession;
}

/** Invalidate every in-flight vault read: bump the editor session and
 * release the pending note read so superseded guards stop matching. */
export function invalidateVaultReads(): void {
  vaultNoteSession++;
  pendingVaultRead?.finish(null);
}

/** Fail every pending vault read/listing because the connection dropped. */
export function failPendingVaultReads(): void {
  pendingVaultListing?.finish(null, "Connection closed before the vault was listed.");
  pendingVaultRead?.finish(null, "Connection closed before the note was read.");
  for (const read of pendingPinReads.values()) read.finish(null, "Connection closed before the note was read.");
}

export function pendingVaultListingState() {
  return pendingVaultListing;
}

export function pendingVaultReadState() {
  return pendingVaultRead;
}

export function vaultPinRead(requestId: string) {
  return pendingPinReads.get(requestId);
}
let pendingVaultListing: {
  id: string;
  dir: string;
  finish: (entries: string[] | null, error?: string | null) => void;
} | null = null;
let pendingVaultRead: {
  id: string;
  dir: string;
  path: string;
  result: Promise<boolean>;
  finish: (text: string | null, error?: string | null) => void;
} | null = null;
const pendingPinReads = new Map<string, {
  canvasId: string | null;
  board: string;
  pin: string;
  dir: string;
  path: string;
  finish: (text: string | null, error?: string | null) => void;
}>();
