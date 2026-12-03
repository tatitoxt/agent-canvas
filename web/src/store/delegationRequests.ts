type DexDispatchEvidence = "unknown" | "recorded";

export type PendingDelegationRequest = {
  from: string;
  name: string;
  position?: { x: number; y: number };
  purpose?: "handoff" | "replay" | "parallel";
  retryCommand?: string;
  canvasId?: string | null;
  interruption?: "waiting" | DexDispatchEvidence;
  restoredFromStorage?: boolean;
  expiresAt: number;
};

export type LegacyDelegationRequestMatch = PendingDelegationRequest & { requestId: string };

const requests = new Map<string, PendingDelegationRequest>();
export const DELEGATION_REQUEST_TTL_MS = 120_000;
export const PARALLEL_RETRY_HINT_TTL_MS = 24 * 60 * 60_000;
const MAX_PARALLEL_RETRY_HINTS = 512;
const retryHints = new Map<string, { command: string; expiresAt: number }>();
const REMEMBERED_DISPATCH_TTL_MS = 24 * 60 * 60_000;
const MAX_REMEMBERED_DISPATCHES = 128;

type RememberedDispatch = Pick<PendingDelegationRequest, "from" | "name" | "purpose" | "expiresAt"> & {
  requestId: string;
  evidence?: DexDispatchEvidence;
};

function dispatchStoragePrefix(canvasId: string) {
  return `cv-dex-dispatches:${encodeURIComponent(canvasId)}:`;
}

function readRememberedDispatches(canvasId: string, now: number): RememberedDispatch[] {
  const prefix = dispatchStoragePrefix(canvasId);
  const active: Array<{ key: string; row: RememberedDispatch }> = [];
  try {
    // Scan the keys first. Removing expired entries during indexed iteration
    // would skip some entries. Each writer owns only its request's key.
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
    for (const key of keys) {
      if (!key?.startsWith(prefix)) continue;
      try {
        const row: RememberedDispatch = JSON.parse(localStorage.getItem(key) ?? "null");
        if (row && typeof row.requestId === "string" && typeof row.from === "string" &&
            typeof row.name === "string" && (row.purpose === "parallel" || row.purpose === "handoff") &&
            typeof row.expiresAt === "number" && row.expiresAt > now &&
            key === prefix + encodeURIComponent(row.requestId)) {
          active.push({ key, row });
        } else {
          localStorage.removeItem(key);
        }
      } catch { /* Another window may have removed the key. */ }
    }
    active.sort((a, b) => a.row.expiresAt - b.row.expiresAt);
    for (const { key } of active.slice(0, Math.max(0, active.length - MAX_REMEMBERED_DISPATCHES))) {
      localStorage.removeItem(key);
    }
  } catch { /* The active window can still reconcile in memory. */ }
  return active.slice(-MAX_REMEMBERED_DISPATCHES).map(({ row }) => row);
}

export function forgetRememberedDexDispatch(canvasId: string | null, requestId?: string) {
  if (!canvasId || !requestId) return;
  try { localStorage.removeItem(dispatchStoragePrefix(canvasId) + encodeURIComponent(requestId)); } catch { /* noop */ }
}

export function restoreRememberedDexDispatches(canvasId: string, now = Date.now()) {
  const rows = readRememberedDispatches(canvasId, now);
  for (const { requestId, from, name, purpose, expiresAt, evidence } of rows) {
    const active = requests.get(requestId);
    if (active && active.expiresAt > now) continue;
    const interruption = evidence === "recorded" || evidence === "unknown" ? evidence : "waiting";
    requests.set(requestId, { from, name, purpose, expiresAt, canvasId, interruption, restoredFromStorage: true });
  }
}

/** Report new evidence once. A later snapshot may omit a recorded claim. */
export function noteDexDispatchEvidence(
  canvasId: string | null,
  requestId: string,
  from: string,
  evidence: DexDispatchEvidence,
  now = Date.now(),
) {
  const pending = requests.get(requestId);
  if (!pending || pending.expiresAt <= now || pending.canvasId !== canvasId || pending.from !== from) return;
  if (pending.interruption === evidence || pending.interruption === "recorded") return;
  if (evidence === "unknown" && pending.interruption === undefined) return;

  pending.interruption = evidence;
  if (evidence === "recorded") {
    delete pending.retryCommand;
    clearParallelRetryHint(requestId);
  }
  if (canvasId) {
    try {
      const key = dispatchStoragePrefix(canvasId) + encodeURIComponent(requestId);
      const row: RememberedDispatch | null = JSON.parse(localStorage.getItem(key) ?? "null");
      if (row?.requestId === requestId && row.from === from && row.expiresAt > now && row.evidence !== "recorded") {
        localStorage.setItem(key, JSON.stringify({ ...row, evidence }));
      }
    } catch { /* Keep the current evidence in memory when storage is unavailable. */ }
  }
  return pending;
}

export function markDelegationUncertain(canvasId: string | null, requestId: string, from: string, now = Date.now()) {
  if (canvasId) restoreRememberedDexDispatches(canvasId, now);
  const pending = requests.get(requestId);
  if (!pending || pending.expiresAt <= now || pending.canvasId !== canvasId || pending.from !== from) return;
  if (pending.purpose !== "parallel" && pending.purpose !== "handoff") return takeDelegationRequest(requestId, now);
  return noteDexDispatchEvidence(canvasId, requestId, from, "recorded", now);
}

/** Keep parallel spawn failures actionable without retrying accepted workers. */
export function parallelRetryHint(request: PendingDelegationRequest | undefined): string {
  return request?.purpose === "parallel" && request.retryCommand
    ? ` Retry only this worker with: ${request.retryCommand}`
    : "";
}

export function takeParallelRetryCommand(requestId?: string, now = Date.now()): string | undefined {
  if (!requestId) return undefined;
  const pending = retryHints.get(requestId);
  retryHints.delete(requestId);
  return pending && pending.expiresAt > now ? pending.command : undefined;
}

export function clearParallelRetryHint(requestId?: string) {
  if (requestId) retryHints.delete(requestId);
}

export function rememberDelegationRequest(
  requestId: string,
  request: Omit<PendingDelegationRequest, "expiresAt">,
  now = Date.now(),
) {
  for (const [id, pending] of requests) {
    if (pending.expiresAt <= now) requests.delete(id);
  }
  for (const [id, pending] of retryHints) {
    if (pending.expiresAt <= now) retryHints.delete(id);
  }
  if (request.purpose === "parallel" && request.retryCommand) {
    retryHints.delete(requestId);
    while (retryHints.size >= MAX_PARALLEL_RETRY_HINTS) {
      const oldest = retryHints.keys().next().value;
      if (oldest === undefined) break;
      retryHints.delete(oldest);
    }
    retryHints.set(requestId, { command: request.retryCommand, expiresAt: now + PARALLEL_RETRY_HINT_TTL_MS });
  }
  requests.set(requestId, { ...request, expiresAt: now + DELEGATION_REQUEST_TTL_MS });
  const { canvasId, from, name, purpose } = request;
  if (canvasId && (purpose === "parallel" || purpose === "handoff")) {
    try {
      localStorage.setItem(dispatchStoragePrefix(canvasId) + encodeURIComponent(requestId),
        JSON.stringify({ requestId, from, name, purpose, expiresAt: now + REMEMBERED_DISPATCH_TTL_MS }));
      readRememberedDispatches(canvasId, now);
    } catch { /* The active window can still reconcile in memory. */ }
  }
}

export function takeDelegationRequest(requestId?: string, now = Date.now()) {
  if (!requestId) return undefined;
  const pending = requests.get(requestId);
  requests.delete(requestId);
  return pending && pending.expiresAt > now ? pending : undefined;
}

/** Report each disconnect once and revisit dispatch evidence in later snapshots. */
export function interruptedDexDelegations(canvasId: string | null, phase: "disconnect" | "snapshot", now = Date.now()) {
  if (phase === "snapshot" && canvasId) restoreRememberedDexDispatches(canvasId, now);
  const matches: LegacyDelegationRequestMatch[] = [];
  for (const [requestId, pending] of requests) {
    if (pending.expiresAt <= now) {
      requests.delete(requestId);
      continue;
    }
    if (pending.canvasId !== canvasId || (pending.purpose !== "parallel" && pending.purpose !== "handoff")) continue;
    if (phase === "disconnect") {
      if (pending.interruption !== undefined) continue;
      pending.interruption = "waiting";
    }
    matches.push({ ...pending, requestId });
  }
  return matches;
}

/** A pre-correlation daemon omits request_id on success; recover a pending
 * placement by the stable parent/name pair when that legacy event arrives. */
export function takeLegacyDelegationRequest(from: string, name: string, now = Date.now(), canvasId?: string | null): LegacyDelegationRequestMatch | undefined {
  let match: [string, PendingDelegationRequest] | undefined;
  for (const [requestId, pending] of requests) {
    if (pending.expiresAt <= now) {
      requests.delete(requestId);
      continue;
    }
    // A recovered record must be verified by ID, never by the legacy name heuristic.
    if (!pending.restoredFromStorage && pending.canvasId === canvasId &&
        pending.from === from && pending.name.toLowerCase() === name.toLowerCase()) {
      if (match) return undefined;
      match = [requestId, pending];
    }
  }
  if (!match) return undefined;
  requests.delete(match[0]);
  return { ...match[1], requestId: match[0] };
}

