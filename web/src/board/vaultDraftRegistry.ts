export type VaultDraftSave = () => Promise<boolean>;

export type VaultDraftRegistration = {
  panelId: string;
  path: string;
  save: VaultDraftSave;
  draft: () => string | null;
  discard: () => void;
  reload: () => void;
  setTransitioning: (locked: boolean) => void;
};

export const vaultDraftSavers = new Map<symbol, VaultDraftRegistration>();

/** Persist every open source editor before its card is removed from the tree.
 * A failed or conflicting write keeps the card mounted so its draft survives. */
export async function saveVaultDraftsBeforeUnmount(panelIds: string | string[]): Promise<boolean> {
  const ids = new Set(Array.isArray(panelIds) ? panelIds : [panelIds]);
  const editors = [...vaultDraftSavers.values()].filter((editor) => ids.has(editor.panelId));
  for (const editor of editors) {
    if (!(await editor.save())) return false;
  }
  return true;
}
