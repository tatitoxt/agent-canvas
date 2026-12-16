const STORAGE_PREFIX = "cv-coordinator-receipt:";
const TRACKING_WINDOW_MS = 24 * 60 * 60_000;
const MAX_PENDING_RECEIPTS = 128;

type PendingReceipt = {
  requestId: string;
  agentId: string;
  boardId: string;
  label: string;
  expiresAt: number;
  unconfirmedReported?: boolean;
};

const canvasPrefix = (canvasId: string) => `${STORAGE_PREFIX}${encodeURIComponent(canvasId)}:`;
const storageKey = (canvasId: string, requestId: string) => `${canvasPrefix(canvasId)}${encodeURIComponent(requestId)}`;

export function pendingCoordinatorReceipts(canvasId: string, now = Date.now()): PendingReceipt[] {
  try {
    const prefix = canvasPrefix(canvasId);
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
    const pending: PendingReceipt[] = [];
    for (const key of keys) {
      if (!key?.startsWith(prefix)) continue;
      try {
        const item: PendingReceipt | null = JSON.parse(localStorage.getItem(key) ?? "null");
        if (item && typeof item.requestId === "string" && typeof item.agentId === "string" &&
          typeof item.boardId === "string" && typeof item.label === "string" &&
          Number.isFinite(item.expiresAt) && item.expiresAt > now && key === storageKey(canvasId, item.requestId)) {
          pending.push(item);
          continue;
        }
      } catch { /* A damaged entry cannot identify a terminal. */ }
      localStorage.removeItem(key);
    }
    pending.sort((a, b) => a.expiresAt - b.expiresAt);
    const excess = Math.max(0, pending.length - MAX_PENDING_RECEIPTS);
    for (const item of pending.slice(0, excess)) forgetCoordinatorReceipt(canvasId, item.requestId);
    return pending.slice(excess);
  } catch { return []; }
}

export function rememberCoordinatorReceipt(canvasId: string, input: Omit<PendingReceipt, "expiresAt" | "unconfirmedReported">): boolean {
  try {
    const now = Date.now();
    localStorage.setItem(storageKey(canvasId, input.requestId), JSON.stringify({
      ...input, expiresAt: now + TRACKING_WINDOW_MS,
    }));
    pendingCoordinatorReceipts(canvasId, now);
    return true;
  } catch { return false; }
}

export function markCoordinatorUnconfirmed(canvasId: string, requestId: string) {
  try {
    const key = storageKey(canvasId, requestId);
    const raw = localStorage.getItem(key);
    if (raw) localStorage.setItem(key, JSON.stringify({ ...JSON.parse(raw), unconfirmedReported: true }));
  } catch { /* A later snapshot can report it again if storage is unavailable. */ }
}

export function forgetCoordinatorReceipt(canvasId: string, requestId: string) {
  try { localStorage.removeItem(storageKey(canvasId, requestId)); } catch { /* Ignore unavailable storage. */ }
}

const inFlightInputs = new Set<string>();
const inputKey = (canvasId: string, agentId: string) => `${canvasId}:${agentId}`;

export function coordinatorInputInFlight(canvasId: string, agentId: string): boolean {
  return inFlightInputs.has(inputKey(canvasId, agentId));
}

export function claimCoordinatorInput(canvasId: string, agentId: string): boolean {
  const key = inputKey(canvasId, agentId);
  if (inFlightInputs.has(key)) return false;
  inFlightInputs.add(key);
  return true;
}

export function releaseCoordinatorInput(canvasId: string, agentId: string) {
  inFlightInputs.delete(inputKey(canvasId, agentId));
}

export type HeldInputResolution = "approved" | "denied" | "unconfirmed";

type HeldInputWatch = {
  startWatch: () => void;
  resolve?: (resolution: HeldInputResolution) => void;
};

const heldInputWatchers = new Map<string, HeldInputWatch>();

export function holdCoordinatorInputWatch(canvasId: string, agentId: string, startWatch: () => void, resolve?: (resolution: HeldInputResolution) => void) {
  heldInputWatchers.set(inputKey(canvasId, agentId), { startWatch, resolve });
}

export function takeCoordinatorInputWatch(canvasId: string, agentId: string): HeldInputWatch | undefined {
  const key = inputKey(canvasId, agentId);
  const watch = heldInputWatchers.get(key);
  heldInputWatchers.delete(key);
  return watch;
}
