export type VaultDraftSave = () => Promise<boolean>;

export type VaultDraftRegistration = {
  panelId: string;
  path: string;
  save: VaultDraftSave;
  draft: () => string | null;
  discard: () => void;
  reload: (freshText?: string) => void;
  setTransitioning: (locked: boolean) => void;
};

export const vaultDraftSavers = new Map<symbol, VaultDraftRegistration>();
const reloadAfterRead = new Set<string>();

export function requestVaultDraftReload(path: string): void { reloadAfterRead.add(path); }

export function finishVaultDraftReload(path: string, freshText?: string): void {
  if (!reloadAfterRead.delete(path)) return;
  for (const editor of vaultDraftSavers.values()) {
    if (editor.path !== path) continue;
    if (freshText !== undefined) editor.reload(freshText);
    editor.setTransitioning(false);
  }
}

/** Persist every open source editor before its card is removed from the tree.
 * A failed or conflicting write keeps the card mounted so its draft survives. */
export async function saveVaultDraftsBeforeUnmount(panelIds: string | string[]): Promise<boolean> {
  const ids = new Set(Array.isArray(panelIds) ? panelIds : [panelIds]);
  const editors = [...vaultDraftSavers.values()].filter((editor) => ids.has(editor.panelId));
  return saveVaultDraftEditors(editors);
}

/** Lock every affected editor up front so sequential saves cannot accept edits. */
export async function saveVaultDraftEditors(editors: VaultDraftRegistration[]): Promise<boolean> {
  for (const editor of editors) editor.setTransitioning(true);
  for (const editor of editors) {
    if (!(await editor.save())) {
      for (const pending of editors) pending.setTransitioning(false);
      return false;
    }
  }
  return true;
}

export function unlockVaultDrafts(panelIds: string | string[]): void {
  const ids = new Set(Array.isArray(panelIds) ? panelIds : [panelIds]);
  for (const editor of vaultDraftSavers.values()) {
    if (ids.has(editor.panelId)) editor.setTransitioning(false);
  }
}
