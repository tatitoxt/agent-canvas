import { create } from "zustand";
import { CanvasClient, coordinatorInputRequestId, type DelegationFailureReason, type GitAvailability, type ServerMsg, type SessionDescriptor, type SnapshotCoordinatorInput, type SnapshotMemoryCard } from "../daemon/client";
import { isTauri, TauriCanvasClient } from "../daemon/tauriClient";
import type { AgentStatus, StatusSource } from "../board/types";
import { PANEL_META } from "../components/panelMeta";
import { replayedPtyBytes } from "../board/ptyAccounting";
import { ptyBufferCursor, ptyBufferWindow, recordPtyBuffer, resetPtyBufferWindow, seedPtyBufferWindow } from "../board/ptyBufferMeta";
import { resetScreen } from "../board/ptyScreen";
import { acquireVaultDraftEditors, hasDirtyVaultPins, isVaultDraftRegistered, saveVaultDraftEditors, saveVaultDraftsBeforeUnmount, vaultDraftEditors, vaultDraftSavers, vaultPinDraft } from "../board/vaultDraftRegistry";
import { normalizeVaultRoot } from "../board/vaultIdentity";
import { initialNodes } from "../board/mockData";
import { planGatherLayout, type GatherRect } from "./gatherLayout";
import { DELEGATION_REQUEST_TTL_MS, clearParallelRetryHint, forgetRememberedDexDispatch, interruptedDexDelegations, markDelegationUncertain, noteDexDispatchEvidence, parallelRetryHint, rememberDelegationRequest, takeDelegationRequest, takeLegacyDelegationRequest, takeParallelRetryCommand } from "./delegationRequests";
import { forgetCoordinatorReceipt, markCoordinatorUnconfirmed, pendingCoordinatorReceipts, rememberCoordinatorReceipt } from "./coordinatorRequests";
import { describeAgentCommands, resolveAgentCommand } from "../agentChoices";

const DEX_MAX_PARALLEL_AGENTS = 8;

const DEX_HELP =
  [
    "Agents: @<agent> <msg> · @all <msg> · check/focus <agent> · approve/deny <agent>",
    `Run: spawn <cli> [task <text>] · parallel <N> <cli> <task> (up to ${DEX_MAX_PARALLEL_AGENTS} agents)`,
    "Control: kill <agent|all> · pause/resume <agent|all> · resume session <agent>",
    "Boards: switch to/board <name> · new board <name> · apply/save preset <name> · status (daemon/agents/workspaces) · dossier/summary",
    "Canvas: open <panel> · fit view · gather · undo · hide/show chrome · bigger/smaller text · close panels · clear done · clear returned",
    "Tools: run <automation> · handoff <agent> [to <cli>] · permission <agent> <level> · Obsidian <note> · PDF <topic> · share <artifact>",
  ].join("\n\n");

const DEX_HELP_ES =
  [
    "Agentes: @<agente> <mensaje> · @all <mensaje> · check/focus <agente> · approve/deny <agente>",
    `Tareas: spawn <cli> [task <texto>] · parallel <N> <cli> <tarea> (hasta ${DEX_MAX_PARALLEL_AGENTS} agentes)`,
    "Control: kill <agente|all> · pause/resume <agente|all> · resume session <agente>",
    "Tableros: switch to/board <nombre> · new board <nombre> · apply/save preset <nombre> · estado (daemon/agentes/espacios) · dossier/summary",
    "Canvas: abrir <panel> · ajustar vista · ordenar · deshacer · ocultar/mostrar interfaz · texto más grande/chico · cerrar paneles · limpiar terminados/devoluciones",
    "Herramientas: run <automation> · handoff <agente> [to <cli>] · permission <agente> <nivel> · Obsidian <nota> · PDF <tema> · share <artefacto>",
  ].join("\n\n");

// Keep typo recovery examples grounded in commands the router can execute.
// Parameter placeholders are shown as examples; dexSuggestions matches their
// stable command prefix so users get a useful hint while typing arguments.
const DEX_COMMAND_EXAMPLES: DexExample[] = [
  ...["close cards", "close panels", "close terminal cards", "gather", "fit view", "status", "hide chrome", "show chrome", "new task", "clear done", "clear returned", "limpiar devoluciones", "undo", "dossier", "summary", "help"].map((text) => ({ text })),
  { text: "@<agent> <message>", match: "@" },
  { text: "@all <message>", match: "@all" },
  ...["check", "focus", "approve", "deny", "kill", "pause", "resume", "resume session"].map((verb) => ({ text: `${verb} <agent>`, match: verb })),
  { text: "spawn <cli> task <text>", match: "spawn" },
  { text: "parallel <N> <cli> <task>", match: "parallel" },
  { text: "handoff <agent> to <cli>", match: "handoff" },
  { text: "permission <agent> <level>", match: "permission" },
  { text: "note <text>", match: "note" },
  { text: "new board <name>", match: "new board" },
  { text: "apply preset <name>", match: "apply preset" },
  { text: "save preset <name>", match: "save preset" },
  { text: "run <automation>", match: "run" },
  { text: "open <panel>", match: "open" },
  { text: "bigger text", match: "bigger" },
  { text: "smaller text", match: "smaller" },
  { text: "Obsidian <note>", match: "obsidian" },
  { text: "PDF <topic>", match: "pdf" },
  { text: "share <artifact>", match: "share" },
];

// Reservation closes the dispatch → daemon-ack gap: concurrent commands must
// not allocate the same display name before a correlated delegation result.
// Stale reservations expire if an older daemon cannot return that result.
const pendingAgentNames = new Map<string, { expiresAt: number; requestId?: string }>();
const PENDING_AGENT_NAME_TTL_MS = 120_000;
// There can be only one active Dex reply capture per PTY. A follow-up message
// closes the previous capture before its bytes become part of the next turn.
const activeReplyWatches = new Map<string, (reason?: "canvas-switched") => void>();

function clearPendingAgentName(name: string, requestId?: string) {
  const key = name.toLowerCase();
  const reservation = pendingAgentNames.get(key);
  if (!reservation || (requestId && reservation.requestId !== requestId)) return;
  pendingAgentNames.delete(key);
}

function reserveAgentName(base: string, existing: Set<string>) {
  const now = Date.now();
  for (const [name, reservation] of pendingAgentNames) {
    if (reservation.expiresAt <= now) pendingAgentNames.delete(name);
  }
  const occupied = (name: string) => existing.has(name.toLowerCase()) || pendingAgentNames.has(name.toLowerCase());
  let name = base;
  let suffix = 2;
  while (occupied(name)) name = `${base}-${suffix++}`;
  pendingAgentNames.set(name.toLowerCase(), { expiresAt: now + PENDING_AGENT_NAME_TTL_MS });
  return name;
}

function describeDexHelp(spanish = false) {
  return [
    spanish ? DEX_HELP_ES : DEX_HELP,
    `${spanish ? "Paneles" : "Panels"}: open <${spanish ? "nombre" : "name"}> — ${Object.keys(DEX_PANEL_ALIASES).sort().join(", ")}`,
    `${spanish ? "CLIs disponibles" : "CLIs"}: ${describeAgentCommands()}`,
  ].join("\n");
}

const DEX_PANEL_ALIASES: Record<string, string> = {
  ...Object.fromEntries(Object.keys(PANEL_META).map((panel) => [panel, panel])),
  inbox: "inbox", notifications: "inbox",
  automations: "automations", automation: "automations",
  loops: "loops", loop: "loops",
  presets: "presets", preset: "presets",
  thread: "thread",
  accounts: "accounts", account: "accounts",
  juice: "usage", usage: "usage",
  memory: "memory",
  "pull requests": "prs", prs: "prs", pr: "prs",
  "github actions": "actions", "source control": "sc",
  issues: "issues", issue: "issues",
  "dex tickets": "tickets", tickets: "tickets", ticket: "tickets", notes: "notes",
  "mission map": "usage",
  artifacts: "artifacts", artifact: "artifacts",
  obsidian: "vault", vault: "vault", "vault browser": "vault",
  files: "files", "file browser": "files",
  explorer: "explorer", "code editor": "explorer", code: "explorer",
  settings: "settings", setting: "settings",
  skills: "skills", skill: "skills",
  tasks: "history", history: "history",
  bandeja: "inbox", "centro de notificaciones": "inbox",
  automatizaciones: "automations", bucles: "loops", ajustes: "settings",
  memoria: "memory", notas: "notes", artefactos: "artifacts", boveda: "vault",
  archivos: "files", explorador: "explorer", historial: "history", cuentas: "accounts",
  habilidades: "skills", uso: "usage", "control de versiones": "sc",
};

type DexExample = { text: string; match?: string };

function dexSuggestions(input: string, examples: DexExample[], mention = false): string[] {
  const normalize = (text: string) => text.toLowerCase().trim().replace(/\s+/g, " ").slice(0, 80);
  const query = normalize(input);
  if (!query) return [];
  const words = query.split(" ");
  const ranked = examples.map(({ text, match }) => {
    const target = normalize(match ?? text);
    const sample = mention || (match !== undefined && target.split(" ").length === 1)
      ? words.slice(0, target.split(" ").length).join(" ")
      : query;
    const row = Array.from({ length: target.length + 1 }, (_, i) => i);
    for (let i = 1; i <= sample.length; i++) {
      let diagonal = row[0];
      row[0] = i;
      for (let j = 1; j <= target.length; j++) {
        const previous = row[j];
        row[j] = Math.min(row[j - 1] + 1, previous + 1, diagonal + Number(sample[i - 1] !== target[j - 1]));
        diagonal = previous;
      }
    }
    let score = row[target.length];
    if (target.startsWith(sample + " ") || (mention && target.startsWith(sample))) {
      score = Math.min(score, 1 + (target.length - sample.length) / 80);
    }
    if (target.length >= 4 && words[0].startsWith(target)) score = Math.min(score, 2);
    const targetWords = target.split(" ");
    if (!mention && targetWords.length > 1 && targetWords.every((word) => words.includes(word))) {
      score = Math.min(score, 2 + (words.length - targetWords.length) / 80);
    }
    return { text, score };
  }).sort((a, b) => a.score - b.score);
  const best = ranked[0]?.score ?? Infinity;
  return [...new Set(ranked.filter(({ score }) => score <= Math.min(3, best + 1)).map(({ text }) => text))].slice(0, 3);
}

function dexRecovery(reason: string, suggestions: string[], ambiguous = suggestions.length > 1): string {
  const next = ambiguous ? "Be more specific. Supported options:" : "Try";
  return `${reason} Nothing was sent or run. ${next} ${suggestions.map((text) => `"${text}"`).join(" or ")}. Type "help" for all commands.`;
}

function unrecognizedDexCommand(input: string, boards: Record<string, string>): string {
  const examples = [
    ...DEX_COMMAND_EXAMPLES,
    ...Object.values(boards).map((name) => ({ text: `switch to ${name}` })),
    ...[...new Set(Object.values(DEX_PANEL_ALIASES))].map((panel) => ({ text: `open ${panel}` })),
  ];
  const suggestions = dexSuggestions(input, examples);
  return dexRecovery("I didn't recognize that command.", suggestions.length ? suggestions : ["status", "open settings"], suggestions.length > 1);
}

export type LiveAgent = {
  runtime_connection?: "unavailable";
  id: string;
  name: string;
  command?: string;
  session?: SessionDescriptor | null;
  permission?: string;
  lastLine?: string;
  files?: number;
  /** Uncommitted file paths in the worktree (tooltip/detail list). */
  paths?: string[];
  /** Worktree branch (`canvas/<name>-<id>`) — the node's branch badge. */
  branch?: string;
  /** Path of the agent's git worktree on disk (`.canvas-worktrees/<id>`). */
  worktree?: string;
  status: AgentStatus | "exited";
  statusSource?: StatusSource;
  paused?: boolean;
  workspace_id?: string | null;
  /** Canvas board this agent lives on (Deska "Spaces"). */
  board_id?: string | null;
  /** Label of the named CLI account this agent signs in as, if any. */
  account_label?: string | null;
  /** Present in the connect snapshot — a pre-existing (restored) session. */
  restored?: boolean;
  /** Exited agent whose worktree+command survived — one-click respawn. */
  resumable?: boolean;
  output_bytes?: number;
  /** Client-side first-seen time — drives the elapsed chip on live agents. */
  seenAt?: number;
};

/** OS-level notification when the tab isn't focused (agent awaiting input).
 * Click focuses the window AND the agent's card when focusId is given. */
export function sysNotify(title: string, body: string, focusId?: string) {
  try {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    if (!document.hidden) return; // looking at the board already
    const n = new Notification(title, { body, icon: "/canvas-mark.png", tag: `${title}:${body}` });
    n.onclick = () => {
      window.focus();
      if (focusId) useBoard.getState().requestFocus(focusId);
      n.close();
    };
  } catch { /* unsupported context */ }
}

export type LiveWorkspace = {
  id: string;
  name: string;
  repo: string;
  board_id?: string | null;
  /** Ordered CLI fallback chain; absent = daemon auto-detected default. */
  agent_chain?: string[] | null;
};

type SpawnAttempt = {
  name: string;
  command: string;
  workspaceId?: string;
  permission: string;
  accountId?: string;
  initialInput?: string;
  boardId: string;
  displayTask?: string;
  position?: { x: number; y: number };
};

type FailedSpawn = SpawnAttempt & { requestId: string; message: string; retryRequestId?: string };

function normalizeFailedSpawns(value: unknown): FailedSpawn[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): FailedSpawn[] => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.requestId !== "string" || typeof item.name !== "string" || typeof item.command !== "string" || typeof item.permission !== "string" || typeof item.boardId !== "string" || typeof item.message !== "string") return [];
    const rawPosition = item.position;
    const position = rawPosition && typeof rawPosition === "object" && Number.isFinite((rawPosition as { x?: unknown }).x) && Number.isFinite((rawPosition as { y?: unknown }).y)
      ? { x: (rawPosition as { x: number }).x, y: (rawPosition as { y: number }).y }
      : undefined;
    return [{
      requestId: item.requestId,
      name: item.name,
      command: item.command,
      permission: item.permission,
      boardId: item.boardId,
      ...(typeof item.workspaceId === "string" ? { workspaceId: item.workspaceId } : {}),
      ...(typeof item.accountId === "string" ? { accountId: item.accountId } : {}),
      ...(typeof item.initialInput === "string" ? { initialInput: item.initialInput } : {}),
      ...(typeof item.displayTask === "string" ? { displayTask: item.displayTask } : {}),
      ...(position ? { position } : {}),
      ...(typeof item.retryRequestId === "string" ? { retryRequestId: item.retryRequestId } : {}),
      message: item.message,
    }];
  });
}

export type LiveEdge = {
  id: string;
  from: string;
  to: string;
  task: string;
  request_id?: string | null;
  result?: string;
  files?: number;
  state: "delegated" | "returned" | "failed";
  failure_reason?: DelegationFailureReason;
  created_at?: string | null;
  resolved_at?: string | null;
};

import type { AutomationDef, LoopDef } from "../daemon/client";

type DaemonTransport = CanvasClient | TauriCanvasClient;

const ANSI_RX =
  /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[()][0-9A-B]|\x1b[=>N_O]/g;

/** Read an agent's PTY ring for output appended after `before` was taken.
 * bash does not echo pasted input, so we cannot find "our text" — instead
 * byte-diff the ring against the pre-send snapshot and read from the first
 * differing byte. A tail signature fails here: the shell prompt repeats,
 * so any fixed signature also matches the NEW buffer's tail. */
function newOutput(
  buf: Uint8Array,
  before: Uint8Array | undefined,
  sent: string,
  beforeEnd?: number,
): string {
  let start = -1;
  let appended = new Uint8Array();
  let truncated = false;
  const previousWindow = ptyBufferWindow(before);
  const currentWindow = ptyBufferWindow(buf);
  const baselineEnd = beforeEnd ?? previousWindow?.end;
  if (baselineEnd !== undefined && currentWindow) {
    if (currentWindow.end > baselineEnd && buf.length > 0) {
      truncated = currentWindow.start > baselineEnd;
      start = Math.max(0, baselineEnd - currentWindow.start);
      appended = buf.subarray(start);
    }
  } else if (previousWindow && currentWindow) {
    if (currentWindow.end > previousWindow.end && buf.length > 0) {
      truncated = currentWindow.start > previousWindow.end;
      start = Math.max(0, previousWindow.end - currentWindow.start);
      appended = buf.subarray(start);
    }
  } else if (before && before.length === buf.length && buf.length > 0) {
    // Without absolute offsets, a full fixed-size buffer may be a ring window
    // that rolled over. Find the largest suffix of the old window matching a
    // prefix of the new one. If there is no overlap, the delta is unknowable,
    // so surface truncation without inventing the whole new ring as a reply.
    const prefix = new Uint32Array(buf.length);
    for (let i = 1, k = 0; i < buf.length; i++) {
      while (k > 0 && buf[i] !== buf[k]) k = prefix[k - 1];
      if (buf[i] === buf[k]) k++;
      prefix[i] = k;
    }
    let overlap = 0;
    for (const byte of before) {
      while (overlap > 0 && (overlap === buf.length || byte !== buf[overlap])) overlap = prefix[overlap - 1];
      if (byte === buf[overlap]) overlap++;
    }
    if (overlap > 0 && overlap < buf.length) appended = buf.subarray(overlap);
    else if (overlap === 0) truncated = true;
  } else if (before) {
    const n = Math.min(before.length, buf.length);
    let d = 0;
    while (d < n && buf[d] === before[d]) d++;
    if (d < n || buf.length > before.length) {
      start = d;
      appended = buf.subarray(start);
    }
  } else if (buf.length > 0) {
    appended = buf;
  }
  if (start >= 0 && before && start < buf.length) appended = buf.subarray(start);
  if (appended.length === 0) return truncated ? "[earlier terminal output truncated]" : "";
  const lines = new TextDecoder()
    .decode(appended)
    .replace(ANSI_RX, "")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !l.endsWith("$") &&
        !l.endsWith("%") &&
        !l.endsWith("#") &&
        !/[❯›⟩»]\s*$/.test(l) &&
        !/^[\s─━═┄┈╌╍╴╶│┃┆┊╎╏┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬▏▎▍▌▋▊▉█▔▁_\-–—=~·•∙]+$/.test(l) &&
        // Terminals often echo the submitted command as part of a legitimate
        // response (for example, `status: clean`). Remove only a line that is
        // exactly the echoed command; substring matching hides real answers.
        l !== sent.trim(),
    );
  const preview = lines.slice(0, 3).join(" · ");
  const clipped = lines.length > 3 || preview.length > 160;
  const output = `${preview.slice(0, 160)}${clipped ? " … [reply clipped; open terminal for full output]" : ""}`;
  return truncated
    ? `[earlier terminal output truncated]${output ? ` · ${output}` : ""}`
    : output;
}

type CanvasPoint = { x: number; y: number };
type CanvasRect = { x: number; y: number; w: number; h: number };
export const DEFAULT_AGENT_CARD_SIZE = { w: 520, h: 360 };
export const AGENT_CARD_GAP = 28;

/** Place new agents in the visible canvas, preferring open space near its center. */
export function getAgentSpawnPositions(
  count: number,
  viewport: { left: number; top: number; right: number; bottom: number } | null,
  occupied: CanvasRect[],
  // Agent cards grow to ~506×347px with their default task, preview and
  // footer rows. Reserve the natural rendered size so consecutive spawns
  // don't overlap even before the user resizes a card.
  size = DEFAULT_AGENT_CARD_SIZE,
  origin?: CanvasPoint | null,
): CanvasPoint[] {
  const cols = Math.max(1, Math.floor((viewport ? viewport.right - viewport.left - 24 : 1120) / (size.w + 28)));
  const stepX = size.w + 28;
  const stepY = size.h + 28;
  const area = viewport ?? { left: 0, top: 0, right: cols * stepX, bottom: 3 * stepY };
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)));
  const center = origin
    ? { x: clamp(origin.x, area.left + 12, area.right - size.w - 12), y: clamp(origin.y, area.top + 12, area.bottom - size.h - 12) }
    : {
        x: clamp((area.left + area.right - size.w) / 2, area.left + 12, area.right - size.w - 12),
        y: clamp((area.top + area.bottom - size.h) / 2, area.top + 12, area.bottom - size.h - 12),
      };
  const xSlots: number[] = [];
  const ySlots: number[] = [];
  for (let x = area.left + 12; x + size.w <= area.right - 12; x += stepX) xSlots.push(x);
  for (let y = area.top + 12; y + size.h <= area.bottom - 12; y += stepY) ySlots.push(y);
  const candidates = xSlots.flatMap((x) => ySlots.map((y) => ({ x, y })))
    .sort((a, b) => Math.hypot(a.x - center.x, a.y - center.y) - Math.hypot(b.x - center.x, b.y - center.y));
  const selected: CanvasPoint[] = [];
  const fits = (p: CanvasPoint) => {
    const overlapsExisting = occupied.some((r) => p.x < r.x + r.w + 18 && p.x + size.w + 18 > r.x && p.y < r.y + r.h + 18 && p.y + size.h + 18 > r.y);
    const overlapsSelected = selected.some((r) => p.x < r.x + size.w + 18 && p.x + size.w + 18 > r.x && p.y < r.y + size.h + 18 && p.y + size.h + 18 > r.y);
    return !overlapsExisting && !overlapsSelected;
  };
  for (const p of candidates) {
    if (selected.length >= count) break;
    if (fits(p)) selected.push(p);
  }
  // If the visible canvas is full, preserve non-overlap in a tidy continuation
  // just below it. The visible cells are always returned first.
  for (let i = 0; selected.length < count; i++) {
    const p = { x: area.left + 12 + (i % cols) * stepX, y: area.bottom + 32 + Math.floor(i / cols) * stepY };
    if (fits(p)) selected.push(p);
  }
  return selected;
}

const DEX_REPLY_WATCH_TIMEOUT_MS = 10 * 60_000;
const DEX_REPLY_PROGRESS_INTERVAL_MS = 60_000;

/** Poll an agent's ring for a reply after writing `sent` to it. PTY silence
 * alone is not a reliable turn-complete signal: CLIs can pause while thinking
 * or waiting for input. */
/** Match approval prompts that make canvasd report waiting, so Dex keeps the
 * reply watcher alive until the operator answers in the PTY. */
function isApprovalPrompt(buf: Uint8Array | undefined): boolean {
  if (!buf?.length) return false;
  const text = new TextDecoder()
    .decode(buf.subarray(Math.max(0, buf.length - 4096)))
    .replace(ANSI_RX, "");
  const tail = text.split(/[\r\n]/).slice(-5).join(" ").replace(/\s+/g, " ").trim();
  if (!tail) return false;
  const lower = tail.toLowerCase();
  if (["(y/n)", "[y/n]", "[y]", "(yes/no)", "do you want to proceed", "would you like to proceed", "needs your approval", "press enter to"].some((phrase) => lower.includes(phrase))) return true;
  return (lower.includes("allow") || lower.includes("approve") || lower.includes("permission")) &&
    (/[?]$/.test(tail) || /\b(?:allow|approve)\b/.test(lower));
}

const pendingCoordinatorInputs = new Set<string>();

function coordinatorInputKey(canvasId: string | null, agentId: string) {
  return JSON.stringify([canvasId, agentId]);
}

function coordinatorInputBlock(get: () => BoardState, agent: LiveAgent) {
  if (agent.runtime_connection === "unavailable") return "terminal connection unavailable";
  if (agent.status === "exited") return "exited";
  if (agent.paused || agent.status === "paused") return "paused";
  if (get().approvals[agent.id] || isApprovalPrompt(get().ptyBuffer(agent.id))) return "awaiting approval";
  if (pendingCoordinatorInputs.has(coordinatorInputKey(get().canvasId, agent.id))) return "awaiting a delivery receipt";
  return null;
}

function coordinatorInputAcknowledged(state: BoardState) {
  return state.coordinatorInputAckSupported && state.canvasId !== null;
}

function submitCoordinatorInput(
  get: () => BoardState,
  post: (text: string, agentId: string, receiptId?: string) => void,
  agent: LiveAgent,
  label: string,
  text: string,
  payload: Uint8Array,
): boolean {
  const id = agent.id;
  const before = get().ptyBuffer(id);
  const beforeEnd = Math.max(ptyBufferWindow(before)?.end ?? 0, ptyBufferCursor(id) ?? 0, agent.output_bytes ?? 0);
  const startWatch = () => watchReply(get, post, id, label, before, text, beforeEnd);
  const origin = get().canvasId;
  if (!coordinatorInputAcknowledged(get()) || origin === null) {
    if (!get().sendInput(id, payload)) return false;
    activeReplyWatches.get(id)?.();
    startWatch();
    return true;
  }
  const connection = client;
  if (!connection || waitingForCanvasIdentity) return false;
  const requestId = coordinatorInputRequestId();
  const boardId = agent.board_id ?? "main";
  if (get().coordinatorInputRecoverySupported && !rememberCoordinatorReceipt(origin, { requestId, agentId: id, boardId, label })) {
    warnCanvasStorageUnavailable();
  }
  const key = coordinatorInputKey(origin, id);
  pendingCoordinatorInputs.add(key);
  activeReplyWatches.get(id)?.();
  const reportUnconfirmed = (detail = "") => {
    const threadKey = threadKeyForCanvas(origin);
    const log = get().canvasId === origin ? get().threadLog : threadKey ? loadThreadLog(threadKey) : [];
    if (log.some((line) => line.coordinatorReceiptId === requestId)) return;
    post(`${label}: delivery unconfirmed. Check the terminal before retrying.${detail}`, id);
    markCoordinatorUnconfirmed(origin, requestId);
  };
  void connection.coordinatorInput(id, origin, boardId, payload, requestId).then((receipt) => {
    const detail = receipt.message ? ` ${receipt.message}` : "";
    switch (receipt.status) {
      case "written":
        if (get().canvasId === origin && client === connection && !waitingForCanvasIdentity) {
          post(`${label}: input queued by Canvas; collecting reply.`, id, requestId);
          startWatch();
        } else {
          post(`${label}: input queued by Canvas. Open the original terminal to check the result.`, id, requestId);
        }
        break;
      case "held":
        post(`${label}: input awaiting approval. Review the pending input before approving or denying it.`, id, requestId);
        break;
      case "denied":
        post(`${label}: input denied by the agent's policy.${detail}`, id, requestId);
        break;
      case "rejected":
        post(`${label}: input rejected.${detail}`, id, requestId);
        break;
      case "unconfirmed":
        reportUnconfirmed(detail);
        return;
    }
    forgetCoordinatorReceipt(origin, requestId);
  }).catch(() => reportUnconfirmed()).finally(() => pendingCoordinatorInputs.delete(key));
  return true;
}

function watchReply(
  get: () => BoardState,
  post: (text: string, agentId: string) => void,
  agentId: string,
  name: string,
  before: Uint8Array | undefined,
  sent: string,
  sentAtEnd?: number,
): () => void {
  const origin = get().canvasId;
  const initial = get().agents[agentId];
  const beforeEnd = sentAtEnd ?? Math.max(
    ptyBufferWindow(before)?.end ?? 0,
    ptyBufferCursor(agentId) ?? 0,
    initial?.output_bytes ?? 0,
  );
  const collect = () => {
    if (get().canvasId !== origin) return "";
    const buf = get().ptyBuffers[agentId];
    return buf ? newOutput(buf, before, sent, beforeEnd) : "";
  };
  const startedAt = Date.now();
  let lastOutput = "";
  let previewPosted = false;
  let changedAt = startedAt;
  let lastProgressAt = startedAt;
  let sawActiveAfterSend = false;
  let doneSince: number | null = null;
  let stopped = false;
  const truncationMarker = "[earlier terminal output truncated]";
  const finish = (out: string, reason: "completed" | "ready" | "exited" | "missing" | "timeout" | "completion-timeout" | "interrupted" | "canvas-switched") => {
    if (stopped) return;
    stopped = true;
    if (activeReplyWatches.get(agentId) === cancel) activeReplyWatches.delete(agentId);
    if (reason === "canvas-switched") {
      const detail = "reply tracking stopped after the canvas switch. Open the original terminal to check the result.";
      post(out ? `← ${name}: ${out} (partial; ${detail})` : `… ${name}: ${detail}`, agentId);
      return;
    }
    if (reason === "completion-timeout") {
      const detail = out === truncationMarker
        ? "terminal output was truncated and no reply text could be recovered."
        : `terminal output did not settle within 10 minutes; latest output (partial): ${out}`;
      post(`… ${name}: completion was signaled, but ${detail}`, agentId);
      return;
    }
    if (reason === "timeout" && out) {
      post(`… ${name}: no completion signal after 10 minutes; latest output (partial): ${out}`, agentId);
      return;
    }
    const detail = reason === "exited" ? "agent exited" : reason === "missing" ? "agent is no longer available" : reason === "timeout" ? "no reply was captured within 10 minutes" : reason === "ready" ? "agent returned to its prompt" : reason === "interrupted" ? "a new message was sent before this reply finished" : "agent reported done";
    const partial = reason !== "completed" && reason !== "ready";
    const readyNote = reason === "ready" ? " (CLI returned to prompt; check whether it needs input)" : "";
    const truncationNote = out.startsWith(truncationMarker) ? " (partial; earlier terminal output was truncated)" : "";
    if (out) post(`← ${name}: ${out}${partial ? ` (partial; ${detail})` : ""}${readyNote}${truncationNote}`, agentId);
    else post(`… ${name}: ${reason === "timeout" ? detail : `${detail} before a reply was captured`}.`, agentId);
  };
  const cancel = (reason?: "canvas-switched") => finish(collect(), reason ?? "interrupted");
  const poll = () => {
    if (stopped) return;
    if (get().canvasId !== origin) {
      finish("", "canvas-switched");
      return;
    }
    const out = collect();
    const agent = get().agents[agentId];
    if (!agent || agent.status === "exited") {
      finish(out, agent ? "exited" : "missing");
      return;
    }
    if (out !== lastOutput) {
      lastOutput = out;
      changedAt = Date.now();
      previewPosted = false;
    }
    if (agent.status === "working" || out.length > 0) sawActiveAfterSend = true;
    const waitingOnConfirmation = agent.status === "waiting" && isApprovalPrompt(get().ptyBuffers[agentId]);
    if (
      sawActiveAfterSend &&
      out.length > 0 &&
      out !== truncationMarker &&
      agent.status === "waiting" &&
      !waitingOnConfirmation &&
      Date.now() - Math.max(startedAt, changedAt) >= 1500
    ) {
      finish(out, "ready");
      return;
    }
    if (
      sawActiveAfterSend &&
      agent.status === "done" &&
      (agent.statusSource === "hook" || agent.statusSource === "canvas")
    ) {
      doneSince ??= Date.now();
      if (Date.now() - Math.max(doneSince, changedAt) >= 1500) {
        finish(out === truncationMarker ? "" : out, "completed");
        return;
      }
      if (Date.now() - startedAt >= DEX_REPLY_WATCH_TIMEOUT_MS) {
        finish(out, out ? "completion-timeout" : "completed");
        return;
      }
      setTimeout(poll, 500);
      return;
    }
    doneSince = null;
    if (out && !previewPosted && Date.now() - changedAt >= 1500) {
      post(`… ${name}: still monitoring; latest output (partial): ${out}`, agentId);
      previewPosted = true;
    }
    if (
      Date.now() - startedAt < DEX_REPLY_WATCH_TIMEOUT_MS &&
      Date.now() - changedAt >= DEX_REPLY_PROGRESS_INTERVAL_MS &&
      Date.now() - lastProgressAt >= DEX_REPLY_PROGRESS_INTERVAL_MS
    ) {
      const elapsedMinutes = Math.floor((Date.now() - startedAt) / 60_000);
      const progress = out ? "latest terminal output is still partial" : "no terminal reply has been captured yet";
      post(`… ${name}: still monitoring after ${elapsedMinutes} minute${elapsedMinutes === 1 ? "" : "s"}; ${progress}.`, agentId);
      lastProgressAt = Date.now();
    }
    if (Date.now() - startedAt >= DEX_REPLY_WATCH_TIMEOUT_MS) {
      finish(out, "timeout");
      return;
    }
    setTimeout(poll, 500);
  };
  if (initial?.status === "exited") {
    finish(collect(), "exited");
    return cancel;
  }
  activeReplyWatches.set(agentId, cancel);
  setTimeout(poll, 500);
  return cancel;
}

/* --- per-account usage metering -----------------------------------------
 * Local-first ledger: live PTY bytes attributed to the agent's account
 * bucket ("cli|label", "default" when unsigned), kept in localStorage
 * with a bucket per ISO week. Session bytes are in-memory only. */

/** Usage bucket key for an agent. Named accounts are namespaced so a
 * label literally called "default" can't merge with the unsigned
 * machine sign-in. */
export function acctKey(cli: string | undefined, label: string | null | undefined): string {
  return `${cli || "?"}|${label ? `acct:${label}` : "default"}`;
}

/** Display form of a usage key: "claude — @pro", "codex — default". */
export function acctLabel(key: string): string {
  const [cli, label] = key.split("|");
  return `${cli} — ${label.startsWith("acct:") ? `@${label.slice(5)}` : "default sign-in"}`;
}

/** Usage key for a live agent: bound agents roll up under their account's
 * `<cli>|acct:<label>` bucket (so account caps apply); unsigned agents
 * bucket by the CLI binary their command invokes — first token, basename. */
export function agentAcctKey(
  a: { command?: string; account_label?: string | null },
  accounts: { cli: string; label: string }[],
): string {
  const bin = cliBin(a.command);
  if (a.account_label) {
    // The label alone is ambiguous across CLIs ("pro" on claude and codex)
    // — prefer the account whose cli is the binary this command runs.
    const acct =
      accounts.find((x) => x.label === a.account_label && x.cli === bin) ??
      accounts.find((x) => x.label === a.account_label);
    if (acct) return acctKey(acct.cli, a.account_label);
  }
  return acctKey(bin, a.account_label);
}

/** First token of a command line as a basename, honoring a leading quote —
 * `"/opt/my tools/claude" --flag` → `claude`, `claude --flag` → `claude`. */
function cliBin(command?: string): string {
  const c = (command ?? "").trim();
  const m = c.match(/^["']([^"']+)["']/) ?? c.match(/^\S+/);
  return (m?.[1] ?? m?.[0] ?? "?").split("/").pop() || "?";
}

/** Monday (YYYY-MM-DD, local time) of the ISO week containing `d`. */
function isoWeek(d = new Date()): string {
  const x = new Date(d);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`;
}

/** Weekly-cap thresholds (%) that fire a one-time toast per key per week. */
export const WEEK_MILESTONES = [15, 30, 50, 75];
/** Cap used when the user hasn't set one: 256 MB of weekly output. */
export const DEFAULT_WEEK_CAP_KB = 256 * 1024;

export type AcctLedger = {
  week: string;
  bytes: Record<string, number>;
  /** key → bitmask of milestones already toasted this week. */
  fired: Record<string, number>;
  /** key → weekly cap in KB (unset → DEFAULT_WEEK_CAP_KB). */
  caps: Record<string, number>;
};

const ACCT_LEDGER_KEY = "cv-acct-usage-v1";

function blankLedger(): AcctLedger {
  return { week: isoWeek(), bytes: {}, fired: {}, caps: {} };
}

function normalizeLedger(value: AcctLedger): AcctLedger {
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
function saveLedger(l: AcctLedger, force = false, key: string | null = ACCT_LEDGER_KEY) {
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

/** Resolve "terminal N" (card index) or a unique name/command substring on a
 * given board. Ambiguous targets intentionally return undefined. */
function resolveAgent(
  agents: LiveAgent[],
  q: string,
): { agent: LiveAgent; label: string } | undefined {
  const m = q.match(/^terminal\s+(\d+)$/);
  if (m) {
    const a = orderedAgents(agents)[parseInt(m[1], 10) - 1];
    return a ? { agent: a, label: `Terminal ${m[1]}` } : undefined;
  }
  const query = q.trim().toLowerCase();
  const partial = agents.filter(
    (x) => x.name.toLowerCase().includes(query) || (x.command ?? "").toLowerCase().includes(query),
  );
  return partial.length === 1 ? { agent: partial[0], label: partial[0].name } : undefined;
}

/** One canonical card order for Terminal N labels, Dex targets, and drawers.
 * Stable input order breaks ties for agents restored without a seenAt value. */
export function orderedAgents(agents: LiveAgent[]): LiveAgent[] {
  return agents
    .map((agent, index) => ({ agent, index }))
    .sort((a, b) => (a.agent.seenAt ?? 0) - (b.agent.seenAt ?? 0) || a.index - b.index)
    .map(({ agent }) => agent);
}

function describeAgentMatch(agents: LiveAgent[], query: string): string {
  const q = query.trim().toLowerCase();
  const matches = agents.filter(
    (a) => a.name.toLowerCase().includes(q) || (a.command ?? "").toLowerCase().includes(q),
  );
  if (!matches.length) return `no agent matches "${query}"`;
  return `"${query}" matches multiple agents: ${matches.map((a) => a.name).join(", ")} — name one exactly`;
}

/** spawn name → account the user picked — `Spawned` carries no account
 * fields, so the agent card + usage bucket get the label optimistically
 * until the next snapshot makes it authoritative. */
const pendingAccts = new Map<string, string>();
const PENDING_SPAWN_TASK_TTL_MS = 5 * 60_000;
const FAILED_SPAWNS_KEY = "cv-failed-spawns";
const pendingSpawnAttempts = new Map<string, { attempt: SpawnAttempt; canvasId: string | null; expiresAt: number }>();

function takePendingSpawnAttempt(name: string, canvasId: string | null, requestId?: string) {
  const now = Date.now();
  for (const [id, pending] of pendingSpawnAttempts) {
    if (pending.expiresAt <= now) pendingSpawnAttempts.delete(id);
  }
  if (requestId) {
    const pending = pendingSpawnAttempts.get(requestId);
    if (!pending || pending.canvasId !== canvasId || pending.attempt.name !== name) return undefined;
    pendingSpawnAttempts.delete(requestId);
    return { requestId, ...pending.attempt };
  }
  const matches = [...pendingSpawnAttempts.entries()].filter(([, pending]) => pending.canvasId === canvasId && pending.attempt.name === name);
  if (matches.length !== 1) return undefined;
  const [id, pending] = matches[0];
  pendingSpawnAttempts.delete(id);
  return { requestId: id, ...pending.attempt };
}

type ThreadLine = {
  role: "you" | "thread";
  text: string;
  agentId?: string;
  delegationFailureId?: string;
  delegationStartedId?: string;
  delegationResultId?: string;
  coordinatorReceiptId?: string;
};
const THREAD_KEY = "cv-thread-log";
const ORCHESTRATORS_KEY = "canvas:orchestrators";
const DISMISSED_RETURNS_KEY = "cv-inbox-dismissed-returns";
const threadKeyForCanvas = (canvasId: string | null | undefined) =>
  canvasId ? `${THREAD_KEY}:${encodeURIComponent(canvasId)}` : null;
const MAX_THREAD_LINES = 60;
const MAX_THREAD_LINE_CHARS = 24_000;
const MAX_THREAD_STORAGE_CHARS = 400_000;
const THREAD_HISTORY_TRUNCATED_NOTICE = "Older Dex messages were omitted from saved history to fit local storage limits.";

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

function loadThreadLog(key = THREAD_KEY): ThreadLine[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(v)) return [];
    return v
      .filter((line): line is ThreadLine =>
        !!line && typeof line === "object" &&
        (line.role === "you" || line.role === "thread") &&
        typeof line.text === "string" &&
        (line.agentId === undefined || typeof line.agentId === "string") &&
        (line.delegationFailureId === undefined || typeof line.delegationFailureId === "string") &&
        (line.delegationStartedId === undefined || typeof line.delegationStartedId === "string") &&
        (line.delegationResultId === undefined || typeof line.delegationResultId === "string") &&
        (line.coordinatorReceiptId === undefined || typeof line.coordinatorReceiptId === "string"),
      )
      .slice(-MAX_THREAD_LINES);
  } catch {
    return [];
  }
}

function loadThreadLogForCanvas(
  canvasId: string | null,
  previousCanvasId: string | null,
  currentLog: ThreadLine[],
): ThreadLine[] {
  if (!canvasId) return previousCanvasId ? [] : currentLog;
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
      const { role, text, agentId, ...delegation } = line;
      thread = logLine(thread ?? [], role, text, agentId, key, delegation);
    }
    return thread ?? pendingLog;
  } catch {
    // Keep the current in-memory thread if storage is unavailable.
  }
  return pendingLog;
}

function canvasStorageKey(baseKey: string, canvasId: string | null | undefined) {
  return canvasId ? `${baseKey}:${encodeURIComponent(canvasId)}` : null;
}

const DISMISSED_RECOVERY_BACKUPS_KEY = "cv-dismissed-recovery-backups";

const canvasMemoryFallbacks = new Map<string, Map<string, unknown>>();
const legacyCanvasOwners = new Map<string, string>();
let canvasStorageWarningShown = false;

function warnCanvasStorageUnavailable() {
  if (canvasStorageWarningShown) return;
  canvasStorageWarningShown = true;
  queueMicrotask(() => {
    try {
      useBoard.getState().notify("browser storage is full — canvas changes are only saved in this tab until space is freed");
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

function persistCanvasValue<T>(baseKey: string, canvasId: string | null | undefined, value: T): boolean {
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

function loadCanvasValue<T>(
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

function loadOrchestratorsForCanvas(
  canvasId: string | null,
  previousCanvasId: string | null,
  current: BoardState["orchestrators"],
): BoardState["orchestrators"] {
  return loadCanvasValue(ORCHESTRATORS_KEY, canvasId, previousCanvasId, current);
}

function persistOrchestrators(canvasId: string | null, value: BoardState["orchestrators"]) {
  persistCanvasValue(ORCHESTRATORS_KEY, canvasId, value);
}

function loadLedgerForCanvas(canvasId: string | null, previousCanvasId: string | null, current: AcctLedger) {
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

function normalizeSavedShapes(raw: BoardState["shapes"]): BoardState["shapes"] {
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

function logLine(
  log: ThreadLine[],
  role: ThreadLine["role"],
  text: string,
  agentId?: string,
  storageKey: string | null = THREAD_KEY,
  metadata: Omit<ThreadLine, "role" | "text" | "agentId"> = {},
): ThreadLine[] {
  const { delegationFailureId, delegationResultId, coordinatorReceiptId } = metadata;
  if (delegationFailureId && log.some((line) => line.delegationFailureId === delegationFailureId)) return log;
  if (delegationResultId && log.some((line) => line.delegationResultId === delegationResultId)) return log;
  if (coordinatorReceiptId && log.some((line) => line.coordinatorReceiptId === coordinatorReceiptId)) return log;
  const progressUpdate = role === "thread" && agentId && /^… .*: still monitoring\b/.test(text);
  const retained = progressUpdate
    ? log.filter((line) => !(
        line.role === "thread" &&
        line.agentId === agentId &&
        /^… .*: still monitoring\b/.test(line.text)
      ))
    : log;
  const next = [...retained.slice(-(MAX_THREAD_LINES - 1)), {
    role, text, agentId, ...metadata,
  }];
  try {
    const { serialized } = serializeThreadLogForStorage(next);
    if (storageKey) localStorage.setItem(storageKey, serialized);
  } catch {
    /* storage full — keep it in memory */
  }
  return next;
}

function logUnconfirmedDelegation(
  log: ThreadLine[],
  edge: LiveEdge,
  worker: string,
  storageKey: string | null,
) {
  return logLine(log, "thread",
    `Worker ${worker} exited before returning a result. The task may have reached the worker. Review its terminal and worktree before replaying.`,
    edge.to, storageKey, { delegationFailureId: edge.id });
}

function logDelegationResult(log: ThreadLine[], edge: LiveEdge, worker: string, storageKey: string | null) {
  const files = edge.files ? ` (${edge.files} changed file${edge.files === 1 ? "" : "s"})` : "";
  const text = `parallel worker ${worker} returned: ${edge.result || "completed"}${files}`;
  if (log.some((line) => line.role === "thread" && !line.delegationResultId && line.agentId === edge.to && line.text === text)) return log;
  return logLine(log, "thread", text, edge.to, storageKey, { delegationResultId: edge.id });
}

function restoreCoordinatorReceipts(
  log: ThreadLine[],
  canvasId: string,
  receipts: SnapshotCoordinatorInput[],
  approvals: Record<string, string>,
) {
  const storageKey = threadKeyForCanvas(canvasId);
  const byId = new Map(receipts.map((receipt) => [receipt.request_id, receipt]));
  for (const request of pendingCoordinatorReceipts(canvasId)) {
    const { requestId, agentId, boardId, label } = request;
    if (log.some((line) => line.coordinatorReceiptId === requestId)) {
      forgetCoordinatorReceipt(canvasId, requestId);
      continue;
    }
    const receipt = byId.get(requestId);
    const status = receipt?.agent_id === agentId && receipt.board_id === boardId ? receipt.status : "pending";
    const appendReceipt = (message: string) => logLine(log, "thread", `${label}: ${message}`, agentId, storageKey, { coordinatorReceiptId: requestId });
    switch (status) {
      case "written":
        log = appendReceipt("input queued by Canvas before reopening. Open the terminal to check the result.");
        break;
      case "held": {
        const detail = approvals[agentId]
          ? "Review the current approval in the terminal."
          : "The earlier approval is no longer available. Check the terminal before retrying.";
        log = appendReceipt(`input was held for approval before reopening. ${detail}`);
        break;
      }
      case "denied":
        log = appendReceipt("input denied by the agent's policy before reopening.");
        break;
      case "rejected":
        log = appendReceipt("input rejected before reopening.");
        break;
      default:
        if (request.unconfirmedReported !== true && !pendingCoordinatorInputs.has(coordinatorInputKey(canvasId, agentId))) {
          log = logLine(log, "thread", `${label}: delivery unconfirmed after reopening. Check the terminal before retrying.`, agentId, storageKey);
          markCoordinatorUnconfirmed(canvasId, requestId);
        }
        continue;
    }
    forgetCoordinatorReceipt(canvasId, requestId);
  }
  return log;
}

function wasWaitingForDelegation(log: ThreadLine[], edge: LiveEdge) {
  return log.some((line) => line.delegationStartedId === edge.id || (
    !line.delegationStartedId && line.agentId === edge.to && line.role === "thread" &&
    line.text.startsWith("parallel worker ") &&
    line.text.endsWith(` started for: ${edge.task.slice(0, 160)}; waiting for CANVAS_RESULT`)
  ));
}

function dexReplyPatch(state: BoardState, originKey: string | null, text: string, agentId?: string, receiptId?: string) {
  const metadata = receiptId ? { coordinatorReceiptId: receiptId } : undefined;
  if (originKey && originKey !== threadKeyForCanvas(state.canvasId)) {
    logLine(loadThreadLog(originKey), "thread", text, agentId, originKey, metadata);
    return state;
  }
  return { threadLog: logLine(state.threadLog, "thread", text, agentId, originKey, metadata) };
}

function serializeThreadLogForStorage(log: ThreadLine[]): { lines: ThreadLine[]; serialized: string } {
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

function loadGuardrails(): { guardrails: Guardrails; overrides: Record<string, boolean> } {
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

function saveGuardrails(guardrails: Guardrails, overrides: Record<string, boolean>) {
  try {
    localStorage.setItem(GUARDRAILS_KEY, JSON.stringify({ guardrails, overrides }));
  } catch {
    /* storage full — settings stay in memory */
  }
}

/** The 4-level permission ladder with its one-line descriptions — shown in
 * every picker that chooses a level (spawn bar, delegate, automations). */
export const PERMISSION_LEVELS = [
  { id: "supervised", label: "Supervised", hint: "Canvas holds some detected sensitive input for approval" },
  { id: "auto_accept", label: "Pass-through tier 1", hint: "No Canvas input gate; delegated children are capped at tier 1" },
  { id: "auto", label: "Pass-through tier 2", hint: "No Canvas input gate; delegated children are capped at tier 2" },
  { id: "full", label: "Pass-through tier 3", hint: "No Canvas input gate; this is not an OS sandbox" },
] as const;

type BoardState = {
  connected: boolean;
  /** Whether the connected daemon can freeze/resume PTY child processes. */
  processSuspendSupported: boolean;
  /** Whether the daemon confirms approval/denial before clearing pending gates. */
  approvalAckSupported: boolean;
  /** A client exists and is waiting for its first snapshot (canvas identity included). */
  snapshotPending: boolean;
  coordinatorInputAckSupported: boolean;
  coordinatorInputRecoverySupported: boolean;
  agentForgetAckSupported: boolean;
  agents: Record<string, LiveAgent>;
  /** Initial task brief shown on agent cards and retained per canvas locally. */
  agentTasks: Record<string, string>;
  /** Spawn requests the daemon rejected after the UI accepted the send. */
  failedSpawns: FailedSpawn[];
  /** Latest terminal activity line per agent. Kept outside `agents` so a busy
   * terminal does not rewrite every agent object — and with it every canvas node. */
  activityLines: Record<string, string>;
  /** Board id → name (multiple canvases); "main" always exists. */
  boards: Record<string, string>;
  activeBoard: string;
  edges: Record<string, LiveEdge>;
  /** Explicit daemon rejections for correlated delegation/replay requests. */
  delegationFailures: Record<string, string>;
  dismissedReturns: Record<string, true>;
  workspaces: Record<string, LiveWorkspace>;
  /** The board repo's origin (https) — powers the GitHub shortcuts. */
  repoUrl: string | null;
  /** Opaque identity of the SQLite canvas backing this snapshot. */
  canvasId: string | null;
  recoveryBackupFile: string | null;
  dismissedRecoveryBackups: Record<string, true>;
  dismissBoardRecoveryNotice: () => void;
  cliIdentities: Record<string, { account?: string | null; model?: string | null; source?: string | null }>;
  /** Known agent CLIs resolvable from the connected daemon's PATH; null means unknown/older daemon. */
  detectedClis: string[] | null;
  /** Agent CLIs checked for the daemon's fallback chain; null means unknown/older daemon. */
  fallbackClis: string[] | null;
  gitAvailability: GitAvailability | null;
  /** Registered named CLI accounts (id → account). */
  accounts: Record<string, { account_id: string; cli: string; label: string }>;
  /** PTY bytes produced per usage key since this client connected — the
   * UsagePanel's "session" column. */
  sessionUse: Record<string, number>;
  /** Weekly usage ledger persisted in localStorage (see AcctLedger). */
  acctLedger: AcctLedger;
  /** Meter PTY output into the session + weekly buckets for the
   * agent's account; fires a toast at each weekly-cap threshold. */
  meterOutput: (agentId: string, n: number) => void;
  /** Ingest one PTY packet: fan out to live terminals immediately, batch the
   * rolling transcript mirror for React state. */
  receivePty: (agentId: string, bytes: Uint8Array) => void;
  /** Set a usage key's weekly cap in KB (null resets to the default). */
  setAcctCap: (key: string, kb: number | null) => void;
  /** node_id ("main" or a workspace id) → memory.md text. */
  memories: Record<string, string>;
  /** Typed project-memory cards by repo/workspace scope or the shared `all` scope. */
  memoryCards: Record<string, SnapshotMemoryCard[]>;
  /** Last "lose nothing" digest markdown, when requested. */
  digest: string | null;
  digestBoardId: string | null;
  /** Transient toast — latest info/error line shown bottom-right. */
  notice: string | null;
  notices: { id: number; text: string }[];
  /** Latest PTY transport error per agent, so queue/input failures stay with the terminal that caused them. */
  terminalErrors: Record<string, string>;
  dismissTerminalError: (agentId: string) => void;
  /** Obsidian-style vault browser state. */
  vaultDir: string;
  vaultEntries: string[];
  vaultListing: { dir: string; status: "loading" | "ready" } | { dir: string; status: "unavailable"; error: string } | null;
  /** Repository listings keyed by their requested directory so separate
   * Files and Code editor windows can browse different workspaces safely. */
  repoEntriesByDir: Record<string, string[]>;
  repoFiles: Record<string, { dir: string; path: string; text: string }>;
  repoFileVersions: Record<string, number>;
  /** Path the user explicitly opened; background reads only update mdContents. */
  vaultFileTarget: string | null;
  vaultFile: { path: string; text: string } | null;
  /** Path the user most recently opened in the vault editor. Late file
   * responses still update embedded note content but cannot steal the editor. */
  vaultFileRequestPath: string | null;
  vaultReadFailure: { dir: string; path: string; message: string } | null;
  vaultNavigationBlocked: { dir: string; path: string; message: string } | null;
  vaultReloadBlocked: { dir: string; path: string; message: string } | null;
  vaultStaleNoteRecovery: { dir: string; path: string; message: string } | null;
  /** Latest vault full-text search hits and the query that produced them. */
  vaultHits: { path: string; line: number; text: string }[];
  vaultHitsQuery: string | null;
  /** Results keyed by vault + normalized query so concurrent search surfaces cannot overwrite one another. */
  vaultSearchResults: Record<string, { hits: { path: string; line: number; text: string }[] }>;
  /** Obsidian vaults discovered on this machine (obsidian.json + markers). */
  vaultKnown: { name: string; path: string }[];
  /** Studio dossier markdown (Studios: repo → material). */
  studioDoc: string | null;
  /** Embedded web pages on the canvas: node id -> url, per board. */
  webNodes: Record<string, Record<string, string>>;
  /** Per-page canvas window dimensions, keyed by board and web node id. */
  webNodeSizes: Record<string, { w: number; h: number }>;
  resizeWebNode: (id: string, w: number, h: number, persist?: boolean, boardId?: string, pos?: { x: number; y: number }) => void;
  /** Orchestrator card dimensions, keyed by board and orchestrator id —
   * the canvas resizes every window, command decks included. */
  orchSizes: Record<string, { w: number; h: number }>;
  resizeOrchestrator: (id: string, w: number, h: number, persist?: boolean, boardId?: string, pos?: { x: number; y: number }) => void;
  /** UI theme — swaps the seed tokens; glass derives via color-mix. */
  theme: string;
  setTheme: (t: string) => void;
  /** Artifacts by id — deliverables agents produced. */
  artifacts: Record<string, import("../daemon/client").SnapshotArtifact>;
  /** Kanban notes by id (all boards; filtered by activeBoard in UI). */
  notes: Record<string, { note_id: string; board_id: string; col: string; text: string; pos: number; due?: string }>;
  /** Saved node positions — replayed from the daemon's layout table. */
  positions: Record<string, { x: number; y: number }>;
  /** Per-agent size overrides for cards resized on the canvas. */
  agentSizes: Record<string, { w: number; h?: number }>;
  /** React Flow is the source of transient geometry while a resize gesture is active. */
  resizingAgents: Record<string, boolean>;
  markAgentResizing: (id: string, resizing: boolean) => void;
  resizeAgentCard: (id: string, w: number, h?: number, persist?: boolean, pos?: { x: number; y: number }) => void;
  /** Workspace frame dimensions are local UI state, keyed by workspace ID. */
  workspaceSizes: Record<string, { w: number; h: number }>;
  resizeWorkspace: (id: string, w: number, h: number, pos?: { x: number; y: number }) => void;
  /** agent_id → held command line awaiting operator approval (supervised). */
  approvals: Record<string, string>;
  /** Decisions sent to the daemon and awaiting a correlated approval event. */
  approvalRequests: Record<string, "approve" | "deny">;
  /** Terminal font size — adjustable via the local quick-request router. */
  termFont: number;
  /** Positions displaced by the last manual moves — for local "undo". */
  moveHistory: Array<{ id: string; prev?: { x: number; y: number } }>;
  /** Bump counter telling the canvas to run fitView (local "fit" request). */
  viewCmdN: number;
  /** Saved automations (Deska-style guardrailed task runs). */
  automations: Record<string, AutomationDef>;
  /** Autopilot loops — an instruction re-sent to consoles on a trigger. */
  loops: Record<string, LoopDef>;
  /** agent_id → latest automation guardrail alert (hang / denied policy). */
  attention: Record<string, string>;
  /** `null` marks the beginning of a daemon scrollback replay after reconnect. */
  ptyListeners: Record<string, Set<(bytes: Uint8Array | null) => void>>;
  /** Rolling PTY scrollback per agent (~64KB) — transcript shown when a
   * terminal opens, and rebuilt from the daemon's replay on reconnect. */
  ptyBuffers: Record<string, Uint8Array>;
  /** Last known PTY size per agent (daemon default 80×24). */
  ptySize: Record<string, { cols: number; rows: number }>;
  /** Resizes queued while the socket was down. The client queues them
   * per-socket, but reconnect REPLACES the client — mirroring them here is
   * what lets the next client's first snapshot flush them to the PTYs that
   * are still alive. Input keystrokes are never mirrored: re-typing offline
   * keystrokes into a shell that kept running would be worse than dropping
   * them. */
  offlinePtyResizes: Record<string, { cols: number; rows: number }>;
  /** Latest resize not accepted by the transport yet; only these are replayed after reconnect. */
  pendingPtyResize: Record<string, { cols: number; rows: number; requestId: string }>;
  connect: (token: string) => void;
  setActiveBoard: (boardId: string, draftsSaved?: boolean) => boolean | Promise<boolean>;
  createBoard: (name: string) => boolean;
  /** Pending client-side board duplication — consumed by board_created. */
  pendingBoardCopy: { src: string } | null;
  duplicateBoard: () => void;
  moveToBoard: (nodeId: string, boardId: string) => void;
  renameNode: (nodeId: string, name: string) => void;
  renameBoard: (boardId: string, name: string) => void;
  deleteBoard: (boardId: string) => void;
  deleteEdge: (edgeId: string) => void;
  deleteWorkspace: (workspaceId: string) => void;
  /** agent_id → latest fetched unified diff text. */
  diffTexts: Record<string, string>;
  requestDiff: (agentId: string) => void;
  spawn: (name: string, command: string, workspaceId?: string, permission?: string, accountId?: string, initialInput?: string, boardId?: string, displayTask?: string, requestId?: string) => boolean;
  retryFailedSpawn: (requestId: string) => void;
  dismissFailedSpawn: (requestId: string) => void;
  resumeAgent: (agentId: string) => void;
  freshAgentSession: (agentId: string) => void;
  createAccount: (cli: string, label: string, env?: string) => void;
  deleteAccount: (accountId: string) => void;
  memoryRead: (nodeId: string) => void;
  memoryWrite: (nodeId: string, text: string) => Promise<boolean>;
  memoryCardsRead: (scopeId: string) => void;
  memoryCardsWrite: (scopeId: string, cards: SnapshotMemoryCard[]) => Promise<boolean>;
  digestNow: () => void;
  closeDigest: () => void;
  noteUpsert: (noteId: string | null, col: string, text: string, pos?: number, due?: string) => boolean;
  noteDelete: (noteId: string) => void;
  artifactCreate: (kind: string, title: string, path?: string, text?: string) => Promise<boolean>;
  gitPush: (agentId: string) => void;
  notify: (text: string) => void;
  dismissNotice: (id: number) => void;
  vaultList: (dir: string) => Promise<boolean>;
  repoTree: (dir: string) => void;
  /** Directory the repo explorer opens to — set by per-agent file buttons. */
  explorerDir: string | null;
  /** Monotonic identity for each Files shortcut so repeated clicks can retarget
   * the editor even when they point to the same worktree. */
  explorerRequestSequence: number;
  explorerRequest: { id: number; dir: string | null } | null;
  openExplorer: (dir?: string) => void;
  acknowledgeExplorerRequest: (id: number) => void;
  repoRead: (dir: string, path: string) => void;
  repoWrite: (dir: string, path: string, text: string, baseText: string) => void;
  vaultRead: (path: string, force?: boolean, onRead?: (text: string) => void) => Promise<boolean>;
  vaultReloadNote: (path: string, copy: (drafts: string[]) => Promise<void>) => Promise<boolean>;
  vaultOpenNote: (path: string, force?: boolean) => Promise<boolean>;
  clearVaultNavigationBlockIfClean: () => void;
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
  vaultGraph: { nodes: string[]; edges: [string, string][] } | null;
  vaultDiscover: () => void;
  vaultRegister: (dir: string) => void;
  openObsidian: (path: string) => Promise<void>;
  closeVaultFile: () => void;
  webNodeAdd: (url: string) => void;
  webNodeRemove: (id: string) => void;
  /** Live markdown nodes — vault files pinned on the board, re-polled
   * so an agent editing the file shows up live on the card. */
  mdNodes: Record<string, Record<string, string>>;
  /** Local vault identity for each pinned note (board -> node id -> vault root). */
  mdNodeVaults: Record<string, Record<string, string>>;
  vaultPinMutations: ReadonlySet<string>;
  /** Per-note canvas card dimensions, keyed by Markdown node ID. */
  mdNodeSizes: Record<string, { w: number; h: number }>;
  resizeMdNode: (id: string, w: number, h: number, persist?: boolean, boardId?: string, pos?: { x: number; y: number }) => void;
  mdContents: Record<string, string>;
  /** Binary vault assets (images) as data URLs — filled by vault_asset. */
  vaultAssets: Record<string, string>;
  mdNodeAdd: (path: string, anchor?: string, at?: { x: number; y: number }, heading?: { line: number; title: string }) => void;
  mdNodeRemove: (id: string) => void;
  prepareMdNodeRemoval: (id: string) => boolean | Promise<boolean>;
  mdNodeBindVault: (id: string) => Promise<boolean>;
  /** Heading anchor (normalized lowercase title) a markdown window was
   * pinned at — the window scrolls there on mount. Keyed board -> node id. */
  mdHeadings: Record<string, Record<string, { line: number; title: string }>>;
  /** Tool panels living ON the canvas as nodes (Deska "Add to board") —
   * each renders the live panel UI inside a card: movable, resizable,
   * closable. Keyed per board; node id is `panel-<key>`. */
  panelNodes: Record<string, Record<string, { panel: string; x: number; y: number; w: number; h: number; collapsed?: boolean; expandH?: number; locked?: boolean; maximized?: boolean; prevRect?: { x: number; y: number; w: number; h: number } }>>;
  openPanelNode: (panel: string, pos?: { x: number; y: number }, size?: { w: number; h: number }) => void;
  closePanelNode: (id: string, draftsSaved?: boolean) => void;
  movePanelNode: (id: string, x: number, y: number) => void;
  resizePanelNode: (id: string, w: number, h: number, pos?: { x: number; y: number }) => void;
  collapsePanelNode: (id: string) => void;
  maximizePanelNode: (id: string, viewRect?: { x: number; y: number; w: number; h: number }) => void;
  /** Live terminals living ON the canvas as cards — `term-<agentId>` per
   * board. Popped out of the bottom drawer; movable/resizable/closable. */
  termNodes: Record<string, Record<string, { x: number; y: number; w: number; h: number; collapsed?: boolean; expandH?: number; locked?: boolean; maximized?: boolean; prevRect?: { x: number; y: number; w: number; h: number } }>>;
  /** Clone a panel card beside it (Deska Split Right/Down). */
  splitPanelCard: (id: string, dir: "right" | "down") => void;
  /** Deska card ops: z-order and position lock for canvas cards. */
  cardZ: Record<string, number>;
  toggleCardLock: (id: string) => void;
  bringCardToFront: (id: string) => void;
  sendCardToBack: (id: string) => void;
  /** Close every panel + term card on the active board. */
  closeAllCards: () => Promise<boolean>;
  /** Spawn a uniquely named terminal and pop it out at this flow position. */
  pendingTermPositions: Record<string, { x: number; y: number; expiresAt: number }>;
  spawnTerminalAt: (p: { x: number; y: number }) => boolean;
  /** Same trick for the spawn chooser: right-click "New agent…" plants the
   * spawned card where the click landed. Consumed once. */
  /** Visible canvas rect in flow coords — synced from App's viewport so
   * position-dependent actions (pop-out, spawn) can clamp into view. */
  viewportRect: { left: number; top: number; right: number; bottom: number } | null;
  pendingSpawnPos: { x: number; y: number } | null;
  setPendingSpawnPos: (p: { x: number; y: number } | null) => void;
  pendingSpawnPositions: Record<string, { x: number; y: number }>;
  setSpawnPositionForName: (name: string, pos: { x: number; y: number }) => void;
  setAgentChain: (workspaceId: string, chain: string[]) => void;
  openTermNode: (agentId: string, pos?: { x: number; y: number }) => void;
  closeTermNode: (id: string) => void;
  moveTermNode: (id: string, x: number, y: number) => void;
  /** Move any client-side card (term-/panel-/shape-/md-/web-/orch-) to another board. */
  moveCardToBoard: (id: string, boardId: string, draftsSaved?: boolean) => void;
  resizeTermNode: (id: string, w: number, h: number, pos?: { x: number; y: number }) => void;
  collapseTermNode: (id: string) => void;
  maximizeTermNode: (id: string, viewRect?: { x: number; y: number; w: number; h: number }) => void;
  studioDocNow: (boardId?: string) => boolean | undefined;
  closeStudioDoc: () => void;
  artifactDelete: (artifactId: string) => void;
  createWorkspace: (name: string, repo: string) => boolean | Promise<boolean>;
  delegate: (from: string, name: string, command: string, task: string, permission?: string, position?: { x: number; y: number }, boardId?: string, requestId?: string, initialInput?: string, purpose?: "handoff" | "replay" | "parallel", workspaceId?: string, retryCommand?: string) => boolean;
  kill: (agentId: string) => boolean;
  /** Hand off a finished agent's work: spawn a same-CLI successor whose first
   * input is a brief (who it replaces, branch/files it left, tail of output). */
  handoff: (agentId: string, cli?: string) => boolean;
  /** Re-launch an exited agent in its saved worktree (same id, transcript
   * and uncommitted work kept) — the durable-session resume path. */
  respawn: (agentId: string) => void;
  approveInput: (agentId: string) => Promise<boolean>;
  denyInput: (agentId: string) => Promise<boolean>;
  /** Approve the held input AND lift the agent to "auto" so later
   * commands stop asking (Deska "always allow"). */
  approveAlways: (agentId: string) => Promise<boolean>;
  setPermission: (agentId: string, permission: string) => boolean | Promise<boolean> | undefined;
  /** Dismiss one automation alert row (or every alert with id "*"). */
  dismissAlert: (agentId: string) => void;
  /** Clear returned delegation rows from the inbox. */
  clearReturned: () => void;
  moveNode: (agentId: string, x: number, y: number, recordHistory?: boolean) => void;
  attachPty: (agentId: string, cb: (bytes: Uint8Array | null) => void) => void;
  ptyBuffer: (agentId: string) => Uint8Array | undefined;
  detachPty: (agentId: string, cb?: (bytes: Uint8Array | null) => void) => void;
  sendInput: (agentId: string, bytes: Uint8Array) => boolean;
  resizePty: (agentId: string, cols: number, rows: number) => void;
  /** Ask the daemon to replay an exited agent's saved transcript. */
  requestTranscript: (agentId: string) => void;
  bumpFont: (delta: number) => void;
  undoMove: () => boolean;
  requestView: () => void;
  clearDone: () => Promise<number>;
  /** Local short-request router (Deska-style): runs instant commands
   * client-side — no agent spawn, no token spend. Returns feedback text. */
  quickRequest: (text: string) => string | Promise<string>;
  /** THREAD — the board-commander chat log + intent runner. */
  threadLog: ThreadLine[];
  threadSend: (text: string) => void;
  navRequest: { key: string; n: number } | null;
  edgeDetail: string | null;
  setEdgeDetail: (id: string | null) => void;
  dismissDelegationFailure: (requestId: string) => void;
  /** Open counts the GitHub panels last fetched — shown as live facts in the Library rail. */
  ghCounts: { prs?: number; issues?: number; actions?: number };
  requestNav: (key: string) => void;
  /** Deska's "Show Panel Summaries" — hides each card's last line +
   * inline mini-terminal preview for a quieter board. */
  panelSummaries: boolean;
  togglePanelSummaries: () => void;
  /** Alignment snap mode — when on, a dropped card magnetically aligns
   * to another card's edge/center within a few px. Invisible (no guide
   * lines) and deliberately weak. Off by default: drags land exactly
   * where the pointer lets go. */
  snapAlign: boolean;
  toggleSnapAlign: () => void;
  /** Whether the spawn chooser is open (summoned by the orchestrator's
   * + or the rail's New Task — there is no permanent spawn button). */
  spawnOpen: boolean;
  setSpawnOpen: (v: boolean) => void;
  focusSpawn: () => void;
  /** Deska's "Gather loose windows into groups" — pulls every unwired,
   * unparented agent card into a tight grid and reframes the view. */
  gatherLoose: () => number | null;
  /** Snapshot of the last gather for undo — positions before the moves
   * plus the frame it created. */
  lastGather: { board: string; items: { id: string; kind: "agent" | "panel" | "term" | "md" | "web"; x: number; y: number }[]; frameId: string } | null;
  /** Cards currently flying because gather/undo moved them — the canvas adds
   * a temporary transform-transition class only to these nodes. */
  gatherMotion: { ids: string[]; token: number } | null;
  /** Group frames fading out before they are removed (undo gather). */
  leavingShapes: Record<string, true>;
  undoGather: () => void;
  /** Frame a board rect as a "Group N" region; returns its label. */
  frameNodes: (x: number, y: number, w: number, h: number) => string;
  /** Hide panels and menus — every chrome element (rails, topbar, spawn
   * bubble) collapses to a single restore button. */
  chromeHidden: boolean;
  toggleChrome: () => void;
  /** Bump counter → zoom the canvas in (1) or out (-1). */
  zoomN: { dir: number; n: number };
  /** Live canvas zoom percent (synced from the viewport) — the % readout. */
  zoomPct: number;
  requestZoom: (dir: number) => void;
  /** Ask the board to open a terminal panel for an agent (Panels menu). */
  termRequest: { id: string; name: string; n: number } | null;
  requestTerm: (id: string, name: string) => void;
  /** Ask the canvas to frame one node (workspace tile, agent card). */
  focusNode: { id: string; n: number } | null;
  requestFocus: (id: string) => void;
  createAutomation: (a: {
    name: string;
    prompt: string;
    command: string;
    workspace_id?: string;
    permission?: string;
    idle_secs?: number;
    on_approval?: string;
    interval_secs?: number;
  }) => void;
  runAutomation: (automationId: string) => boolean | Promise<boolean> | undefined;
  deleteAutomation: (automationId: string) => void;
  /** Global automation guardrails + per-automation override flags. */
  guardrails: Guardrails;
  guardrailOverrides: Record<string, boolean>;
  setGuardrails: (patch: Partial<Guardrails>) => void;
  setGuardrailOverride: (automationId: string, on: boolean) => void;
  createLoop: (l: {
    board_id: string;
    target: string;
    instruction: string;
    trigger: string;
    interval_secs?: number;
    pattern?: string;
    max_runs?: number;
  }) => void;
  deleteLoop: (loopId: string) => void;
  setLoopEnabled: (loopId: string, enabled: boolean) => void;
  runLoop: (loopId: string) => void;
  pauseAll: (boardId?: string) => boolean | Promise<boolean> | undefined;
  resumeAll: (boardId?: string) => boolean | Promise<boolean> | undefined;
  pauseAgent: (agentId: string) => boolean | Promise<boolean> | undefined;
  continueAgent: (agentId: string) => boolean | Promise<boolean> | undefined;
  /** Symvibe's saveable layout presets — board id → preset name →
   * roster with each member's name/command/position. localStorage. */
  presets: Record<string, Record<string, { agents: { name: string; command: string; x: number; y: number }[] }>>;
  savePreset: (name: string) => void;
  applyPreset: (name: string) => { found: boolean; requested: number; sent: number };
  deletePreset: (name: string) => void;
  /** Whiteboard shapes (Symvibe's shapes tool) — board id → shape id → def. */
  shapes: Record<string, Record<string, import("../board/types").ShapeDef>>;
  addShape: (kind: import("../board/types").ShapeKind) => void;
  /** Pin arbitrary content onto the canvas as a card (Deska's "Open in canvas"). */
  pinCard: (title: string, body: string, color?: string, anchor?: string, pos?: { x: number; y: number }) => void;
  pinArtifact: (artifact: import("../daemon/client").SnapshotArtifact, pos?: { x: number; y: number }) => void;
  /** nodeId -> panel key the card was pinned from (dashed anchor cable). */
  anchors: Record<string, Record<string, string>>;
  moveShape: (id: string, x: number, y: number) => void;
  updateShape: (id: string, patch: Partial<import("../board/types").ShapeDef>, persist?: boolean) => void;
  deleteShape: (id: string) => void;
  /** Symvibe-style orchestrator cards: a board node wired to consoles with
   * cables; its composer broadcasts the command to every wired PTY. */
  orchestrators: Record<string, { name: string; board: string; wired: string[] }>;
  /** Orchestrator id currently in Connect mode (pick agents to wire). */
  wiringFrom: string | null;
  spawnOrchestrator: () => void;
  setWiring: (orchId: string | null) => void;
  toggleWire: (orchId: string, agentId: string) => void;
  commandAgents: (orchId: string, text: string) => void;
};

let client: DaemonTransport | null = null;
let waitingForCanvasIdentity = false;
let vaultNoteSession = 0;
let vaultNavigationIntent = 0;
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
let pendingActivity: Record<string, string> = {};
let activityFlush: ReturnType<typeof setTimeout> | null = null;

// PTY bytes are high-frequency input events, not UI state. Interactive
// terminals receive every chunk synchronously through ptyListeners; the
// zustand mirror used by previews/search/replays is flushed a few times per
// second so one burst does not translate into one React render per packet.
const PTY_STATE_FLUSH_MS = 150;
const pendingPtyChunks = new Map<string, Uint8Array[]>();
let ptyStateFlush: ReturnType<typeof setTimeout> | null = null;

function mergedPtyBytes(prev: Uint8Array | undefined, chunks: Uint8Array[]): Uint8Array {
  const pendingLength = chunks.reduce((n, chunk) => n + chunk.length, 0);
  const merged = new Uint8Array((prev?.length ?? 0) + pendingLength);
  let offset = 0;
  if (prev) {
    merged.set(prev, 0);
    offset = prev.length;
  }
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged.length > 65_536 ? merged.subarray(merged.length - 65_536) : merged;
}

function flushPendingPtyState(get: () => BoardState, apply: (patch: Partial<BoardState>) => void) {
  if (ptyStateFlush) {
    clearTimeout(ptyStateFlush);
    ptyStateFlush = null;
  }
  if (pendingPtyChunks.size === 0) return;
  const ptyBuffers = { ...get().ptyBuffers };
  for (const [agentId, chunks] of pendingPtyChunks) {
    const prev = ptyBuffers[agentId];
    const merged = mergedPtyBytes(prev, chunks);
    recordPtyBuffer(agentId, prev, chunks, merged);
    ptyBuffers[agentId] = merged;
  }
  pendingPtyChunks.clear();
  apply({ ptyBuffers });
}

// Metering needs byte-accurate totals, not byte-accurate React state. Fold
// packets into a half-second ledger flush and keep transcript-replay skips in
// module memory (they are internal accounting state; nothing renders them).
const METER_FLUSH_MS = 500;
let pendingSessionUse: Record<string, number> = {};
let meterFlush: ReturnType<typeof setTimeout> | null = null;
const ptySkipBytes = new Map<string, number>();

/** Exited PTYs keep their rendered transcript on reconnect. The daemon still
 * replays its rolling tail, so consume that prefix before it reaches the
 * retained preview or mounted terminal. */
function stripExitedReplay(agentId: string, bytes: Uint8Array): Uint8Array | null {
  const skip = ptySkipBytes.get(agentId) ?? 0;
  if (skip <= 0) return bytes;
  const consumed = Math.min(skip, bytes.length);
  ptySkipBytes.set(agentId, skip - consumed);
  if (consumed === bytes.length) return null;
  return bytes.subarray(consumed);
}

const TOKEN = (import.meta.env.VITE_CANVAS_TOKEN as string | undefined) ??
  new URLSearchParams(location.search).get("token") ??
  "";

export function vaultPinMutationKey(dir: string, path: string): string {
  return JSON.stringify([normalizeVaultRoot(dir), path]);
}

async function mutateVaultNote(
  path: string,
  newPath: string | null,
  action: (connection: NonNullable<typeof client>, dir: string) => Promise<void>,
  isIntended = () => true,
): Promise<boolean> {
  const { canvasId, activeBoard: board, vaultDir: dir, vaultPinMutations } = useBoard.getState();
  const connection = client;
  if (!connection || !dir) return false;
  const root = normalizeVaultRoot(dir);
  const key = vaultPinMutationKey(dir, path);
  if (vaultPinMutations.has(key)) return false;
  const matches = (note: string, boundVault: string | undefined) =>
    note === path && !!boundVault && normalizeVaultRoot(boundVault) === root;
  const isCurrent = () => {
    const state = useBoard.getState();
    return client === connection && state.canvasId === canvasId && state.activeBoard === board &&
      state.vaultDir === dir && isIntended();
  };
  const dirtyPins = () => {
    const { mdNodes, mdNodeVaults } = useBoard.getState();
    return Object.entries(mdNodes[board] ?? {}).flatMap(([id, note]) => {
      const boundVault = mdNodeVaults[board]?.[id];
      if (!matches(note, boundVault)) return [];
      const pin = vaultPinDraft(canvasId, board, id);
      return pin?.isDirty() ? [{ id, pin, boundVault }] : [];
    });
  };
  const blocked = () => {
    useBoard.getState().notify("Note left unchanged. Save or cancel its pinned Vault draft before moving it.");
    return false;
  };
  const pins = dirtyPins();
  if (newPath === null && pins.length) return blocked();
  useBoard.setState({ vaultPinMutations: new Set([...vaultPinMutations, key]) });
  try {
    for (const { id, pin, boundVault } of pins) {
      const ownsPin = () => {
        const state = useBoard.getState();
        return isCurrent() && state.mdNodes[board]?.[id] === path &&
          state.mdNodeVaults[board]?.[id] === boundVault && vaultPinDraft(canvasId, board, id) === pin;
      };
      if (!ownsPin() || !(await pin.save(ownsPin).catch(() => false))) return blocked();
    }
    if (!isCurrent() || dirtyPins().length) return blocked();
    await action(connection, dir);

    const state = useBoard.getState();
    if (state.canvasId !== canvasId) return true;
    const mdNodes = { ...state.mdNodes };
    const mdNodeVaults = { ...state.mdNodeVaults };
    let changed = false;
    for (const [boardId, notes] of Object.entries(state.mdNodes)) {
      for (const [id, note] of Object.entries(notes)) {
        if (!matches(note, state.mdNodeVaults[boardId]?.[id])) continue;
        changed = true;
        if (mdNodes[boardId] === notes) mdNodes[boardId] = { ...notes };
        if (newPath !== null) {
          mdNodes[boardId][id] = newPath;
        } else {
          delete mdNodes[boardId][id];
          const bindings = state.mdNodeVaults[boardId];
          if (mdNodeVaults[boardId] === bindings) mdNodeVaults[boardId] = { ...bindings };
          delete mdNodeVaults[boardId][id];
        }
      }
    }
    if (changed) {
      persistCanvasValue("cv-mdnodes", canvasId, mdNodes);
      if (newPath === null) persistCanvasValue("cv-mdnode-vaults", canvasId, mdNodeVaults);
      useBoard.setState({ mdNodes, mdNodeVaults });
    }
    return true;
  } finally {
    const pending = new Set(useBoard.getState().vaultPinMutations);
    pending.delete(key);
    useBoard.setState({ vaultPinMutations: pending });
  }
}

const pendingAgentForgets = new Map<string, { agentId: string; resolve: (success: boolean) => void; timer: ReturnType<typeof setTimeout> }>();

export const useBoard = create<BoardState>((set, get) => ({
  connected: false,
  processSuspendSupported: !/^win/i.test(navigator.platform),
  approvalAckSupported: false,
  // Don't allow create actions in the brief render before the initial daemon
  // snapshot establishes the active canvas/board identity.
  snapshotPending: Boolean(TOKEN) || isTauri(),
  coordinatorInputAckSupported: false,
  coordinatorInputRecoverySupported: false,
  agentForgetAckSupported: false,
  agents: {},
  agentTasks: {},
  failedSpawns: [],
  activityLines: {},
  boards: { main: "Main" },
  activeBoard: "main",
  edges: {},
  delegationFailures: {},
  dismissedReturns: {},
  workspaces: {},
  repoUrl: null,
  canvasId: null,
  recoveryBackupFile: null,
  dismissedRecoveryBackups: {},
  dismissBoardRecoveryNotice: () => {
    const { canvasId, recoveryBackupFile, dismissedRecoveryBackups } = get();
    if (!canvasId || !recoveryBackupFile) return;
    const dismissed = { ...dismissedRecoveryBackups, [recoveryBackupFile]: true as const };
    set({ dismissedRecoveryBackups: dismissed });
    persistCanvasValue(DISMISSED_RECOVERY_BACKUPS_KEY, canvasId, dismissed);
  },
  cliIdentities: {},
  detectedClis: null,
  fallbackClis: null,
  gitAvailability: null,
  accounts: {},
  memories: {},
  memoryCards: {},
  digest: null,
  digestBoardId: null,
  notice: null,
  notices: [],
  terminalErrors: {},
  vaultDir: "",
  vaultEntries: [],
  vaultListing: null,
  repoEntriesByDir: {},
  repoFiles: {},
  repoFileVersions: {},
  vaultFileTarget: null,
  vaultFile: null,
  vaultFileRequestPath: null,
  vaultReadFailure: null,
  vaultNavigationBlocked: null,
  vaultReloadBlocked: null,
  vaultStaleNoteRecovery: null,
  vaultHits: [],
  vaultHitsQuery: null,
  vaultSearchResults: {},
  vaultKnown: [],
  studioDoc: null,
  theme: localStorage.getItem("cv-theme") ?? "obsidian",
  setTheme: (t) => {
    localStorage.setItem("cv-theme", t);
    document.documentElement.dataset.theme = t;
    set({ theme: t });
  },
  webNodes: {},
  webNodeSizes: {},
  resizeWebNode: (id, w, h, persist = true, boardId = get().activeBoard, pos) => {
    const next = { ...get().webNodeSizes, [`${boardId}:${id}`]: { w: Math.max(320, w), h: Math.max(220, h) } };
    if (persist) persistCanvasValue("cv-webnodesizes", get().canvasId, next);
    set({ webNodeSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (persist && pos) client?.moveNode(id, pos.x, pos.y);
  },
  orchSizes: (() => {
    try { return JSON.parse(localStorage.getItem("cv-orchsizes") ?? "{}"); } catch { return {}; }
  })(),
  resizeOrchestrator: (id, w, h, persist = true, boardId = get().activeBoard, pos) => {
    const next = { ...get().orchSizes, [`${boardId}:${id}`]: { w: Math.max(292, w), h: Math.max(190, h) } };
    if (persist) localStorage.setItem("cv-orchsizes", JSON.stringify(next));
    set({ orchSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (persist && pos) client?.moveNode(id, pos.x, pos.y);
  },
  notes: {},
  artifacts: {},
  positions: {},
  agentSizes: {},
  resizingAgents: {},
  markAgentResizing: (id, resizing) => set((s) => {
    if (resizing) return { resizingAgents: { ...s.resizingAgents, [id]: true } };
    const next = { ...s.resizingAgents };
    delete next[id];
    return { resizingAgents: next };
  }),
  resizeAgentCard: (id, w, h, persist = true, pos) => {
    const next = { ...get().agentSizes, [id]: { w, h } };
    if (persist) persistCanvasValue("cv-agentsizes", get().canvasId, next);
    set({ agentSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (persist && pos) client?.moveNode(id, pos.x, pos.y);
  },
  workspaceSizes: {},
  resizeWorkspace: (id, w, h, pos) => {
    const next = { ...get().workspaceSizes, [id]: { w: Math.max(520, w), h: Math.max(320, h) } };
    persistCanvasValue("cv-workspacesizes", get().canvasId, next);
    set({ workspaceSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (pos) client?.moveNode(id, pos.x, pos.y);
  },
  approvals: {},
  approvalRequests: {},
  termFont: (() => {
    const saved = Number(localStorage.getItem("cv-term-font"));
    return Number.isFinite(saved) && saved >= 9 && saved <= 22 ? saved : 13;
  })(),
  moveHistory: [],
  viewCmdN: 0,
  automations: {},
  loops: {},
  guardrails: loadGuardrails().guardrails,
  guardrailOverrides: loadGuardrails().overrides,
  attention: {},
  ptyListeners: {},
  ptyBuffers: {},
  ptySize: {},
  offlinePtyResizes: {},
  pendingPtyResize: {},
  sessionUse: {},
  acctLedger: blankLedger(),

  connect: (token: string) => {
    const t = token || TOKEN;
    // A client whose socket already closed is dead weight — drop it so a
    // manual "connect" click (or the auto-reconnect timer) can retry.
    if (client && client.isClosed()) client = null;
    if (client || (!t && !isTauri())) return;
    waitingForCanvasIdentity = get().canvasId !== null;
    let receivedSnapshot = false;
    let canvasSwitchVetoed = false;
    set({ snapshotPending: true });
    const acknowledgeSpawnRetry = (requestId: string) => set((state) => {
      if (!state.failedSpawns.some((failed) => failed.retryRequestId === requestId)) return {};
      const failedSpawns = state.failedSpawns.filter((failed) => failed.retryRequestId !== requestId);
      persistCanvasValue(FAILED_SPAWNS_KEY, state.canvasId, failedSpawns);
      return { failedSpawns };
    });
    const handlers = {
      onControl: (msg: ServerMsg) => {
        if (canvasSwitchVetoed || client !== connection || (waitingForCanvasIdentity && msg.type !== "snapshot")) return;
        const { agents, edges } = get();
        switch (msg.type) {
          case "notice":
            get().notify(msg.message);
            break;
          case "spawned": {
            // Chain fallback replacements arrive with "(fallback: cli)" in
            // the name — surface the substitution so a silent CLI swap never
            // goes unnoticed.
            if (msg.fallback_from) {
              const actual = (msg.command ?? "").split(/\s+/)[0];
              get().notify(`fallback: ${msg.fallback_from} failed at launch — spawned as ${actual}`);
            }
            // Free any Dex spawn-name reservation once the daemon confirms
            // the terminal exists. The TTL remains the fallback for launches
            // rejected before a `spawned` event arrives.
            if (msg.request_id) clearPendingAgentName(msg.name, msg.request_id);
            if (msg.request_id) acknowledgeSpawnRetry(msg.request_id);
            const previousFallback = msg.fallback_from
              ? Object.values(agents).find((agent) => agent.name === msg.name)
              : undefined;
            const spawnAttempt = takePendingSpawnAttempt(msg.name, get().canvasId, msg.request_id ?? undefined);
            const task = spawnAttempt?.displayTask ?? (previousFallback ? get().agentTasks[previousFallback.id] : undefined);
            const agentTasks = task
              ? { ...get().agentTasks, [msg.agent_id]: task }
              : get().agentTasks;
            if (task) persistCanvasValue("cv-agenttasks", get().canvasId, agentTasks);
            set({
              ...(task ? { agentTasks } : {}),
              agents: {
                ...agents,
                [msg.agent_id]: {
                  id: msg.agent_id,
                  name: msg.name,
                  command: msg.command,
                  permission: msg.permission ?? "supervised",
                  status: "working",
                  statusSource: "heuristic",
                  workspace_id: msg.workspace_id ?? null,
                  board_id: msg.board_id ?? "main",
                  seenAt: Date.now(),
                  account_label: pendingAccts.get(msg.name) ?? null,
                  worktree: msg.worktree ?? undefined,
                  session: msg.session ?? null,
                },
              },
            });
            // A spawn that was asked for a canvas terminal card (right-click
            // "New terminal") pops out at the remembered spot.
            const pendingTerminal = get().pendingTermPositions[msg.name];
            if (pendingTerminal) {
              const pendingTermPositions = { ...get().pendingTermPositions };
              delete pendingTermPositions[msg.name];
              set({ pendingTermPositions });
              if (pendingTerminal.expiresAt > Date.now()) {
                get().openTermNode(msg.agent_id, pendingTerminal);
              }
            }
            const pSpawn = get().pendingSpawnPos;
            if (pSpawn) {
              set({ pendingSpawnPos: null });
              get().moveNode(msg.agent_id, pSpawn.x, pSpawn.y);
            }
            const namedSpawn = get().pendingSpawnPositions[msg.name];
            if (namedSpawn) {
              const pendingSpawnPositions = { ...get().pendingSpawnPositions };
              delete pendingSpawnPositions[msg.name];
              set({ pendingSpawnPositions });
              get().moveNode(msg.agent_id, namedSpawn.x, namedSpawn.y);
            }
            // An unclaimed loose spawn still needs a STABLE birth position.
            // The canvas fallback grid is viewport-relative and re-evaluated
            // on every board recompute, so a card left implicit teleports
            // into the current view as soon as any store write lands mid-pan
            // (PTY output flushes several times a second) — dragging the
            // card back into the viewport halo and waking its suspended
            // terminal/preview. Freeze the in-view birth position once, here,
            // so every spawn path (dock, thread, quick spawn) stays put.
            if (!pSpawn && !namedSpawn && !msg.workspace_id && !get().positions[msg.agent_id]) {
              const st = get();
              const spawnBoard = msg.board_id ?? "main";
              const occupied = [
                ...Object.values(st.agents)
                  .filter((a) => a.id !== msg.agent_id && (a.board_id ?? "main") === spawnBoard && !a.workspace_id && st.positions[a.id])
                  .map((a) => ({ ...st.positions[a.id], w: st.agentSizes[a.id]?.w ?? DEFAULT_AGENT_CARD_SIZE.w, h: st.agentSizes[a.id]?.h ?? DEFAULT_AGENT_CARD_SIZE.h })),
                ...Object.values(st.panelNodes[spawnBoard] ?? {}).map((n) => ({ x: n.x, y: n.y, w: n.w ?? 320, h: n.h ?? 420 })),
                ...Object.values(st.termNodes[spawnBoard] ?? {}).map((n) => ({ x: n.x, y: n.y, w: n.w ?? 560, h: n.h ?? 320 })),
              ];
              const [spot] = getAgentSpawnPositions(1, st.viewportRect, occupied);
              if (spot) get().moveNode(msg.agent_id, spot.x, spot.y, false);
            }
            break;
          }
          case "spawn_rejected": {
            const attempt = takePendingSpawnAttempt(msg.name, get().canvasId, msg.request_id);
            clearPendingAgentName(msg.name, msg.request_id);
            const pendingTermPositions = { ...get().pendingTermPositions };
            if (pendingTermPositions[msg.name]) {
              delete pendingTermPositions[msg.name];
              set({ pendingTermPositions });
            }
            const pendingSpawnPositions = { ...get().pendingSpawnPositions };
            if (pendingSpawnPositions[msg.name]) {
              delete pendingSpawnPositions[msg.name];
              set({ pendingSpawnPositions });
            }
            set((state) => {
              const retry = state.failedSpawns.find((failed) => failed.retryRequestId === msg.request_id);
              if (!attempt && !retry) return {};
              const updated = retry
                ? state.failedSpawns.map((failed) => failed.retryRequestId === msg.request_id ? { ...failed, retryRequestId: undefined, message: msg.message } : failed)
                : [...state.failedSpawns.filter((failed) => failed.requestId !== msg.request_id), { ...attempt!, message: msg.message }];
              const failedSpawns = updated;
              persistCanvasValue(FAILED_SPAWNS_KEY, state.canvasId, failedSpawns);
              return { failedSpawns, spawnOpen: true };
            });
            get().notify(`could not start ${msg.name}: ${msg.message}`);
            break;
          }
          case "workspace_created":
            set({
              workspaces: {
                ...get().workspaces,
                [msg.workspace_id]: {
                  id: msg.workspace_id,
                  name: msg.name,
                  repo: msg.repo,
                  board_id: msg.board_id ?? "main",
                },
              },
            });
            break;
          case "workspace_deleted": {
            const { [msg.workspace_id]: _gone, ...rest } = get().workspaces;
            // Agents of the dead workspace are detached but stay on the board.
            const agents = { ...get().agents };
            for (const a of Object.values(agents)) {
              if (a.workspace_id === msg.workspace_id) {
                agents[a.id] = { ...a, workspace_id: null };
              }
            }
            set({ workspaces: rest, agents });
            break;
          }
          case "board_created": {
            set({
              boards: { ...get().boards, [msg.board_id]: msg.name },
            });
            // duplicateBoard queued a client-side copy: clone the source
            // board's shapes/notes/panels/web cards into the new board.
            const dup = get().pendingBoardCopy;
            if (dup) {
              set({ pendingBoardCopy: null });
              const src = dup.src;
              const dst = msg.board_id;
              const clone = <T,>(all: Record<string, Record<string, T>>, key: string) => {
                const next = { ...all, [dst]: { ...(all[dst] ?? {}), ...(all[src] ?? {}) } };
              persistCanvasValue(key, get().canvasId, next);
                return next;
              };
              const shapes = clone(get().shapes, "cv-shapes");
              const mdNodes = clone(get().mdNodes, "cv-mdnodes");
              const mdNodeVaults = clone(get().mdNodeVaults, "cv-mdnode-vaults");
              const mdNodeSizes = { ...get().mdNodeSizes };
              for (const id of Object.keys(mdNodes[dst] ?? {})) {
                const size = mdNodeSizes[`${src}:${id}`] ?? mdNodeSizes[id];
                if (size) mdNodeSizes[`${dst}:${id}`] = { ...size };
              }
              persistCanvasValue("cv-mdnodesizes", get().canvasId, mdNodeSizes);
              const panelNodes = clone(get().panelNodes, "cv-panelnodes");
              const webNodes = clone(get().webNodes, "cv-webnodes");
              // positions is a flat id → {x,y} map: copy the entries for the
              // cards we just cloned so they land in the same spots.
              const positions = { ...get().positions };
              for (const id of [
                ...Object.keys(shapes[dst] ?? {}),
                ...Object.keys(mdNodes[dst] ?? {}),
                ...Object.keys(panelNodes[dst] ?? {}),
                ...Object.keys(webNodes[dst] ?? {}),
              ]) {
                if (positions[id]) positions[id] = { ...positions[id] };
              }
              set({ shapes, mdNodes, mdNodeVaults, mdNodeSizes, panelNodes, webNodes, positions });
              get().setActiveBoard(dst);
              get().notify(`board duplicated — cards copied (agents stay on ${get().boards[src] ?? src})`);
            }
            break;
          }
          case "node_renamed": {
            const a = get().agents[msg.node_id];
            const w = get().workspaces[msg.node_id];
            if (a) {
              set({ agents: { ...get().agents, [msg.node_id]: { ...a, name: msg.name } } });
            } else if (w) {
              set({ workspaces: { ...get().workspaces, [msg.node_id]: { ...w, name: msg.name } } });
            }
            break;
          }
          case "board_renamed":
            set({ boards: { ...get().boards, [msg.board_id]: msg.name } });
            break;
          case "board_deleted": {
            const boards = { ...get().boards };
            delete boards[msg.board_id];
            const patch: Partial<BoardState> = { boards };
            if (get().activeBoard === msg.board_id) patch.activeBoard = "main";
            set(patch);
            break;
          }
          case "diff_detail":
            set({ diffTexts: { ...get().diffTexts, [msg.agent_id]: msg.diff } });
            break;
          case "board_moved": {
            const a = get().agents[msg.node_id];
            const w = get().workspaces[msg.node_id];
            if (a) {
              set({
                agents: {
                  ...get().agents,
                  [msg.node_id]: { ...a, board_id: msg.board_id },
                },
              });
            } else if (w) {
              set({
                workspaces: {
                  ...get().workspaces,
                  [msg.node_id]: { ...w, board_id: msg.board_id },
                },
              });
            }
            break;
          }
          case "pty_resized": {
            // Daemon ACK for a resize we sent with a request_id — clear the
            // pending entry so it isn't replayed on the next reconnect.
            const pending = get().pendingPtyResize;
            const entry = pending[msg.agent_id];
            if (entry && entry.requestId === msg.request_id) {
              const pendingPtyResize = { ...pending };
              delete pendingPtyResize[msg.agent_id];
              set({ pendingPtyResize });
            }
            break;
          }
          case "status":
            if (agents[msg.agent_id]) {
              if (msg.status === "exited") {
                const pendingPtyResize = { ...get().pendingPtyResize };
                delete pendingPtyResize[msg.agent_id];
                set({ pendingPtyResize });
              }
              set({
                agents: {
                  ...agents,
                  [msg.agent_id]: {
                    ...agents[msg.agent_id],
                    status: msg.status === "paused" ? agents[msg.agent_id].status : msg.status as LiveAgent["status"],
                    statusSource: msg.source ?? (msg.status === "paused" || msg.status === "exited" ? "process" : msg.status === "blocked" || msg.status === "done" ? "canvas" : "heuristic"),
                    paused: msg.status === "paused" ? true : msg.status === "exited" ? false : agents[msg.agent_id].paused,
                  },
                },
              });
            }
            break;
          case "activity":
            if (agents[msg.agent_id]) {
              // Coalesce bursts — a busy agent can emit a line every few ms;
              // one store write per 400ms keeps the board fluid.
              pendingActivity[msg.agent_id] = msg.line;
              if (!activityFlush) {
                activityFlush = setTimeout(() => {
                  activityFlush = null;
                  const batch = pendingActivity;
                  pendingActivity = {};
                  const curLines = get().activityLines;
                  let linesChanged = false;
                  const activityLines = { ...curLines };
                  let attentionChanged = false;
                  const attention = { ...get().attention };
                  for (const [aid, line] of Object.entries(batch)) {
                    if (!get().agents[aid]) continue;
                    if (activityLines[aid] !== line) {
                      activityLines[aid] = line;
                      linesChanged = true;
                    }
                    if (attention[aid]) {
                      delete attention[aid];
                      attentionChanged = true;
                    }
                  }
                  const patch: Partial<BoardState> = {};
                  if (linesChanged) patch.activityLines = activityLines;
                  if (attentionChanged) patch.attention = attention;
                  if (Object.keys(patch).length > 0) set(patch);
                }, 400);
              }
            }
            break;
          case "needs_attention":
            set({
              attention: { ...get().attention, [msg.agent_id]: msg.reason },
            });
            break;
          case "automation_saved":
            set({
              automations: {
                ...get().automations,
                [msg.automation.id]: msg.automation,
              },
            });
            break;
          case "automation_ran": {
            const automation = get().automations[msg.automation_id];
            if (automation) {
              set({ automations: {
                ...get().automations,
                [msg.automation_id]: { ...automation, last_run_at: msg.last_run_at, next_run_at: msg.next_run_at },
              } });
            }
            break;
          }
          case "automation_deleted": {
            const next = { ...get().automations };
            delete next[msg.automation_id];
            set({ automations: next });
            break;
          }
          case "loop_saved":
            set({
              loops: { ...get().loops, [msg.l.loop_id]: msg.l },
            });
            break;
          case "loop_deleted": {
            const next = { ...get().loops };
            delete next[msg.loop_id];
            set({ loops: next });
            break;
          }
          case "diff":
            if (agents[msg.agent_id]) {
              set({
                agents: {
                  ...agents,
                  [msg.agent_id]: {
                    ...agents[msg.agent_id],
                    files: msg.files,
                    paths: msg.paths ?? agents[msg.agent_id].paths,
                    branch: msg.branch ?? agents[msg.agent_id].branch,
                  },
                },
              });
            }
            break;
          case "needs_approval": {
            set({ approvals: { ...get().approvals, [msg.agent_id]: msg.line } });
            const name = get().agents[msg.agent_id]?.name ?? msg.agent_id;
            sysNotify(`${name} needs approval`, msg.line, msg.agent_id);
            break;
          }
          case "approval_resolved": {
            const line = get().approvals[msg.agent_id];
            const approvals = { ...get().approvals };
            delete approvals[msg.agent_id];
            const approvalRequests = { ...get().approvalRequests };
            delete approvalRequests[msg.agent_id];
            set({ approvals, approvalRequests });
            const name = get().agents[msg.agent_id]?.name ?? msg.agent_id;
            set((s) => ({ threadLog: logLine(s.threadLog, "thread", `${msg.approved ? "approved" : "denied"} pending input for ${name}${line ? `: ${line}` : ""}`, msg.agent_id, threadKeyForCanvas(s.canvasId)) }));
            break;
          }
          case "approval_failed": {
            const approvalRequests = { ...get().approvalRequests };
            delete approvalRequests[msg.agent_id];
            const approvals = { ...get().approvals };
            if (!msg.pending) delete approvals[msg.agent_id];
            set({ approvalRequests, approvals });
            const name = get().agents[msg.agent_id]?.name ?? msg.agent_id;
            set((s) => ({ threadLog: logLine(s.threadLog, "thread", `${msg.pending ? "approval failed; retry available" : "approval expired or already resolved"} for ${name}: ${msg.message}`, msg.agent_id, threadKeyForCanvas(s.canvasId)) }));
            get().notify(msg.message);
            break;
          }
          case "permission_changed": {
            const a = get().agents;
            if (a[msg.agent_id]) {
              set({ agents: { ...a, [msg.agent_id]: { ...a[msg.agent_id], permission: msg.permission } } });
            }
            break;
          }
          case "delegation_removed": {
            set((st) => {
              const edges = { ...st.edges };
              delete edges[msg.edge_id];
              return { edges, edgeDetail: st.edgeDetail === msg.edge_id ? null : st.edgeDetail };
            });
            break;
          }
          case "delegation": {
            const childName = get().agents[msg.to]?.name ?? msg.to;
            // Only use the name-based compatibility path for daemons that
            // omit request_id. A stale or unknown correlated ID must not
            // consume a different in-flight request with the same name.
            const pending = msg.request_id
              ? takeDelegationRequest(msg.request_id)
              : takeLegacyDelegationRequest(msg.from, childName, undefined, get().canvasId);
            const matchedRequestId = msg.request_id ?? (
              pending && "requestId" in pending && typeof pending.requestId === "string"
                ? pending.requestId
                : undefined
            );
            clearParallelRetryHint(matchedRequestId);
            forgetRememberedDexDispatch(get().canvasId, matchedRequestId);
            if (matchedRequestId) clearPendingAgentName(childName, matchedRequestId);
            // A reconnect snapshot can already include this buffered dispatch
            // with a newer owner or a result. Its existing ticket wins.
            if (edges[msg.edge_id]) break;
            if (pending?.position) get().moveNode(msg.to, pending.position.x, pending.position.y);
            if (pending?.purpose === "handoff") {
              const parentName = get().agents[msg.from]?.name ?? msg.from;
              get().notify(`handoff: ${parentName} → ${childName}`);
            }
            set({
              edges: {
                ...edges,
                [msg.edge_id]: {
                  id: msg.edge_id,
                  from: msg.from,
                  to: msg.to,
                  task: msg.task,
                  request_id: msg.request_id,
                  // Live delegation events do not carry the persisted edge
                  // timestamp. Stamp receipt so a new task wins over a
                  // restored edge for the same agent until the next snapshot.
                  created_at: new Date().toISOString(),
                  state: "delegated",
                },
              },
            });
            // The daemon emits `spawned` before `delegation`; announce the
            // worker here, when its task and orchestrator edge are present.
            if (get().orchestrators[msg.from]) {
              const name = get().agents[msg.to]?.name ?? msg.to;
              set((s) => ({ threadLog: logLine(
                s.threadLog,
                "thread",
                `parallel worker ${name} started for: ${msg.task.slice(0, 160)}; waiting for CANVAS_RESULT`,
                msg.to,
                threadKeyForCanvas(s.canvasId),
                { delegationStartedId: msg.edge_id },
              ) }));
            }
            break;
          }
          case "delegation_already_accepted": {
            const pending = takeDelegationRequest(msg.request_id);
            clearParallelRetryHint(msg.request_id);
            forgetRememberedDexDispatch(get().canvasId, msg.request_id);
            if (!pending) break;
            clearPendingAgentName(pending.name, msg.request_id);
            const detail = `Delegation for ${pending.name} was already accepted as ticket ${msg.edge_id}.`;
            if (pending.purpose === "parallel" || pending.purpose === "handoff") {
              set((s) => ({ threadLog: logLine(s.threadLog, "thread", detail, msg.to, threadKeyForCanvas(s.canvasId)) }));
            }
            get().notify(detail);
            break;
          }
          case "delegation_dispatch_uncertain": {
            const pending = markDelegationUncertain(get().canvasId, msg.request_id, msg.from);
            if (!pending) break;
            clearParallelRetryHint(msg.request_id);
            clearPendingAgentName(pending.name, msg.request_id);
            const detail = `Dispatch for ${pending.name} is unconfirmed. ${msg.message} Check the board before sending a new request.`;
            if (pending.purpose === "parallel" || pending.purpose === "handoff") {
              set((s) => ({ threadLog: logLine(s.threadLog, "thread", detail, undefined, threadKeyForCanvas(s.canvasId)) }));
            }
            get().notify(detail);
            break;
          }
          case "delegation_reassigned": {
            const edge = edges[msg.edge_id];
            if (edge?.state === "delegated" && edge.to === msg.previous_to && edge.to !== msg.to) {
              set({ edges: { ...edges, [msg.edge_id]: { ...edge, to: msg.to } } });
            }
            break;
          }
          case "delegation_rejected": {
            const pending = takeDelegationRequest(msg.request_id);
            const retryCommand = takeParallelRetryCommand(msg.request_id);
            forgetRememberedDexDispatch(get().canvasId, msg.request_id);
            const name = pending?.name ?? msg.name;
            clearPendingAgentName(name, msg.request_id);
            if (pending?.purpose === "replay") {
              set((state) => ({ delegationFailures: { ...state.delegationFailures, [msg.request_id]: msg.message } }));
            }
            const from = pending?.from ?? msg.from;
            const orchestrator = get().orchestrators[from];
            if (orchestrator) {
              const retry = parallelRetryHint(pending) || (retryCommand ? ` Retry only this worker with: ${retryCommand}` : "");
              set((s) => ({ threadLog: logLine(s.threadLog, "thread", `parallel worker ${name} failed to start: ${msg.message}.${retry}`, undefined, threadKeyForCanvas(s.canvasId)) }));
            }
            get().notify(`could not start ${name}: ${msg.message}`);
            break;
          }
          case "result": {
            const edge = edges[msg.edge_id];
            if (edge && (edge.state !== "returned" || edge.result !== msg.summary || edge.files !== msg.files)) {
              const to = get().agents[edge.to]?.name ?? edge.to;
              sysNotify(`${to} returned`, msg.summary ?? "delegation done", edge.to);
              const orchestrator = get().orchestrators[edge.from];
              const returned: LiveEdge = { ...edge, result: msg.summary, files: msg.files, state: "returned", failure_reason: undefined };
              if (orchestrator) {
                set((s) => ({ threadLog: logDelegationResult(s.threadLog, returned, to, threadKeyForCanvas(s.canvasId)) }));
              }
              set({
                edges: {
                  ...edges,
                  [msg.edge_id]: returned,
                },
              });
            }
            break;
          }
          case "delegation_failed": {
            const edge = edges[msg.edge_id];
            if (edge && edge.state !== "returned") {
              const reason = msg.failure_reason ?? edge.failure_reason;
              if (edge.state === "failed" && edge.failure_reason === reason) break;
              if (reason === "input_delivery_unconfirmed" || get().orchestrators[edge.from]) {
                const name = get().agents[edge.to]?.name ?? edge.to;
                set((s) => ({ threadLog: reason === "input_delivery_unconfirmed"
                  ? logUnconfirmedDelegation(s.threadLog, edge, name, threadKeyForCanvas(s.canvasId))
                  : logLine(s.threadLog, "thread", `parallel worker ${name} failed before returning a result`,
                    edge.to, threadKeyForCanvas(s.canvasId)) }));
              }
              set({
                edges: {
                  ...edges,
                  [msg.edge_id]: { ...edge, state: "failed", failure_reason: reason },
                },
              });
            }
            break;
          }
          case "snapshot": {
            const snapshotCanvasId = msg.canvas_id ?? null;
            const previousCanvasId = get().canvasId;
            const changingCanvas = snapshotCanvasId !== previousCanvasId;
            const leavingKnownCanvas = changingCanvas && previousCanvasId !== null;
            if (leavingKnownCanvas && [...vaultDraftSavers.values()].some((editor) => editor.draft() !== null)) {
              canvasSwitchVetoed = true;
              get().notify("Canvas switch canceled. Reconnect to the original canvas to save your Vault drafts, or copy them before switching.");
              if (connection instanceof CanvasClient) connection.close();
              else {
                connection.dispose();
                handlers.onClose();
              }
              return;
            }
            if (changingCanvas) {
              flushPendingPtyState(get, (patch) => set(patch));
              for (const cancel of activeReplyWatches.values()) cancel("canvas-switched");
              vaultNoteSession++;
              pendingVaultListing?.finish(null);
              pendingVaultRead?.finish(null);
              for (const read of pendingPinReads.values()) read.finish(null);
            }
            const firstSnapshotForCanvas = !receivedSnapshot || changingCanvas;
            receivedSnapshot = true;
            waitingForCanvasIdentity = false;
            const agents = Object.fromEntries(
              msg.agents.map((a) => [
                a.agent_id,
                {
                  id: a.agent_id,
                  name: a.name,
                  command: a.command,
                  permission: a.permission ?? "supervised",
                  status: a.status as LiveAgent["status"],
                  runtime_connection: a.runtime_connection,
                  statusSource: a.status_source ?? (
                    a.status === "paused" || a.status === "exited" ? "process" :
                    a.status === "blocked" || a.status === "done" ? "canvas" :
                    ["idle", "working", "waiting"].includes(a.status) ? "heuristic" : "stored"
                  ),
                  paused: a.paused ?? a.status === "paused",
                  workspace_id: a.workspace_id ?? null,
                  board_id: a.board_id ?? "main",
                  account_label: a.account_label ?? null,
                  worktree: a.worktree || undefined,
                  session: a.session ?? null,
                  output_bytes: a.output_bytes,
                  restored: true,
                  resumable: a.resumable ?? false,
                  files: a.files ?? 0,
                  paths: a.paths ?? [],
                  branch: a.branch ?? undefined,
                },
              ]),
            );
            const pendingPtyResize = Object.fromEntries(
              Object.entries(get().pendingPtyResize).filter(([agentId]) => agents[agentId]),
            );
            const savedAgentTasks = loadCanvasValue("cv-agenttasks", snapshotCanvasId, previousCanvasId, get().agentTasks);
            const restoredFailedSpawns = normalizeFailedSpawns(loadCanvasValue<unknown>(FAILED_SPAWNS_KEY, snapshotCanvasId, previousCanvasId, get().failedSpawns));
            const liveAgentIds = new Set(Object.keys(agents));
            const agentTasks: Record<string, string> = Object.fromEntries(
              Object.entries(savedAgentTasks).filter(([agentId]) => liveAgentIds.has(agentId)),
            );
            let agentTasksChanged = Object.keys(agentTasks).length !== Object.keys(savedAgentTasks).length;
            for (const agent of msg.agents) {
              if (agentTasks[agent.agent_id]) continue;
              const pendingAttempt = takePendingSpawnAttempt(agent.name, snapshotCanvasId);
              if (pendingAttempt?.displayTask) {
                agentTasks[agent.agent_id] = pendingAttempt.displayTask;
                agentTasksChanged = true;
              }
            }
            const failedSpawns = restoredFailedSpawns.flatMap((failed): FailedSpawn[] => {
              if (!failed.retryRequestId) return [failed];
              const namedAgents = msg.agents.filter((agent) => agent.name.toLowerCase() === failed.name.toLowerCase() && (agent.board_id ?? "main") === failed.boardId);
              if (namedAgents.length === 0) {
                return [{ ...failed, retryRequestId: undefined, message: "The retry did not appear in the reconnected board. You can safely try again." }];
              }
              if (namedAgents.length === 1) {
                const agent = namedAgents[0];
                const existingTask = agentTasks[agent.agent_id];
                if (!failed.displayTask || (existingTask && existingTask !== failed.displayTask)) {
                  return [{ ...failed, message: "Canvas reconnected while this retry was starting. Check the matching agent before retrying." }];
                }
                if (!existingTask && failed.displayTask) {
                  agentTasks[agent.agent_id] = failed.displayTask;
                  agentTasksChanged = true;
                }
                return [];
              }
              return [{ ...failed, message: "Several agents share this name; check the board before retrying to avoid a duplicate." }];
            });
            if (JSON.stringify(failedSpawns) !== JSON.stringify(restoredFailedSpawns)) {
              persistCanvasValue(FAILED_SPAWNS_KEY, snapshotCanvasId, failedSpawns);
            }
            if (agentTasksChanged) persistCanvasValue("cv-agenttasks", snapshotCanvasId, agentTasks);
            const accounts = Object.fromEntries(
              (msg.accounts ?? []).map((a) => [a.account_id, a]),
            );
            const artifacts = Object.fromEntries(
              (msg.artifacts ?? []).map((a) => [a.artifact_id, a]),
            );
            const notes = Object.fromEntries(
              (msg.notes ?? []).map((n) => [n.note_id, n]),
            );
            const workspaces = Object.fromEntries(
              (msg.workspaces ?? []).map((w) => [
                w.workspace_id,
                { id: w.workspace_id, name: w.name, repo: w.repo, board_id: w.board_id ?? "main", agent_chain: w.agent_chain ?? null },
              ]),
            );
            const positions = Object.fromEntries(
              Object.entries(msg.layout).map(([id, [x, y]]) => [id, { x, y }]),
            );
            const edges = Object.fromEntries(
              (msg.delegations ?? []).map((d) => [
                d.edge_id,
                {
                  id: d.edge_id,
                  from: d.from,
                  to: d.to,
                  task: d.task,
                  request_id: d.request_id,
                  result: d.result ?? undefined,
                  files: d.files,
                  state: d.state as LiveEdge["state"],
                  failure_reason: d.state === "failed" ? d.failure_reason ?? undefined : undefined,
                  created_at: d.created_at,
                  resolved_at: d.resolved_at,
                },
              ]),
            );
            const automations = Object.fromEntries(
              (msg.automations ?? []).map((a) => [a.id, a]),
            );
            const loops = Object.fromEntries(
              (msg.loops ?? []).map((l) => [l.loop_id, l]),
            );
            const boards = Object.fromEntries(
              (msg.boards ?? []).map((b) => [b.board_id, b.name]),
            );
            // Drop canvas terminal cards whose agent no longer exists
            // (killed server-side) — a card would show a dead shell.
            const scopedTermNodes = loadCanvasValue("cv-termnodes", snapshotCanvasId, previousCanvasId, get().termNodes);
            const termNodes = { ...scopedTermNodes };
            let tnTouched = false;
            for (const [boardId, m] of Object.entries(termNodes)) {
              for (const id of Object.keys(m)) {
                if (id.startsWith("term-") && !agents[id.slice(5)]) {
                  const c = { ...m };
                  delete c[id];
                  termNodes[boardId] = c;
                  tnTouched = true;
                }
              }
            }
            if (tnTouched) persistCanvasValue("cv-termnodes", snapshotCanvasId, termNodes);
            // A reconnect replays each live PTY's rolling tail. Clear that
            // session's old xterm and preview first so the replay rebuilds
            // them once instead of appending duplicate history. Exited-agent
            // transcripts are requested separately when their view mounts.
            const ptyBuffers = leavingKnownCanvas ? {} : { ...get().ptyBuffers };
            if (leavingKnownCanvas) {
              pendingAccts.clear();
              if (activityFlush) clearTimeout(activityFlush);
              activityFlush = null;
              pendingActivity = {};
              const previous = get();
              for (const id of new Set([...Object.keys(previous.agents), ...Object.keys(previous.ptyBuffers), ...Object.keys(agents)])) {
                resetPtyBufferWindow(id);
                resetScreen(id);
                previous.ptyListeners[id]?.forEach((cb) => cb(null));
              }
            }
            ptySkipBytes.clear();
            for (const a of msg.agents) {
              pendingPtyChunks.delete(a.agent_id);
              const replayBytes = replayedPtyBytes(a.output_bytes);
              if (a.status === "exited") {
                ptySkipBytes.set(a.agent_id, Math.min(ptyBuffers[a.agent_id]?.length ?? 0, replayBytes));
                continue;
              }
              ptySkipBytes.set(a.agent_id, replayBytes);
              delete ptyBuffers[a.agent_id];
              seedPtyBufferWindow(a.agent_id, Math.max(0, (a.output_bytes ?? 0) - replayBytes));
              if (!leavingKnownCanvas) {
                resetScreen(a.agent_id);
                get().ptyListeners[a.agent_id]?.forEach((cb) => cb(null));
              }
            }
            const orchestrators = loadOrchestratorsForCanvas(snapshotCanvasId, previousCanvasId, get().orchestrators);
            const previousState = get();
            let threadLog = loadThreadLogForCanvas(snapshotCanvasId, previousCanvasId, previousState.threadLog);
            const threadKey = threadKeyForCanvas(snapshotCanvasId);
            const coordinatorInputRecoverySupported = msg.features?.includes("coordinator_input_recovery") ?? false;
            if (snapshotCanvasId && coordinatorInputRecoverySupported) {
              threadLog = restoreCoordinatorReceipts(threadLog, snapshotCanvasId, msg.coordinator_input_receipts ?? [], msg.approvals ?? {});
            }
            for (const edge of Object.values(edges)) {
              if (edge.failure_reason === "input_delivery_unconfirmed" &&
                  (changingCanvas || previousState.edges[edge.id]?.failure_reason !== edge.failure_reason)) {
                threadLog = logUnconfirmedDelegation(threadLog, edge, agents[edge.to]?.name ?? edge.to, threadKey);
              }
              if (edge.state === "returned" && (wasWaitingForDelegation(threadLog, edge) || (
                !changingCanvas && orchestrators[edge.from] && previousState.edges[edge.id]?.state === "delegated"
              ))) {
                threadLog = logDelegationResult(threadLog, edge, agents[edge.to]?.name ?? edge.to, threadKey);
              }
            }
            set({
              snapshotPending: false,
              agents,
              pendingPtyResize,
              agentTasks,
              failedSpawns,
              spawnOpen: get().spawnOpen || failedSpawns.length > 0,
              ptyBuffers,
              positions,
              edges,
              dismissedReturns: loadCanvasValue(DISMISSED_RETURNS_KEY, snapshotCanvasId, previousCanvasId, get().dismissedReturns),
              workspaces,
              approvals: msg.approvals ?? {},
              approvalRequests: {},
              approvalAckSupported: msg.features?.includes("approval_ack") ?? false,
              coordinatorInputAckSupported: msg.features?.includes("coordinator_input_ack") ?? false,
              coordinatorInputRecoverySupported,
              agentForgetAckSupported: msg.features?.includes("agent_forget_ack") ?? false,
              repoUrl: msg.repo_url ?? null,
              canvasId: snapshotCanvasId,
              recoveryBackupFile: snapshotCanvasId && typeof msg.recovery_backup_file === "string"
                && /^board\.db\.corrupt-[0-9]+(?:-[0-9]+)?$/.test(msg.recovery_backup_file)
                ? msg.recovery_backup_file
                : null,
              dismissedRecoveryBackups: loadCanvasValue(
                DISMISSED_RECOVERY_BACKUPS_KEY, snapshotCanvasId, previousCanvasId,
                snapshotCanvasId ? get().dismissedRecoveryBackups : {},
              ) ?? {},
              ...(leavingKnownCanvas ? {
                ptySize: {}, offlinePtyResizes: {}, pendingPtyResize: {}, pendingSpawnPositions: {}, pendingTermPositions: {},
                activityLines: {}, attention: {},
                vaultDir: "", vaultEntries: [], vaultKnown: [], vaultListing: null,
                vaultFile: null, vaultFileRequestPath: null, vaultReadFailure: null,
                vaultNavigationBlocked: null, vaultReloadBlocked: null, vaultStaleNoteRecovery: null,
                vaultHits: [], vaultHitsQuery: null, vaultSearchResults: {}, vaultGraph: null,
                mdContents: {}, vaultAssets: {},
              } : {}),
              threadLog,
              orchestrators,
              webNodes: loadCanvasValue("cv-webnodes", snapshotCanvasId, previousCanvasId, get().webNodes),
              webNodeSizes: loadCanvasValue("cv-webnodesizes", snapshotCanvasId, previousCanvasId, get().webNodeSizes),
              agentSizes: loadCanvasValue("cv-agentsizes", snapshotCanvasId, previousCanvasId, get().agentSizes),
              workspaceSizes: loadCanvasValue("cv-workspacesizes", snapshotCanvasId, previousCanvasId, get().workspaceSizes),
              mdNodes: loadCanvasValue("cv-mdnodes", snapshotCanvasId, previousCanvasId, get().mdNodes),
              mdNodeVaults: loadCanvasValue("cv-mdnode-vaults", snapshotCanvasId, previousCanvasId, get().mdNodeVaults),
              mdNodeSizes: loadCanvasValue("cv-mdnodesizes", snapshotCanvasId, previousCanvasId, get().mdNodeSizes),
              panelNodes: loadCanvasValue("cv-panelnodes", snapshotCanvasId, previousCanvasId, get().panelNodes),
              termNodes,
              cardZ: loadCanvasValue("cv-cardz", snapshotCanvasId, previousCanvasId, get().cardZ),
              presets: loadCanvasValue("cv-presets", snapshotCanvasId, previousCanvasId, get().presets),
              shapes: normalizeSavedShapes(loadCanvasValue("cv-shapes", snapshotCanvasId, previousCanvasId, get().shapes)),
              anchors: loadCanvasValue("cv-anchors", snapshotCanvasId, previousCanvasId, get().anchors),
              acctLedger: loadLedgerForCanvas(snapshotCanvasId, previousCanvasId, get().acctLedger),
              processSuspendSupported: msg.features
                ? msg.features.includes("process_suspend")
                : !/^win/i.test(navigator.platform),
              cliIdentities: msg.cli_identities ?? {},
              detectedClis: msg.detected_clis ?? null,
              fallbackClis: msg.fallback_clis ?? null,
              gitAvailability: msg.git_availability ?? null,
              automations,
              loops,
              boards: { main: "Main", ...boards },
              accounts,
              notes,
              artifacts,
              ...(tnTouched ? { termNodes } : {}),
            });
            if (firstSnapshotForCanvas && snapshotCanvasId) {
              const dir = loadCanvasValue("cv-vault-selection", snapshotCanvasId, null, "");
              if (typeof dir === "string" && dir) void get().vaultList(dir);
            }
            if (snapshotCanvasId) {
              const interrupted = interruptedDexDelegations(snapshotCanvasId, "snapshot");
              const confirmed: string[] = [];
              const removed: string[] = [];
              const recorded: string[] = [];
              const unknown: string[] = [];
              const snapshotEdges = msg.delegations ?? [];
              const dispatches = msg.delegation_dispatches ?? [];
              for (const request of interrupted) {
                const matching = snapshotEdges.filter((edge) =>
                  edge.request_id === request.requestId && edge.from === request.from,
                );
                const persisted = matching.length === 0
                  ? dispatches.find((attempt) => attempt.request_id === request.requestId && attempt.from === request.from)
                  : undefined;
                if (matching.length !== 1 && !persisted?.edge_id) {
                  if (noteDexDispatchEvidence(snapshotCanvasId, request.requestId, request.from, persisted ? "recorded" : "unknown")) {
                    (persisted ? recorded : unknown).push(request.name);
                  }
                  continue;
                }
                (persisted ? removed : confirmed).push(request.name);
                takeDelegationRequest(request.requestId);
                forgetRememberedDexDispatch(snapshotCanvasId, request.requestId);
                clearParallelRetryHint(request.requestId);
                clearPendingAgentName(request.name, request.requestId);
                const target = matching[0]?.to;
                const returned = matching[0] && edges[matching[0].edge_id];
                if (returned?.state === "returned" && request.purpose === "parallel") {
                  set((s) => ({ threadLog: logDelegationResult(s.threadLog, returned,
                    agents[returned.to]?.name ?? returned.to, threadKey) }));
                }
                if (request.position && target && !positions[target]) {
                  get().moveNode(target, request.position.x, request.position.y);
                }
              }
              const detail = [
                confirmed.length ? `delegation tickets confirmed for ${confirmed.slice(0, 5).join(", ")} (${confirmed.length})` : "",
                removed.length ? `accepted earlier but ticket no longer on the board: ${removed.slice(0, 5).join(", ")} (${removed.length})` : "",
                recorded.length ? `dispatch recorded without a confirmed ticket: ${recorded.slice(0, 5).join(", ")} (${recorded.length})` : "",
                unknown.length ? `still unconfirmed: ${unknown.slice(0, 5).join(", ")} (${unknown.length})` : "",
              ].filter(Boolean).join("; ");
              const caution = recorded.length || unknown.length ? " Check the board before retrying to avoid duplicate work." : "";
              if (detail) set((s) => ({ threadLog: logLine(s.threadLog, "thread", `Reconnected: ${detail}.${caution}`, undefined, threadKeyForCanvas(s.canvasId)) }));
            }
            // Flush resizes queued while the socket was down — but only into
            // PTYs the daemon still has alive; entries for dead or exited
            // agents die with the queue. The socket is open by definition
            // (this snapshot arrived over it), so resize() sends immediately.
            const queuedResizes = get().offlinePtyResizes;
            if (Object.keys(queuedResizes).length > 0) {
              const liveAgents = new Set(
                msg.agents.filter((a) => a.status !== "exited").map((a) => a.agent_id),
              );
              const latestSizes = get().ptySize;
              for (const [agentId, queuedSize] of Object.entries(queuedResizes)) {
                if (!liveAgents.has(agentId)) continue;
                // The socket can open before this snapshot arrives. A user
                // may resize during that gap, sending a newer size directly
                // while the old offline size is still queued. Replay the
                // latest local dimensions so that stale queue entry cannot
                // overwrite the resize made after reconnect.
                const size = latestSizes[agentId] ?? queuedSize;
                client?.resize(agentId, size.cols, size.rows);
              }
              set({ offlinePtyResizes: {} });
            }
            // Deep link: ?board=<id> opens straight into that board once
            // the snapshot has landed (name or id both accepted).
            const want = new URLSearchParams(location.search).get("board");
            if (want) {
              const all = { main: "Main", ...boards };
              const hit =
                Object.keys(all).find((id) => id === want) ??
                Object.entries(all).find(([, n]) => n.toLowerCase() === want.toLowerCase())?.[0];
              if (hit && hit !== get().activeBoard) get().setActiveBoard(hit, changingCanvas);
            }
            break;
          }
          case "studio_doc_md":
            set({ studioDoc: msg.text });
            break;
          case "vault_listing":
            if (pendingVaultListing) {
              if (pendingVaultListing.dir === msg.dir && connection instanceof CanvasClient && !connection.supportsVaultListResult) {
                pendingVaultListing.finish(msg.entries);
              }
            } else if (msg.dir === get().vaultDir) {
              set((state) => ({
                vaultEntries: msg.entries,
                ...(!state.vaultListing || state.vaultListing.dir === msg.dir ? { vaultListing: { dir: msg.dir, status: "ready" } } : {}),
              }));
            }
            break;
          case "vault_list_result":
            if (pendingVaultListing?.id === msg.request_id && pendingVaultListing.dir === msg.dir) {
              pendingVaultListing.finish(msg.entries, msg.error);
            }
            break;
          case "repo_listing":
            // Both panels may browse at once. Keep each response under its
            // own directory instead of letting the last request win globally.
            set((s) => ({
              repoEntriesByDir: { ...s.repoEntriesByDir, [msg.dir]: msg.entries },
            }));
            break;
          case "repo_file":
            set((s) => {
              const key = `${msg.dir}\u0000${msg.path}`;
              return {
                repoFiles: { ...s.repoFiles, [key]: { dir: msg.dir, path: msg.path, text: msg.text } },
                repoFileVersions: { ...s.repoFileVersions, [key]: (s.repoFileVersions[key] ?? 0) + 1 },
              };
            });
            break;
          case "vault_hits":
            if (msg.dir === get().vaultDir) set((state) => {
              const key = `${msg.dir}\u0000${msg.query.trim().toLowerCase()}`;
              const results = Object.fromEntries([
                ...Object.entries(state.vaultSearchResults).filter(([existing]) => existing !== key),
                [key, { hits: msg.hits }],
              ]);
              const keys = Object.keys(results);
              if (keys.length > 24) delete results[keys[0]];
              return { vaultHits: msg.hits, vaultHitsQuery: msg.query, vaultSearchResults: results };
            });
            break;
          case "vault_graph":
            if (msg.dir === get().vaultDir) set({ vaultGraph: { nodes: msg.nodes, edges: msg.edges } });
            break;
          case "vault_discovered":
            set({ vaultKnown: msg.vaults });
            break;
          case "vault_file":
            if (msg.dir && msg.dir !== get().vaultDir) break;
            set((s) => ({ mdContents: { ...s.mdContents, [msg.path]: msg.text } }));
            break;
          case "vault_read_result": {
            if (pendingVaultRead?.id === msg.request_id && pendingVaultRead.dir === msg.dir && pendingVaultRead.path === msg.path) {
              pendingVaultRead.finish(msg.text, msg.error);
            }
            const pinRead = pendingPinReads.get(msg.request_id);
            if (pinRead?.dir === msg.dir && pinRead.path === msg.path) pinRead.finish(msg.text, msg.error);
            break;
          }
          case "vault_peeked":
            if (msg.dir && msg.dir !== get().vaultDir) break;
            set({ mdContents: { ...get().mdContents, [msg.path]: msg.text } });
            break;
          case "vault_asset_data":
            if (msg.dir && msg.dir !== get().vaultDir) break;
            set({ vaultAssets: { ...get().vaultAssets, [msg.path]: `data:${msg.mime};base64,${msg.data}` } });
            break;
          case "git_pushed": {
            get().notify(`pushed — ${msg.output || "done"}`);
            break;
          }
          case "artifact_created": {
            set((st) => ({ artifacts: { ...st.artifacts, [msg.artifact.artifact_id]: msg.artifact } }));
            break;
          }
          case "artifact_deleted": {
            const artifacts = { ...get().artifacts };
            delete artifacts[msg.artifact_id];
            set({ artifacts });
            break;
          }
          case "note_upserted": {
            set((st) => ({ notes: { ...st.notes, [msg.note.note_id]: msg.note } }));
            break;
          }
          case "snapshot_notes_recovered": {
            set((st) => ({
              boards: { ...st.boards, ...Object.fromEntries(msg.boards.map((board) => [board.board_id, board.name])) },
              notes: { ...st.notes, ...Object.fromEntries(msg.notes.map((note) => [note.note_id, note])) },
              artifacts: { ...st.artifacts, ...Object.fromEntries((msg.artifacts ?? []).map((artifact) => [artifact.artifact_id, artifact])) },
            }));
            break;
          }
          case "note_deleted": {
            const notes = { ...get().notes };
            delete notes[msg.note_id];
            set({ notes });
            break;
          }
          case "session_digest":
            set({ digest: msg.text, digestBoardId: msg.board_id });
            break;
          case "agent_processes_paused":
            get().notify(`paused ${msg.count} agents`);
            break;
          case "agent_processes_resumed":
            get().notify(`resumed ${msg.count} agents`);
            break;
          case "memory": {
            set((st) => ({ memories: { ...st.memories, [msg.node_id]: msg.text } }));
            break;
          }
          case "memory_cards": {
            set((st) => ({ memoryCards: { ...st.memoryCards, [msg.scope_id]: msg.cards } }));
            break;
          }
          case "account_created": {
            set((s) => ({
              accounts: { ...s.accounts, [msg.account_id]: { account_id: msg.account_id, cli: msg.cli, label: msg.label, env: msg.env ?? null } },
            }));
            break;
          }
          case "account_deleted": {
            set((s) => {
              const accounts = { ...s.accounts };
              delete accounts[msg.account_id];
              return { accounts };
            });
            break;
          }
          case "error": {
            if (msg.agent_id) {
              set((st) => ({ terminalErrors: { ...st.terminalErrors, [msg.agent_id!]: msg.message } }));
            }
            if (msg.agent_id && /no pending input to (?:approve|deny)/i.test(msg.message)) {
              const agentId = msg.agent_id;
              const approvals = { ...get().approvals };
              delete approvals[agentId];
              set({ approvals });
              const name = get().agents[agentId]?.name ?? agentId;
              set((s) => ({ threadLog: logLine(s.threadLog, "thread", `approval expired or already resolved for ${name}`, agentId, threadKeyForCanvas(s.canvasId)) }));
            }
            get().notify(msg.message.startsWith("vault write-asset failed:") ? msg.message : `error — ${msg.message}`);
            console.error("[canvasd]", msg.message);
            break;
          }
          case "agent_control_result": {
            if (msg.agent_id && (msg.action === "paused" || msg.action === "resumed")) {
              const current = get().agents[msg.agent_id];
              if (current && msg.affected > 0) {
                set({ agents: { ...get().agents, [msg.agent_id]: { ...current, paused: msg.action === "paused" } } });
              }
            }
            if (msg.affected === 0) {
              get().notify(`no running agents were ${msg.action}`);
            } else if (msg.agent_id) {
              const name = get().agents[msg.agent_id]?.name ?? msg.agent_id;
              get().notify(`${msg.action} ${name}`);
            } else {
              get().notify(`${msg.action} ${msg.affected} agents`);
            }
            break;
          }
          case "agent_forgotten": {
            const pending = pendingAgentForgets.get(msg.request_id);
            if (!pending || pending.agentId !== msg.agent_id) break;
            pendingAgentForgets.delete(msg.request_id);
            clearTimeout(pending.timer);
            pending.resolve(msg.success);
            if (!msg.success) get().notify(`could not remove ${msg.agent_id} from the daemon: ${msg.error ?? "storage error"}`);
            break;
          }
          default:
            break;
        }
      },
      onPty: (agentId: string, bytes: Uint8Array) => {
        if (canvasSwitchVetoed || client !== connection || waitingForCanvasIdentity) return;
        get().receivePty(agentId, bytes);
      },
      // Transport-level failures (a rejected Tauri invoke — e.g. a spawn
      // that died before its PTY existed) never arrive as control messages;
      // without this the click appears to do nothing.
      onError: (message: string) => {
        const detail = message.length > 240 ? `${message.slice(0, 240)}…` : message;
        get().notify(`error — ${detail}`);
      },
      onSpawnError: (name: string, requestId?: string, message = "The daemon could not start this agent.") => {
        // Tauri reports invoke failures asynchronously. Correlate the failed
        // request so a concurrent spawn with the same display name keeps its
        // task; older transports can only safely clear an unambiguous entry.
        const attempt = takePendingSpawnAttempt(name, get().canvasId, requestId);
        set((state) => {
          const retry = requestId ? state.failedSpawns.find((failed) => failed.retryRequestId === requestId) : undefined;
          if (!attempt && !retry) return {};
          const failedSpawns = retry
            ? state.failedSpawns.map((failed) => failed.retryRequestId === requestId ? { ...failed, retryRequestId: undefined, message } : failed)
            : [...state.failedSpawns.filter((failed) => failed.requestId !== attempt!.requestId), { ...attempt!, message }];
            persistCanvasValue(FAILED_SPAWNS_KEY, state.canvasId, failedSpawns);
          return { failedSpawns, spawnOpen: true };
        });
        // Terminal placements are correlated by their unique spawn name, so
        // a failed request cannot consume a concurrent terminal's position.
        const pendingTermPositions = { ...get().pendingTermPositions };
        if (pendingTermPositions[name]) {
          delete pendingTermPositions[name];
          set({ pendingTermPositions });
        }
      },
      onSpawnSuccess: (name: string, agentId: string, requestId?: string) => {
        const attempt = takePendingSpawnAttempt(name, get().canvasId, requestId);
        const task = attempt?.displayTask;
        if (task) {
          const agentTasks = { ...get().agentTasks, [agentId]: task };
          persistCanvasValue("cv-agenttasks", get().canvasId, agentTasks);
          set({ agentTasks });
        }
        if (requestId) acknowledgeSpawnRetry(requestId);
      },
      onClose: () => {
        if (client !== connection) return;
        client = null;
        const interrupted = interruptedDexDelegations(get().canvasId, "disconnect");
        if (interrupted.length) set((s) => ({ threadLog: logLine(
          s.threadLog, "thread",
          `Connection lost before ${interrupted.length} delegation dispatches were confirmed. Check their status after reconnecting.`,
          undefined, threadKeyForCanvas(s.canvasId),
        ) }));
        pendingVaultListing?.finish(null, "Connection closed before the vault was listed.");
        pendingVaultRead?.finish(null, "Connection closed before the note was read.");
        for (const read of pendingPinReads.values()) read.finish(null, "Connection closed before the note was read.");
        set({ connected: false, snapshotPending: false });
        // Auto-reconnect: a daemon restart or a page sleep shouldn't
        // strand the board in offline mode until a manual click.
        if (!canvasSwitchVetoed) setTimeout(() => {
          if (!client && !isTauri()) get().connect(t);
        }, 2_500);
      },
    };
    // Inside Tauri there is no socket and no token — the app itself is the peer.
    const connection = (client = isTauri() ? new TauriCanvasClient(handlers) : new CanvasClient(t, handlers));
    void connection.whenOpen().then(() => {
      if (client !== connection) return;
      set({ connected: true });
      // Only replay a resize that the transport rejected while offline. A
      // resize accepted on this socket is already authoritative at the
      // daemon; replaying this tab's old geometry could overwrite a newer
      // resize from another tab sharing the same PTY.
      const state = get();
      const pending = state.pendingPtyResize;
      for (const [agentId, size] of Object.entries(pending)) {
        const requestId = crypto.randomUUID();
        if (!state.agents[agentId] || state.agents[agentId].status === "exited") {
          const rest = { ...get().pendingPtyResize };
          delete rest[agentId];
          set({ pendingPtyResize: rest });
          continue;
        }
        const accepted = connection.resize(agentId, size.cols, size.rows, requestId);
        if (accepted instanceof Promise) {
          void accepted.then((ok) => {
            const latest = get().pendingPtyResize[agentId];
            if (ok && latest?.requestId === requestId) {
              const rest = { ...get().pendingPtyResize };
              delete rest[agentId];
              set({ pendingPtyResize: rest });
            }
          });
        } else if (accepted && isTauri()) {
          // The native invoke resolves only after Rust applied the resize.
          // WebSocket `send()` only queues bytes locally; keep that request
          // pending until the daemon's matching `pty_resized` control frame.
          const latest = get().pendingPtyResize[agentId];
          if (latest?.requestId === requestId) {
            const rest = { ...get().pendingPtyResize };
            delete rest[agentId];
            set({ pendingPtyResize: rest });
          }
        }
      }
    }).catch((error) => {
      if (client !== connection) return;
      if (connection instanceof TauriCanvasClient) connection.dispose();
      client = null;
      set({ connected: false });
      handlers.onError(error instanceof Error ? error.message : String(error));
      // Listener registration or socket setup can fail before the transport
      // reaches its open state. Drop this client so the normal connect path
      // can recover without requiring an app reload.
      setTimeout(() => {
        if (!client) get().connect(t);
      }, 2_500);
    });
  },

  setActiveBoard: (boardId, draftsSaved = false) => {
    const { activeBoard: currentBoard, canvasId } = get();
    if (boardId === currentBoard) return true;
    if (hasDirtyVaultPins(canvasId, currentBoard)) {
      get().notify("Board left open. Save or cancel the pinned Vault note's draft before switching boards.");
      return false;
    }
    const vaultPanelIds = Object.entries(get().panelNodes[currentBoard] ?? {}).filter(([, node]) => node.panel === "vault").map(([id]) => id);
    if (vaultPanelIds.length > 0 && !draftsSaved) {
      const session = vaultNoteSession;
      const editors = new Set([...vaultDraftSavers.values()].filter((editor) => vaultPanelIds.includes(editor.panelId)));
      return saveVaultDraftEditors([...editors]).then((release) => {
        if (!release) return false;
        try {
          const current = get();
          if (vaultNoteSession !== session || current.canvasId !== canvasId || current.activeBoard !== currentBoard) return false;
          const panels = current.panelNodes[currentBoard];
          if ([...vaultDraftSavers.values()].some((editor) =>
            panels?.[editor.panelId]?.panel === "vault" && !editors.has(editor) && editor.draft() !== null,
          )) {
            current.notify("Board left open. Save the newly edited Vault draft or retry switching boards.");
            return false;
          }
          return current.setActiveBoard(boardId, true);
        } finally {
          release();
        }
      });
    }
    vaultNoteSession++;
    pendingVaultRead?.finish(null);
    set({ activeBoard: boardId });
    try {
      const u = new URL(location.href);
      u.searchParams.set("board", boardId);
      history.replaceState(null, "", u);
    } catch { /* file:// or odd embeds */ }
    return true;
  },

  createBoard: (name) => {
    if (!client) { get().notify("daemon offline"); return false; }
    return client.createBoard(name);
  },

  pendingBoardCopy: null,
  duplicateBoard: () => {
    if (!client) { get().notify("daemon offline"); return; }
    const src = get().activeBoard;
    set({ pendingBoardCopy: { src } });
    client.createBoard(`${get().boards[src] ?? src} copy`);
  },

  moveToBoard: (nodeId, boardId) => {
    if (!client) { get().notify("daemon offline"); return; }
    client.moveToBoard(nodeId, boardId);
  },

  renameNode: (nodeId, name) => {
    if (!client) { get().notify("daemon offline"); return; }
    client.renameNode(nodeId, name);
  },
  renameBoard: (boardId, name) => {
    if (!client) { get().notify("daemon offline"); return; }
    client.renameBoard(boardId, name);
  },
  deleteBoard: (boardId) => client?.deleteBoard(boardId),
  deleteEdge: (edgeId) => client?.deleteDelegation(edgeId),
  deleteWorkspace: (workspaceId) => client?.deleteWorkspace(workspaceId),
  diffTexts: {},
  requestDiff: (agentId) => client?.diffDetail(agentId),

  spawn: (name, command, workspaceId, permission, accountId, initialInput, boardId, displayTask, requestId = `spawn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`) => {
    if (waitingForCanvasIdentity) {
      get().notify("Canvas is loading the current board. Try again when the board is ready.");
      return false;
    }
    if (!client) {
      get().notify("daemon offline — can't spawn; reconnect and try again");
      return false;
    }
    const task = displayTask?.trim();
    const attempt: SpawnAttempt = {
      name,
      command,
      workspaceId,
      permission: permission ?? "supervised",
      accountId,
      initialInput,
      boardId: boardId ?? get().activeBoard,
      displayTask: task,
      position: get().pendingSpawnPositions[name],
    };
    pendingSpawnAttempts.set(requestId, { attempt, canvasId: get().canvasId, expiresAt: Date.now() + PENDING_SPAWN_TASK_TTL_MS });
    if (!client.spawnAgent(name, command, ".", workspaceId, permission, boardId ?? get().activeBoard, accountId, initialInput, requestId)) {
      pendingSpawnAttempts.delete(requestId);
      return false;
    }
    const acct = accountId ? get().accounts[accountId] : null;
    if (acct) pendingAccts.set(name, acct.label);
    else pendingAccts.delete(name);
    return true;
  },
  retryFailedSpawn: (requestId) => {
    const failed = get().failedSpawns.find((attempt) => attempt.requestId === requestId);
    if (!failed || failed.retryRequestId) return;
    const retryRequestId = `spawn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
    if (failed.position) get().setSpawnPositionForName(failed.name, failed.position);
    set((state) => {
      const failedSpawns = state.failedSpawns.map((attempt) => attempt.requestId === requestId ? { ...attempt, retryRequestId } : attempt);
      persistCanvasValue(FAILED_SPAWNS_KEY, state.canvasId, failedSpawns);
      return { failedSpawns };
    });
    if (!get().spawn(failed.name, failed.command, failed.workspaceId, failed.permission, failed.accountId, failed.initialInput, failed.boardId, failed.displayTask, retryRequestId)) {
      set((state) => {
        const failedSpawns = state.failedSpawns.map((attempt) => attempt.requestId === requestId ? { ...attempt, retryRequestId: undefined } : attempt);
        persistCanvasValue(FAILED_SPAWNS_KEY, state.canvasId, failedSpawns);
        return { failedSpawns };
      });
    }
  },
  dismissFailedSpawn: (requestId) => set((state) => {
    const failedSpawns = state.failedSpawns.filter((attempt) => attempt.requestId !== requestId);
    persistCanvasValue(FAILED_SPAWNS_KEY, state.canvasId, failedSpawns);
    return { failedSpawns };
  }),

  resumeAgent: (agentId) => {
    if (get().agents[agentId]?.runtime_connection === "unavailable") {
      get().notify("This window has no connection to this terminal. Reopen Canvas to retry.");
      return;
    }
    if (!client) { get().notify("daemon offline — can't resume this conversation"); return; }
    client.resumeAgent(agentId);
  },
  freshAgentSession: (agentId) => {
    if (get().agents[agentId]?.runtime_connection === "unavailable") {
      get().notify("This window has no connection to this terminal. Reopen Canvas to retry.");
      return;
    }
    if (!client) { get().notify("daemon offline — can't start a fresh conversation"); return; }
    client.freshAgentSession(agentId);
  },


  createAccount: (cli, label, env) => client?.createAccount(cli, label, env),
  deleteAccount: (accountId) => client?.deleteAccount(accountId),

  receivePty: (agentId, bytes) => {
    const agent = get().agents[agentId];
    if (agent?.status === "exited") {
      const remaining = stripExitedReplay(agentId, bytes);
      if (!remaining) return;
      bytes = remaining;
    }
    const chunks = pendingPtyChunks.get(agentId) ?? [];
    chunks.push(bytes);
    pendingPtyChunks.set(agentId, chunks);
    if (!ptyStateFlush) {
      ptyStateFlush = setTimeout(() => {
        ptyStateFlush = null;
        flushPendingPtyState(get, (patch) => set(patch));
      }, PTY_STATE_FLUSH_MS);
    }
    get().ptyListeners[agentId]?.forEach((cb) => cb(bytes));
    get().meterOutput(agentId, bytes.length);
  },

  meterOutput: (agentId, n) => {
    const a = get().agents[agentId];
    // Exited agents only emit transcript replays — not new work.
    if (!a || a.status === "exited" || n <= 0) return;
    // (Re)connect replays each running agent's scrollback through onPty
    // before live bytes — skip up to its transcript size so history
    // doesn't double-count toward usage.
    const skip = ptySkipBytes.get(agentId) ?? 0;
    if (skip > 0) {
      const rest = Math.max(0, n - skip);
      ptySkipBytes.set(agentId, Math.max(0, skip - n));
      if (rest === 0) return;
      n = rest;
    }
    const key = agentAcctKey(a, Object.values(get().accounts));
    pendingSessionUse[key] = (pendingSessionUse[key] ?? 0) + n;
    if (meterFlush) return;
    meterFlush = setTimeout(() => {
      meterFlush = null;
      const pending = pendingSessionUse;
      pendingSessionUse = {};
      const ledger = get().acctLedger;
      // Roll the bucket when the ISO week changed under a running session.
      const l = ledger.week === isoWeek() ? ledger : { ...ledger, week: isoWeek(), bytes: {}, fired: {} };
      const bytes = { ...l.bytes };
      const fired = { ...l.fired };
      const sessionUse = { ...get().sessionUse };
      const notifications: string[] = [];
      for (const [usageKey, count] of Object.entries(pending)) {
        const weekBytes = (bytes[usageKey] ?? 0) + count;
        bytes[usageKey] = weekBytes;
        sessionUse[usageKey] = (sessionUse[usageKey] ?? 0) + count;
        const capKb = l.caps[usageKey] ?? DEFAULT_WEEK_CAP_KB;
        const pct = (weekBytes / 1024 / capKb) * 100;
        // Fire the highest unmet milestone and mark everything below it too —
        // a burst that jumps 15%→60% toasts "50%" once, not four times.
        let mask = fired[usageKey] ?? 0;
        for (let i = WEEK_MILESTONES.length - 1; i >= 0; i--) {
          if (pct >= WEEK_MILESTONES[i] && !(mask & (1 << i))) {
            mask |= (2 << i) - 1; // this milestone and every one below it
            fired[usageKey] = mask;
            notifications.push(`${acctLabel(usageKey)} hit ${WEEK_MILESTONES[i]}% of the week`);
            break;
          }
        }
      }
      const next: AcctLedger = { ...l, bytes, fired };
      saveLedger(next, false, canvasStorageKey(ACCT_LEDGER_KEY, get().canvasId));
      set({ acctLedger: next, sessionUse });
      notifications.forEach((text) => get().notify(text));
    }, METER_FLUSH_MS);
  },
  setAcctCap: (key, kb) => {
    const l = { ...get().acctLedger, caps: { ...get().acctLedger.caps } };
    if (kb == null || !(kb > 0)) delete l.caps[key];
    else l.caps[key] = Math.round(kb);
    saveLedger(l, true, canvasStorageKey(ACCT_LEDGER_KEY, get().canvasId));
    set({ acctLedger: l });
  },
  memoryRead: (nodeId) => client?.memoryRead(nodeId),
  digestNow: () => {
    const boardId = get().activeBoard;
    set({ digestBoardId: boardId });
    client?.digest(boardId);
  },
  closeDigest: () => set({ digest: null, digestBoardId: null }),
  noteUpsert: (noteId, col, text, pos, due) =>
    client?.noteUpsert(noteId, get().activeBoard ?? undefined, col, text, pos, due) ?? false,
  noteDelete: (noteId) => client?.noteDelete(noteId),
  gitPush: (agentId) => {
    if (!client) { get().notify("daemon offline"); return; }
    client.gitPush(agentId);
  },
  notify: (text) =>
    set((s) => ({
      notice: text,
      notices: text
        ? [...s.notices, { id: (s.notices[s.notices.length - 1]?.id ?? 0) + 1, text }].slice(-4)
        : s.notices,
    })),
  dismissNotice: (id) => set((s) => ({ notices: s.notices.filter((n) => n.id !== id) })),
  dismissTerminalError: (agentId) => set((s) => {
    if (!s.terminalErrors[agentId]) return s;
    const terminalErrors = { ...s.terminalErrors };
    delete terminalErrors[agentId];
    return { terminalErrors };
  }),
  vaultList: async (dir) => {
    if (waitingForCanvasIdentity) return false;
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
        if (current.canvasId !== canvasId || current.vaultDir !== vaultDir) {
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
            ...(!changingRoot ? { vaultEntries: [], vaultHits: [], vaultHitsQuery: null, vaultSearchResults: {} } : {}),
          });
          resolve(false);
          return;
        }
        if (changingRoot) {
          vaultNoteSession++;
          pendingVaultRead?.finish(null);
          for (const read of pendingPinReads.values()) read.finish(null);
        }
        persistCanvasValue("cv-vault-selection", canvasId, dir);
        set({
          vaultDir: dir,
          vaultEntries: entries,
          vaultListing: { dir, status: "ready" },
          ...(changingRoot ? {
            vaultHits: [], vaultHitsQuery: null, vaultSearchResults: {}, vaultGraph: null, vaultFile: null, vaultFileRequestPath: null,
            vaultReadFailure: null,
            vaultNavigationBlocked: null,
            vaultReloadBlocked: null,
            vaultStaleNoteRecovery: null,
            mdContents: {}, vaultAssets: {},
          } : {}),
        });
        resolve(true);
      };
      const timeout = window.setTimeout(() => finish(null, "Timed out waiting for the vault listing."), 10_000);
      pendingVaultListing = { id, dir, finish };
      set({ vaultListing: { dir, status: "loading" } });
      if (!client?.vaultList(dir, id)) finish(null, "Canvas is offline; the vault could not be listed.");
    });
  },
  explorerDir: null,
  explorerRequestSequence: 0,
  explorerRequest: null,
  openExplorer: (dir) => {
    const requestId = get().explorerRequestSequence + 1;
    set({
      explorerRequestSequence: requestId,
      ...(dir ? { explorerDir: dir } : {}),
      explorerRequest: { id: requestId, dir: dir ?? null },
    });
    const board = get().activeBoard;
    const exists = get().panelNodes[board]?.["panel-explorer"];
    if (exists) get().requestFocus("panel-explorer");
    else get().openPanelNode("explorer");
  },
  acknowledgeExplorerRequest: (id) => set((state) =>
    state.explorerRequest?.id === id ? { explorerRequest: null } : {},
  ),
  repoTree: (dir) => {
    client?.repoTree(dir);
  },
  repoRead: (dir, path) => {
    client?.repoRead(dir, path);
  },
  repoWrite: (dir, path, text, baseText) => {
    set({ notice: null });
    client?.repoWrite(dir, path, text, baseText);
  },
  vaultRead: (path, force = true, onRead) => {
    if (waitingForCanvasIdentity) return Promise.resolve(false);
    const intent = force ? ++vaultNavigationIntent : vaultNavigationIntent;
    const dir = get().vaultDir;
    const failure = get().vaultReadFailure;
    if (!onRead && pendingVaultRead?.dir === dir && pendingVaultRead.path === path) return pendingVaultRead.result;
    if (!force && (pendingVaultRead || (failure?.dir === dir && failure.path === path))) return Promise.resolve(false);
    pendingVaultRead?.finish(null);
    const id = globalThis.crypto?.randomUUID?.() ?? `vault-read-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const previousPath = get().vaultFile?.path;
    const draftsAtStart = new Map(vaultDraftEditors(dir, previousPath).map((editor) => [editor, editor.draft()]));
    let resolve!: (ok: boolean) => void;
    const result = new Promise<boolean>((done) => { resolve = done; });
    let navigationBlocked = false;
    const finish = (text: string | null, error?: string | null) => {
      if (pendingVaultRead?.id !== id) return;
      pendingVaultRead = null;
      window.clearTimeout(timeout);
      try {
        if (get().vaultDir !== dir) return;
        if (intent !== vaultNavigationIntent) {
          navigationBlocked = true;
          set({ vaultFileRequestPath: null });
          return;
        }
        if (text !== null) {
          if (previousPath !== path) {
            const newDraft = vaultDraftEditors(dir, previousPath).find((editor) => {
              const draft = editor.draft();
              return draft !== null && draftsAtStart.get(editor) !== draft;
            });
            if (newDraft) {
              navigationBlocked = true;
              set({ vaultFileRequestPath: null, vaultReadFailure: null, vaultNavigationBlocked: {
                dir, path, message: "A new Vault draft was started while opening this note.",
              } });
              return;
            }
          }
          onRead?.(text);
          if (get().vaultFile?.path !== path) vaultNoteSession++;
          set((state) => ({
            vaultFile: { path, text },
            vaultFileRequestPath: null,
            vaultReadFailure: null,
            vaultNavigationBlocked: null,
            vaultReloadBlocked: null,
            vaultStaleNoteRecovery: null,
            mdContents: { ...state.mdContents, [path]: text },
          }));
        } else {
          set({ vaultFileRequestPath: null, vaultReadFailure: error ? { dir, path, message: error } : null });
          if (error) get().notify(`Could not read ${path}: ${error}`);
        }
      } finally {
        resolve(text !== null && !navigationBlocked && get().vaultDir === dir);
      }
    };
    const timeout = window.setTimeout(() => finish(null, "Timed out reading the note."), 10_000);
    pendingVaultRead = { id, dir, path, result, finish };
    set({ vaultFileRequestPath: path, vaultReadFailure: null, vaultNavigationBlocked: null });
    if (!client?.vaultRead(dir, path, id)) finish(null, "Canvas is offline; note could not be read.");
    return result;
  },
  vaultReloadNote: async (path, copy) => {
    const { vaultDir: dir, vaultFile } = get();
    if (vaultFile?.path !== path) return false;
    const session = vaultNoteSession;
    const editors = vaultDraftEditors(dir, path);
    if (!editors.length) return false;
    const draftsAtStart = new Map(editors.map((editor) => [editor, editor.draft()]));
    const release = acquireVaultDraftEditors(editors);
    try {
      set({ vaultReloadBlocked: null });
      const drafts = editors.map((editor) => editor.draft()).filter((draft): draft is string => draft !== null);
      if (drafts.length) await copy(drafts);
      if (vaultNoteSession !== session || get().vaultDir !== dir || get().vaultFile?.path !== path) return false;
      if (!editors.some(isVaultDraftRegistered) || (pendingVaultRead && pendingVaultRead.path !== path)) return false;
      const changedDraft = vaultDraftEditors(dir, path).some((editor) => {
        const draft = editor.draft();
        return draft !== null && draftsAtStart.get(editor) !== draft;
      });
      if (changedDraft) {
        set({ vaultReloadBlocked: {
          dir, path,
          message: "A Vault draft changed while it was being copied. Copy drafts & reload again; no draft was reloaded.",
        } });
        return false;
      }
      return await get().vaultRead(path, true, (text) => {
        if (vaultNoteSession !== session) return;
        for (const editor of editors) if (isVaultDraftRegistered(editor)) editor.reload(text);
      });
    } finally {
      release();
    }
  },
  vaultOpenNote: async (path, force = true) => {
    const intent = ++vaultNavigationIntent;
    const state = get();
    const { canvasId, activeBoard, vaultDir: dir } = state;
    const currentPath = state.vaultFile?.path;
    const currentNoteReadFailed = currentPath && state.vaultReadFailure?.dir === dir &&
      state.vaultReadFailure.path === currentPath;
    const retryCurrentNote = currentNoteReadFailed && path === currentPath;
    const staleSourcePath = currentNoteReadFailed && !state.vaultEntries.includes(currentPath);
    const session = vaultNoteSession;
    const editorsAtStart = new Map(vaultDraftEditors(dir, currentPath).map((editor) => [editor, editor.draft()]));
    if (!retryCurrentNote && staleSourcePath && [...editorsAtStart.values()].some((draft) => draft !== null)) {
      set({ vaultFileRequestPath: null, vaultNavigationBlocked: {
        dir, path, message: `The current note "${currentPath}" no longer exists at its old path. Copy or discard its draft before opening another note.`,
      } });
      return false;
    }
    const isCurrent = () => vaultNavigationIntent === intent && vaultNoteSession === session && get().canvasId === canvasId && get().activeBoard === activeBoard &&
      get().vaultDir === dir && get().vaultFile?.path === currentPath;
    // A read retry must not try to save a draft over the path that just failed.
    const release = retryCurrentNote
      ? acquireVaultDraftEditors([...editorsAtStart.keys()])
      : await saveVaultDraftEditors([...editorsAtStart.keys()], isCurrent);
    if (!release) return false;
    try {
      if (!isCurrent()) return false;
      const draftStartedDuringSave = vaultDraftEditors(dir, currentPath).some((editor) =>
        editor.draft() !== null && editorsAtStart.get(editor) !== editor.draft(),
      );
      if (draftStartedDuringSave) {
        set({ vaultFileRequestPath: null, vaultNavigationBlocked: {
          dir, path, message: "A new Vault draft was started while opening this note.",
        } });
        return false;
      }
      return await get().vaultRead(path, force);
    } finally {
      release();
    }
  },
  clearVaultNavigationBlockIfClean: () => {
    const blocked = get().vaultNavigationBlocked;
    if (!blocked) return;
    const editors = vaultDraftEditors(blocked.dir, get().vaultFile?.path);
    if (!editors.some((editor) => editor.draft() !== null)) set({ vaultNavigationBlocked: null });
  },
  vaultPeek: (path) => client?.vaultPeek(get().vaultDir, path),
  vaultAsset: (path) => client?.vaultAsset(get().vaultDir, path),
  vaultAppend: (path, text) => client?.vaultAppend(get().vaultDir, path, text) ?? false,
  vaultWrite: async (path, text, baseText, createOnly, dir = get().vaultDir, recreateMissing) => {
    if (waitingForCanvasIdentity) {
      get().notify("Wait for Canvas to reconnect before saving the Vault draft.");
      return false;
    }
    const transport = client;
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
    const state = get();
    const { canvasId, activeBoard, vaultDir: dir } = state;
    const currentPath = state.vaultFile?.path;
    const session = vaultNoteSession;
    const intent = ++vaultNavigationIntent;
    const editors = vaultDraftEditors(dir, currentPath);
    const editorsAtStart = new Map(editors.map((editor) => [editor, editor.draft()]));
    const isCurrent = () => vaultNavigationIntent === intent && vaultNoteSession === session &&
      get().canvasId === canvasId && get().activeBoard === activeBoard &&
      get().vaultDir === dir && get().vaultFile?.path === currentPath;
    const release = await saveVaultDraftEditors(editors, isCurrent);
    if (!release) return false;
    try {
      if (!isCurrent()) return false;
      const draftStartedDuringSave = vaultDraftEditors(dir, currentPath).some((editor) =>
        editor.draft() !== null && editorsAtStart.get(editor) !== editor.draft(),
      );
      if (draftStartedDuringSave) {
        set({ vaultNavigationBlocked: {
          dir, path, message: "A new Vault draft was started while creating this note.",
        } });
        return false;
      }
      const created = await get().vaultWrite(path, text, undefined, true);
      if (!created || !isCurrent()) return false;
      return await get().vaultRead(path);
    } finally {
      release();
    }
  },
  vaultWriteAsset: async (path, data, dir) => {
    const d = dir ?? get().vaultDir;
    if (!d) throw new Error("Open a vault before adding attachments.");
    if (!client) throw new Error("Canvas daemon is not connected; attachment was not sent.");
    return client.vaultWriteAsset(d, path, data);
  },
  vaultDelete: async (path) => {
    const initial = get();
    const { canvasId, activeBoard, vaultDir: dir } = initial;
    if (!client || !dir) {
      get().notify("Vault is not connected; delete was not sent.");
      return false;
    }
    const selected = initial.vaultFile?.path === path;
    const editors = selected ? vaultDraftEditors(dir, path) : [];
    if (editors.some((editor) => editor.draft() !== null)) {
      get().notify("Note not deleted. Save or discard its open Vault draft first.");
      return false;
    }
    const session = vaultNoteSession;
    const isCurrent = () => {
      const current = get();
      return vaultNoteSession === session && current.canvasId === canvasId &&
        current.activeBoard === activeBoard && current.vaultDir === dir &&
        (!selected || current.vaultFile?.path === path);
    };
    let release: (() => void) | null = null;
    try {
      if (selected) {
        release = await saveVaultDraftEditors(editors, isCurrent);
        if (!release) return false;
      }
      const deleted = await mutateVaultNote(path, null, (connection, root) => connection.vaultDelete(root, path), isCurrent);
      if (deleted && selected && isCurrent()) get().closeVaultFile();
      return deleted;
    } catch (error) {
      get().notify(`Vault delete failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      release?.();
    }
  },
  vaultRename: async (path, newPath) => {
    const initial = get();
    const { canvasId, activeBoard, vaultDir: dir } = initial;
    if (!client || !dir) {
      get().notify("Vault is not connected; rename was not sent.");
      return false;
    }
    const session = vaultNoteSession;
    const intent = vaultNavigationIntent;
    const selected = initial.vaultFile?.path === path;
    const editors = selected ? vaultDraftEditors(dir, path) : [];
    const editorsAtStart = new Map(editors.map((editor) => [editor, editor.draft()]));
    const isCurrent = () => {
      const current = get();
      return vaultNavigationIntent === intent && vaultNoteSession === session &&
        current.canvasId === canvasId && current.activeBoard === activeBoard &&
        current.vaultDir === dir && (!selected || current.vaultFile?.path === path);
    };
    let release: (() => void) | null = null;
    try {
      if (selected) {
        release = await saveVaultDraftEditors(editors, isCurrent);
        if (!release || !isCurrent()) return false;
        const draftChanged = vaultDraftEditors(dir, path).some((editor) =>
          editor.draft() !== null && editorsAtStart.get(editor) !== editor.draft(),
        );
        if (draftChanged) {
          set({ vaultNavigationBlocked: {
            dir, path, message: "A Vault draft changed while preparing to rename this note.",
          } });
          return false;
        }
      }
      if (!await mutateVaultNote(path, newPath, (connection) => connection.vaultRename(dir, path, newPath),
        isCurrent)) return false;
      const current = get();
      if (isCurrent() &&
          current.canvasId === canvasId && current.activeBoard === activeBoard && current.vaultDir === dir &&
          current.vaultFile?.path === path && current.vaultFileRequestPath == null) {
        await current.vaultRead(newPath);
      }
      return true;
    } catch (error) {
      get().notify(`Vault rename failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      release?.();
    }
  },
  vaultGraphReq: () => client?.vaultGraph(get().vaultDir),
  vaultGraph: null,
  vaultSearch: (query) => client?.vaultSearch(get().vaultDir, query),
  vaultDiscover: () => client?.vaultDiscover(),
  vaultRegister: (dir) => client?.vaultRegister(dir),
  openObsidian: async (path) => {
    const vaultDir = get().vaultDir;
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
    set({ vaultFile: null, vaultFileRequestPath: null, vaultReadFailure: null, vaultNavigationBlocked: null, vaultReloadBlocked: null, vaultStaleNoteRecovery: null });
  },
  studioDocNow: (boardId) => client?.studioDoc(boardId ?? get().activeBoard),
  closeStudioDoc: () => set({ studioDoc: null }),
  webNodeAdd: (url) => {
    const board = get().activeBoard;
    const id = `web-${Math.random().toString(16).slice(2, 10)}`;
    set((st) => ({
      webNodes: { ...st.webNodes, [board]: { ...(st.webNodes[board] ?? {}), [id]: url } },
    }));
    const next = get().webNodes;
    persistCanvasValue("cv-webnodes", get().canvasId, next);
    client?.moveNode(id, 300 + Math.random() * 200, 140 + Math.random() * 160);
    get().requestFocus(id);
  },
  webNodeRemove: (id) => {
    const board = get().activeBoard;
    set((st) => {
      const m = { ...(st.webNodes[board] ?? {}) };
      delete m[id];
      return { webNodes: { ...st.webNodes, [board]: m } };
    });
    persistCanvasValue("cv-webnodes", get().canvasId, get().webNodes);
    const sizeKey = `${board}:${id}`;
    const sizes = { ...get().webNodeSizes };
    delete sizes[sizeKey];
    persistCanvasValue("cv-webnodesizes", get().canvasId, sizes);
    set({ webNodeSizes: sizes });
  },

  mdNodes: {},
  mdNodeVaults: {},
  vaultPinMutations: new Set(),
  mdNodeSizes: {},
  mdHeadings: (() => {
    try { return JSON.parse(localStorage.getItem("cv-mdheadings") ?? "{}"); } catch { return {}; }
  })(),
  resizeMdNode: (id, w, h, persist = true, boardId = get().activeBoard, pos) => {
    const next = { ...get().mdNodeSizes, [`${boardId}:${id}`]: { w: Math.max(260, w), h: Math.max(180, h) } };
    if (persist) persistCanvasValue("cv-mdnodesizes", get().canvasId, next);
    set({ mdNodeSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (persist && pos) client?.moveNode(id, pos.x, pos.y);
  },
  panelNodes: {},
  openPanelNode: (panel, pos, size) => {
    const board = get().activeBoard;
    const id = `panel-${panel}`;
    const existing = get().panelNodes[board]?.[id];
    if (existing) { get().requestFocus(id); return; }
    const meta = PANEL_META[panel];
    const def = size ?? { w: meta?.w ?? 340, h: meta?.h ?? 440 };
    const m = { ...(get().panelNodes[board] ?? {}), [id]: { panel, x: pos?.x ?? 380 + Math.random() * 120, y: pos?.y ?? 140 + Math.random() * 80, ...def } };
    const next = { ...get().panelNodes, [board]: m };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
    get().bringCardToFront(id);
  },
  closePanelNode: (id, draftsSaved = false) => {
    const { activeBoard: board, canvasId } = get();
    const panel = get().panelNodes[board]?.[id]?.panel;
    if (panel === "vault" && !draftsSaved) {
      void saveVaultDraftsBeforeUnmount(id).then((release) => {
        if (!release) return;
        try {
          if (get().canvasId !== canvasId || get().activeBoard !== board) return;
          const panels = { ...get().panelNodes[board] };
          delete panels[id];
          const next = { ...get().panelNodes, [board]: panels };
          persistCanvasValue("cv-panelnodes", canvasId, next);
          set({ panelNodes: next });
        } finally {
          release();
        }
      });
      return;
    }
    const m = { ...(get().panelNodes[board] ?? {}) };
    delete m[id];
    const next = { ...get().panelNodes, [board]: m };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
  },
  movePanelNode: (id, x, y) => {
    const board = get().activeBoard;
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: { ...n, x, y } } };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
  },
  resizePanelNode: (id, w, h, pos) => {
    const board = get().activeBoard;
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    // PANEL_META minimums are a hard floor — a card smaller than its content
    // minimum renders a broken, unusable panel.
    const meta = PANEL_META[n.panel];
    const cw = Math.max(w, meta?.minW ?? 0);
    const ch = Math.max(h, meta?.minH ?? 0);
    const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: { ...n, ...(pos ?? {}), w: cw, h: ch } } };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
  },
  collapsePanelNode: (id) => {
    const { activeBoard: board, canvasId } = get();
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    if (!n.collapsed && n.panel === "vault") {
      void saveVaultDraftsBeforeUnmount(id).then((release) => {
        if (!release) return;
        try {
          if (get().canvasId !== canvasId || get().activeBoard !== board) return;
          const current = get().panelNodes[board]?.[id];
          if (!current || current.collapsed) return;
          const collapsed = { ...current, collapsed: true, expandH: current.h, h: 34 };
          const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: collapsed } };
          persistCanvasValue("cv-panelnodes", canvasId, next);
          set({ panelNodes: next });
        } finally {
          release();
        }
      });
      return;
    }
    // Collapse to the title bar, remembering the expanded height to restore.
    const m = n.collapsed
      ? { ...n, collapsed: false, h: n.expandH ?? n.h }
      : { ...n, collapsed: true, expandH: n.h, h: 34 };
    const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: m } };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
  },
  maximizePanelNode: (id, viewRect) => {
    const board = get().activeBoard;
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    // Deska's maximize: fill the viewport; click again and the card goes
    // back to exactly the rect it floated at before.
    const m = n.maximized
      ? { ...n, maximized: false, ...(n.prevRect ?? {}) }
      : {
          ...n,
          maximized: true,
          collapsed: false,
          // Restore to the expanded height — a collapsed card stores only
          // its 34px title bar in h, the real height lives in expandH.
          prevRect: { x: n.x, y: n.y, w: n.w, h: n.collapsed ? n.expandH ?? n.h : n.h },
          ...(viewRect ?? {}),
        };
    const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: m } };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
  },
  termNodes: {},
  pendingTermPositions: {},
  spawnTerminalAt: (position) => {
    const now = Date.now();
    const pendingTermPositions = Object.fromEntries(
      Object.entries(get().pendingTermPositions).filter(([, pending]) => pending.expiresAt > now),
    );
    const occupied = new Set([
      ...Object.values(get().agents).map((agent) => agent.name.toLowerCase()),
      ...Object.keys(pendingTermPositions).map((name) => name.toLowerCase()),
    ]);
    let name = "terminal";
    let suffix = 2;
    while (occupied.has(name.toLowerCase())) name = `terminal ${suffix++}`;

    pendingTermPositions[name] = { ...position, expiresAt: now + 120_000 };
    set({ pendingTermPositions });
    if (get().spawn(name, "bash")) return true;

    const remaining = { ...get().pendingTermPositions };
    delete remaining[name];
    set({ pendingTermPositions: remaining });
    return false;
  },
  viewportRect: null,
  lastGather: null,
  gatherMotion: null,
  leavingShapes: {},
  pendingSpawnPos: null,
  setPendingSpawnPos: (p) => set({ pendingSpawnPos: p }),
  pendingSpawnPositions: {},
  setSpawnPositionForName: (name, pos) => set((s) => ({ pendingSpawnPositions: { ...s.pendingSpawnPositions, [name]: pos } })),
  setAgentChain: (workspaceId, chain) => {
    const ws = get().workspaces[workspaceId];
    if (!ws) return;
    set({ workspaces: { ...get().workspaces, [workspaceId]: { ...ws, agent_chain: chain } } });
    client?.setAgentChain(workspaceId, chain);
  },
  openTermNode: (agentId, pos) => {
    const board = get().activeBoard;
    const id = `term-${agentId}`;
    const existing = get().termNodes[board]?.[id];
    if (existing) { get().requestFocus(id); return; }
    // Default spot: just right of the agent's own card so the popped-out
    // terminal lands next to what it belongs to.
    const ap = get().positions[agentId];
    let fx = pos?.x ?? (ap ? ap.x + 360 : 420 + Math.random() * 140);
    let fy = pos?.y ?? (ap ? ap.y : 160 + Math.random() * 90);
    // Pop-out must stay visible: an agent parked near the right edge would
    // otherwise push its 560px terminal card offscreen. Flip left of the
    // card first, then clamp into the visible rect.
    const vp = get().viewportRect;
    if (vp && !pos) {
      if (fx + 560 > vp.right - 16 && ap) fx = ap.x - 560 - 24;
      fx = Math.min(Math.max(fx, vp.left + 16), Math.max(vp.left + 16, vp.right - 560 - 16));
      fy = Math.min(Math.max(fy, vp.top + 16), Math.max(vp.top + 16, vp.bottom - 320 - 16));
    }
    const m = { ...(get().termNodes[board] ?? {}), [id]: { x: fx, y: fy, w: 560, h: 320 } };
    const next = { ...get().termNodes, [board]: m };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
    get().bringCardToFront(id);
  },
  closeTermNode: (id) => {
    const board = get().activeBoard;
    const m = { ...(get().termNodes[board] ?? {}) };
    delete m[id];
    const next = { ...get().termNodes, [board]: m };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
  },
  moveTermNode: (id, x, y) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const next = { ...get().termNodes, [board]: { ...get().termNodes[board], [id]: { ...n, x, y } } };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
  },
  resizeTermNode: (id, w, h, pos) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const next = { ...get().termNodes, [board]: { ...get().termNodes[board], [id]: { ...n, ...(pos ?? {}), w, h } } };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
  },
  collapseTermNode: (id) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const m = n.collapsed
      ? { ...n, collapsed: false, h: n.expandH ?? n.h }
      : { ...n, collapsed: true, expandH: n.h, h: 34 };
    const next = { ...get().termNodes, [board]: { ...get().termNodes[board], [id]: m } };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
  },
  maximizeTermNode: (id, viewRect) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const m = n.maximized
      ? { ...n, maximized: false, ...(n.prevRect ?? {}) }
      : {
          ...n,
          maximized: true,
          collapsed: false,
          prevRect: { x: n.x, y: n.y, w: n.w, h: n.collapsed ? n.expandH ?? n.h : n.h },
          ...(viewRect ?? {}),
        };
    const next = { ...get().termNodes, [board]: { ...get().termNodes[board], [id]: m } };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
  },
  splitPanelCard: (id, dir) => {
    const board = get().activeBoard;
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    let i = 2;
    let newId = `${id}-${i}`;
    while (get().panelNodes[board]?.[newId]) newId = `${id}-${++i}`;
    const off = dir === "right" ? { x: n.x + n.w + 16, y: n.y } : { x: n.x, y: n.y + n.h + 16 };
    // Never clone the maximize bookkeeping: two cards sharing one
    // prevRect would restore onto the exact same spot.
    const { maximized: _mx, prevRect: _pr, ...rest } = n;
    const m = { ...(get().panelNodes[board] ?? {}), [newId]: { ...rest, ...off } };
    const next = { ...get().panelNodes, [board]: m };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
    get().requestFocus(newId);
  },
  cardZ: {},
  toggleCardLock: (id) => {
    const board = get().activeBoard;
    const map = id.startsWith("panel-") ? "panelNodes" : id.startsWith("term-") ? "termNodes" : null;
    if (!map) return;
    const n = (get() as never as Record<string, Record<string, Record<string, { locked?: boolean }>>>)[map][board]?.[id];
    if (!n) return;
    const next = { ...(get() as never as Record<string, Record<string, Record<string, { locked?: boolean }>>>)[map],
      [board]: { ...(get() as never as Record<string, Record<string, Record<string, { locked?: boolean }>>>)[map][board], [id]: { ...n, locked: !n.locked } } };
    persistCanvasValue(map === "panelNodes" ? "cv-panelnodes" : "cv-termnodes", get().canvasId, next);
    set({ [map]: next } as Partial<BoardState>);
    get().notify(n.locked ? "card unlocked" : "card locked in place");
  },
  bringCardToFront: (id) => {
    const z = Math.max(0, ...Object.values(get().cardZ)) + 1;
    const next = { ...get().cardZ, [id]: z };
    persistCanvasValue("cv-cardz", get().canvasId, next);
    set({ cardZ: next });
  },
  sendCardToBack: (id) => {
    const z = Math.min(0, ...Object.values(get().cardZ)) - 1;
    const next = { ...get().cardZ, [id]: z };
    persistCanvasValue("cv-cardz", get().canvasId, next);
    set({ cardZ: next });
  },
  closeAllCards: async () => {
    const { activeBoard: board, canvasId, panelNodes, termNodes } = get();
    const initialPanels = panelNodes[board] ?? {};
    const initialTerminals = termNodes[board] ?? {};
    const vaultPanelIds = new Set(Object.keys(initialPanels).filter((id) => initialPanels[id].panel === "vault"));
    const editors = new Set([...vaultDraftSavers.values()].filter((editor) => vaultPanelIds.has(editor.panelId)));
    const release = editors.size ? await saveVaultDraftEditors([...editors]) : undefined;
    if (release === null) {
      get().notify("Cards left open because a Vault draft could not be saved.");
      return false;
    }
    try {
      const current = get();
      if (current.activeBoard !== board || current.canvasId !== canvasId) return false;
      const currentPanels = current.panelNodes[board] ?? {};
      if (Object.keys(currentPanels).some((id) => !Object.hasOwn(initialPanels, id)) ||
          Object.keys(current.termNodes[board] ?? {}).some((id) => !Object.hasOwn(initialTerminals, id)) ||
          [...vaultDraftSavers.values()].some((editor) => currentPanels[editor.panelId]?.panel === "vault" && !editors.has(editor))) {
        current.notify("Cards left open because a card or Vault editor opened during the close.");
        return false;
      }
      const panels = { ...current.panelNodes, [board]: {} };
      const terminals = { ...current.termNodes, [board]: {} };
      persistCanvasValue("cv-panelnodes", canvasId, panels);
      persistCanvasValue("cv-termnodes", canvasId, terminals);
      set({ panelNodes: panels, termNodes: terminals });
      return true;
    } finally {
      release?.();
    }
  },
  /** Move a client-side card (term- / panel- / shape- / md- / web- / orch-)
   * to another board: relocate its entry in the per-board map and switch
   * to that board so the drop is visible. */
  moveCardToBoard: (id, boardId, draftsSaved = false) => {
    const { activeBoard: board, canvasId } = get();
    if (board !== boardId && hasDirtyVaultPins(canvasId, board)) {
      get().notify("Card left in place. Save or cancel the pinned Vault note's draft before switching boards.");
      return;
    }
    const prefix = id.slice(0, id.indexOf("-") + 1);
    const panel = prefix === "panel-" ? get().panelNodes[board]?.[id]?.panel : undefined;
    if (panel === "vault" && !draftsSaved) {
      void saveVaultDraftsBeforeUnmount(id).then((release) => {
        if (!release) return;
        try {
          if (get().activeBoard === board) get().moveCardToBoard(id, boardId, true);
        } finally {
          release();
        }
      });
      return;
    }
    const move = <T,>(all: Record<string, Record<string, T>>, key: string) => {
      const item = all[board]?.[id];
      if (!item) return all;
      const src = { ...(all[board] ?? {}) };
      delete src[id];
      // Singleton cards (panels, terms) may already exist on the destination
      // board with their own carefully-arranged layout — dropping a second
      // copy must not clobber it. Keep the destination card; the source
      // copy simply closes.
      const dst = all[boardId]?.[id]
        ? (all[boardId] ?? {})
        : { ...(all[boardId] ?? {}), [id]: item };
      const next = { ...all, [board]: src, [boardId]: dst };
      persistCanvasValue(key, get().canvasId, next);
      return next;
    };
    // Canvas window sizes key on `${board}:${id}` — a card crossing boards
    // must carry its dimensions or the destination shows the default size.
    const migrateSize = (field: "webNodeSizes" | "orchSizes", key: string) => {
      const all = { ...get()[field] };
      const srcKey = `${board}:${id}`;
      if (!(srcKey in all)) return;
      const dstKey = `${boardId}:${id}`;
      if (!(dstKey in all)) all[dstKey] = all[srcKey];
      delete all[srcKey];
      localStorage.setItem(key, JSON.stringify(all));
      set({ [field]: all } as Partial<BoardState>);
    };
    if (prefix === "term-") set({ termNodes: move(get().termNodes, "cv-termnodes") });
    else if (prefix === "panel-") set({ panelNodes: move(get().panelNodes, "cv-panelnodes") });
    else if (prefix === "shape-") set({ shapes: move(get().shapes, "cv-shapes") });
    else if (prefix === "md-") set({ mdNodes: move(get().mdNodes, "cv-mdnodes") });
    else if (prefix === "web-") {
      set({ webNodes: move(get().webNodes, "cv-webnodes") });
      migrateSize("webNodeSizes", "cv-webnodesizes");
    }
    else if (prefix === "orch-") {
      const orch = get().orchestrators[id];
      if (!orch) return;
      const orchestrators = { ...get().orchestrators, [id]: { ...orch, board: boardId } };
      persistOrchestrators(get().canvasId, orchestrators);
      set({ orchestrators });
      migrateSize("orchSizes", "cv-orchsizes");
    }
    else return;
    get().setActiveBoard(boardId);
    get().requestFocus(id);
  },
  mdContents: {},
  vaultAssets: {},
  anchors: (() => {
    try { return JSON.parse(localStorage.getItem("cv-anchors") ?? "{}"); } catch { return {}; }
  })(),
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
    persistCanvasValue("cv-mdnodes", get().canvasId, next);
    const vaults = { ...get().mdNodeVaults, [board]: { ...(get().mdNodeVaults[board] ?? {}), ...(vaultDir ? { [id]: vaultDir } : {}) } };
    persistCanvasValue("cv-mdnode-vaults", get().canvasId, vaults);
    const contents = { ...get().mdContents };
    delete contents[path];
    set({ mdNodeVaults: vaults, mdContents: contents });
    if (anchor) {
      const a = { ...get().anchors, [board]: { ...(get().anchors[board] ?? {}), [id]: anchor } };
      persistCanvasValue("cv-anchors", get().canvasId, a);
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
    client?.moveNode(id, px, py);
    client?.vaultRead(get().vaultDir, path);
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
      persistCanvasValue("cv-mdnodes", canvasId, next);
      const vaults = { ...(get().mdNodeVaults[board] ?? {}) };
      delete vaults[id];
      const nextVaults = { ...get().mdNodeVaults, [board]: vaults };
      persistCanvasValue("cv-mdnode-vaults", canvasId, nextVaults);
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
        persistCanvasValue("cv-mdnode-vaults", canvasId, nextVaults);
        set({ mdNodeVaults: nextVaults, mdContents: { ...current.mdContents, [path]: text } });
        resolve(true);
      };
      const timeout = window.setTimeout(() => finish(null, "Timed out reading the note."), 10_000);
      pendingPinReads.set(requestId, { canvasId, board, pin: id, dir, path, finish });
      if (!client?.vaultRead(dir, path, requestId)) finish(null, "Canvas is offline; note could not be read.");
    });
  },
  artifactCreate: async (kind, title, path, text) => {
    if (!client || !get().connected) return false;
    return await client.artifactCreate(get().activeBoard ?? undefined, kind, title, path, text);
  },
  artifactDelete: (artifactId) => client?.artifactDelete(artifactId),
  memoryWrite: async (nodeId, text) => {
    if (!client) {
      get().notify("error — Canvas is offline; project memory was not saved.");
      return false;
    }
    try {
      await client.memoryWrite(nodeId, text);
      set((st) => ({ memories: { ...st.memories, [nodeId]: text } }));
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      get().notify(`error — project memory was not saved: ${detail}`);
      return false;
    }
  },
  memoryCardsRead: (scopeId) => client?.memoryCardsRead(scopeId),
  memoryCardsWrite: async (scopeId, cards) => {
    if (!client) {
      get().notify("error — Canvas is offline; memory cards were not saved.");
      return false;
    }
    try {
      await client.memoryCardsWrite(scopeId, cards);
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      get().notify(`error — memory cards were not saved: ${detail}`);
      return false;
    }
  },

  createWorkspace: (name, repo) => client?.createWorkspace(name, repo, get().activeBoard) ?? false,

  delegate: (from, name, command, task, permission, position, boardId, requestId, initialInput, purpose, workspaceId, retryCommand) => {
    if (waitingForCanvasIdentity) return false;
    const correlationId = requestId ?? `delegate-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const { canvasId } = get();
    rememberDelegationRequest(correlationId, { from, name, position, purpose, retryCommand, canvasId });
    const nameKey = name.toLowerCase();
    const reservation = pendingAgentNames.get(nameKey);
    if (reservation) pendingAgentNames.set(nameKey, { ...reservation, requestId: correlationId, expiresAt: Date.now() + DELEGATION_REQUEST_TTL_MS });
    if (!client?.delegate(from, name, command, task, ".", workspaceId, permission, undefined, boardId, initialInput, correlationId)) {
      takeDelegationRequest(correlationId);
      forgetRememberedDexDispatch(canvasId, correlationId);
      clearParallelRetryHint(correlationId);
      clearPendingAgentName(name, correlationId);
      return false;
    }
    return true;
  },

  kill: (agentId) => {
    if (!client) { get().notify("daemon offline"); return false; }
    return client.confirmDestructive(agentId, "kill");
  },

  handoff: (agentId, cli) => {
    const a = get().agents[agentId];
    if (!a) return false;
    const buf = get().ptyBuffers[agentId];
    const tail = buf
      ? new TextDecoder()
          .decode(buf)
          .replace(ANSI_RX, "")
          .replace(/\r/g, "\n")
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-25)
          .join("\n")
          .slice(-2800)
      : "";
    const cmd = (cli ?? a.command ?? "codex").toLowerCase();
    const baseName = `${a.name.replace(/-next(-\d+)?$/, "")}-next`;
    const existingNames = new Set(Object.values(get().agents).map((agent) => agent.name.toLowerCase()));
    const name = reserveAgentName(baseName, existingNames);
    const brief = [
      `HANDOFF — you are continuing the work of ${a.name} (${a.command ?? "?"}, ended ${a.status}).`,
      a.branch ? `It left a worktree on branch ${a.branch}.` : "",
      a.paths?.length ? `Files it touched: ${a.paths.slice(0, 8).join(", ")}.` : "",
      tail ? `Its last output:\n${tail}` : "",
      "Pick up where it stopped — check the worktree state first, then continue.",
    ]
      .filter(Boolean)
      .join("\n");
    // The handoff IS a delegation: wire the edge predecessor → successor and
    // type the brief once the CLI boots.
    if (!get().delegate(agentId, name, cmd, `handoff from ${a.name}`, a.permission, undefined, undefined, undefined, brief, "handoff", a.workspace_id ?? undefined)) {
      clearPendingAgentName(name);
      return false;
    }
    return true;
  },

  respawn: (agentId) => {
    const a = get().agents[agentId];
    if (!a) return;
    if (a.status !== "exited" || a.resumable === false) {
      get().notify(`${a.name} is still running`);
      return;
    }
    if (!client) { get().notify("daemon offline"); return; }
    client.respawnAgent(agentId);
    get().notify(`respawning ${a.name} in its worktree`);
  },

  approveInput: async (agentId) => {
    if (get().approvalAckSupported) {
      if (!get().connected || get().approvalRequests[agentId]) return false;
      set((s) => ({ approvalRequests: { ...s.approvalRequests, [agentId]: "approve" } }));
      if (!(await client?.approveInput(agentId))) {
        set((s) => {
          if (s.approvalRequests[agentId] !== "approve") return {};
          const { [agentId]: _drop, ...approvalRequests } = s.approvalRequests;
          return { approvalRequests };
        });
        return false;
      }
      return true;
    }
    if (!(await client?.approveInput(agentId))) return false;
    const next = { ...get().approvals };
    delete next[agentId];
    set({ approvals: next });
    return true;
  },

  denyInput: async (agentId) => {
    if (get().approvalAckSupported) {
      if (!get().connected || get().approvalRequests[agentId]) return false;
      set((s) => ({ approvalRequests: { ...s.approvalRequests, [agentId]: "deny" } }));
      if (!(await client?.denyInput(agentId))) {
        set((s) => {
          if (s.approvalRequests[agentId] !== "deny") return {};
          const { [agentId]: _drop, ...approvalRequests } = s.approvalRequests;
          return { approvalRequests };
        });
        return false;
      }
      return true;
    }
    if (!(await client?.denyInput(agentId))) return false;
    const next = { ...get().approvals };
    delete next[agentId];
    set({ approvals: next });
    return true;
  },

  approveAlways: async (agentId) => {
    const sent = await get().approveInput(agentId);
    if (!sent) {
      get().notify("approval failed — reconnect and try again");
      return false;
    }
    const permissionSent = await (client?.setPermission(agentId, "auto") ?? false);
    if (!permissionSent) {
      get().notify("command approved, but auto permission could not be set");
      return false;
    }
    const next = { ...get().approvals };
    delete next[agentId];
    const agents = { ...get().agents };
    if (agents[agentId]) agents[agentId] = { ...agents[agentId], permission: "auto" };
    set({ approvals: next, agents });
    return true;
  },

  setPermission: (agentId, permission) => client?.setPermission(agentId, permission),

  dismissAlert: (agentId) => {
    const next = { ...get().attention };
    if (agentId === "*") {
      set({ attention: {} });
    } else {
      delete next[agentId];
      set({ attention: next });
    }
  },

  clearReturned: () => {
    const { canvasId, activeBoard, agents, edges, dismissedReturns } = get();
    const toDismiss = Object.values(edges).filter((edge) =>
      edge.state === "returned" &&
      !Object.hasOwn(dismissedReturns, edge.id) &&
      (agents[edge.from]?.board_id ?? "main") === activeBoard
    );
    if (!toDismiss.length) return;
    const next = { ...dismissedReturns, ...Object.fromEntries(toDismiss.map(({ id }) => [id, true as const])) };
    persistCanvasValue(DISMISSED_RETURNS_KEY, canvasId, next);
    set({ dismissedReturns: next });
  },

  moveNode: (agentId, x, y, recordHistory = true) => {
    set((s) => ({
      positions: { ...s.positions, [agentId]: { x, y } },
      // Gather/undo reposition many cards as one atomic operation; only a
      // deliberate manual move belongs in Cmd+Z card-move history.
      ...(recordHistory ? { moveHistory: [...s.moveHistory.slice(-49), { id: agentId, prev: s.positions[agentId] }] } : {}),
    }));
    client?.moveNode(agentId, x, y);
  },

  bumpFont: (delta) => {
    const termFont = Math.min(22, Math.max(9, get().termFont + Math.trunc(delta)));
    localStorage.setItem("cv-term-font", String(termFont));
    set({ termFont });
  },

  undoMove: () => {
    const { moveHistory, positions } = get();
    const last = moveHistory[moveHistory.length - 1];
    if (!last) return false;
    const next = { ...positions };
    if (last.prev) next[last.id] = last.prev;
    else delete next[last.id];
    if (last.prev) client?.moveNode(last.id, last.prev.x, last.prev.y);
    set({ positions: next, moveHistory: moveHistory.slice(0, -1) });
    return true;
  },

  requestView: () => set((s) => ({ viewCmdN: s.viewCmdN + 1 })),

  clearDone: async () => {
    if (!get().connected) {
      get().notify("daemon offline — reconnect before clearing finished agents");
      return 0;
    }
    const board = get().activeBoard;
    const { agents } = get();
    const cleared = new Set<string>();
    let attempted = 0;
    const forget = async (id: string): Promise<boolean> => {
      const requestId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      if (!get().agentForgetAckSupported || isTauri()) {
        if (isTauri() && client instanceof TauriCanvasClient) return await client.forgetAgent(id, requestId);
        return !!client?.confirmDestructive(id, "forget");
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingAgentForgets.delete(requestId);
          resolve(false);
        }, 10_000);
        pendingAgentForgets.set(requestId, { agentId: id, resolve, timer });
        if (!client?.forgetAgent(id, requestId)) {
          clearTimeout(timer);
          pendingAgentForgets.delete(requestId);
          resolve(false);
        }
      });
    };
    const candidates = Object.entries(agents).filter(([, a]) => a.status === "exited" && (a.board_id ?? "main") === board);
    attempted = candidates.length;
    const results = await Promise.all(candidates.map(async ([id]) => [id, await forget(id)] as const));
    for (const [id, success] of results) {
      if (!success) continue;
      cleared.add(id);
    }
    const n = cleared.size;
    if (n < attempted) {
      get().notify(n
        ? `Cleared ${n} finished agent${n === 1 ? "" : "s"}; ${attempted - n} removal${attempted - n === 1 ? " was" : "s were"} not confirmed. Retry after checking the daemon connection.`
        : "Finished agents were left in place because the daemon did not confirm removal. Reconnect and retry.");
    }
    if (n) {
      // Apply acknowledgements to the current state: agent events, spawns and
      // board snapshots may have arrived while the daemon persisted the forget.
      const next = { ...get().agents };
      for (const id of cleared) delete next[id];
      // Their canvas terminal cards go too — the PTY is gone.
      const tn = { ...(get().termNodes[board] ?? {}) };
      let touched = false;
      for (const id of Object.keys(tn)) {
        if (id.startsWith("term-") && cleared.has(id.slice(5))) {
          delete tn[id];
          touched = true;
        }
      }
      if (touched) {
        const tAll = { ...get().termNodes, [board]: tn };
        persistCanvasValue("cv-termnodes", get().canvasId, tAll);
        set({ agents: next, termNodes: tAll });
      } else {
        set({ agents: next });
      }
    }
    return n;
  },

  createAutomation: (a) => client?.createAutomation(a),
  runAutomation: (automationId) => client?.runAutomation(automationId),
  deleteAutomation: (automationId) => client?.deleteAutomation(automationId),
  setGuardrails: (patch) => {
    const g = { ...get().guardrails, ...patch };
    saveGuardrails(g, get().guardrailOverrides);
    set({ guardrails: g });
  },
  setGuardrailOverride: (automationId, on) => {
    const o = { ...get().guardrailOverrides };
    if (on) o[automationId] = true;
    else delete o[automationId];
    saveGuardrails(get().guardrails, o);
    set({ guardrailOverrides: o });
  },
  createLoop: (l) => client?.createLoop(l),
  deleteLoop: (loopId) => client?.deleteLoop(loopId),
  setLoopEnabled: (loopId, enabled) => client?.setLoopEnabled(loopId, enabled),
  runLoop: (loopId) => client?.runLoop(loopId),
  pauseAll: (boardId) => client?.pauseAll(boardId),
  resumeAll: (boardId) => client?.resumeAll(boardId),
  pauseAgent: (agentId) => client?.pauseAgent(agentId),
  continueAgent: (agentId) => client?.continueAgent(agentId),

  presets: {},

  savePreset: (name) => {
    const { activeBoard, positions, agents, presets } = get();
    const roster = Object.values(agents)
      .filter((a) => a.board_id === activeBoard)
      .map((a) => ({
        name: a.name,
        command: a.command ?? "",
        x: positions[a.id]?.x ?? 200,
        y: positions[a.id]?.y ?? 120,
      }));
    const boardPresets = { ...(presets[activeBoard] ?? {}) };
    boardPresets[name] = { agents: roster };
    const next = { ...presets, [activeBoard]: boardPresets };
    persistCanvasValue("cv-presets", get().canvasId, next);
    set({ presets: next, notice: `preset "${name}" saved` });
  },

  applyPreset: (name) => {
    const { activeBoard, presets } = get();
    const preset = presets[activeBoard]?.[name];
    if (!preset) return { found: false, requested: 0, sent: 0 };
    const reposition = () => {
      for (const a of Object.values(get().agents)) {
        if (a.board_id !== activeBoard) continue;
        const r = preset.agents.find((m) => m.name === a.name);
        if (!r) continue;
        set((s) => ({ positions: { ...s.positions, [a.id]: { x: r.x, y: r.y } } }));
        client?.moveNode(a.id, r.x, r.y);
      }
    };
    const live = Object.values(get().agents).filter((a) => a.board_id === activeBoard);
    const missing = preset.agents.filter((r) => !live.some((a) => a.name === r.name));
    let sent = 0;
    for (const m of missing) if (get().spawn(m.name, m.command)) sent++;
    reposition();
    if (missing.length) setTimeout(reposition, 2500); // once spawned ids land
    get().notify(`preset "${name}" applied${missing.length ? ` (${sent}/${missing.length} spawn requests sent)` : ""}`);
    return { found: true, requested: missing.length, sent };
  },

  deletePreset: (name) => {
    const { activeBoard, presets } = get();
    const boardPresets = { ...(presets[activeBoard] ?? {}) };
    delete boardPresets[name];
    const next = { ...presets, [activeBoard]: boardPresets };
    persistCanvasValue("cv-presets", get().canvasId, next);
    set({ presets: next });
  },

  shapes: {},

  addShape: (kind) => {
    const { activeBoard, shapes, viewportRect } = get();
    const id = `shape-${Math.random().toString(36).slice(2, 10)}`;
    const w = kind === "sticky" ? 170 : 190;
    const h = kind === "sticky" ? 150 : 120;
    const x = viewportRect
      ? Math.max(viewportRect.left, Math.min((viewportRect.left + viewportRect.right - w) / 2, viewportRect.right - w))
      : 300 + Math.random() * 200;
    const y = viewportRect
      ? Math.max(viewportRect.top, Math.min((viewportRect.top + viewportRect.bottom - h) / 2, viewportRect.bottom - h))
      : 200 + Math.random() * 140;
    const def = {
      id,
      kind,
      x,
      y,
      w,
      h,
      color: kind === "sticky" ? "#e0c04a" : "#e8e6e3",
      text: "",
    };
    const next = { ...shapes, [activeBoard]: { ...(shapes[activeBoard] ?? {}), [id]: def } };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
  },

  pinCard: (title, body, color, anchor, pos) => {
    const { activeBoard, shapes } = get();
    const id = `card-${Math.random().toString(36).slice(2, 10)}`;
    const def = {
      id,
      kind: "pin" as const,
      x: pos?.x ?? 320 + Math.random() * 240,
      y: pos?.y ?? 220 + Math.random() * 160,
      w: 380,
      h: 240,
      color: color ?? "#f5a524",
      title,
      text: body ?? "",
      anchor,
    };
    const next = { ...shapes, [activeBoard]: { ...(shapes[activeBoard] ?? {}), [id]: def } };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    if (anchor) {
      const a = { ...get().anchors, [activeBoard]: { ...(get().anchors[activeBoard] ?? {}), [id]: anchor } };
      persistCanvasValue("cv-anchors", get().canvasId, a);
      set({ shapes: next, anchors: a });
    } else {
      set({ shapes: next });
    }
    // A pin is an explicit "put this in front of me" action — surface the
    // card above whatever is already on the board, same as panel/term cards.
    get().bringCardToFront(id);
  },

  pinArtifact: (artifact, pos) => {
    const { activeBoard, shapes } = get();
    const existing = Object.values(shapes[activeBoard] ?? {}).find((shape) => shape.artifactId === artifact.artifact_id);
    if (existing) {
      get().requestFocus(existing.id);
      return;
    }
    const id = `artifact-${artifact.artifact_id}`;
    const def = {
      id,
      kind: "artifact" as const,
      x: pos?.x ?? 320 + Math.random() * 240,
      y: pos?.y ?? 220 + Math.random() * 160,
      w: 440,
      h: 320,
      color: "#7ba3cf",
      title: artifact.title,
      text: artifact.text ?? artifact.path ?? "",
      artifactId: artifact.artifact_id,
      artifactKind: artifact.kind,
      anchor: "artifacts",
    };
    const next = { ...shapes, [activeBoard]: { ...(shapes[activeBoard] ?? {}), [id]: def } };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
    get().bringCardToFront(id);
  },

  moveShape: (id, x, y) => {
    const { activeBoard, shapes } = get();
    const s = shapes[activeBoard]?.[id];
    if (!s) return;
    const next = { ...shapes, [activeBoard]: { ...shapes[activeBoard], [id]: { ...s, x, y } } };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
  },

  updateShape: (id, patch, persist = true) => {
    const { activeBoard, shapes } = get();
    const s = shapes[activeBoard]?.[id];
    if (!s) return;
    const next = { ...shapes, [activeBoard]: { ...shapes[activeBoard], [id]: { ...s, ...patch } } };
    if (persist) persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
  },

  deleteShape: (id) => {
    const { activeBoard, shapes } = get();
    const boardShapes = { ...(shapes[activeBoard] ?? {}) };
    delete boardShapes[id];
    const next = { ...shapes, [activeBoard]: boardShapes };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
  },

  orchestrators: {},
  wiringFrom: null,

  spawnOrchestrator: () => {
    const id = `orch-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const orchestrators = {
      ...get().orchestrators,
      [id]: { name: "Orchestrator", board: get().activeBoard, wired: [] as string[] },
    };
    try {
      persistOrchestrators(get().canvasId, orchestrators);
    } catch { /* private mode — wiring lives in memory only */ }
    set({ orchestrators });
    get().moveNode(id, 420, 80);
  },

  setWiring: (orchId) => set({ wiringFrom: orchId }),

  toggleWire: (orchId, agentId) => {
    const all = get().orchestrators;
    const cur = all[orchId];
    if (!cur) return;
    const wired = cur.wired.includes(agentId)
      ? cur.wired.filter((x) => x !== agentId)
      : [...cur.wired, agentId];
    const orchestrators = { ...all, [orchId]: { ...cur, wired } };
    try {
      persistOrchestrators(get().canvasId, orchestrators);
    } catch { /* see spawnOrchestrator */ }
    set({ orchestrators });
  },

  // The composer writes the command straight into each wired console's
  // PTY — like speaking to each terminal at once (Symvibe's "Command N").
  // It also understands "spawn two codex / three reviewers": every spawn
  // is a delegation edge from the orchestrator, so the new agent lands
  // already wired (the cable IS the delegation).
  commandAgents: (orchId, text) => {
    const cur = get().orchestrators[orchId];
    if (!cur || !text.trim()) return;
    const threadKey = threadKeyForCanvas(get().canvasId);
    const post = (r: string, aid?: string, receiptId?: string) =>
      set((s) => dexReplyPatch(s, threadKey, r, aid, receiptId));
    if (waitingForCanvasIdentity) {
      post("Canvas is loading the current board; request not sent. Try again when the board is ready.");
      return;
    }
    const input = text.trim();
    const parallel = input.match(/^parallel\s+(\d+)\s+([\w-]+)\s+(.+)$/i);
    if (/^parallel\b/i.test(input) && !parallel) {
      post("usage: parallel <count> <cli> <task>");
      return;
    }
    const WORDN: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
    const m = input.match(/^(?:spawn|deploy)\s+(?:(?:(\d+)|(one|two|three|four|five|six))\s+)?([\w-]+?)(?:\s+task\s+(.+))?(?:\s+(?:agents?|consoles?|terminals?))?$/i);
    if (m) {
      const n = m[1] ? parseInt(m[1], 10) : m[2] ? WORDN[m[2].toLowerCase()] : 1;
      if (m[1] && n < 1) {
        post("spawn count must be at least 1");
        return;
      }
      const rawCommand = m[3].toLowerCase();
      const cli = resolveAgentCommand(rawCommand);
      if (!cli) {
        post(`unsupported CLI \"${rawCommand}\" — supported: ${describeAgentCommands()}`);
        return;
      }
      if (!get().connected) {
        post("daemon is offline — no agents spawned; reconnect and try again");
        return;
      }
      const role = cli;
      const count = Math.min(n, 8);
      const existingNames = new Set(Object.values(get().agents).map((agent) => agent.name.toLowerCase()));
      let sent = 0;
      const failedNames: string[] = [];
      for (let i = 0; i < count; i++) {
        const baseName = n > 1 || existingNames.has(role) ? `${role}-${i + 1}` : role;
        const nm = reserveAgentName(baseName, existingNames);
        existingNames.add(nm.toLowerCase());
        const task = m[4]?.trim()
          ? `You are ${role} ${i + 1} on the team. Complete this task:\n\n${m[4].trim()}`
          : `You are ${role} ${i + 1} on the team — await the next message.`;
        if (get().delegate(orchId, nm, cli, task, undefined, undefined, cur.board)) sent++;
        else {
          clearPendingAgentName(nm);
          failedNames.push(nm);
        }
      }
      if (!sent) post("daemon connection is offline — no agents spawned; reconnect and try again");
      else {
        const cap = n > count ? ` (requested ${n}; capped at ${count})` : "";
        const retry = m[4]?.trim() ? `parallel 1 ${cli} ${m[4].trim()}` : `spawn ${cli}`;
        const failures = failedNames.length
          ? `; not queued: ${failedNames.join(", ")}. Retry with "${retry}" for each failed worker`
          : "";
        post(`spawn requests sent for ${sent === count ? count : `${sent}/${count}`} ${cli} agent${sent === 1 ? "" : "s"}${cap}${failures}; waiting for daemon confirmation`);
      }
      return;
    }
    if (parallel) {
      const requested = Number(parallel[1]);
      if (!Number.isSafeInteger(requested) || requested < 1) {
        post("parallel count must be a positive whole number");
        return;
      }
      const rawCommand = parallel[2].toLowerCase();
      const cli = resolveAgentCommand(rawCommand);
      if (!cli) {
        post(`unsupported CLI \"${rawCommand}\" — supported: ${describeAgentCommands()}`);
        return;
      }
      if (!get().connected) {
        post("daemon is offline — no agents spawned; reconnect and try again");
        return;
      }
      const role = cli;
      const count = Math.min(requested, 8);
      const task = parallel[3].trim();
      const existingNames = new Set(Object.values(get().agents).map((agent) => agent.name.toLowerCase()));
      let sent = 0;
      const failedNames: string[] = [];
      for (let i = 0; i < count; i++) {
        const baseName = `${role}-${i + 1}`;
        const nm = reserveAgentName(baseName, existingNames);
        existingNames.add(nm.toLowerCase());
        const instruction = `You are ${role} ${i + 1} of ${count}, working in parallel. Complete this task independently. When finished, print exactly one final line in this format so the orchestrator can collect your result: CANVAS_RESULT: <concise findings or outcome>. Do not print that marker before the work is complete.\n\nTask:\n${task}`;
        const retryCommand = `parallel 1 ${cli} ${task.replace(/\s+/g, " ").trim()}`;
        if (get().delegate(orchId, nm, cli, task, undefined, undefined, cur.board, undefined, instruction, "parallel", undefined, retryCommand)) sent++;
        else {
          clearPendingAgentName(nm);
          failedNames.push(nm);
        }
      }
      if (!sent) post("daemon connection is offline — no agents spawned; reconnect and try again");
      else {
        const cap = requested > count ? ` (requested ${requested}; capped at ${count})` : "";
        const failures = failedNames.length
          ? `; not queued: ${failedNames.join(", ")}. Retry with "parallel 1 ${cli} ${task}" for each failed worker`
          : "";
        post(`parallel task sent to ${sent === count ? count : `${sent}/${count}`} ${cli} agent${sent === 1 ? "" : "s"}${cap}${failures}; waiting for daemon confirmation`);
      }
      return;
    }
    if (!get().connected) {
      post("daemon is offline — message not sent; reconnect and try again");
      return;
    }
    const payload = new TextEncoder().encode(`${input}\r`);
    // Broadcast to wired consoles + every agent this orchestrator spawned.
    const targets = new Set(cur.wired);
    for (const e of Object.values(get().edges))
      if (e.from === orchId) targets.add(e.to);
    const liveTargets = [...targets].flatMap((aid) => {
      const agent = get().agents[aid];
      return agent && agent.status !== "exited" && (agent.board_id ?? "main") === cur.board ? [agent] : [];
    });
    if (!liveTargets.length) {
      post("no live agents are connected to this orchestrator; wire or spawn an agent first");
      return;
    }
    const skipped: string[] = [];
    const failedTargets: string[] = [];
    let sent = 0;
    for (const agent of liveTargets) {
      const reason = coordinatorInputBlock(get, agent);
      if (reason) skipped.push(`${agent.name} (${reason})`);
      else if (submitCoordinatorInput(get, post, agent, agent.name, input, payload)) sent++;
      else failedTargets.push(agent.name);
    }
    const skips = skipped.length ? `; skipped: ${skipped.join(", ")}` : "";
    const failures = failedTargets.length ? `; not sent to: ${failedTargets.join(", ")}` : "";
    if (!sent) post(`message was not enqueued for any agent${skips}${failures}`);
    else if (coordinatorInputAcknowledged(get())) {
      post(`message submitted to ${sent}/${liveTargets.length} connected agents${skips}${failures}; waiting for Canvas to confirm delivery`);
    } else post(`input enqueued for ${sent}/${liveTargets.length} connected agents${skips}${failures}; collecting replies`);
  },

  quickRequest: (text) => {
    const t = text.trim().toLowerCase();
    const { bumpFont, undoMove, requestView, clearDone, clearReturned } = get();
    if (/^(?:hide|show) (?:chrome|panels|menus|ui)$/.test(t)) {
      const hidden = t.startsWith("hide ");
      set({ chromeHidden: hidden });
      return hidden ? "chrome hidden — the eye button brings it back" : "chrome shown";
    }
    if (/^(?:bigger|larger|increase text|bigger text|bigger terminal text|mas grande|más grande)$/.test(t)) {
      bumpFont(1);
      return `terminal font ${get().termFont}px`;
    }
    if (/^(?:smaller|shrink|decrease text|smaller text|smaller terminal text|mas chica|más chica)$/.test(t)) {
      bumpFont(-1);
      return `terminal font ${get().termFont}px`;
    }
    if (/^undo (?:gather|grouping|tidy)$/.test(t)) {
      get().undoGather();
      return "gather undone";
    }
    if (/^(?:undo|deshacer|deshacer movimiento)$/.test(t)) {
      if (get().lastGather) {
        get().undoGather();
        return "gather undone";
      }
      return undoMove() ? "undid last move" : "nothing to undo";
    }
    if (/^(?:fit|fit view|reset view|zoom to fit|overview|encuadrar|ajustar vista)$/.test(t)) {
      requestView();
      return "fitted view";
    }
    if (/^(?:close|cerrar) terminal(?:s|es)?(?: cards?)?$/.test(t)) {
      const board = get().activeBoard;
      const n = Object.keys(get().termNodes[board] ?? {}).length;
      const tm = { ...get().termNodes, [board]: {} };
      persistCanvasValue("cv-termnodes", get().canvasId, tm);
      set({ termNodes: tm });
      return n ? `closed ${n} terminal card${n === 1 ? "" : "s"}` : "no terminal cards open";
    }
    if (/^(?:close panels?|close all panels|close cards?|close all cards|cerrar panel(?:es)?|cerrar tarjetas?)$/.test(t)) {
      return get().closeAllCards().then((closed) => closed ? "closed all panels" : "close canceled; cards were left open");
    }
    if (/^(?:tidy|gather|organize cards|ordenar|agrupar tarjetas)$/.test(t)) {
      const n = get().gatherLoose();
      return n === null ? "couldn't find room to gather the loose windows" : n ? `gathered ${n} loose window${n === 1 ? "" : "s"}` : "no loose windows to gather";
    }
    if (/^(?:clear|clean|clear done|clear finished|clear done agents|clear exited agents(?: on this board)?|limpiar|limpiar terminados)$/.test(t)) {
      if (!get().connected) return "daemon offline — reconnect before clearing finished agents";
      return clearDone().then((n) => n ? `cleared ${n} finished agent${n === 1 ? "" : "s"}` : "nothing cleared; daemon did not confirm removal or nothing was finished");
    }
    if (/^(?:clear|dismiss|hide) (?:returned|returns|returned results|returned delegations|completed returns|resultados devueltos|devoluciones)$/.test(t) || /^(?:limpiar|ocultar) (?:devoluciones|resultados devueltos)$/.test(t)) {
      const { activeBoard, agents, edges, dismissedReturns } = get();
      const count = Object.values(edges).filter((edge) =>
        edge.state === "returned" &&
        !Object.hasOwn(dismissedReturns, edge.id) &&
        (agents[edge.from]?.board_id ?? "main") === activeBoard
      ).length;
      clearReturned();
      return count
        ? `cleared ${count} returned delegation result${count === 1 ? "" : "s"} from the canvas`
        : "no returned delegation results to clear";
    }
    if (/^(?:(?:new|spawn|open) )?terminal(?: card)?$/.test(t)) {
      if (!get().connected) return "daemon is offline — terminal not spawned; reconnect and try again";
      if (!get().spawnTerminalAt({ x: 240 + Math.random() * 560, y: 120 + Math.random() * 240 })) {
        return "terminal spawn was not sent — daemon connection is unavailable";
      }
      return "terminal spawn request sent; waiting for daemon confirmation";
    }
    if (/^(?:(?:new|spawn|open) )?agent(?: spawner)?$/.test(t)) {
      get().setSpawnOpen(true);
      return "opening the agent spawner";
    }
    if (/^(?:help|commands|ayuda|comandos|\?)$/.test(t)) {
      return describeDexHelp(/^(?:ayuda|comandos)$/.test(t));
    }
    if (/^(?:status|estado|estado actual|board status|resumen)$/.test(t)) {
      const state = get();
      const boardId = state.activeBoard;
      const agents = Object.values(state.agents).filter((agent) => (agent.board_id ?? "main") === boardId);
      const count = (status: LiveAgent["status"]) => agents.filter((agent) => agent.status === status).length;
      const working = count("working");
      const waiting = count("waiting");
      const blocked = count("blocked");
      const paused = count("paused");
      const done = count("done");
      const idle = count("idle");
      const exited = count("exited");
      const failed = Object.values(state.edges).filter((edge) => edge.state === "failed" && (state.agents[edge.from]?.board_id ?? "main") === boardId).length;
      const returned = Object.values(state.edges).filter((edge) => edge.state === "returned" && !Object.hasOwn(state.dismissedReturns, edge.id) && (state.agents[edge.from]?.board_id ?? "main") === boardId).length;
      const workspaceCount = Object.values(state.workspaces).filter((workspace) => (workspace.board_id ?? "main") === boardId).length;
      const boardName = state.boards[boardId] ?? boardId;
      const daemon = state.connected ? "online" : "offline";
      if (/^(?:estado|estado actual|resumen)$/.test(t)) {
        return `${boardName} · daemon ${state.connected ? "conectado" : "desconectado"} · ${agents.length} agentes: ${working} trabajando, ${waiting} esperando, ${blocked} bloqueados, ${paused} pausados, ${done} terminados, ${idle} inactivos, ${exited} cerrados · ${failed} delegaciones fallidas · ${returned} resultados devueltos · ${workspaceCount} espacios de trabajo`;
      }
      return `${boardName} · daemon ${daemon} · ${agents.length} agents: ${working} working, ${waiting} waiting, ${blocked} blocked, ${paused} paused, ${done} done, ${idle} idle, ${exited} exited · ${failed} failed delegations · ${returned} returned results · ${workspaceCount} workspace${workspaceCount === 1 ? "" : "s"}`;
    }
    const normalizedT = t.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (/^(?:new task|nueva tarea|crear(?: una)? tarea)$/.test(normalizedT)) {
      get().setSpawnOpen(true);
      return /^(?:nueva tarea|crear(?: una)? tarea)$/.test(normalizedT)
        ? "Selector de agentes abierto en el Orchestrator."
        : "opening the agent spawner";
    }
    const spanishPanelCommand = /^(?:abrir|mostrar)\s+/.test(normalizedT);
    const pm = normalizedT.match(/^(?:open |show |abrir |mostrar )?(.+)$/);
    if (pm && Object.hasOwn(DEX_PANEL_ALIASES, pm[1])) {
      get().openPanelNode(DEX_PANEL_ALIASES[pm[1]]);
      const label = pm[1] === "boveda" ? "bóveda" : pm[1];
      return spanishPanelCommand ? `Abriendo ${label}.` : `opened ${pm[1]}`;
    }
    return unrecognizedDexCommand(t, get().boards);
  },

  threadLog: [],
  navRequest: null,
  ghCounts: {},
  requestNav: (key) => set((s) => ({ navRequest: { key, n: (s.navRequest?.n ?? 0) + 1 } })),
  edgeDetail: null,
  setEdgeDetail: (id) => set({ edgeDetail: id }),
  dismissDelegationFailure: (requestId) => set((state) => {
    if (!(requestId in state.delegationFailures)) return {};
    const delegationFailures = { ...state.delegationFailures };
    delete delegationFailures[requestId];
    return { delegationFailures };
  }),
  panelSummaries: localStorage.getItem("cv-panel-summaries") !== "false",
  togglePanelSummaries: () => {
    const panelSummaries = !get().panelSummaries;
    localStorage.setItem("cv-panel-summaries", String(panelSummaries));
    set({ panelSummaries });
    get().notify(get().panelSummaries ? "card summaries on" : "card summaries off");
  },
  snapAlign: localStorage.getItem("cv-snap-align") === "true",
  toggleSnapAlign: () => {
    const snapAlign = !get().snapAlign;
    localStorage.setItem("cv-snap-align", String(snapAlign));
    set({ snapAlign });
    get().notify(snapAlign ? "alignment snap on — cards magnetically align when dropped close" : "alignment snap off — free drag");
  },
  spawnOpen: false,
  setSpawnOpen: (v) => set(v ? { spawnOpen: v } : { spawnOpen: v, pendingSpawnPos: null }),
  focusSpawn: () => set({ spawnOpen: true }),
  gatherLoose: () => {
    const {
      agents,
      edges,
      positions,
      agentSizes,
      activeBoard,
      shapes,
      panelNodes,
      termNodes,
      mdNodes,
      webNodes,
      viewportRect,
      connected,
      workspaces,
      workspaceSizes,
      orchestrators,
      orchSizes,
    } = get();
    const wired = new Set(Object.values(edges).flatMap((e) => [e.from, e.to]));
    // A card is "loose" when its center isn't already inside a group frame.
    const rects = Object.values(shapes[activeBoard] ?? {}).filter(
      (s) => s.kind === "rect" && s.w != null && s.h != null,
    );
    const inside = (x: number, y: number) =>
      rects.some((r) => x >= r.x && x <= r.x + r.w! && y >= r.y && y <= r.y + r.h!);
    const loose: Array<{ id: string; x: number; y: number; w: number; h: number; move: (id: string, x: number, y: number) => void }> = [];

    // React Flow scales the viewport with a CSS transform, so offsetWidth/
    // offsetHeight remain untransformed flow units. Measuring the live node
    // is the difference between a tight terminal grid and huge phantom gaps
    // (agent cards are auto-height; 240px was only a rough guess).
    const measureNode = (id: string, fallbackW: number, fallbackH: number) => {
      if (typeof document === "undefined") return { w: fallbackW, h: fallbackH };
      const el = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
      const xy = el?.style.transform.match(/translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/);
      return {
        x: xy ? Number(xy[1]) : undefined,
        y: xy ? Number(xy[2]) : undefined,
        w: el?.offsetWidth && el.offsetWidth > 40 ? el.offsetWidth : fallbackW,
        h: el?.offsetHeight && el.offsetHeight > 24 ? el.offsetHeight : fallbackH,
      };
    };

    // Agents never dragged have no positions entry — snapshot the same
    // visible fallback layout used by the canvas instead of an offscreen grid.
    const boardAgents = Object.values(agents).filter((a) => (a.board_id ?? "main") === activeBoard);
    const fallbackPos = new Map<string, { x: number; y: number }>();
    const looseAgents = boardAgents.filter((a) => !a.workspace_id);
    const explicitLoose = looseAgents.filter((a) => positions[a.id]);
    const missingLoose = looseAgents.filter((a) => !positions[a.id]);
    const fallbackLoose = getAgentSpawnPositions(
      missingLoose.length,
      viewportRect,
      explicitLoose.map((a) => ({ ...positions[a.id], w: agentSizes[a.id]?.w ?? DEFAULT_AGENT_CARD_SIZE.w, h: agentSizes[a.id]?.h ?? DEFAULT_AGENT_CARD_SIZE.h })),
    );
    const fallbackById = new Map(missingLoose.map((a, index) => [a.id, fallbackLoose[index]]));
    // Workspace children use positions RELATIVE to their parent. Replicate
    // the canvas's per-workspace fallback stack; absolute conversion happens
    // below when those stationary cards become obstacles.
    const workspaceOffsets = new Map<string, number>();
    for (const a of boardAgents) {
      if (positions[a.id]) {
        fallbackPos.set(a.id, positions[a.id]);
      } else if (a.workspace_id) {
        const offset = workspaceOffsets.get(a.workspace_id) ?? 0;
        workspaceOffsets.set(a.workspace_id, offset + 1);
        fallbackPos.set(a.id, { x: 24, y: 64 + offset * (DEFAULT_AGENT_CARD_SIZE.h + AGENT_CARD_GAP) });
      } else {
        fallbackPos.set(a.id, fallbackById.get(a.id) ?? { x: 24, y: 64 });
      }
    }

    for (const a of boardAgents) {
      const p = positions[a.id] ?? fallbackPos.get(a.id);
      if (!p || a.status === "exited" || a.workspace_id || wired.has(a.id)) continue;
      const size = agentSizes[a.id];
      const measured = measureNode(a.id, size?.w ?? 460, size?.h ?? 220);
      const cx = p.x + measured.w / 2;
      const cy = p.y + measured.h / 2;
      if (!inside(cx, cy)) {
        loose.push({ id: a.id, x: p.x, y: p.y, w: measured.w, h: measured.h, move: (id, x, y) => get().moveNode(id, x, y, false) });
      }
    }
    for (const [id, n] of Object.entries(panelNodes[activeBoard] ?? {})) {
      // Position lock and maximize are explicit user states. Gather respects
      // them; the card remains in place and becomes an obstacle for the layout.
      if (!n.locked && !n.maximized && !inside(n.x + (n.w ?? 320) / 2, n.y + (n.h ?? 420) / 2))
        loose.push({ id, x: n.x, y: n.y, w: n.w ?? 320, h: n.h ?? 420, move: (i, x, y) => get().movePanelNode(i, x, y) });
    }
    for (const [id, n] of Object.entries(termNodes[activeBoard] ?? {})) {
      if (!n.locked && !n.maximized && !inside(n.x + (n.w ?? 560) / 2, n.y + (n.h ?? 320) / 2))
        loose.push({ id, x: n.x, y: n.y, w: n.w ?? 560, h: n.h ?? 320, move: (i, x, y) => get().moveTermNode(i, x, y) });
    }
    for (const [id] of Object.entries(mdNodes[activeBoard] ?? {})) {
      const p = positions[id] ?? { x: 640, y: 160 };
      const measured = measureNode(id, 340, 260);
      if (!inside(p.x + measured.w / 2, p.y + measured.h / 2))
        loose.push({ id, ...p, w: measured.w, h: measured.h, move: (i, x, y) => get().moveNode(i, x, y, false) });
    }
    for (const [id] of Object.entries(webNodes[activeBoard] ?? {})) {
      const p = positions[id] ?? { x: 600, y: 120 };
      const measured = measureNode(id, 520, 360);
      if (!inside(p.x + measured.w / 2, p.y + measured.h / 2))
        loose.push({ id, ...p, w: measured.w, h: measured.h, move: (i, x, y) => get().moveNode(i, x, y, false) });
    }
    if (!loose.length) {
      get().notify("gather — no loose windows");
      return 0;
    }

    // Snapshot every loose position before moving a single card — undo
    // grouping puts them all back (Deska "put windows back").
    const snapshotItems = loose.map((l) => ({
      id: l.id,
      kind: (l.id.startsWith("panel-") ? "panel" : l.id.startsWith("term-") ? "term" : l.id.startsWith("md-") ? "md" : l.id.startsWith("web-") ? "web" : "agent") as "agent" | "panel" | "term" | "md" | "web",
      x: l.x,
      y: l.y,
    }));

    // Stationary content is sacred: group frames, workspaces, wired/parented
    // agents, orchestrators, locked cards and already-grouped cards all shape
    // the placement search. The old gather only avoided other shape rects,
    // so a fresh frame could swallow an entire workspace visually.
    const looseIds = new Set(loose.map((l) => l.id));
    const obstacles: GatherRect[] = [];
    const addObstacle = (x: number, y: number, w: number, h: number) => {
      if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) obstacles.push({ x, y, w, h });
    };
    for (const s of Object.values(shapes[activeBoard] ?? {})) addObstacle(s.x, s.y, s.w, s.h);
    for (const w of Object.values(workspaces)) {
      if ((w.board_id ?? "main") !== activeBoard) continue;
      const p = positions[w.id] ?? { x: 60, y: 60 };
      const sz = workspaceSizes[w.id] ?? { w: 900, h: 540 };
      addObstacle(p.x, p.y, sz.w, sz.h);
    }
    // Demo mode renders fixture workspaces outside the store. Treat those
    // visible fixtures as obstacles too; otherwise gather passes its offline
    // visual smoke test geometrically while visibly swallowing the mock board.
    if (!connected && Object.keys(agents).length === 0) {
      for (const n of initialNodes) {
        if (n.parentId) continue; // parent fixtures already cover their children
        const fallbackW = n.type === "workspace" ? 900 : n.type === "orchestrator" ? 292 : 460;
        const fallbackH = n.type === "workspace" ? 540 : n.type === "orchestrator" ? 190 : 220;
        const styleW = typeof n.style?.width === "number" ? n.style.width : undefined;
        const styleH = typeof n.style?.height === "number" ? n.style.height : undefined;
        const measured = measureNode(n.id, styleW ?? fallbackW, styleH ?? fallbackH);
        addObstacle(measured.x ?? n.position.x, measured.y ?? n.position.y, measured.w, measured.h);
      }
    }
    for (const a of boardAgents) {
      if (looseIds.has(a.id)) continue;
      const rel = positions[a.id] ?? fallbackPos.get(a.id) ?? { x: 24, y: 64 };
      const ws = a.workspace_id ? workspaces[a.workspace_id] : undefined;
      const base = ws ? (positions[ws.id] ?? { x: 60, y: 60 }) : { x: 0, y: 0 };
      const size = agentSizes[a.id];
      const measured = measureNode(a.id, size?.w ?? 460, size?.h ?? 220);
      addObstacle(base.x + rel.x, base.y + rel.y, measured.w, measured.h);
    }
    for (const [id, o] of Object.entries(orchestrators)) {
      if (o.board !== activeBoard) continue;
      const p = positions[id] ?? { x: 420, y: 80 };
      const size = orchSizes[`${activeBoard}:${id}`];
      const measured = measureNode(id, size?.w ?? 292, size?.h ?? 190);
      addObstacle(p.x, p.y, measured.w, measured.h);
    }
    for (const [id, n] of Object.entries(panelNodes[activeBoard] ?? {})) {
      if (!looseIds.has(id)) addObstacle(n.x, n.y, n.w ?? 320, n.h ?? 420);
    }
    for (const [id, n] of Object.entries(termNodes[activeBoard] ?? {})) {
      if (!looseIds.has(id)) addObstacle(n.x, n.y, n.w ?? 560, n.h ?? 320);
    }
    for (const [id] of Object.entries(mdNodes[activeBoard] ?? {})) {
      if (looseIds.has(id)) continue;
      const p = positions[id] ?? { x: 640, y: 160 };
      const measured = measureNode(id, 340, 260);
      addObstacle(p.x, p.y, measured.w, measured.h);
    }
    for (const [id] of Object.entries(webNodes[activeBoard] ?? {})) {
      if (looseIds.has(id)) continue;
      const p = positions[id] ?? { x: 600, y: 120 };
      const measured = measureNode(id, 520, 360);
      addObstacle(p.x, p.y, measured.w, measured.h);
    }

    // viewportRect is in flow units, but rails/topbar/dock occupy SCREEN px.
    // Recover the zoom from the viewport width and convert those margins so
    // the group never slides underneath floating chrome at low zoom (or wastes
    // excessive space at high zoom).
    const zoomGuess = viewportRect && typeof window !== "undefined"
      ? Math.min(2, Math.max(0.2, window.innerWidth / Math.max(1, viewportRect.right - viewportRect.left)))
      : 1;
    const px = (screenPx: number) => screenPx / zoomGuess;
    const plan = planGatherLayout(loose, viewportRect, obstacles, {
      left: px(64),
      top: px(84),
      right: px(56),
      bottom: px(76),
    });
    if (!plan) {
      get().notify("gather — couldn't find room for the loose windows");
      return null;
    }

    const token = Date.now() + Math.random();
    set({ gatherMotion: { ids: loose.map((l) => l.id), token } });
    const movers = new Map(loose.map((l) => [l.id, l.move]));
    for (const p of plan.placements) movers.get(p.id)?.(p.id, p.x, p.y);

    // The frame needs its id for undo — frameNodes returns the label, so
    // capture the newest frame id from the shapes map right after.
    const beforeIds = new Set(Object.keys(get().shapes[activeBoard] ?? {}));
    const n = get().frameNodes(plan.frame.x, plan.frame.y, plan.frame.w, plan.frame.h);
    const frameId = Object.keys(get().shapes[activeBoard] ?? {}).find((k) => !beforeIds.has(k)) ?? "";
    set({ lastGather: { board: activeBoard, items: snapshotItems, frameId } });
    get().notify(`gathered ${loose.length} window${loose.length === 1 ? "" : "s"} into ${n}`);

    // Choreography: windows and camera travel together. The focus effect's
    // first retry naturally starts a frame after the node mount, so the region
    // materializes for one beat before the camera settles on it.
    if (frameId) get().requestFocus(frameId);
    setTimeout(() => {
      if (get().gatherMotion?.token === token) set({ gatherMotion: null });
    }, 330);
    return loose.length;
  },
  undoGather: () => {
    const g = get().lastGather;
    if (!g) {
      get().notify("nothing to undo — no recent gather");
      return;
    }
    // The movers write to the ACTIVE board — jump back to the board the
    // gather happened on so positions land where the cards actually are.
    // If that board was deleted there is nothing to restore into: drop
    // the snapshot instead of resurrecting a board the user closed.
    if (!get().boards[g.board]) {
      set({ lastGather: null });
      get().notify("gather undo expired — that board is gone");
      return;
    }
    if (get().activeBoard !== g.board) {
      const switched = get().setActiveBoard(g.board);
      if (typeof switched !== "boolean") {
        void switched.then((ok) => {
          if (ok && get().activeBoard === g.board && get().lastGather === g) get().undoGather();
        });
        return;
      }
      if (!switched) return;
    }
    const token = Date.now() + Math.random();
    set({ gatherMotion: { ids: g.items.map((item) => item.id), token } });
    for (const item of g.items) {
      if (item.kind === "panel") get().movePanelNode(item.id, item.x, item.y);
      else if (item.kind === "term") get().moveTermNode(item.id, item.x, item.y);
      else get().moveNode(item.id, item.x, item.y, false);
    }
    // Let the outgoing region dissolve while the windows fly back; deleting
    // it in the same frame made undo feel like a hard cut.
    if (g.frameId) {
      set((s) => ({ leavingShapes: { ...s.leavingShapes, [g.frameId]: true } }));
      setTimeout(() => {
        const boardShapes = { ...(get().shapes[g.board] ?? {}) };
        delete boardShapes[g.frameId];
        const next = { ...get().shapes, [g.board]: boardShapes };
        persistCanvasValue("cv-shapes", get().canvasId, next);
        set((s) => {
          const leavingShapes = { ...s.leavingShapes };
          delete leavingShapes[g.frameId];
          return { shapes: next, leavingShapes };
        });
      }, 180);
    }
    set({ lastGather: null });
    get().notify("gather undone — windows back where they were");
    // Join the reverse flight immediately. App-level fitView ignores the
    // dissolving frame, so the camera can follow the windows home instead of
    // waiting for the region to vanish and missing half the motion.
    setTimeout(() => get().requestView(), 20);
    setTimeout(() => {
      if (get().gatherMotion?.token === token) set({ gatherMotion: null });
    }, 330);
  },
  /** Drop a translucent "Group N" rect behind a region of the board —
   * shared by gatherLoose and the selection pill. Returns the label. */
  frameNodes: (x, y, w, h) => {
    const { activeBoard, shapes } = get();
    const n = Object.keys(shapes[activeBoard] ?? {}).filter(
      (k) => shapes[activeBoard][k].text?.startsWith("Group")).length + 1;
    const id = `shape-${Math.random().toString(36).slice(2, 10)}`;
    const def = { id, kind: "rect" as const, x, y, w, h, color: "#e8b25a", text: `Group ${n}`, group: true };
    const next = { ...shapes, [activeBoard]: { ...(shapes[activeBoard] ?? {}), [id]: def } };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
    return `Group ${n}`;
  },
  chromeHidden: false,
  toggleChrome: () => set((s) => ({ chromeHidden: !s.chromeHidden })),
  zoomN: { dir: 0, n: 0 },
  zoomPct: 100,
  requestZoom: (dir) => set((s) => ({ zoomN: { dir, n: s.zoomN.n + 1 } })),
  termRequest: null,
  requestTerm: (id, name) =>
    set((s) => ({ termRequest: { id, name, n: (s.termRequest?.n ?? 0) + 1 } })),
  focusNode: null,
  requestFocus: (id) =>
    set((s) => ({ focusNode: { id, n: (s.focusNode?.n ?? 0) + 1 } })),

  /** Symvibe's THREAD — the built-in board commander. Deterministic
   * intent parsing; falls back to quickRequest for local commands. */
  threadSend: (text) => {
    const t = text.trim();
    if (!t) return;
    const threadKey = threadKeyForCanvas(get().canvasId);
    set((s) => ({ threadLog: logLine(s.threadLog, "you", text, undefined, threadKey) }));
    const reply = (r: string, aid?: string, receiptId?: string) =>
      set((s) => dexReplyPatch(s, threadKey, r, aid, receiptId));
    const replyQuick = (input: string) => {
      const post = (message: string) => reply(message.startsWith("try:") ? `can't parse that — ${message}` : message);
      const fail = (error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        post(`command failed: ${detail || "unexpected error"}`);
      };
      try {
        const result = get().quickRequest(input);
        if (typeof result === "string") post(result);
        else void Promise.resolve(result).then(post, fail);
      } catch (error) {
        fail(error);
      }
    };
    const low = t.toLowerCase();
    // These commands enqueue daemon work; their completion arrives later.
    const daemonOnline = () => {
      if (waitingForCanvasIdentity) {
        reply("Canvas is loading the current board; request not sent. Try again when the board is ready.");
        return false;
      }
      if (get().connected) return true;
      reply("daemon is offline — request not sent; reconnect and try again");
      return false;
    };
    // "@<agent name> <message>" — type the message straight into that
    // agent's PTY (command the board without touching terminals). Names
    // have spaces ("Terminal 1"), so match the longest name prefix.
    if (t.startsWith("@")) {
      if (!daemonOnline()) return;
      const rest = t.slice(1);
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      ).sort((a, b) => (a.seenAt ?? 0) - (b.seenAt ?? 0));
      // Cards display "Terminal N" — N is the index in this same ordering —
      // so "@Terminal 4 …" addresses the 4th agent, not a name match.
      // "@all / @everyone / @* <msg>" — broadcast to every live agent and
      // collect each reply into the thread.
      const all = rest.match(/^(?:all|everyone|\*)\s+(.*)$/is);
      if (all) {
        const msg = all[1].trim();
        const live = boardAgents.filter((a) => a.status !== "exited");
        const skippedByReason = new Map<string, string[]>();
        const ready = live.filter((a) => {
          const reason = coordinatorInputBlock(get, a) ??
            (["working", "done", "waiting"].includes(a.status) ? null : a.status);
          if (!reason) return true;
          const terminals = skippedByReason.get(reason) ?? [];
          terminals.push(`Terminal ${boardAgents.indexOf(a) + 1}`);
          skippedByReason.set(reason, terminals);
          return false;
        });
        const skipped = [...skippedByReason].map(([reason, terminals]) => `${reason}: ${terminals.join(", ")}`);
        if (!msg) reply(`@all needs a message`);
        else if (!ready.length) reply(`no ready agents on this board${skipped.length ? `; skipped ${skipped.join("; ")}` : ""}`);
        else {
          // Interactive PTYs submit with CR. LF is Ctrl+J in raw mode and
          // can insert a newline without executing the requested message.
          const payload = new TextEncoder().encode(msg + "\r");
          const failedTargets: string[] = [];
          const sent = ready.filter((a) => {
            const name = `Terminal ${boardAgents.indexOf(a) + 1}`;
            if (submitCoordinatorInput(get, reply, a, name, msg, payload)) return true;
            failedTargets.push(`${name} (${a.name})`);
            return false;
          });
          if (!sent.length) {
            reply(`message was not enqueued for any ready agent; couldn't reach: ${failedTargets.join(", ") || "terminal connection"}`);
            return;
          }
          const queued = sent.length === ready.length
            ? `${sent.length} ready agent${sent.length === 1 ? "" : "s"}`
            : `${sent.length}/${ready.length} ready agents`;
          const failures = failedTargets.length ? [`couldn't reach: ${failedTargets.join(", ")}`] : [];
          const targets = `${queued}${skipped.length ? `; skipped ${skipped.join("; ")}` : ""}${failures.length ? `; ${failures.join("; ")}` : ""}`;
          if (coordinatorInputAcknowledged(get())) reply(`message submitted to ${targets}; waiting for Canvas to confirm delivery`);
          else reply(`input enqueued for ${targets}; collecting replies: ${msg.slice(0, 60)}`);
        }
        return;
      }
      const terminalMention = (a: LiveAgent) => `@Terminal ${boardAgents.indexOf(a) + 1} <message>`;
      const tm = rest.match(/^terminal\s+(\d+)\s+(.*)$/is);
      let target: (typeof boardAgents)[number] | undefined;
      let label = "";
      let labelLen = 0;
      if (tm) {
        target = boardAgents[parseInt(tm[1], 10) - 1];
        label = `Terminal ${tm[1]}`;
        labelLen = tm[0].length - tm[2].length;
      } else {
        const matches = boardAgents
          .filter((a) => rest.toLowerCase().startsWith(a.name.toLowerCase() + " "))
          .sort((a, b) => b.name.length - a.name.length);
        const hit = matches[0];
        if (hit && matches[1]?.name.length === hit.name.length) {
          const choices = matches
            .filter((a) => a.name.length === hit.name.length && a.status !== "exited")
            .slice(0, 3)
            .map(terminalMention);
          reply(dexRecovery("That name matches multiple agents.", choices.length ? choices : ["status"], true));
          return;
        }
        if (hit) {
          target = hit;
          label = hit.name;
          labelLen = hit.name.length;
        }
      }
      if (!target) {
        const active = boardAgents.filter((a) => a.status !== "exited");
        const examples = active.flatMap((a) => {
          const label = `Terminal ${boardAgents.indexOf(a) + 1}`;
          const names = boardAgents.filter((other) => other.name.toLowerCase() === a.name.toLowerCase()).length === 1
            ? [a.name, label] : [label];
          return names.map((name) => ({ text: `@${name} <message>`, match: name }));
        });
        const suggestions = dexSuggestions(rest, examples, true);
        const fallback = active.length === 1 ? terminalMention(active[0])
          : active.length ? "@Terminal <number> <message>" : "status";
        reply(dexRecovery("No agent matches that mention on this board.", suggestions.length ? suggestions : [fallback]));
      } else {
        const name = label || target.name;
        const reason = coordinatorInputBlock(get, target);
        if (reason) {
          const detail = reason === "exited" ? "already exited"
            : reason === "paused" ? "is paused; resume it before sending a message"
              : reason === "awaiting approval" ? "has an approval pending; approve or deny it before sending a message"
                : reason === "terminal connection unavailable" ? "has no terminal connection in this window; reopen Canvas to retry" : "is still awaiting a delivery receipt for the previous message";
          reply(`${name} ${detail}`);
          return;
        }
        const msg = rest.slice(labelLen).trim();
        if (!msg) reply(`@${name} needs a message`);
        else {
          if (!submitCoordinatorInput(get, reply, target, name, msg, new TextEncoder().encode(msg + "\r"))) {
            reply("terminal connection is offline; message not sent");
            return;
          }
          if (coordinatorInputAcknowledged(get())) reply(`message submitted to ${name}; waiting for Canvas to confirm delivery`);
          else reply(`input enqueued for ${name}; collecting reply: ${msg.slice(0, 60)}`);
        }
      }
      return;
    }
    const WORDN: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
    const sm = low.match(/^(?:spawn|deploy)\s+(?:(?:(\d+)|(one|two|three|four|five|six))\s+)?([\w-]+?)(?:\s+(?:agents?|consoles?|terminals?))?$/);
    if (sm) {
      const rawCommand = sm[3];
      const cli = resolveAgentCommand(rawCommand);
      if (!cli) {
        reply(`unsupported CLI \"${rawCommand}\" — supported: ${describeAgentCommands()}`);
        return;
      }
      if (!daemonOnline()) return;
      const n = sm[1] ? parseInt(sm[1], 10) : sm[2] ? WORDN[sm[2]] : 1;
      if (sm[1] && n < 1) {
        reply("spawn count must be at least 1");
        return;
      }
      const count = Math.min(n, 8);
      let sent = 0;
      const existingNames = new Set(
        Object.values(get().agents)
          .filter((agent) => (agent.board_id ?? "main") === get().activeBoard)
          .map((agent) => agent.name.toLowerCase()),
      );
      for (let i = 0; i < count; i++) {
        const baseName = n > 1 ? `${cli}-${i + 1}` : cli;
        const name = reserveAgentName(baseName, existingNames);
        existingNames.add(name.toLowerCase());
        if (get().spawn(name, cli)) sent++;
        else clearPendingAgentName(name);
      }
      if (!sent) reply("daemon connection is offline — no agents spawned; reconnect and try again");
      else reply(`spawn requests sent for ${sent === count ? count : `${sent}/${count}`} × ${cli}; waiting for daemon confirmation`);
      return;
    }
    if (/^close (?:all )?(?:panels|cards|tools)$/.test(low)) {
      void get().closeAllCards().then((closed) => {
        reply(closed ? "closed all cards" : "close canceled; cards were left open");
      });
      return;
    }
    const km = low.match(/^(?:kill|stop|close)\s+(.+)$/);
    if (km && !/^all\b/.test(km[1])) {
      const q = km[1].trim();
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      ).sort((a, b) => (a.seenAt ?? 0) - (b.seenAt ?? 0));
      const hit = resolveAgent(boardAgents, q);
      if (!hit) {
        const detail = describeAgentMatch(boardAgents, q);
        reply(low.startsWith("close ") && detail.startsWith("no agent matches ")
          ? unrecognizedDexCommand(low, get().boards)
          : detail);
      }
      else {
        if (!daemonOnline()) return;
        if (!get().kill(hit.agent.id)) {
          reply("daemon connection is offline — kill request not sent; reconnect and try again");
          return;
        }
        reply(`kill requested for ${hit.label}; confirm it in the board if prompted`);
      }
      return;
    }
    const am = low.match(/^(approve|allow|deny|reject)(?:\s+(.*))?$/);
    if (am) {
      const deny = am[1] === "deny" || am[1] === "reject";
      const q = am[2]?.trim() ?? "";
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      );
      const liveAgents = orderedAgents(boardAgents.filter((a) => a.status !== "exited"));
      const boardAgentIds = new Set(liveAgents.map((a) => a.id));
      const pending = Object.keys(get().approvals).filter((id) => boardAgentIds.has(id));
      if (!pending.length) {
        reply("nothing waiting for approval on this board");
        return;
      }
      // No arg → the single pending approval (error if ambiguous).
      const hit = q
        ? resolveAgent(/^terminal\s+\d+$/.test(q) ? boardAgents : liveAgents, q)
        : pending.length === 1
          ? { agent: get().agents[pending[0]], label: get().agents[pending[0]]?.name ?? "?" }
          : undefined;
      if (!hit?.agent) {
        reply(q ? describeAgentMatch(liveAgents, q) : `${pending.length} approvals pending — name one`);
        return;
      }
      if (hit.agent.status === "exited") {
        reply(`${hit.label} already exited`);
        return;
      }
      if (!get().approvals[hit.agent.id]) {
        reply(`${hit.label} has nothing pending`);
        return;
      }
      if (get().approvalRequests[hit.agent.id]) {
        reply(`an approval decision is already awaiting daemon confirmation for ${hit.label}`);
        return;
      }
      const line = get().approvals[hit.agent.id];
      if (!daemonOnline()) return;
      void (deny ? get().denyInput(hit.agent.id) : get().approveInput(hit.agent.id)).then((sent) => {
        if (!sent) {
          reply(`daemon connection is offline — ${deny ? "denial" : "approval"} request not sent; try again`);
          return;
        }
        reply(`${deny ? "denial" : "approval"} request sent for ${hit.label}: ${line}`);
      });
      return;
    }
    if (/^kill all$/.test(low)) {
      if (!daemonOnline()) return;
      const board = get().activeBoard;
      const ids = Object.values(get().agents)
        .filter((a) => (a.board_id ?? "main") === board && a.status !== "exited")
        .map((a) => a.id);
      if (!ids.length) {
        reply("no live agents on this board to kill");
        return;
      }
      let sent = 0;
      for (const id of ids) if (get().kill(id)) sent++;
      if (!sent) reply("kill requests were not sent — reconnect and try again");
      else reply(`kill requests sent for ${sent === ids.length ? sent : `${sent}/${ids.length}`} agent${sent === 1 ? "" : "s"}; confirm each in the board if prompted`);
      return;
    }
    const individualPauseResume = low.match(/^(pause|resume)\s+(?!all$)(.+)$/);
    if (individualPauseResume) {
      const action = individualPauseResume[1];
      const rawQuery = individualPauseResume[2].trim();
      const resumeConversation = action === "resume" && /^session\s+/i.test(rawQuery);
      const q = resumeConversation
        ? rawQuery.replace(/^session\s+/i, "").trim()
        : rawQuery;
      if (!q) {
        reply("usage: resume session <agent>");
        return;
      }
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      );
      const hit = resolveAgent(boardAgents, q);
      if (!hit) {
        reply(describeAgentMatch(boardAgents, q));
      } else if (hit.agent.status === "exited" && resumeConversation) {
        if (!daemonOnline()) return;
        get().resumeAgent(hit.agent.id);
        reply(`conversation resume request sent for ${hit.label}; check daemon notifications for the result`);
      } else if (resumeConversation) {
        reply(`${hit.label} is still running; use resume ${hit.label} to continue a paused process`);
      } else if (hit.agent.status === "exited") {
        reply(`${hit.label} already exited`);
      } else {
        if (!daemonOnline()) return;
        const request = action === "pause"
          ? get().pauseAgent(hit.agent.id)
          : get().continueAgent(hit.agent.id);
        void Promise.resolve(request).then((sent) => {
          if (!sent) {
            reply(`${action} request failed for ${hit.label}; check the daemon notification for the reason`);
            return;
          }
          reply(`${action} request sent to ${hit.label}; watch daemon notifications for the result`);
        });
      }
      return;
    }
    if (/^pause(?:\s+all)?$/.test(low)) {
      if (!daemonOnline()) return;
      void Promise.resolve(get().pauseAll(get().activeBoard)).then((sent) => {
        reply(sent
          ? "pause request sent to live agents on this board; watch daemon notifications for the result"
          : "pause request failed; check the daemon notification for the reason");
      });
      return;
    }
    if (/^resume(?:\s+all)?$/.test(low)) {
      if (!daemonOnline()) return;
      const boardId = get().activeBoard;
      const live = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === boardId && a.status !== "exited",
      );
      const exited = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === boardId && a.status === "exited",
      );
      if (!live.length) {
        reply(exited.length
          ? `no live agents to resume; ${exited.length} exited conversation${exited.length === 1 ? "" : "s"} available — use resume session <agent>`
          : "no agents on this board to resume");
        return;
      }
      void Promise.resolve(get().resumeAll(get().activeBoard)).then((sent) => {
        reply(sent
          ? `resume request sent to live agents on this board${exited.length ? `; ${exited.length} exited conversation${exited.length === 1 ? "" : "s"} not included — use resume session <agent>` : ""}; watch daemon notifications for the result`
          : "resume request failed; check the daemon notification for the reason");
      });
      return;
    }
    const pm = low.match(/^(?:apply|use|load) preset\s+(.+)$/);
    if (pm) {
      const presets = get().presets[get().activeBoard] ?? {};
      const hit = Object.keys(presets).find((k) => k.toLowerCase() === pm[1].trim());
      if (hit) {
        const result = get().applyPreset(hit);
        if (result.requested && result.sent < result.requested) {
          reply(result.sent
            ? `preset "${hit}" applied to existing agents; ${result.sent}/${result.requested} missing-agent spawn requests sent`
            : `preset "${hit}" applied to existing agents, but no missing-agent spawn requests were sent — reconnect and try again`);
        } else {
          reply(`applied preset "${hit}"${result.requested ? `; ${result.sent} spawn requests sent, waiting for daemon confirmation` : ""}`);
        }
      } else {
        reply(`no preset "${pm[1].trim()}" on this board`);
      }
      return;
    }
    const sp = t.match(/^save preset\s+(.+)$/i);
    if (sp) {
      get().savePreset(sp[1].trim());
      reply(`saved preset "${sp[1].trim()}"`);
      return;
    }
    if (/^show (?:chrome|panels|menus|ui)$/.test(low)) {
      replyQuick(low);
      return;
    }
    const PANELS = ["inbox", "automations", "loops", "presets", "history", "accounts", "memory", "notes", "artifacts", "vault", "skills", "settings", "canvas", "usage"];
    const normalizedLow = low.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const spanishPanelCommand = /^(?:abrir|mostrar)\s+([\w\s]+?)$/.test(normalizedLow);
    const om = low.match(/^(?:open|show|go to)\s+([\w\s]+?)$/) ??
      normalizedLow.match(/^(?:abrir|mostrar)\s+([\w\s]+?)$/);
    if (om) {
      const panelName = om[1].trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      const hit = PANELS.find((p) => panelName === p) ??
        (panelName === "juice" ? "usage" : undefined) ??
        (Object.hasOwn(DEX_PANEL_ALIASES, panelName) ? DEX_PANEL_ALIASES[panelName] : undefined);
      if (hit) {
        if (PANELS.includes(hit)) get().requestNav(hit);
        else get().openPanelNode(hit);
        const label = panelName === "boveda" ? "bóveda" : panelName;
        reply(spanishPanelCommand ? `Abrí ${label}.` : `opened ${hit}`);
        return;
      }
      // `go to <agent>` is also a natural focus command. Resolve it before
      // returning the panel router's unknown-command reply so agents named
      // `Terminal N` work here. A registered panel alias keeps precedence.
      if (low.startsWith("go to ")) {
        if (Object.hasOwn(DEX_PANEL_ALIASES, panelName)) {
          const panelAlias = DEX_PANEL_ALIASES[panelName];
          get().openPanelNode(panelAlias);
          reply(`opened ${panelName}`);
          return;
        }
        const boardAgents = Object.values(get().agents).filter(
          (a) => (a.board_id ?? "main") === get().activeBoard,
        );
        const agent = resolveAgent(boardAgents, panelName);
        if (agent) {
          get().requestFocus(agent.agent.id);
          reply(`focusing ${agent.label}`);
          return;
        }
        const ambiguity = describeAgentMatch(boardAgents, panelName);
        if (!ambiguity.startsWith("no agent matches ")) {
          reply(ambiguity);
          return;
        }
        reply(unrecognizedDexCommand(`open ${panelName}`, get().boards));
        return;
      }
      replyQuick(`open ${panelName}`);
      return;
    }
    const pdfm = t.match(/^(?:pdf|export\s+pdf)\s+(.+)$/i);
    if (pdfm) {
      const q = pdfm[1].replace(/[?.\s]+$/, "").trim();
      void import("../lib/boardDocs").then(({ buildDoc, buildAskDoc }) =>
        import("../lib/pdf").then(({ downloadPdf }) => {
          const kinds = ["overview", "onboarding", "architecture"] as const;
          const k = kinds.find((x) => q.toLowerCase().includes(x));
          const { title, md } = k ? buildDoc(k) : buildAskDoc(q);
          downloadPdf(title, md);
          get().artifactCreate("pdf", `PDF — ${title}`, undefined, md);
          reply(`exported "PDF — ${title}" → Downloads + Artifacts`);
        }),
      );
      return;
    }
    // Parse from the original input so task/file case is preserved. Resolve
    // the CLI separately, case-insensitively, through resolveAgentCommand.
    const parm = t.match(/^parallel\s+(\d+)\s+([\w-]+)\s+(.+)$/i);
    if (parm) {
      const rawCommand = parm[2];
      const cmd = resolveAgentCommand(rawCommand);
      if (!cmd) {
        reply(`unsupported CLI \"${rawCommand}\" — supported: ${describeAgentCommands()}`);
        return;
      }
      const requested = parseInt(parm[1], 10);
      if (requested < 1) {
        reply("parallel worker count must be at least 1");
        return;
      }
      if (!daemonOnline()) return;
      const n = Math.min(requested, DEX_MAX_PARALLEL_AGENTS);
      const task = parm[3];
      const boardId = get().activeBoard;
      let orchestratorId = Object.entries(get().orchestrators)
        .find(([, orchestrator]) => orchestrator.board === boardId)?.[0];
      if (!orchestratorId) {
        orchestratorId = `orch-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
        const orchestrators = {
          ...get().orchestrators,
          [orchestratorId]: { name: "Dex", board: boardId, wired: [] as string[] },
        };
        persistOrchestrators(get().canvasId, orchestrators);
        set({ orchestrators });
        get().moveNode(orchestratorId, 420, 80);
      }
      let sent = 0;
      const existingNames = new Set(
        Object.values(get().agents)
          .filter((agent) => (agent.board_id ?? "main") === get().activeBoard)
          .map((agent) => agent.name.toLowerCase()),
      );
      for (let i = 0; i < n; i++) {
        const name = reserveAgentName(`${cmd}-p${i + 1}`, existingNames);
        existingNames.add(name.toLowerCase());
        const instruction = `You are worker ${i + 1} of ${n} on a parallel task — each worker has its own worktree, work independently. When finished, print exactly one final line in this format so the orchestrator can collect your result: CANVAS_RESULT: <concise findings or outcome>. Do not print that marker before the work is complete.\n\nTask:\n${task}`;
        const retryCommand = `parallel 1 ${cmd} ${task.replace(/\s+/g, " ").trim()}`;
        if (get().delegate(orchestratorId, name, cmd, task, undefined, undefined, boardId, undefined, instruction, "parallel", undefined, retryCommand)) sent++;
        else clearPendingAgentName(name);
      }
      if (!sent) reply("daemon connection is offline — no parallel workers spawned; reconnect and try again");
      else {
        const capped = requested > DEX_MAX_PARALLEL_AGENTS
          ? ` (requested ${requested}; limit ${DEX_MAX_PARALLEL_AGENTS})`
          : "";
        reply(`parallel delegation requests sent for ${sent === n ? n : `${sent}/${n}`} of ${requested} requested ${cmd} workers${capped} on "${task.slice(0, 60)}" — waiting for daemon confirmation`);
      }
      return;
    }
    const hoff = low.match(/^handoff\s+(.+?)(?:\s+to\s+(\w+))?\s*$/);
    if (hoff) {
      const q = hoff[1].replace(/[?.\s]+$/, "").trim();
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      ).sort((a, b) => (a.seenAt ?? 0) - (b.seenAt ?? 0));
      const hit = resolveAgent(boardAgents, q);
      if (!hit) {
        reply(describeAgentMatch(boardAgents, q));
      } else {
        if (!daemonOnline()) return;
        if (!get().handoff(hit.agent.id, hoff[2])) {
          reply("handoff request was not sent — daemon connection is unavailable; reconnect and try again");
          return;
        }
        reply(`handoff request sent for ${hit.label} (${hoff[2] ?? hit.agent.command ?? "same cli"}); waiting for daemon confirmation`);
      }
      return;
    }
    const pm2 = low.match(/^(?:permission|perm)\s+(.+?)\s+(supervised|auto[-_ ]?accept|auto|full)$/);
    if (pm2) {
      const q = pm2[1].replace(/[?.\s]+$/, "").trim();
      const lvl = pm2[2].replace(/[- ]/g, "_");
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      ).sort((a, b) => (a.seenAt ?? 0) - (b.seenAt ?? 0));
      const hit = resolveAgent(boardAgents, q);
      if (!hit) {
        reply(describeAgentMatch(boardAgents, q));
      } else {
        if (!daemonOnline()) return;
        void Promise.resolve(get().setPermission(hit.agent.id, lvl)).then((sent) => {
          if (!sent) {
            reply(`permission change was not sent to ${hit.label} — reconnect and try again`);
            return;
          }
          reply(`permission change requested for ${hit.label} → ${lvl}; waiting for daemon confirmation`);
        });
      }
      return;
    }
    const shm = low.match(/^(?:share|publish)\s+(.+)$/);
    if (shm) {
      const q = shm[1].replace(/[?.\s]+$/, "").trim();
      const candidates = Object.values(get().artifacts).filter(
        (a) => a.board_id === get().activeBoard && a.title.toLowerCase().includes(q),
      );
      const exact = candidates.filter((a) => a.title.toLowerCase() === q);
      const matches = exact.length ? exact : candidates;
      if (matches.length > 1) {
        reply(`"${q}" matches multiple artifacts on this board: ${matches.map((a) => a.title).join(", ")} — name one more specifically`);
        return;
      }
      const hit = matches[0];
      if (!hit?.text) {
        reply(`no artifact "${q}" with contents on this board`);
        return;
      }
      void import("../lib/share").then(async ({ shareArtifactPdf }) => {
        try {
          const url = await shareArtifactPdf(hit.title.replace(/^PDF — /, ""), hit.text ?? "");
          void navigator.clipboard.writeText(url).catch(() => {});
          reply(`published "${hit.title}" → ${url} (copied — live while the app runs)`);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          reply(detail.includes("share storage limit")
            ? "publish capacity reached (128 links / 64 MiB); restarting releases capacity but invalidates existing links"
            : `publish failed: ${detail}`);
        }
      });
      return;
    }
    const ob = low.match(/^obsidian\s+(.+)$/);
    if (ob) {
      const text = t.replace(/^obsidian\s+/i, "").trim();
      const dir = get().vaultDir;
      if (!dir) {
        reply("no vault connected — open Explorer/Obsidian and pick your vault dir first");
        return;
      }
      if (!daemonOnline()) return;
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
      if (/^(?:summary|recap|status|digest)$/.test(text.toLowerCase())) {
        const { activeBoard, agents: allAgents, boards, notes: allNotes } = get();
        const boardAgents = Object.values(allAgents).filter(
          (a) => (a.board_id ?? "main") === activeBoard,
        );
        const boardNotes = Object.values(allNotes ?? {}).filter(
          (n) => n.board_id === activeBoard,
        );
        const boardName = boards[activeBoard] ?? activeBoard;
        const lines = [
          `## ${stamp} — ${boardName} recap`,
          ...boardAgents.map((a) => {
            const status = a.statusSource === "heuristic"
              ? `${a.status} (inferred from terminal)`
              : a.statusSource === "stored"
                ? `${a.status} (restored; verify)`
                : a.status;
            return `- ${a.name} · ${a.command ?? "?"} · ${status}`;
          }),
          ...(boardNotes.length
            ? ["", "### open notes", ...boardNotes.map(
                (n) => `- [${n.col}] ${n.text}`,
              )]
            : []),
        ];
        if (!get().vaultAppend("canvas-dex.md", lines.join("\n"))) {
          reply("Obsidian recap was not sent — daemon connection is unavailable");
          return;
        }
        reply(
          `Obsidian recap write requested for ${boardName} in canvas-dex.md; waiting for daemon confirmation`,
        );
        return;
      }
      if (!get().vaultAppend("canvas-dex.md", `- ${stamp} — ${text}`)) {
        reply("Obsidian write was not sent — daemon connection is unavailable");
        return;
      }
      reply("Obsidian write requested for canvas-dex.md; waiting for daemon confirmation");
      return;
    }
    const nm = low.match(/^(?:note|todo|task)(?=\s|[:=-])\s*[:=-]?\s*(.*)$/);
    if (nm?.[1]) {
      const text = t.replace(/^(?:note|todo|task)\s*[:=-]?\s*/i, "").trim();
      if (!daemonOnline()) return;
      if (!get().noteUpsert(null, "todo", text)) {
        reply("note request was not sent — daemon connection is unavailable");
        return;
      }
      reply(`note request sent: ${text.slice(0, 80)}; waiting for daemon confirmation`);
      return;
    }
    const nb = t.match(/^new\s+(?:board|space)\s+(.+)$/i);
    if (nb) {
      const name = nb[1].replace(/[?.\s]+$/, "").trim();
      if (!daemonOnline()) return;
      if (!get().createBoard(name)) {
        reply("board creation was not sent — daemon connection is unavailable");
        return;
      }
      reply(`board creation requested for "${name}"; waiting for daemon confirmation`);
      return;
    }
    const rm = low.match(/^run\s+(?:automation\s+)?(.+)$/);
    if (rm) {
      const q = rm[1].replace(/[?.\s]+$/, "").trim();
      const candidates = Object.values(get().automations);
      const exact = candidates.filter((a) => a.name.toLowerCase() === q);
      const matches = exact.length ? exact : candidates.filter((a) => a.name.toLowerCase().includes(q));
      if (matches.length === 1) {
        if (!daemonOnline()) return;
        void Promise.resolve(get().runAutomation(matches[0].id)).then((sent) => {
          if (!sent) {
            reply(`automation run was not sent for "${matches[0].name}" — reconnect and try again`);
            return;
          }
          reply(`automation run requested for "${matches[0].name}"; waiting for daemon confirmation`);
        });
      } else if (matches.length > 1) {
        reply(`"${q}" matches multiple automations: ${matches.map((a) => a.name).join(", ")} — name one more specifically`);
      } else {
        reply(`no automation "${q}"`);
      }
      return;
    }
    if (/^(?:new task|nueva tarea|crear(?: una)? tarea)$/.test(normalizedLow)) {
      get().focusSpawn();
      reply(/^(?:nueva tarea|crear(?: una)? tarea)$/.test(normalizedLow)
        ? "Selector de agentes abierto en la tarjeta del Orchestrator."
        : "spawn chooser is on the Orchestrator card");
      return;
    }
    const spanishBoardCommand = /^(?:tablero|cambiar\s+a|cambiar\s+al\s+tablero|ir\s+al\s+tablero)\s+.+$/.test(normalizedLow);
    const bm = normalizedLow === "switch to" ? null : normalizedLow.match(/^(?:board|space|switch(?:\s+to)?|tablero|cambiar\s+a|cambiar\s+al\s+tablero|ir\s+al\s+tablero)\s+(.+)$/);
    if (bm) {
      const q = bm[1].replace(/[?.\s]+$/, "").replace(/^(?:board|space)\s+/, "").trim();
      const hit = Object.entries(get().boards).find(
        ([id, name]) =>
          name.toLowerCase() === q || id === q || name.toLowerCase().startsWith(q),
      );
      if (hit) {
        const switched = get().setActiveBoard(hit[0]);
        const report = (ok: boolean) => reply(spanishBoardCommand
          ? ok ? `Cambié al tablero ${hit[1]}.` : "Cambio cancelado; el tablero actual quedó abierto."
          : ok ? `switched to ${hit[1]}` : "switch canceled; board was left open");
        if (typeof switched === "boolean") report(switched);
        else void switched.then(report);
      } else {
        reply(spanishBoardCommand
          ? `No existe el tablero "${q}". Tableros: ${Object.values(get().boards).join(", ")}`
          : `no board "${q}" — boards: ${Object.values(get().boards).join(", ")}`);
      }
      return;
    }
    if (/^(?:fit|fit view|reset view|zoom to fit|zoom out|overview|whole board|encuadrar|ajustar vista)\??$/.test(low)) {
      get().requestView();
      reply("fitted the whole board");
      return;
    }
    const statusQuestion = low.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (/^(?:status|how are we|report|board state|what(?:'s| is) happening|what(?:'s| is) running|what agents are running|list agents|agent status|what needs attention|who needs me|what needs my attention|que esta pasando|que esta corriendo|que agentes estan corriendo|agentes activos|agentes corriendo|quien necesita mi atencion|que necesita mi atencion|estado|resumen|estado de agentes)\??$/.test(statusQuestion)) {
      const boardId = get().activeBoard;
      const runningQuery = /^(?:what(?:'s| is) running|what agents are running|que esta corriendo|que agentes estan corriendo|agentes activos|agentes corriendo)\??$/.test(statusQuestion);
      const spanishQuery = /^(?:que esta pasando|que esta corriendo|que agentes estan corriendo|agentes activos|agentes corriendo|quien necesita mi atencion|que necesita mi atencion|estado|resumen|estado de agentes)\??$/.test(statusQuestion);
      const boardAgents = Object.values(get().agents).filter((a) => (a.board_id ?? "main") === boardId);
      const as = runningQuery ? boardAgents.filter((a) => a.status !== "exited") : boardAgents;
      if (!as.length) {
        reply(spanishQuery
          ? runningQuery ? "no hay agentes activos en este tablero" : "no hay agentes en este tablero — usa 'spawn <cli>' para iniciar uno"
          : runningQuery ? "no live agents on this board" : "no agents on this board — 'spawn <cli>' to start");
        return;
      }
      const stateOf = (a: LiveAgent) => {
        // Process termination and pause are authoritative and must not be
        // hidden by an old attention flag. Other live states may be inferred
        // from PTY silence, so mark that uncertainty in Dex's summary.
        const status = a.status === "exited"
          ? "exited"
          : a.paused
            ? "paused"
            : get().attention[a.id]
              ? "needs attention"
              : a.status;
        return a.statusSource === "heuristic" ? `${status} (inferred from terminal)` :
          a.statusSource === "stored" ? `${status} (restored; verify)` : status;
      };
      const displayStatus = (agent: LiveAgent) => {
        const status = stateOf(agent);
        if (!spanishQuery) return status;
        return status
          .replace("needs attention", "necesita atención")
          .replace("working", "trabajando")
          .replace("waiting", "esperando")
          .replace("paused", "pausado")
          .replace("done", "terminado")
          .replace("blocked", "bloqueado")
          .replace("exited", "finalizado")
          .replace("inferred from terminal", "inferido de la terminal")
          .replace("restored; verify", "restaurado; verificar");
      };
      const by = new Map<string, number>();
      for (const a of as) {
        const status = displayStatus(a);
        by.set(status, (by.get(status) ?? 0) + 1);
      }
      const orderedBoardAgents = orderedAgents(boardAgents);
      const terminalRows = orderedBoardAgents.flatMap((agent, index) => as.includes(agent)
        ? [`Terminal ${index + 1} — ${agent.name}: ${displayStatus(agent)}`]
        : []);
      const pending = Object.keys(get().approvals).filter((id) => as.some((a) => a.id === id));
      const names = pending.map((id) => get().agents[id]?.name ?? id).slice(0, 3);
      const boardName = get().boards[boardId] ?? boardId;
      const summary = [...by].map(([k, v]) => `${v} ${k}`).join(", ");
      reply(spanishQuery
        ? `${boardName}: ${as.length} ${runningQuery ? "agente activo" : "agente"}${as.length === 1 ? "" : "s"} — ${summary}` +
          (pending.length ? `; ${pending.length} aprobación${pending.length === 1 ? "" : "es"} pendiente${pending.length === 1 ? "" : "s"}${names.length ? ` (${names.join(", ")}${pending.length > names.length ? ", …" : ""})` : ""}` : "") +
          `\n${terminalRows.join("\n")}`
        : `${boardName}: ${as.length} ${runningQuery ? "live agent" : "agent"}${as.length === 1 ? "" : "s"} — ${summary}` +
          (pending.length ? `; ${pending.length} approval${pending.length === 1 ? "" : "s"} needed${names.length ? ` (${names.join(", ")}${pending.length > names.length ? ", …" : ""})` : ""}` : "") +
        `\n${terminalRows.join("\n")}`);
      return;
    }
    const fm = low.match(/^(?:focus|find|go to|show)\s+(?:agent|terminal)?\s*(.+)$/);
    if (fm) {
      const q = fm[1].trim();
      const boardAgents = Object.values(get().agents).filter((a) => (a.board_id ?? "main") === get().activeBoard);
      const hit = resolveAgent(boardAgents, q);
      if (hit) {
        get().requestFocus(hit.agent.id);
        reply(`focusing ${hit.label}`);
      } else {
        reply(describeAgentMatch(boardAgents, q));
      }
      return;
    }
    const ck =
      low.match(/^(?:check|peek|inspect|last(?:\s+line)?)\s+(?:on\s+|of\s+)?(.+)$/) ??
      low.match(/^what(?:'s| is)\s+(.+?)\s+doing\s*\??$/);
    if (ck) {
      const q = ck[1].replace(/[?.\s]+$/, "").trim();
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      ).sort((a, b) => (a.seenAt ?? 0) - (b.seenAt ?? 0));
      const ctm = q.match(/^terminal\s+(\d+)$/);
      const target = resolveAgent(boardAgents, q)?.agent;
      if (!target) {
        reply(describeAgentMatch(boardAgents, q));
      } else {
        const label = ctm ? `Terminal ${ctm[1]}` : target.name;
        const buf = get().ptyBuffers[target.id];
        const line = buf
          ? new TextDecoder()
              .decode(buf)
              .replace(ANSI_RX, "")
              .replace(/\r/g, "\n")
              .split("\n")
              .map((l) => l.trim())
              .filter(
                (l) => l && !l.endsWith("$") && !l.endsWith("%") && !l.endsWith("#"),
              )
              .pop()
          : "";
        reply(line ? `${label}: ${line.slice(0, 160)}` : `${label}: no output yet`);
      }
      return;
    }
    if (/^(?:help|commands|what can you do|ayuda|comandos)\s*\??$/.test(low)) {
      reply(describeDexHelp(/^(?:ayuda|comandos)\s*\??$/.test(low)));
      return;
    }
    if (/^(?:clear|wipe) thread$/.test(low)) {
      const canvasId = get().canvasId;
      const storageKey = threadKeyForCanvas(canvasId);
      if (canvasId) {
        for (const request of pendingCoordinatorReceipts(canvasId)) forgetCoordinatorReceipt(canvasId, request.requestId);
      }
      if (storageKey) localStorage.removeItem(storageKey);
      set({ threadLog: [{ role: "thread", text: "thread cleared" }] });
      if (storageKey) {
        try {
          localStorage.setItem(storageKey, JSON.stringify(get().threadLog));
        } catch {
          /* storage full — keep the confirmation in memory */
        }
      }
      return;
    }
    if (/^gather(?: all| (?:loose )?(?:cards|windows))?$/.test(low)) {
      const n = get().gatherLoose();
      reply(n === null ? "couldn't find room to gather the loose windows" : n ? `gathered ${n} loose window${n === 1 ? "" : "s"} into a group` : "no loose windows to gather");
      return;
    }
    if (/^hide (?:chrome|panels|menus|ui)$/.test(low)) {
      set({ chromeHidden: true });
      reply("chrome hidden — the eye button brings it back");
      return;
    }
    if (/^show (?:chrome|panels|menus|ui)$/.test(low)) {
      set({ chromeHidden: false });
      reply("chrome shown");
      return;
    }
    const st = t.match(/^(?:spawn|deploy)\s+([\w-]+)\s+(?:to|with task|task)\s+(.+)$/i);
    if (st) {
      const cli = resolveAgentCommand(st[1]);
      if (!cli) {
        reply(`unsupported CLI \"${st[1]}\" — supported: ${describeAgentCommands()}`);
        return;
      }
      if (!daemonOnline()) return;
      const existingNames = new Set(
        Object.values(get().agents)
          .filter((agent) => (agent.board_id ?? "main") === get().activeBoard)
          .map((agent) => agent.name.toLowerCase()),
      );
      const name = reserveAgentName(cli, existingNames);
      if (!get().spawn(name, cli, undefined, undefined, undefined, st[2])) {
        clearPendingAgentName(name);
        reply("agent spawn was not sent — daemon connection is unavailable");
        return;
      }
      reply(`spawn request sent for ${cli} with task: "${st[2].slice(0, 60)}"; waiting for daemon confirmation`);
      return;
    }
    if (/^(?:dossier|summary|summarize|summarise|digest|recap)(?:\s+(?:of\s+)?(?:this\s+)?(?:board|project|repo))?[?.!]*$/.test(low)) {
      if (!daemonOnline()) return;
      const boardId = get().activeBoard;
      const sent = get().studioDocNow(boardId);
      if (!sent) {
        reply("board dossier request was not sent — daemon connection is unavailable");
        return;
      }
      const boardName = get().boards[boardId] ?? boardId;
      reply(`board dossier requested for ${boardName}; it will open in Studio when ready`);
      return;
    }
    replyQuick(t);
  },

  ptyBuffer: (agentId) => {
    flushPendingPtyState(get, (patch) => set(patch));
    return get().ptyBuffers[agentId];
  },

  attachPty: (agentId, cb) =>
    set((s) => {
      const set_ = new Set(s.ptyListeners[agentId]);
      set_.add(cb);
      return { ptyListeners: { ...s.ptyListeners, [agentId]: set_ } };
    }),

  detachPty: (agentId, cb) =>
    set((s) => {
      const set_ = new Set(s.ptyListeners[agentId]);
      if (cb) set_.delete(cb);
      else set_.clear();
      const { [agentId]: _drop, ...rest } = s.ptyListeners;
      return { ptyListeners: set_.size ? { ...rest, [agentId]: set_ } : rest };
    }),

  sendInput: (agentId, bytes) => !waitingForCanvasIdentity && get().agents[agentId]?.runtime_connection !== "unavailable" && (client?.ptyInput(agentId, bytes) ?? false),
  resizePty: (agentId, cols, rows) => {
    const state = get();
    const size = { cols, rows };
    const ptySize = { ...state.ptySize, [agentId]: size };
    const requestId = crypto.randomUUID();
    const pendingPtyResize = { ...state.pendingPtyResize, [agentId]: { ...size, requestId } };
    const current = client;
    if (!current || !state.connected) {
      // Keep only the latest geometry while disconnected; don't send into a
      // closing socket/client queue because the board-level copy owns replay.
      set({
        ptySize,
        pendingPtyResize,
        offlinePtyResizes: { ...state.offlinePtyResizes, [agentId]: size },
      });
      return;
    }
    // A new socket becomes writable before its snapshot arrives. If the
    // drawer is resized in that window, the live resize supersedes any
    // older offline value or the snapshot handler would replay stale size
    // after this newer command.
    const offlinePtyResizes = { ...state.offlinePtyResizes };
    delete offlinePtyResizes[agentId];
    set({ ptySize, pendingPtyResize, offlinePtyResizes });
    const accepted = current.resize(agentId, cols, rows, requestId);
    if (accepted instanceof Promise) {
      void accepted.then((ok) => {
        const latest = get().pendingPtyResize[agentId];
        if (ok && latest?.requestId === requestId) {
          const pendingPtyResize = { ...get().pendingPtyResize };
          delete pendingPtyResize[agentId];
          set({ pendingPtyResize });
        }
      });
    } else if (!accepted) {
      return;
    } else if (isTauri()) {
      // In Tauri the successful command response confirms Rust applied it.
      // The WebSocket path must wait for the server's request-id ACK.
      const pendingPtyResize = { ...get().pendingPtyResize };
      delete pendingPtyResize[agentId];
      set({ pendingPtyResize });
    }
  },

  requestTranscript: (agentId) => {
    if (!waitingForCanvasIdentity) client?.transcript(agentId);
  },
}));

// Dev-only handle for console debugging — never shipped to Tauri prod usage.
if (import.meta.env.DEV) {
  (window as unknown as { useBoard?: typeof useBoard }).useBoard = useBoard;
}
