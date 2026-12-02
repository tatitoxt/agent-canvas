export type CloseRequest = { preventDefault(): void };

type GuardOptions = {
  subscribe: (handler: (event: CloseRequest) => void | Promise<void>) => Promise<() => void>;
  getAgentStatuses: () => string[];
  confirmClose: (activeCount: number) => Promise<boolean>;
  close: () => Promise<void>;
};

/** Prevents losing the only visible handle to live terminal sessions on app close. */
export async function registerLiveAgentCloseGuard({
  subscribe,
  getAgentStatuses,
  confirmClose,
  close,
}: GuardOptions): Promise<() => void> {
  let closeConfirmed = false;
  return subscribe(async (event) => {
    if (closeConfirmed) return;
    const activeCount = getAgentStatuses().filter((status) => status !== "exited").length;
    if (activeCount === 0) return;

    // Tauri requires preventDefault before the handler awaits anything.
    event.preventDefault();
    if (!(await confirmClose(activeCount))) return;

    closeConfirmed = true;
    await close();
  });
}
