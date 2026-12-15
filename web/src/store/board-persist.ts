/* Canvas persistence + thread log helpers — pure module functions extracted
 * from board.ts. localStorage keys are namespaced per canvas so repositories
 * sharing a browser never inherit each other's board state. */

// useBoard is circular here (board.ts composes slices that persist through
// these helpers), so the storage-full warning reaches the store through a
// registered hook instead of a runtime import.
let storageWarningHook: (() => void) | null = null;
export function setCanvasStorageWarningHook(fn: () => void) {
  storageWarningHook = fn;
}

import type { BoardState } from "./board";

/** Monday (YYYY-MM-DD, local time) of the ISO week containing `d`. */
export function isoWeek(d = new Date()): string {
  const x = new Date(d);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`;
}

export type AcctLedger = {
  week: string;
  bytes: Record<string, number>;
  /** key → bitmask of milestones already toasted this week. */
  fired: Record<string, number>;
  /** key → weekly cap in KB (unset → DEFAULT_WEEK_CAP_KB). */
  caps: Record<string, number>;
};

export const ACCT_LEDGER_KEY = "cv-acct-usage-v1";

export function blankLedger(): AcctLedger {
  return { week: isoWeek(), bytes: {}, fired: {}, caps: {} };
}

export function normalizeLedger(value: AcctLedger): AcctLedger {
  const blank = blankLedger();
  const l = { ...blank, ...value };
  l.bytes ??= {};
  l.fired ??= {};
  l.caps ??= {};
  if (l.week !== isoWeek()) {
    l.week = isoWeek();
    l.bytes = {};
    l.fired = {};
  }
  return l;
}

const ledgerFlushAt = new Map<string, number>();
export function saveLedger(l: AcctLedger, force = false, key: string | null = ACCT_LEDGER_KEY) {
  if (!key) return;
  const now = Date.now();
  if (!force && now - (ledgerFlushAt.get(key) ?? 0) < 1500) return;
  ledgerFlushAt.set(key, now);
  try {
    localStorage.setItem(key, JSON.stringify(l));
  } catch {
    /* storage full or private mode — metering stays in-memory */
  }
}

export type ThreadLine = { role: "you" | "thread"; text: string; agentId?: string; coordinatorReceiptId?: string };
export const THREAD_KEY = "cv-thread-log";
export const ORCHESTRATORS_KEY = "canvas:orchestrators";
export const DISMISSED_RETURNS_KEY = "cv-inbox-dismissed-returns";
export const DISMISSED_RECOVERY_BACKUPS_KEY = "cv-dismissed-recovery-backups";
export const threadKeyForCanvas = (canvasId: string | null | undefined) =>
  canvasId ? `${THREAD_KEY}:${encodeURIComponent(canvasId)}` : null;
const MAX_THREAD_LINES = 60;
const MAX_THREAD_LINE_CHARS = 24_000;
const MAX_THREAD_STORAGE_CHARS = 400_000;
const THREAD_HISTORY_TRUNCATED_NOTICE = "Older Clave messages were omitted from saved history to fit local storage limits.";

function threadLineForStorage(line: ThreadLine): ThreadLine {
  if (line.text.length <= MAX_THREAD_LINE_CHARS) return line;
  const half = Math.floor((MAX_THREAD_LINE_CHARS - 48) / 2);
  let head = line.text.slice(0, half);
  let tail = line.text.slice(-half);
  const headEnd = head.charCodeAt(head.length - 1);
  const tailStart = tail.charCodeAt(0);
  if (headEnd >= 0xd800 && headEnd <= 0xdbff) head = head.slice(0, -1);
  if (tailStart >= 0xdc00 && tailStart <= 0xdfff) tail = tail.slice(1);
  return {
    ...line,
    text: `${head}\n… middle omitted from saved thread history …\n${tail}`,
  };
}

export function loadThreadLog(key = THREAD_KEY): ThreadLine[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(v)) return [];
    return v
      .filter((line): line is ThreadLine =>
        !!line && typeof line === "object" &&
        (line.role === "you" || line.role === "thread") &&
        typeof line.text === "string" &&
        (line.agentId === undefined || typeof line.agentId === "string") &&
        (line.coordinatorReceiptId === undefined || typeof line.coordinatorReceiptId === "string"),
      )
      .slice(-MAX_THREAD_LINES);
  } catch {
    return [];
  }
}

export function loadThreadLogForCanvas(
  canvasId: string | null,
  previousCanvasId: string | null,
  currentLog: ThreadLine[],
): ThreadLine[] {
  if (!canvasId) return currentLog;
  const key = threadKeyForCanvas(canvasId);
  if (!key) return currentLog;
  if (canvasId === previousCanvasId) return currentLog;
  const pendingLog = previousCanvasId === null ? currentLog : [];
  try {
    const existing = localStorage.getItem(key);
    const legacy = localStorage.getItem(THREAD_KEY);
    let thread = existing === null && legacy !== null ? null : loadThreadLog(key);
    let migratedLegacy = false;
    if (thread === null && legacy !== null) {
      // Claim the pre-canvas history once, then remove its global key so
      // another repository opened in this browser cannot inherit it.
      const legacyThread = loadThreadLog(THREAD_KEY) ?? [];
      const migrated = serializeThreadLogForStorage(legacyThread);
      localStorage.setItem(key, migrated.serialized);
      thread = migrated.lines;
      migratedLegacy = true;
    }
    if (migratedLegacy) localStorage.removeItem(THREAD_KEY);
    // Messages sent before the first snapshot were memory-only. Keep them
    // after loading or migrating the durable history for this canvas.
    for (const line of pendingLog) {
      thread = logLine(thread ?? [], line.role, line.text, line.agentId, key);
    }
    return thread ?? pendingLog;
  } catch {
    // Keep the current in-memory thread if storage is unavailable.
  }
  return pendingLog;
}

export function canvasStorageKey(baseKey: string, canvasId: string | null | undefined) {
  return canvasId ? `${baseKey}:${encodeURIComponent(canvasId)}` : null;
}

const canvasMemoryFallbacks = new Map<string, Map<string, unknown>>();
const legacyCanvasOwners = new Map<string, string>();
let canvasStorageWarningShown = false;

function warnCanvasStorageUnavailable() {
  if (canvasStorageWarningShown) return;
  canvasStorageWarningShown = true;
  queueMicrotask(() => {
    try {
      storageWarningHook?.();
    } catch { /* store may not have been initialized yet */ }
  });
}

function rememberCanvasFallback<T>(baseKey: string, canvasId: string | null | undefined, value: T) {
  if (!canvasId) return;
  let byKey = canvasMemoryFallbacks.get(canvasId);
  if (!byKey) {
    byKey = new Map();
    canvasMemoryFallbacks.set(canvasId, byKey);
  }
  byKey.set(baseKey, value);
}

function forgetCanvasFallback(baseKey: string, canvasId: string | null | undefined) {
  if (!canvasId) return;
  const byKey = canvasMemoryFallbacks.get(canvasId);
  byKey?.delete(baseKey);
  if (byKey?.size === 0) canvasMemoryFallbacks.delete(canvasId);
}

export function persistCanvasValue<T>(baseKey: string, canvasId: string | null | undefined, value: T): boolean {
  const key = canvasStorageKey(baseKey, canvasId);
  if (!key) return false;
  try {
    localStorage.setItem(key, JSON.stringify(value));
    forgetCanvasFallback(baseKey, canvasId);
    return true;
  } catch {
    // Keep this canvas's last value available if the user switches canvases
    // while browser storage is full. The caller's in-memory state stays live.
    rememberCanvasFallback(baseKey, canvasId, value);
    warnCanvasStorageUnavailable();
    return false;
  }
}

export function loadCanvasValue<T>(
  baseKey: string,
  canvasId: string | null,
  previousCanvasId: string | null,
  current: T,
  mergePendingValues?: (restored: T, pending: T) => T,
): T {
  if (!canvasId || canvasId === previousCanvasId) return current;
  const key = canvasStorageKey(baseKey, canvasId);
  if (!key) return current;
  const mergePending = (restored: T): T => {
    if (previousCanvasId !== null || !current || typeof current !== "object" || !restored || typeof restored !== "object") return restored;
    if (mergePendingValues) {
      const value = mergePendingValues(restored, current);
      if (Object.keys(current as Record<string, unknown>).length > 0) persistCanvasValue(baseKey, canvasId, value);
      return value;
    }
    const merged = { ...(restored as Record<string, unknown>) };
    for (const [entryKey, pending] of Object.entries(current as Record<string, unknown>)) {
      const existing = merged[entryKey];
      merged[entryKey] = pending && existing && typeof pending === "object" && typeof existing === "object" && !Array.isArray(pending) && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>), ...(pending as Record<string, unknown>) }
        : pending;
    }
    const value = merged as T;
    if (Object.keys(current as Record<string, unknown>).length > 0) persistCanvasValue(baseKey, canvasId, value);
    return value;
  };
  try {
    const scoped = localStorage.getItem(key);
    const legacy = localStorage.getItem(baseKey);
    if (scoped !== null) {
      try {
        const restored = JSON.parse(scoped) as T;
        const legacyOwner = legacyCanvasOwners.get(baseKey);
        if (legacy !== null && (!legacyOwner || legacyOwner === canvasId)) {
          localStorage.removeItem(baseKey);
          legacyCanvasOwners.delete(baseKey);
        }
        return mergePending(restored);
      } catch {
        // Keep both keys until a valid replacement has been read or written.
      }
    }
    if (legacy !== null) {
      const legacyOwner = legacyCanvasOwners.get(baseKey);
      if (legacyOwner && legacyOwner !== canvasId) {
        return previousCanvasId === null ? current : {} as T;
      }
      const restored = JSON.parse(legacy) as T;
      if (!legacyOwner) legacyCanvasOwners.set(baseKey, canvasId);
      try {
        localStorage.setItem(key, legacy);
        // Confirm the scoped copy parses before deleting the source key.
        const copied = JSON.parse(localStorage.getItem(key) ?? "null") as T;
        localStorage.removeItem(baseKey);
        legacyCanvasOwners.delete(baseKey);
        return mergePending(copied);
      } catch {
        // Quota errors must not hide previously saved state. Keep a per-canvas
        // in-memory copy; retain the legacy key as the recovery source.
        rememberCanvasFallback(baseKey, canvasId, restored);
        warnCanvasStorageUnavailable();
        return mergePending(restored);
      }
    }
    if (previousCanvasId !== null) return {} as T;
    if (current && typeof current === "object" && Object.keys(current).length > 0) {
      persistCanvasValue(baseKey, canvasId, current);
    }
  } catch {
    /* keep the current in-memory value when storage is unavailable or invalid */
  }
  if (previousCanvasId === null) return current;
  const fallback = canvasMemoryFallbacks.get(canvasId)?.get(baseKey);
  return fallback === undefined ? {} as T : mergePending(fallback as T);
}

export const NOTIFICATION_LOG_KEY = "cv-notificationlog";
const MAX_NOTIFICATION_LOG_ENTRIES = 60;

export type NotificationCenterStorage = {
  seq: number;
  entries: BoardState["notificationLog"];
};

export function normalizeNotificationCenter(value: unknown): NotificationCenterStorage {
  const input = value && typeof value === "object" ? value as Partial<NotificationCenterStorage> : {};
  const entries = (Array.isArray(input.entries) ? input.entries : [])
    .filter((entry): entry is BoardState["notificationLog"][number] =>
      !!entry && typeof entry === "object" &&
      Number.isFinite(entry.id) &&
      typeof entry.text === "string" &&
      Number.isFinite(entry.at),
    )
    .slice(-MAX_NOTIFICATION_LOG_ENTRIES);
  const maxEntryId = entries.reduce((max, entry) => Math.max(max, entry.id), 0);
  return {
    seq: Math.max(Number.isFinite(input.seq) ? Number(input.seq) : 0, maxEntryId),
    entries,
  };
}

/** Restore the canvas-scoped notification-center feed. Entries written before
 * the first snapshot are renumbered after the restored feed instead of being
 * discarded or colliding with restored ids. */
export function loadNotificationCenterForCanvas(
  canvasId: string | null,
  previousCanvasId: string | null,
  current: NotificationCenterStorage,
): NotificationCenterStorage {
  const mergePending = (restored: NotificationCenterStorage, pending: NotificationCenterStorage) => {
    const cleanRestored = normalizeNotificationCenter(restored);
    if (previousCanvasId !== null) return cleanRestored;
    const cleanPending = normalizeNotificationCenter(pending);
    if (!cleanPending.entries.length) return cleanRestored;
    let seq = Math.max(cleanRestored.seq, cleanPending.seq);
    const entries = [...cleanRestored.entries];
    for (const entry of cleanPending.entries) {
      seq += 1;
      entries.push({ ...entry, id: seq });
    }
    entries.sort((a, b) => a.at - b.at || a.id - b.id);
    return { seq, entries: entries.slice(-MAX_NOTIFICATION_LOG_ENTRIES) };
  };
  // A failed write means this canvas's in-memory fallback is newer than any
  // stale scoped key. loadCanvasValue only consults fallbacks after the stored
  // keys are missing/invalid, so notification history must check it first.
  const fallback = canvasId ? canvasMemoryFallbacks.get(canvasId)?.get(NOTIFICATION_LOG_KEY) : undefined;
  if (fallback !== undefined) return normalizeNotificationCenter(fallback);
  return normalizeNotificationCenter(loadCanvasValue(
    NOTIFICATION_LOG_KEY,
    canvasId,
    previousCanvasId,
    current,
    mergePending,
  ));
}

export function loadOrchestratorsForCanvas(
  canvasId: string | null,
  previousCanvasId: string | null,
  current: BoardState["orchestrators"],
): BoardState["orchestrators"] {
  return loadCanvasValue(ORCHESTRATORS_KEY, canvasId, previousCanvasId, current);
}

export function persistOrchestrators(canvasId: string | null, value: BoardState["orchestrators"]) {
  persistCanvasValue(ORCHESTRATORS_KEY, canvasId, value);
}

export function loadLedgerForCanvas(canvasId: string | null, previousCanvasId: string | null, current: AcctLedger) {
  if (!canvasId || canvasId === previousCanvasId) return current;
  return normalizeLedger(loadCanvasValue(
    ACCT_LEDGER_KEY,
    canvasId,
    previousCanvasId,
    current,
    (restored, pending) => {
      const saved = restored as AcctLedger;
      const inMemory = pending as AcctLedger;
      const normalized = normalizeLedger(saved);
      // The generic canvas migration merge overlays the current week's
      // `week` while retaining nested `bytes` and `fired` from an older saved
      // ledger. Only merge in-memory metering when both buckets are for the
      // same week; otherwise the saved ledger's rollover must win.
      if (typeof saved.week === "string" && saved.week !== inMemory.week) return normalized;
      return {
        ...normalized,
        bytes: { ...normalized.bytes, ...inMemory.bytes },
        fired: { ...normalized.fired, ...inMemory.fired },
        caps: { ...normalized.caps, ...inMemory.caps },
      };
    },
  ));
}

export function normalizeSavedShapes(raw: BoardState["shapes"]): BoardState["shapes"] {
  for (const board of Object.values(raw)) {
    for (const [id, shape] of Object.entries(board)) {
      const sh = shape as typeof shape & { anchor?: string; title?: string; group?: boolean };
      if (sh.kind === "rect" && /^Group \d+$/.test(sh.text ?? "")) sh.group = true;
      if (sh.kind === "sticky" && (sh.anchor || id.startsWith("card-"))) {
        sh.kind = "pin";
        const lines = sh.text.split("\n");
        sh.title = sh.title ?? lines[0]?.slice(0, 60) ?? "pinned";
        sh.text = lines.slice(lines[1]?.trim() === "" ? 2 : 1).join("\n");
        sh.color = "#f5a524";
      }
    }
  }
  return raw;
}

export function logLine(
  log: ThreadLine[],
  role: ThreadLine["role"],
  text: string,
  agentId?: string,
  storageKey: string | null = THREAD_KEY,
  metadata?: Pick<ThreadLine, "coordinatorReceiptId">,
): ThreadLine[] {
  const progressUpdate = role === "thread" && agentId && /^… .*: still monitoring\b/.test(text);
  const retained = progressUpdate
    ? log.filter((line) => !(
        line.role === "thread" &&
        line.agentId === agentId &&
        /^… .*: still monitoring\b/.test(line.text)
      ))
    : log;
  const next = [...retained.slice(-(MAX_THREAD_LINES - 1)), { role, text, agentId, ...metadata }];
  try {
    const { serialized } = serializeThreadLogForStorage(next);
    if (storageKey) localStorage.setItem(storageKey, serialized);
  } catch {
    /* storage full — keep it in memory */
  }
  return next;
}

export function dexReplyPatch(state: BoardState, originKey: string | null, text: string, agentId?: string, receiptId?: string) {
  const metadata = receiptId ? { coordinatorReceiptId: receiptId } : undefined;
  if (originKey && originKey !== threadKeyForCanvas(state.canvasId)) {
    logLine(loadThreadLog(originKey), "thread", text, agentId, originKey, metadata);
    return state;
  }
  return { threadLog: logLine(state.threadLog, "thread", text, agentId, originKey, metadata) };
}

export function serializeThreadLogForStorage(log: ThreadLine[]): { lines: ThreadLine[]; serialized: string } {
  const hadTruncationNotice = log.some((line) => line.text === THREAD_HISTORY_TRUNCATED_NOTICE);
  const persisted = log
    .filter((line) => line.text !== THREAD_HISTORY_TRUNCATED_NOTICE)
    .map(threadLineForStorage);
  let dropped = 0;
  let serialized = JSON.stringify(persisted);
  while (serialized.length > MAX_THREAD_STORAGE_CHARS - 256 && persisted.length > 1) {
    persisted.shift();
    dropped++;
    serialized = JSON.stringify(persisted);
  }
  if (hadTruncationNotice || dropped > 0) {
    persisted.unshift({ role: "thread", text: THREAD_HISTORY_TRUNCATED_NOTICE });
    serialized = JSON.stringify(persisted);
  }
  return { lines: persisted, serialized };
}

/* --- automation guardrails (Deska model) ----------------------------------
 * Global policy for automated runs, persisted per client in localStorage.
 * An automation can opt out via `guardrailOverrides[id] = true` — its own
 * saved fields then win over the global picks. */

export type Guardrails = {
  /** How long an automation waits on an operator answer. */
  waitForAnswer: "15m" | "1h" | "4h" | "forever";
  /** What happens when the wait times out. */
  onNoAnswer: "safest" | "stop" | "proceed";
  /** Policy for commands the policy gate rejects. */
  onNotAllowed: "ask" | "deny";
  /** Silence threshold before the unresponsive action runs. */
  unresponsiveAfter: "15m" | "30m" | "1h";
  /** What happens to a hung run. */
  unresponsiveAction: "takeover" | "stop";
  /** Two automations due at once. */
  onRunCollision: "queue" | "skip";
  /** A scheduled run was due while the machine slept. */
  onComputerOff: "run-once" | "skip";
};

const DEFAULT_GUARDRAILS: Guardrails = {
  waitForAnswer: "1h",
  onNoAnswer: "safest",
  onNotAllowed: "ask",
  unresponsiveAfter: "30m",
  unresponsiveAction: "stop",
  onRunCollision: "queue",
  onComputerOff: "run-once",
};

const GUARDRAILS_KEY = "cv-guardrails";

export function loadGuardrails(): { guardrails: Guardrails; overrides: Record<string, boolean> } {
  try {
    const v = JSON.parse(localStorage.getItem(GUARDRAILS_KEY) ?? "{}");
    return {
      guardrails: { ...DEFAULT_GUARDRAILS, ...(v.guardrails ?? {}) },
      overrides: v.overrides ?? {},
    };
  } catch {
    return { guardrails: { ...DEFAULT_GUARDRAILS }, overrides: {} };
  }
}

export function saveGuardrails(guardrails: Guardrails, overrides: Record<string, boolean>) {
  try {
    localStorage.setItem(GUARDRAILS_KEY, JSON.stringify({ guardrails, overrides }));
  } catch {
    /* storage full — settings stay in memory */
  }
}
