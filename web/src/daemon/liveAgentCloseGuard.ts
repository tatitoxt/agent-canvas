export type CloseRequest = { preventDefault(): void };

type GuardOptions = {
  subscribe: (handler: (event: CloseRequest) => void | Promise<void>) => Promise<() => void>;
  getAgentStatuses: () => string[];
  confirmClose: (activeCount: number) => Promise<boolean>;
  close: () => Promise<void>;
  drafts?: {
    isDirty: () => boolean;
    save: () => Promise<(() => void) | null>;
    onSaveFailed: () => void;
  };
};

/** Keeps the window open while terminal sessions or unsaved Vault drafts need attention. */
export async function registerLiveAgentCloseGuard({
  subscribe,
  getAgentStatuses,
  confirmClose,
  close,
  drafts,
}: GuardOptions): Promise<() => void> {
  let closeConfirmed = false;
  let closing = false;
  return subscribe(async (event) => {
    if (closeConfirmed) return;
    const activeCount = getAgentStatuses().filter((status) => status !== "exited").length;
    if (!closing && activeCount === 0 && !drafts?.isDirty()) return;

    // Tauri requires preventDefault before the handler awaits anything.
    event.preventDefault();
    if (closing) return;

    closing = true;
    let release: (() => void) | null = null;
    try {
      if (activeCount > 0 && !(await confirmClose(activeCount))) return;
      if (drafts?.isDirty()) {
        try {
          release = await drafts.save();
        } catch {
          drafts.onSaveFailed();
          return;
        }
        if (!release || drafts.isDirty()) {
          drafts.onSaveFailed();
          return;
        }
      }
      closeConfirmed = true;
      try {
        await close();
      } catch (error) {
        closeConfirmed = false;
        throw error;
      }
    } finally {
      release?.();
      closing = false;
    }
  });
}
