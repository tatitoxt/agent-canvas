export type VaultDraftSave = () => Promise<boolean>;
export type ReleaseVaultDrafts = () => void;

export type VaultDraftRegistration = {
  panelId: string;
  vaultDir: string;
  path: string;
  save: VaultDraftSave;
  draft: () => string | null;
  discard: () => void;
  reload: (freshText: string) => void;
  acquire: () => ReleaseVaultDrafts;
};

export const vaultDraftSavers = new Map<symbol, VaultDraftRegistration>();

export const pinnedVaultDrafts = new Map<symbol, {
  id: string;
  canvasId: string | null;
  boardId: string;
  isDirty: () => boolean;
  save: (isCurrent?: () => boolean) => Promise<boolean>;
}>();

export function vaultPinDraft(canvasId: string | null, boardId: string, id: string) {
  return [...pinnedVaultDrafts.values()].find((pin) => pin.canvasId === canvasId && pin.boardId === boardId && pin.id === id);
}

export function hasDirtyVaultPins(canvasId: string | null, boardId: string): boolean {
  return [...pinnedVaultDrafts.values()].some((pin) => pin.canvasId === canvasId && pin.boardId === boardId && pin.isDirty());
}

export function hasDirtyWindowVaultDrafts(): boolean {
  return [...vaultDraftSavers.values()].some((editor) => editor.draft() !== null) ||
    [...pinnedVaultDrafts.values()].some((pin) => pin.isDirty());
}

export async function saveWindowVaultDrafts(): Promise<ReleaseVaultDrafts | null> {
  const pins = [...pinnedVaultDrafts.values()];
  const release = await saveVaultDraftEditors([...vaultDraftSavers.values()]);
  if (!release) return null;
  let saved = false;
  try {
    for (const pin of pins) {
      if (pin.isDirty() && !await pin.save()) return null;
    }
    saved = true;
    return release;
  } finally {
    if (!saved) release();
  }
}

export function createVaultDraftLock(onChange: (locked: boolean) => void) {
  const owners = new Set<symbol>();
  let active = true;
  return {
    acquire(): ReleaseVaultDrafts {
      if (!active) return () => {};
      const owner = Symbol();
      owners.add(owner);
      if (owners.size === 1) onChange(true);
      return () => {
        if (owners.delete(owner) && owners.size === 0) onChange(false);
      };
    },
    dispose() {
      active = false;
      owners.clear();
    },
  };
}

export function vaultDraftEditors(dir: string, path: string | undefined): VaultDraftRegistration[] {
  return [...vaultDraftSavers.values()].filter((editor) => editor.vaultDir === dir && editor.path === path);
}

export function acquireVaultDraftEditors(editors: VaultDraftRegistration[]): ReleaseVaultDrafts {
  const releases = editors.map((editor) => editor.acquire());
  return () => { for (const release of releases) release(); };
}

export function isVaultDraftRegistered(editor: VaultDraftRegistration): boolean {
  return [...vaultDraftSavers.values()].includes(editor);
}

/** Persist every open source editor before its card is removed from the tree.
 * A failed or conflicting write keeps the card mounted so its draft survives. */
export function saveVaultDraftsBeforeUnmount(panelIds: string | string[]): Promise<ReleaseVaultDrafts | null> {
  const ids = new Set(Array.isArray(panelIds) ? panelIds : [panelIds]);
  const editors = [...vaultDraftSavers.values()].filter((editor) => ids.has(editor.panelId));
  return saveVaultDraftEditors(editors);
}

/** Lock every affected editor up front so sequential saves cannot accept edits. */
export async function saveVaultDraftEditors(editors: VaultDraftRegistration[], isCurrent = () => true): Promise<ReleaseVaultDrafts | null> {
  const release = acquireVaultDraftEditors(editors);
  let saved = false;
  try {
    for (const editor of editors) {
      if (!isCurrent() || !await editor.save()) return null;
    }
    saved = true;
    return release;
  } finally {
    if (!saved) release();
  }
}
