import { create } from "zustand";
import { isTauri } from "../daemon/tauriClient";
import { hasDirtyWindowVaultDrafts, saveWindowVaultDrafts } from "../board/vaultDraftRegistry";

/** The updater swaps or restarts the binary outside the window close
 * guard, so Vault drafts must be flushed before both install (Windows
 * exits mid-flow) and relaunch. Mirrors the close guard: returns the
 * draft-lock release on success — the caller releases it only when the
 * exit never happens, so a failed update leaves editing untouched. */
async function flushVaultDrafts(): Promise<(() => void) | null | "unsaved"> {
  if (!hasDirtyWindowVaultDrafts()) return null;
  const release = await saveWindowVaultDrafts();
  if (!release || hasDirtyWindowVaultDrafts()) {
    release?.();
    return "unsaved";
  }
  return release;
}

/** Desktop auto-updater state. The web client never runs this — every
 * check short-circuits outside the Tauri shell. The user stays in control:
 * launch only *checks*; downloading, installing and restarting are
 * explicit button presses in Settings. */
export type UpdateStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "up-to-date" }
  | { kind: "available"; version: string; notes: string; date: string }
  | { kind: "downloading"; version: string; received: number; total: number | null }
  | { kind: "ready"; version: string }
  | { kind: "error"; message: string };

type UpdaterStore = {
  status: UpdateStatus;
  /** Transient, non-destructive message (e.g. a blocked draft save) —
   * unlike an `error` status it never hides the actionable state. */
  notice: string | null;
  check: () => Promise<void>;
  install: () => Promise<void>;
  restart: () => Promise<void>;
};

type UpdateHandle = {
  version: string;
  body?: string;
  date?: string;
  downloadAndInstall: (
    onProgress?: (event: { event: string; data: { chunkLength?: number; contentLength?: number } }) => void,
  ) => Promise<void>;
  close?: () => Promise<void>;
};

let pending: UpdateHandle | null = null;

export const useUpdater = create<UpdaterStore>((set, get) => ({
  status: { kind: "idle" },
  notice: null,

  check: async () => {
    if (!isTauri() || get().status.kind === "checking" || get().status.kind === "downloading") return;
    set({ status: { kind: "checking" } });
    try {
      const { check } = await import("@tauri-apps/plugin-updater");
      const update = (await check()) as UpdateHandle | null;
      if (!update) {
        pending = null;
        set({ status: { kind: "up-to-date" } });
        return;
      }
      pending = update;
      set({
        status: {
          kind: "available",
          version: update.version,
          notes: update.body ?? "",
          date: update.date ?? "",
        },
      });
    } catch (error) {
      set({ status: { kind: "error", message: error instanceof Error ? error.message : String(error) } });
    }
  },

  install: async () => {
    const status = get().status;
    if (!isTauri() || status.kind !== "available" || !pending) return;
    const version = status.version;
    const release = await flushVaultDrafts();
    if (release === "unsaved") {
      set({ notice: "Vault drafts could not be saved — save or cancel them before updating." });
      return;
    }
    set({ notice: null });
    let received = 0;
    set({ status: { kind: "downloading", version, received: 0, total: null } });
    try {
      await pending.downloadAndInstall((event) => {
        if (event.event === "Started") {
          received = 0;
          set({ status: { kind: "downloading", version, received: 0, total: event.data.contentLength ?? null } });
        } else if (event.event === "Progress") {
          received += event.data.chunkLength ?? 0;
          const current = get().status;
          if (current.kind === "downloading") {
            set({ status: { kind: "downloading", version, received, total: current.total } });
          }
        }
      });
      set({ status: { kind: "ready", version } });
      // The update only applies on restart — which may be much later.
      // Release the draft locks so editors stay writable meanwhile;
      // restart() flushes again before exiting.
      release?.();
    } catch (error) {
      release?.();
      set({ status: { kind: "error", message: error instanceof Error ? error.message : String(error) } });
    }
  },

  restart: async () => {
    if (!isTauri()) return;
    const release = await flushVaultDrafts();
    if (release === "unsaved") {
      set({ notice: "Vault drafts could not be saved — save or cancel them, then restart again." });
      return;
    }
    set({ notice: null });
    try {
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (error) {
      release?.();
      set({ status: { kind: "error", message: error instanceof Error ? error.message : String(error) } });
    }
  },
}));

/** One launch-time check per app start. Silent — failures surface only in
 * the Settings section, never as a toast on boot. */
export function checkForUpdatesOnLaunch(onAvailable: (version: string) => void): void {
  if (!isTauri()) return;
  const timer = setTimeout(() => {
    void useUpdater
      .getState()
      .check()
      .then(() => {
        const status = useUpdater.getState().status;
        if (status.kind === "available") onAvailable(status.version);
      });
    // Small delay so first paint and daemon connect win the event loop.
  }, 4000);
  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", () => clearTimeout(timer), { once: true });
  }
}
