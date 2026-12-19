import { uuidV4 } from "../lib/uuid";
import { taskOutput } from "./taskOutput";
import { create } from "zustand";
import { createConnectionSlice, getDaemonClient, getPendingCanvasClient, TOKEN } from "./board-connect";
import { createDexSlice } from "./board-dex";
import type { Bot } from "./bots";
import type { AcpPermissionKind, AcpPermissionRequest, CoordinatorInputResult, CoordinatorInputStatus, DirtyPath, GitShipTarget, SessionDescriptor, SnapshotMemoryCard, SnapshotPlanTask } from "../daemon/client";
import { isTauri } from "../daemon/tauriClient";
import type { AgentStatus, StatusSource } from "../board/types";
import { PANEL_META } from "../components/panelMeta";
import { ptyBufferCursor, ptyBufferWindow, recordPtyBuffer } from "../board/ptyBufferMeta";
import { hasDirtyVaultPins, saveVaultDraftEditors, vaultDraftSavers } from "../board/vaultDraftRegistry";
import { detectPreviewUrl } from "../lib/preview";
import type { InlineReviewComment } from "../lib/reviewContext";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  findShortcutConflict,
  isReservedShortcutCombo,
  loadShortcutBindings,
  SHORTCUT_STORAGE_KEY,
  type EditableShortcutId,
  type ShortcutBindings,
  type ShortcutCombo,
} from "../lib/keybindings";
import { DELEGATION_REQUEST_TTL_MS, rememberDelegationRequest, takeDelegationRequest } from "./delegationRequests";
import { describeAgentCommands } from "../agentChoices";
import {
  createVaultSlice,
  invalidateVaultReads,
  vaultSessionNow,
  type ObsidianBridgeSnapshot,
} from "./board-vault";
import { createCardsSlice } from "./board-cards";
import { createLayoutSlice } from "./board-layout";
import { createShapesSlice } from "./board-shapes";
import { createHistorySlice } from "./board-history";
import { layoutEntityForId, readLayoutPoint, type LayoutGatherMeta, type LayoutHistoryEntry, type LayoutOperation } from "./layout-history";
import {
  ACCT_LEDGER_KEY,
  blankLedger,
  canvasStorageKey,
  DISMISSED_RETURNS_KEY,
  DISMISSED_RECOVERY_BACKUPS_KEY,
  dexReplyPatch,
  isoWeek,
  loadCanvasValue,
  loadGuardrails,
  loadLedgerForCanvas,
  loadOrchestratorsForCanvas,
  loadThreadLogForCanvas,
  loadNotificationCenterForCanvas,
  logLine,
  normalizeSavedShapes,
  NOTIFICATION_LOG_KEY,
  persistCanvasValue,
  saveGuardrails,
  saveLedger,
  setCanvasStorageWarningHook,
  threadKeyForCanvas,
  type AcctLedger,
  type Guardrails,
  type ThreadLine,
} from "./board-persist";
import { AGENT_CARD_GAP, DEFAULT_AGENT_CARD_SIZE, getAgentSpawnPositions } from "./spawnLayout";
import { loadOnboardingState, persistOnboardingPatch, type OnboardingHintKind, type OnboardingHints } from "../lib/onboarding";
export { vaultPinMutationKey } from "./board-vault";
export { AGENT_CARD_GAP, DEFAULT_AGENT_CARD_SIZE, getAgentSpawnPositions } from "./spawnLayout";
export type { AcctLedger, Guardrails } from "./board-persist";

const DEX_MAX_PARALLEL_AGENTS = 8;

export const NOTIFICATION_HISTORY_LIMITS = [20, 60, 120] as const;
export type NotificationHistoryLimit = typeof NOTIFICATION_HISTORY_LIMITS[number];

function loadNotificationHistoryLimit(): NotificationHistoryLimit {
  const saved = Number(localStorage.getItem("cv-notification-history-limit"));
  return (NOTIFICATION_HISTORY_LIMITS as readonly number[]).includes(saved) ? saved as NotificationHistoryLimit : 60;
}

const DEX_HELP =
  [
    "Agents: @<agent> <msg> · @all <msg> · check/focus <agent> · approve/deny <agent>",
    `Run: spawn <cli> [task <text>] · parallel <N> <cli> <task> (up to ${DEX_MAX_PARALLEL_AGENTS} agents)`,
    "Control: kill <agent|all> · pause/resume <agent|all> · resume session <agent>",
    "Boards: switch to/board <name> · new board <name> · apply/save preset <name> · status · dossier/summary",
    "Canvas: open <panel> · fit view · gather · undo/redo · hide/show chrome · bigger/smaller text · close panels · clear done",
    "Tools: run <automation> · handoff <agent> [to <cli>] · permission <agent> <level> · Obsidian <note> · PDF <topic> · share <artifact>",
  ].join("\n\n");

// Reservation closes the dispatch → daemon-ack gap: concurrent commands must
// not allocate the same display name before a correlated delegation result.
// Stale reservations expire if an older daemon cannot return that result.
const pendingAgentNames = new Map<string, { expiresAt: number; requestId?: string }>();
const PENDING_AGENT_NAME_TTL_MS = 120_000;
// There can be only one active Dex reply capture per PTY. A follow-up message
// closes the previous capture before its bytes become part of the next turn.
const activeReplyWatches = new Map<string, () => void>();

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

function describeDexHelp() {
  return [
    DEX_HELP,
    `Panels: open <name> — ${Object.keys(DEX_PANEL_ALIASES).filter((name) => !HIDDEN_PANEL_COMMAND_ALIASES.has(name)).sort().join(", ")}`,
    `CLIs: ${describeAgentCommands()}`,
  ].join("\n");
}

const DEX_PANEL_ALIASES: Record<string, string> = {
  ...Object.fromEntries(Object.keys(PANEL_META).map((panel) => [panel, panel])),
  command: "command", "command center": "command", projects: "command", control: "command",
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
  "clave tickets": "tickets", "dex tickets": "tickets", tickets: "tickets", ticket: "tickets", notes: "notes",
  "mission map": "usage",
  artifacts: "artifacts", artifact: "artifacts",
  obsidian: "vault", vault: "vault", "vault browser": "vault",
  files: "files", "file browser": "files",
  explorer: "explorer", "code editor": "explorer", code: "explorer",
  settings: "settings", setting: "settings",
  skills: "skills", skill: "skills",
  tasks: "history", history: "history",
};

const HIDDEN_PANEL_COMMAND_ALIASES = new Set(["dex tickets"]);

type DexExample = { text: string; match?: string };

function dexSuggestions(input: string, examples: DexExample[], mention = false): string[] {
  const normalize = (text: string) => text.toLowerCase().trim().replace(/\s+/g, " ").slice(0, 80);
  const query = normalize(input);
  if (!query) return [];
  const words = query.split(" ");
  const ranked = examples.map(({ text, match }) => {
    const target = normalize(match ?? text);
    const sample = mention ? words.slice(0, target.split(" ").length).join(" ") : query;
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
    ...["close cards", "close panels", "close terminal cards", "gather", "fit view", "status", "hide chrome", "show chrome", "new task", "clear done"].map((text) => ({ text })),
    ...Object.values(boards).map((name) => ({ text: `switch to ${name}` })),
    ...[...new Set(Object.values(DEX_PANEL_ALIASES))].map((panel) => ({ text: `open ${panel}` })),
    { text: "note <text>", match: "note" },
    { text: "new board <name>", match: "new board" },
    { text: "approve <agent>", match: "approve" },
    { text: "run <automation>", match: "run automation" },
    { text: "spawn bash" },
    { text: "parallel 2 bash <task>", match: "parallel" },
  ];
  const suggestions = dexSuggestions(input, examples);
  return dexRecovery("I didn't recognize that command.", suggestions.length ? suggestions : ["status", "open settings"], suggestions.length > 1);
}

export type LiveAgent = {
  id: string;
  name: string;
  command?: string;
  session?: SessionDescriptor | null;
  permission?: string;
  lastLine?: string;
  files?: number;
  /** Uncommitted file paths in the worktree (tooltip/detail list). */
  paths?: string[];
  /** Git porcelain statuses aligned with `paths` when the daemon supports them. */
  pathDetails?: DirtyPath[];
  /** Worktree branch (`canvas/<name>-<id>`) — the node's branch badge. */
  branch?: string;
  /** Path of the agent's git worktree on disk (`.canvas-worktrees/<id>`). */
  worktree?: string;
  /** Repository root containing the worktree, when supplied by the daemon. */
  repo?: string;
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
  /** Bot-launched terminal whose PTY output is operator-only. */
  private?: boolean;
  output_bytes?: number;
  usage?: { input_tokens: number; output_tokens: number } | null;
  /** Client-side first-seen time — drives the elapsed chip on live agents. */
  seenAt?: number;
};

/** OS-level notification when the tab isn't focused (agent awaiting input).
 * Click focuses the window AND the agent's card when focusId is given. */
export function sysNotify(title: string, body: string, focusId?: string, kind: "approval" | "return" = "approval") {
  try {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const prefs = useBoard.getState();
    if (kind === "approval" && !prefs.notificationSystemApprovals) return;
    if (kind === "return" && !prefs.notificationSystemReturns) return;
    if (!document.hidden) return; // looking at the board already
    const n = new Notification(title, { body, icon: "/siurana-mark.png", tag: `${title}:${body}` });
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

export type LiveEdge = {
  id: string;
  from: string;
  to: string;
  task: string;
  result?: string;
  files?: number;
  state: "delegated" | "returned" | "failed";
  created_at?: string | null;
  resolved_at?: string | null;
};

import type { AutomationDef, LoopDef } from "../daemon/client";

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
  fullTask = false,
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
  if (fullTask) {
    const text = taskOutput(new TextDecoder().decode(appended).replace(ANSI_RX, ""), sent);
    return truncated ? "[earlier terminal output truncated]\n" + text : text;
  }
  const output = new TextDecoder()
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
        !l.includes(sent),
    )
    .slice(0, 3)
    .join(" · ")
    .slice(0, 160);
  return truncated
    ? `[earlier terminal output truncated]${output ? ` · ${output}` : ""}`
    : output;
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
  const line = text.split(/[\r\n]/).reverse().map((part) => part.trim()).find(Boolean);
  if (!line) return false;
  const lower = line.toLowerCase();
  if (["(y/n)", "[y/n]", "[y]", "(yes/no)", "do you want to proceed", "would you like to proceed", "needs your approval", "press enter to"].some((phrase) => lower.includes(phrase))) return true;
  return (lower.includes("allow") || lower.includes("approve") || lower.includes("permission")) &&
    (line.endsWith("?") || lower.startsWith("allow ") || lower.startsWith("approve "));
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
  const initial = get().agents[agentId];
  const sourceCanvas = get().canvasId;
  const fullTask = !!initial && Object.values(get().panelNodes[initial.board_id ?? "main"] ?? {})
    .some(n => n.task?.agentId === agentId || n.task?.run === name);
  const beforeEnd = sentAtEnd ?? Math.max(
    ptyBufferWindow(before)?.end ?? 0,
    ptyBufferCursor(agentId) ?? 0,
    initial?.output_bytes ?? 0,
  );
  const collect = () => {
    if (get().canvasId !== sourceCanvas) return "";
    const buf = get().ptyBuffers[agentId];
    return buf ? newOutput(buf, before, sent, beforeEnd, fullTask) : "";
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
  const finish = (out: string, reason: "completed" | "ready" | "exited" | "missing" | "timeout" | "completion-timeout" | "interrupted") => {
    if (stopped) return;
    stopped = true;
    if (activeReplyWatches.get(agentId) === cancel) activeReplyWatches.delete(agentId);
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
  const cancel = () => finish(collect(), "interrupted");
  const poll = () => {
    if (stopped) return;
    if (get().canvasId !== sourceCanvas) return finish(lastOutput, "missing");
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

const PACKAGE_COMMAND_ALIASES: Record<string, string> = {
  "@anthropic-ai/claude-code": "claude",
  "@openai/codex": "codex",
  "@google/gemini-cli": "gemini",
};

const NPM_RUNNER_VALUE_OPTIONS = new Set([
  "-p", "--package",
  "-c", "--call",
  "-w", "--workspace",
  "--cache", "--userconfig", "--registry", "--proxy", "--https-proxy", "--loglevel",
  "--otp", "--ca", "--cert", "--key", "--local-address", "--maxsockets",
  "--fetch-retries", "--fetch-timeout", "--fetch-retry-mintimeout", "--fetch-retry-maxtimeout",
]);
const PNPM_RUNNER_VALUE_OPTIONS = new Set([
  "-C", "--dir", "-F", "--filter",
  "--package", "--allow-build", "--cpu", "--os", "--libc", "--env-file",
  "--store-dir", "--state-dir", "--npmrc-auth-file", "--userconfig", "--workspace-packages",
  "--registry", "--https-proxy", "--http-proxy", "--no-proxy", "--reporter", "--loglevel",
  "--filter-prod", "--test-pattern", "--changed-files-ignore-pattern", "--workspace-concurrency",
]);
const BUN_RUNNER_VALUE_OPTIONS = new Set(["--cwd", "-p", "--package"]);
const YARN_RUNNER_VALUE_OPTIONS = new Set(["-p", "--package"]);

function executableBasename(token: string): string {
  return token.split(/[\\/]/).pop() || "?";
}

function commandTokens(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  const flush = () => {
    if (!hasToken) return;
    tokens.push(current);
    current = "";
    hasToken = false;
  };
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (/\s/.test(char)) {
      flush();
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      hasToken = true;
      continue;
    }
    if (char === "\\" && index + 1 < line.length) {
      const next = line[index + 1];
      if (/\s/.test(next) || next === "'" || next === '"' || next === "\\") {
        current += next;
        index += 1;
      } else {
        current += char;
      }
      hasToken = true;
      continue;
    }
    current += char;
    hasToken = true;
  }
  flush();
  return tokens;
}

function packageName(spec: string): string {
  if (spec.startsWith("@")) {
    const slash = spec.indexOf("/");
    const version = slash >= 0 ? spec.indexOf("@", slash + 1) : -1;
    return version > 0 ? spec.slice(0, version) : spec;
  }
  const version = spec.indexOf("@");
  return version > 0 ? spec.slice(0, version) : spec;
}

function executableFromPackage(spec: string): string {
  if (/^(?:[a-zA-Z]:[\\/]|[\\/]|\.{1,2}[\\/])/.test(spec)) return executableBasename(spec);
  const name = packageName(spec);
  const alias = Object.prototype.hasOwnProperty.call(PACKAGE_COMMAND_ALIASES, name) ? PACKAGE_COMMAND_ALIASES[name] : undefined;
  return alias ?? executableBasename(name);
}

function shellCommandTarget(command: string): string | null {
  return /[;&|<>]/.test(command) ? null : cliBin(command);
}

function packageRunnerTarget(tokens: string[], start: number, runnerKind: "npm" | "pnpm" | "bun" | "yarn"): string | null {
  const valueOptions = runnerKind === "npm"
    ? NPM_RUNNER_VALUE_OPTIONS
    : runnerKind === "pnpm"
      ? PNPM_RUNNER_VALUE_OPTIONS
      : runnerKind === "bun"
        ? BUN_RUNNER_VALUE_OPTIONS
        : YARN_RUNNER_VALUE_OPTIONS;
  let optionsEnded = false;
  let callCommand: string | null = null;
  let shellMode = false;
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!optionsEnded && token === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && token.startsWith("-")) {
      if (runnerKind === "pnpm" && (token === "-c" || token === "--shell-mode")) shellMode = true;
      if (runnerKind === "npm" && token.startsWith("--call=")) callCommand = token.slice("--call=".length);
      const flag = token.split("=", 1)[0];
      if (!token.includes("=") && valueOptions.has(flag)) {
        const value = tokens[i + 1];
        if (runnerKind === "npm" && (flag === "-c" || flag === "--call")) callCommand = value ?? null;
        i += 1;
      }
      continue;
    }
    return shellMode ? shellCommandTarget(token) : executableFromPackage(token);
  }
  return callCommand ? shellCommandTarget(callCommand) : null;
}

/** First executable token of a command line as a basename, honoring quotes.
 * Package-runner wrappers are attributed to the package they execute so
 * `npx claude` shares Claude's account, usage and diagnostics. */
export function cliBin(command?: string): string {
  const line = (command ?? "").trim();
  const tokens = commandTokens(line);
  if (!tokens.length) return "?";

  const runner = executableBasename(tokens[0]);
  let packageIndex = -1;
  let runnerKind: "npm" | "pnpm" | "bun" | "yarn" = "npm";
  if (runner === "npx") {
    packageIndex = 1;
    runnerKind = "npm";
  } else if (runner === "bunx") {
    packageIndex = 1;
    runnerKind = "bun";
  } else if ((runner === "pnpm" || runner === "yarn") && (tokens[1] === "exec" || tokens[1] === "dlx")) {
    packageIndex = 2;
    runnerKind = runner;
  }
  if (packageIndex >= 0) {
    return packageRunnerTarget(tokens, packageIndex, runnerKind) ?? runner;
  }
  return executableBasename(tokens[0]);
}


/** Weekly-cap thresholds (%) that fire a one-time toast per key per week. */
export const WEEK_MILESTONES = [15, 30, 50, 75];
/** Cap used when the user hasn't set one: 256 MB of weekly output. */
export const DEFAULT_WEEK_CAP_KB = 256 * 1024;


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


/** The 4-level permission ladder with its one-line descriptions — shown in
 * every picker that chooses a level (spawn bar, delegate, automations). */
export const PERMISSION_LEVELS = [
  { id: "supervised", label: "Supervised", hint: "approve every command + edit" },
  { id: "auto_accept", label: "Auto accept edits", hint: "edits apply silently, commands still ask" },
  { id: "auto", label: "Auto", hint: "agent decides, you review at the end" },
  { id: "full", label: "Full access", hint: "no prompts" },
] as const;

export function acpPermissionKey(agentId: string, permissionId: number): string {
  return `${agentId}:${permissionId}`;
}

export function firstAcpApproval(
  acpApprovals: Record<string, AcpPermissionRequest[]>,
  agentId: string,
): AcpPermissionRequest | undefined {
  return acpApprovals[agentId]?.[0];
}


export type BoardState = {
  connected: boolean;
  /** Incremented when the daemon reports that an agent's durable conversation changed. */
  threadRevisions: Record<string, number>;
  /** Whether the connected daemon can freeze/resume PTY child processes. */
  processSuspendSupported: boolean;
  /** Whether the daemon confirms approval/denial before clearing pending gates. */
  approvalAckSupported: boolean;
  coordinatorInputAckSupported: boolean;
  acpPromptInputSupported: boolean;
  /** Whether the connected daemon exposes durable conversation-thread reads. */
  agentThreadsSupported: boolean;
  /** Whether the connected daemon bridges structured ACP permission requests. */
  acpPermissionBridgeSupported: boolean;
  /** Whether the connected daemon can validate, pin and claim Plan task launches. */
  planTaskLaunchSupported: boolean;
  /** Whether bot reservation and process launch are one daemon-owned operation. */
  botAtomicLaunchSupported: boolean;
  /** Whether terminal bot executions support durable review and cancellation. */
  botRunReviewSupported: boolean;
  /** Whether the connected daemon can apply operator dependency-edge edits. */
  planTaskDependencyEditSupported: boolean;
  /** Whether dependency replacement rejects saves based on a stale edge baseline. */
  planTaskDependencyCasSupported: boolean;
  /** A client exists and is waiting for its first snapshot (canvas identity included). */
  botAccess: boolean;
  snapshotPending: boolean;
  agents: Record<string, LiveAgent>;
  /** Latest terminal activity line per agent. Kept outside `agents` so a busy
   * terminal does not rewrite every agent object — and with it every canvas node. */
  activityLines: Record<string, string>;
  /** Board id → name (multiple canvases); "main" always exists. */
  boards: Record<string, string>;
  activeBoard: string;
  edges: Record<string, LiveEdge>;
  dismissedReturns: Record<string, true>;
  workspaces: Record<string, LiveWorkspace>;
  /** The board repo's origin (https) — powers the GitHub shortcuts. */
  repoUrl: string | null;
  gitAvailability: "available" | "missing" | "mac_developer_tools_missing";
  /** Opaque identity of the SQLite canvas backing this snapshot. */
  canvasId: string | null;
  /** Basename of the newest quarantined damaged board database, if present. */
  recoveryBackupFile: string | null;
  dismissedRecoveryBackups: Record<string, true>;
  dismissBoardRecoveryNotice: () => void;
  cliIdentities: Record<string, { account?: string | null; model?: string | null; source?: string | null }>;
  /** Known agent CLI binaries visible on the daemon host PATH. Null means
   * the connected daemon predates availability reporting, so clients must not
   * present every CLI as absent. */
  cliAvailability: Record<string, boolean> | null;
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
  /** Transient toast — latest info/error line shown top-right. */
  notice: string | null;
  notices: { id: number; text: string; at: number }[];
  /** Session notification center feed. Toasts expire, but this capped log
   * keeps recent daemon/app events reviewable from Inbox. */
  notificationLog: { id: number; text: string; at: number }[];
  notificationSeq: number;
  clearNotificationLog: () => void;
  /** Portable notification preferences. System categories only affect OS/browser alerts; Inbox history still records events. */
  notificationSystemApprovals: boolean;
  notificationSystemReturns: boolean;
  notificationBubbles: boolean;
  notificationHistoryLimit: NotificationHistoryLimit;
  setNotificationSystemApprovals: (enabled: boolean) => void;
  setNotificationSystemReturns: (enabled: boolean) => void;
  setNotificationBubbles: (enabled: boolean) => void;
  setNotificationHistoryLimit: (limit: NotificationHistoryLimit) => void;
  /** First-run onboarding is client-wide rather than board-scoped: dismissing
   * the welcome tour must never bring it back on another canvas. */
  onboardingWelcomeDismissed: boolean;
  dismissOnboardingWelcome: () => void;
  /** Contextual first-interaction hints. Each kind is shown at most once,
   * one at a time, and its seen flag is persisted as soon as it is queued. */
  onboardingHintsSeen: Partial<OnboardingHints>;
  onboardingHint: { kind: OnboardingHintKind; id: number } | null;
  onboardingHintQueue: OnboardingHintKind[];
  queueOnboardingHint: (kind: OnboardingHintKind) => void;
  dismissOnboardingHint: () => void;
  /** Latest PTY transport error per agent, so queue/input failures stay with the terminal that caused them. */
  terminalErrors: Record<string, string>;
  dismissTerminalError: (agentId: string) => void;
  /** Obsidian-style vault browser state. */
  vaultDir: string;
  /** Latest Canvas Bridge heartbeat/metadata for the mounted vault. */
  obsidianBridge: ObsidianBridgeSnapshot | null;
  /** Opt-in of active-note changes coming from the official Obsidian app. */
  obsidianFollow: boolean;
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
  /** Latest vault full-text search hits. */
  vaultHits: { path: string; line: number; text: string }[];
  /** Obsidian vaults discovered on this machine (obsidian.json + markers). */
  vaultKnown: { name: string; path: string }[];
  /** Studio dossier markdown (Studios: repo → material). */
  studioDoc: string | null;
  /** Embedded web pages on the canvas: node id -> url, per board. */
  webNodes: Record<string, Record<string, string>>;
  /** Per-page canvas window dimensions, keyed by board and web node id. */
  webNodeSizes: Record<string, { w: number; h: number }>;
  resizeWebNode: (id: string, w: number, h: number, persist?: boolean, boardId?: string, pos?: { x: number; y: number }, recordHistory?: boolean) => void;
  /** Orchestrator card dimensions, keyed by board and orchestrator id —
   * the canvas resizes every window, command decks included. */
  orchSizes: Record<string, { w: number; h: number }>;
  resizeOrchestrator: (id: string, w: number, h: number, persist?: boolean, boardId?: string, pos?: { x: number; y: number }, recordHistory?: boolean) => void;
  /** UI theme — swaps the seed tokens; glass derives via color-mix. */
  theme: string;
  setTheme: (t: string) => void;
  /** Artifacts by id — deliverables agents produced. */
  artifacts: Record<string, import("../daemon/client").SnapshotArtifact>;
  /** Durable Plan-DAG tasks by numeric id across boards. */
  planTasks: Record<number, SnapshotPlanTask>;
  /** Kanban notes by id (all boards; filtered by activeBoard in UI). */
  notes: Record<string, { note_id: string; board_id: string; col: string; text: string; pos: number; due?: string }>;
  /** Saved node positions — replayed from the daemon's layout table. */
  positions: Record<string, { x: number; y: number }>;
  /** Per-agent size overrides for cards resized on the canvas. */
  agentSizes: Record<string, { w: number; h?: number }>;
  /** React Flow is the source of transient geometry while a resize gesture is active. */
  resizingAgents: Record<string, boolean>;
  markAgentResizing: (id: string, resizing: boolean) => void;
  resizeAgentCard: (id: string, w: number, h?: number, persist?: boolean, pos?: { x: number; y: number }, recordHistory?: boolean) => void;
  /** Workspace frame dimensions are local UI state, keyed by workspace ID. */
  workspaceSizes: Record<string, { w: number; h: number }>;
  resizeWorkspace: (id: string, w: number, h: number, pos?: { x: number; y: number }, recordHistory?: boolean) => void;
  /** agent_id → held command line or first visible permission awaiting operator approval. */
  approvals: Record<string, string>;
  /** Structured ACP permission queues by agent, in request order. */
  acpApprovals: Record<string, AcpPermissionRequest[]>;
  /** Decisions sent to the daemon and awaiting a correlated approval event. */
  approvalRequests: Record<string, "approve" | "deny">;
  /** ACP decisions in flight, keyed by `${agent_id}:${permission_id}`; exact option id, or a whole-turn cancel. */
  acpPermissionRequests: Record<string, { optionId?: string; cancel?: boolean }>;
  /** Terminal font size — adjustable via the local quick-request router. */
  termFont: number;
  /** Per-entity layout undo stack — manual card moves, resizes, and atomic gathers. */
  moveHistory: LayoutHistoryEntry[];
  /** Inverse layout operations available for redo. Cleared by every new layout action. */
  redoHistory: LayoutHistoryEntry[];
  recordLayoutTransaction: (kind: "move" | "resize" | "gather", label: string, ops: LayoutOperation[], gather?: LayoutGatherMeta) => void;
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
  /** Latest loopback preview URL discovered in each agent's PTY output. */
  previewUrls: Record<string, string>;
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
  /** Explicitly created boards activate when the daemon confirms them. */
  pendingBoardActivation: { name: string; at: number } | null;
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
  /** agent_id → monotone count of completed diff_detail responses. The text
   * itself can be unchanged, so freshness-sensitive UI cannot rely on a string
   * identity change. */
  diffVersions: Record<string, number>;
  requestDiff: (agentId: string) => void;
  /** agent_id → unsent line-anchored comments composed in Review. Kept in
   * session state rather than component state so closing/reopening the panel
   * does not silently discard operator review work. */
  reviewComments: Record<string, InlineReviewComment[]>;
  addReviewComment: (agentId: string, comment: InlineReviewComment) => void;
  removeReviewComment: (agentId: string, commentId: string) => void;
  /** Worktree currently selected in the Review panel. */
  reviewAgentId: string | null;
  setReviewAgent: (agentId: string) => void;
  openReview: (agentId?: string) => void;
  spawn: (name: string, command: string, workspaceId?: string, permission?: string, accountId?: string, initialInput?: string, baseRef?: string, botTaskId?: string, planTaskId?: number, botLaunch?: { bot: Bot; ticket?: string }) => boolean;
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
  gitShip: (agentId: string, target: GitShipTarget, message?: string, paths?: string[] | null) => Promise<boolean>;
  gitShipStates: Record<string, { target: GitShipTarget; startedAt: number }>;
  /** Fork an agent's git-visible output into a fresh agent/worktree. Returns
   * the forked agent id on success. This is file output, not provider
   * conversation state. */
  forkOutput: (agentId: string) => Promise<string | null>;
  /** Fork files plus either exact provider history or a bounded
   * conversation-context seed into a fresh agent, depending on capabilities. */
  forkConversation: (agentId: string, goal: string, includeTerminal: boolean, beforeSeq?: number, checkpointEventId?: string) => Promise<string | null>;
  forkOutputStates: Record<string, { startedAt: number }>;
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
  /** Latest operator request to open Settings on one section. Transient UI
   * routing only; the nonce lets repeated requests for the same section reapply. */
  settingsSectionRequest: { id: number; section: string } | null;
  requestSettingsSection: (section: string) => void;
  openExplorer: (dir?: string) => void;
  acknowledgeExplorerRequest: (id: number) => void;
  repoRead: (dir: string, path: string) => void;
  repoWrite: (dir: string, path: string, text: string, baseText: string) => void;
  vaultRead: (path: string, force?: boolean, onRead?: (text: string) => void) => Promise<boolean>;
  vaultReloadNote: (path: string, copy: (drafts: string[]) => Promise<void>) => Promise<boolean>;
  vaultOpenNote: (path: string, force?: boolean) => Promise<boolean>;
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
  obsidianBridgeInstall: () => boolean;
  obsidianBridgeStatus: () => boolean;
  obsidianBridgeOpen: (path: string, create?: boolean) => boolean;
  obsidianBridgeSync: () => boolean;
  setObsidianFollow: (enabled: boolean) => void;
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
  resizeMdNode: (id: string, w: number, h: number, persist?: boolean, boardId?: string, pos?: { x: number; y: number }, recordHistory?: boolean) => void;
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
  panelNodes: Record<string, Record<string, { panel: string; task?: import("./canvasTask").CanvasTask; x: number; y: number; w: number; h: number; collapsed?: boolean; expandH?: number; locked?: boolean; maximized?: boolean; prevRect?: { x: number; y: number; w: number; h: number }; viewportFit?: { original: { x: number; y: number; w: number; h: number }; applied: { x: number; y: number; w: number; h: number } } }>>;
  updateCanvasTask: (id: string, task: import("./canvasTask").CanvasTask) => boolean;
  openPanelNode: (panel: string, pos?: { x: number; y: number }, size?: { w: number; h: number }, task?: import("./canvasTask").CanvasTask) => void;
  closePanelNode: (id: string, draftsSaved?: boolean) => void;
  movePanelNode: (id: string, x: number, y: number, recordHistory?: boolean) => void;
  resizePanelNode: (id: string, w: number, h: number, pos?: { x: number; y: number }, recordHistory?: boolean) => void;
  fitPanelsToViewport: (previousViewport?: { left: number; top: number; right: number; bottom: number } | null, previousWidth?: number, previousDockOpen?: boolean) => void;
  collapsePanelNode: (id: string, recordHistory?: boolean) => void;
  maximizePanelNode: (id: string, viewRect?: { x: number; y: number; w: number; h: number }, recordHistory?: boolean) => void;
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
  /** Zoom belonging to viewportRect, written in the same state update. */
  viewportZoom: number;
  pendingSpawnPos: { x: number; y: number } | null;
  setPendingSpawnPos: (p: { x: number; y: number } | null) => void;
  pendingSpawnPositions: Record<string, { x: number; y: number }>;
  setSpawnPositionForName: (name: string, pos: { x: number; y: number }) => void;
  setAgentChain: (workspaceId: string, chain: string[]) => void;
  openTermNode: (agentId: string, pos?: { x: number; y: number }) => void;
  closeTermNode: (id: string) => void;
  moveTermNode: (id: string, x: number, y: number, recordHistory?: boolean) => void;
  /** Move any client-side card (term-/panel-/shape-/md-/web-/orch-) to another board. */
  moveCardToBoard: (id: string, boardId: string, draftsSaved?: boolean) => void;
  resizeTermNode: (id: string, w: number, h: number, pos?: { x: number; y: number }, recordHistory?: boolean) => void;
  collapseTermNode: (id: string, recordHistory?: boolean) => void;
  maximizeTermNode: (id: string, viewRect?: { x: number; y: number; w: number; h: number }, recordHistory?: boolean) => void;
  studioDocNow: (boardId?: string) => boolean | undefined;
  closeStudioDoc: () => void;
  artifactDelete: (artifactId: string) => void;
  createWorkspace: (name: string, repo: string) => void;
  delegate: (from: string, name: string, command: string, task: string, permission?: string, position?: { x: number; y: number }, boardId?: string, requestId?: string, initialInput?: string, purpose?: "handoff", workspaceId?: string) => boolean;
  kill: (agentId: string) => boolean;
  /** Hand off a finished agent's work: spawn a same-CLI successor whose first
   * input is a brief (who it replaces, branch/files it left, tail of output). */
  handoff: (agentId: string, cli?: string) => boolean;
  /** Re-launch an exited agent in its saved worktree (same id, transcript
   * and uncommitted work kept) — the durable-session resume path. */
  respawn: (agentId: string) => void;
  approveInput: (agentId: string) => Promise<boolean>;
  denyInput: (agentId: string) => Promise<boolean>;
  decideAcpPermission: (agentId: string, permissionId: number, optionId: string, kind: AcpPermissionKind) => Promise<boolean>;
  cancelAcpPermission: (agentId: string, permissionId: number) => Promise<boolean>;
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
  submitInstruction: (agentId: string, bytes: Uint8Array) => Promise<CoordinatorInputStatus>;
  sendInput: (agentId: string, bytes: Uint8Array) => boolean;
  resizePty: (agentId: string, cols: number, rows: number) => void;
  /** Ask the daemon to replay an exited agent's saved transcript. */
  requestTranscript: (agentId: string) => void;
  bumpFont: (delta: number) => void;
  undoMove: () => boolean;
  redoMove: () => boolean;
  requestView: () => void;
  clearDone: () => number;
  /** Local short-request router (Deska-style): runs instant commands
   * client-side — no agent spawn, no token spend. Returns feedback text. */
  quickRequest: (text: string) => string | Promise<string>;
  /** THREAD — the board-commander chat log + intent runner. */
  watchTaskStart: (id: string, prompt: string) => void;
  threadLog: ThreadLine[];
  threadSend: (text: string) => void;
  /** Send operator-authored text into one live agent through the same
   * acknowledged coordinator-input path used by inline steering. The optional
   * receipt callback reports the daemon's asynchronous admission decision;
   * `written` is the only status that means the PTY write was accepted. */
  sendAgentMessage: (agentId: string, text: string, onReceipt?: (receipt: CoordinatorInputResult) => void) => boolean;
  sendProjectMessage: (canvas: string | null, agentId: string, text: string) => boolean;
  navRequest: { key: string; n: number } | null;
  edgeDetail: string | null;
  setEdgeDetail: (id: string | null) => void;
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
  /** Bottom-right canvas minimap visibility. Width-based compact hiding still applies when enabled. */
  minimapVisible: boolean;
  setMinimapVisible: (visible: boolean) => void;
  /** Whether the spawn chooser is open (summoned by the orchestrator's
   * + or the rail's New Task — there is no permanent spawn button). */
  spawnOpen: boolean;
  setSpawnOpen: (v: boolean) => void;
  focusSpawn: () => void;
  /** Deska's "Gather loose windows into groups" — pulls every unwired,
   * unparented agent card into a tight grid and reframes the view. */
  gatherLoose: () => number | null;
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
  /** Persistent screen-edge Command Center dock. Unlike the floating panel,
   * the dock reserves canvas width on wide screens. */
  commandDockOpen: boolean;
  toggleCommandDock: () => void;
  setCommandDockOpen: (open: boolean) => void;
  /** Measured width of the variable Spaces rail plus its right inset. The
   * docked canvas lane reserves exactly this much chrome instead of assuming
   * the rail is always its collapsed width. */
  rightRailLane: number;
  setRightRailLane: (width: number) => void;
  /** Bump counter → zoom the canvas in (1) or out (-1). */
  zoomN: { dir: number; n: number };
  /** Live canvas zoom percent (synced from the viewport) — the % readout. */
  zoomPct: number;
  /** Wheel behavior on the canvas: off keeps Deska-style panning, on makes the wheel zoom. */
  zoomOnScroll: boolean;
  setZoomOnScroll: (enabled: boolean) => void;
  /** Empty-canvas left mouse drag: marquee-select cards or pan the viewport. */
  leftDragAction: "select" | "pan";
  setLeftDragAction: (action: "select" | "pan") => void;
  requestZoom: (dir: number) => void;
  /** Ask the board to open a terminal panel for an agent (Panels menu). */
  termRequest: { id: string; name: string; n: number } | null;
  requestTerm: (id: string, name: string) => void;
  /** Ask the canvas to frame one node (workspace tile, agent card). */
  focusNode: { id: string; n: number } | null;
  requestFocus: (id: string) => void;
  /** Ask the Plan panel to select one task after it is opened or focused. */
  planFocus: { taskId: number; n: number } | null;
  requestPlanFocus: (taskId: number) => void;
  createAutomation: (a: {
    name: string;
    prompt: string;
    command: string;
    workspace_id?: string;
    permission?: string;
    idle_secs?: number;
    on_approval?: string;
    interval_secs?: number;
    account_id?: string;
    model?: string;
  }) => void;
  runAutomation: (automationId: string) => boolean | Promise<boolean> | undefined;
  deleteAutomation: (automationId: string) => void;
  setAutomationEnabled: (automationId: string, enabled: boolean) => void;
  /** Defaults used when creating automations. */
  guardrails: Guardrails;
  setGuardrails: (patch: Partial<Guardrails>) => void;
  /** User-editable global shortcuts. `mod` means Cmd on macOS or Ctrl elsewhere. */
  shortcutBindings: ShortcutBindings;
  setShortcutBinding: (id: EditableShortcutId, combo: ShortcutCombo) => boolean;
  resetShortcutBindings: () => void;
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
  moveShape: (id: string, x: number, y: number, recordHistory?: boolean) => void;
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

const ptyTextDecoder = new TextDecoder();

function flushPendingPtyState(get: () => BoardState, apply: (patch: Partial<BoardState>) => void) {
  if (ptyStateFlush) {
    clearTimeout(ptyStateFlush);
    ptyStateFlush = null;
  }
  if (pendingPtyChunks.size === 0) return;
  const ptyBuffers = { ...get().ptyBuffers };
  const previewUrls = { ...get().previewUrls };
  let previewsChanged = false;
  for (const [agentId, chunks] of pendingPtyChunks) {
    const prev = ptyBuffers[agentId];
    const merged = mergedPtyBytes(prev, chunks);
    recordPtyBuffer(agentId, prev, chunks, merged);
    ptyBuffers[agentId] = merged;
    // Scan only newly appended output plus a short carry, not the whole 64KB
    // ring on every flush. 256 bytes is enough to reassemble a split URL.
    const carry = prev?.subarray(Math.max(0, prev.length - 256));
    const scanBytes = mergedPtyBytes(carry, chunks);
    const previewUrl = detectPreviewUrl(ptyTextDecoder.decode(scanBytes));
    if (previewUrl && previewUrls[agentId] !== previewUrl) {
      previewUrls[agentId] = previewUrl;
      previewsChanged = true;
    }
  }
  pendingPtyChunks.clear();
  const patch: Partial<BoardState> = { ptyBuffers };
  if (previewsChanged) {
    patch.previewUrls = previewUrls;
    persistCanvasValue("cv-previewurls", get().canvasId, previewUrls);
  }
  apply(patch);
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

const daemon = {
  get client() {
    return getDaemonClient();
  },
};

const connectionSliceDeps = {
  clearPendingAgentName,
  pendingAccts,
  pendingPtyChunks,
  ptySkipBytes,
  getAgentSpawnPositions,
  DEFAULT_AGENT_CARD_SIZE,
  AGENT_CARD_GAP,
  sysNotify,
  persistCanvasValue,
  loadCanvasValue,
  loadThreadLogForCanvas,
  loadOrchestratorsForCanvas,
  loadLedgerForCanvas,
  loadNotificationCenterForCanvas,
  normalizeSavedShapes,
  logLine,
  threadKeyForCanvas,
  DISMISSED_RETURNS_KEY,
  DISMISSED_RECOVERY_BACKUPS_KEY,
};

const dexSliceDeps = {
  coordinatorInput: (agentId: string, canvasId: string, boardId: string, bytes: Uint8Array, requestId?: string, inputMode?: "terminal_pty" | "prompt_text"): Promise<CoordinatorInputResult> =>
    daemon.client?.coordinatorInput(agentId, canvasId, boardId, bytes, requestId, inputMode)
      ?? Promise.resolve({ status: "rejected", message: "Terminal connection is offline; the message was not sent." }),
  activeReplyWatches,
  reserveAgentName,
  clearPendingAgentName,
  threadKeyForCanvas,
  logLine,
  dexReplyPatch,
  persistCanvasValue,
  describeDexHelp,
  DEX_PANEL_ALIASES,
  DEX_MAX_PARALLEL_AGENTS,
  dexSuggestions,
  dexRecovery,
  unrecognizedDexCommand,
  resolveAgent,
  orderedAgents,
  describeAgentMatch,
  watchReply,
  ANSI_RX,
};

const vaultSliceDeps = {
  getClient: getDaemonClient,
  getPendingCanvasClient,
  persistCanvasValue,
};

export const useBoard = create<BoardState>((set, get) => ({
  ...createConnectionSlice(set, get, connectionSliceDeps),
  ...createDexSlice(set, get, dexSliceDeps),
  ...createVaultSlice(set, get, vaultSliceDeps),
  ...createCardsSlice(set, get),
  ...createLayoutSlice(set, get),
  ...createShapesSlice(set, get),
  ...createHistorySlice(set, get),
  connected: false,
  threadRevisions: {},
  processSuspendSupported: !/^win/i.test(navigator.platform),
  approvalAckSupported: false,
  coordinatorInputAckSupported: false,
  acpPromptInputSupported: false,
  acpPermissionBridgeSupported: false,
  agentThreadsSupported: false,
  planTaskLaunchSupported: false,
  botAtomicLaunchSupported: false,
  botRunReviewSupported: false,
  planTaskDependencyEditSupported: false,
  planTaskDependencyCasSupported: false,
  // Don't allow create actions in the brief render before the initial daemon
  // snapshot establishes the active canvas/board identity.
  botAccess: isTauri(),
  snapshotPending: Boolean(TOKEN) || isTauri(),
  agents: {},
  activityLines: {},
  boards: { main: "Main" },
  activeBoard: "main",
  edges: {},
  dismissedReturns: {},
  workspaces: {},
  repoUrl: null,
  gitAvailability: "missing",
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
  cliAvailability: null,
  accounts: {},
  memories: {},
  memoryCards: {},
  digest: null,
  digestBoardId: null,
  notice: null,
  notices: [],
  notificationLog: [],
  notificationSeq: 0,
  clearNotificationLog: () => {
    persistCanvasValue(NOTIFICATION_LOG_KEY, get().canvasId, { seq: get().notificationSeq, entries: [] });
    set({ notificationLog: [] });
  },
  notificationSystemApprovals: localStorage.getItem("cv-notify-system-approvals") !== "false",
  notificationSystemReturns: localStorage.getItem("cv-notify-system-returns") !== "false",
  notificationBubbles: localStorage.getItem("cv-notify-bubbles") !== "false",
  notificationHistoryLimit: loadNotificationHistoryLimit(),
  setNotificationSystemApprovals: (enabled) => {
    localStorage.setItem("cv-notify-system-approvals", String(enabled));
    set({ notificationSystemApprovals: enabled });
  },
  setNotificationSystemReturns: (enabled) => {
    localStorage.setItem("cv-notify-system-returns", String(enabled));
    set({ notificationSystemReturns: enabled });
  },
  setNotificationBubbles: (enabled) => {
    localStorage.setItem("cv-notify-bubbles", String(enabled));
    set({ notificationBubbles: enabled, ...(enabled ? {} : { notices: [] }) });
  },
  setNotificationHistoryLimit: (limit) => {
    if (!NOTIFICATION_HISTORY_LIMITS.includes(limit)) return;
    localStorage.setItem("cv-notification-history-limit", String(limit));
    const notificationLog = get().notificationLog.slice(-limit);
    persistCanvasValue(NOTIFICATION_LOG_KEY, get().canvasId, { seq: get().notificationSeq, entries: notificationLog });
    set({ notificationHistoryLimit: limit, notificationLog });
  },
  gitShipStates: {},
  forkOutputStates: {},
  onboardingWelcomeDismissed: loadOnboardingState().welcomeDismissed,
  onboardingHintsSeen: loadOnboardingState().hints,
  onboardingHint: null,
  onboardingHintQueue: [],
  dismissOnboardingWelcome: () => {
    persistOnboardingPatch({ welcomeDismissed: true });
    set({ onboardingWelcomeDismissed: true });
  },
  queueOnboardingHint: (kind) => {
    const state = get();
    if (state.onboardingHintsSeen[kind]) return;
    if (state.onboardingHint?.kind === kind || state.onboardingHintQueue.includes(kind)) return;
    const hints = { ...state.onboardingHintsSeen, [kind]: true };
    persistOnboardingPatch({ hints });
    const nextHint = state.onboardingHint ?? { kind, id: Date.now() };
    set({
      onboardingHintsSeen: hints,
      onboardingHint: nextHint,
      onboardingHintQueue: state.onboardingHint ? [...state.onboardingHintQueue, kind] : state.onboardingHintQueue,
    });
  },
  dismissOnboardingHint: () => {
    const [next, ...rest] = get().onboardingHintQueue;
    set({
      onboardingHint: next ? { kind: next, id: Date.now() } : null,
      onboardingHintQueue: rest,
    });
  },
  terminalErrors: {},
  repoEntriesByDir: {},
  repoFiles: {},
  repoFileVersions: {},
  studioDoc: null,
  settingsSectionRequest: null,
  requestSettingsSection: (section) => {
    if (!section.trim()) return;
    const id = (get().settingsSectionRequest?.id ?? 0) + 1;
    set({ settingsSectionRequest: { id, section } });
  },
  theme: localStorage.getItem("cv-theme") ?? "obsidian",
  setTheme: (t) => {
    localStorage.setItem("cv-theme", t);
    document.documentElement.dataset.theme = t;
    set({ theme: t });
  },
  notes: {},
  artifacts: {},
  planTasks: {},
  positions: {},
  approvals: {},
  acpApprovals: {},
  approvalRequests: {},
  acpPermissionRequests: {},
  termFont: (() => {
    const saved = Number(localStorage.getItem("cv-term-font"));
    return Number.isFinite(saved) && saved >= 9 && saved <= 22 ? saved : 13;
  })(),
  viewCmdN: 0,
  automations: {},
  loops: {},
  guardrails: loadGuardrails(),
  shortcutBindings: loadShortcutBindings(),
  attention: {},
  ptyListeners: {},
  ptyBuffers: {},
  previewUrls: {},
  ptySize: {},
  offlinePtyResizes: {},
  pendingPtyResize: {},
  sessionUse: {},
  acctLedger: blankLedger(),

  setActiveBoard: (boardId, draftsSaved = false) => {
    const { activeBoard: currentBoard, canvasId } = get();
    if (boardId === currentBoard) return true;
    if (hasDirtyVaultPins(canvasId, currentBoard)) {
      get().notify("Board left open. Save or cancel the pinned Vault note's draft before switching boards.");
      return false;
    }
    const vaultPanelIds = Object.entries(get().panelNodes[currentBoard] ?? {}).filter(([, node]) => node.panel === "vault").map(([id]) => id);
    if (vaultPanelIds.length > 0 && !draftsSaved) {
      const session = vaultSessionNow();
      const editors = new Set([...vaultDraftSavers.values()].filter((editor) => vaultPanelIds.includes(editor.panelId)));
      return saveVaultDraftEditors([...editors]).then((release) => {
        if (!release) return false;
        try {
          const current = get();
          if (vaultSessionNow() !== session || current.canvasId !== canvasId || current.activeBoard !== currentBoard) return false;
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
    invalidateVaultReads();
    set({ activeBoard: boardId });
    try {
      const u = new URL(location.href);
      u.searchParams.set("board", boardId);
      history.replaceState(null, "", u);
    } catch { /* file:// or odd embeds */ }
    return true;
  },

  createBoard: (name) => {
    if (!daemon.client) { get().notify("daemon offline"); return false; }
    if (!daemon.client.createBoard(name)) return false;
    set({ pendingBoardActivation: { name, at: Date.now() } });
    return true;
  },

  pendingBoardActivation: null,
  pendingBoardCopy: null,
  duplicateBoard: () => {
    if (!daemon.client) { get().notify("daemon offline"); return; }
    const src = get().activeBoard;
    const name = `${get().boards[src] ?? src} copy`;
    set({ pendingBoardCopy: { src }, pendingBoardActivation: { name, at: Date.now() } });
    daemon.client.createBoard(name);
  },

  moveToBoard: (nodeId, boardId) => {
    if (!daemon.client) { get().notify("daemon offline"); return; }
    daemon.client.moveToBoard(nodeId, boardId);
  },

  renameNode: (nodeId, name) => {
    if (!daemon.client) { get().notify("daemon offline"); return; }
    daemon.client.renameNode(nodeId, name);
  },
  renameBoard: (boardId, name) => {
    if (!daemon.client) { get().notify("daemon offline"); return; }
    daemon.client.renameBoard(boardId, name);
  },
  deleteBoard: (boardId) => {
    if (!daemon.client) { get().notify("daemon offline"); return; }
    const s = get();
    const localCards =
      Object.keys(s.panelNodes[boardId] ?? {}).length +
      Object.keys(s.termNodes[boardId] ?? {}).length +
      Object.keys(s.mdNodes[boardId] ?? {}).length +
      Object.keys(s.webNodes[boardId] ?? {}).length +
      Object.keys(s.shapes[boardId] ?? {}).length +
      Object.values(s.orchestrators).filter(o => o.board === boardId).length;
    if (localCards) {
      get().notify("Board still has local cards or drafts. Move or close them before deleting it.");
      return;
    }
    daemon.client.deleteBoard(boardId);
  },
  deleteEdge: (edgeId) => daemon.client?.deleteDelegation(edgeId),
  deleteWorkspace: (workspaceId) => daemon.client?.deleteWorkspace(workspaceId),
  diffTexts: {},
  diffVersions: {},
  requestDiff: (agentId) => daemon.client?.diffDetail(agentId),
  reviewComments: {},
  addReviewComment: (agentId, comment) => set((state) => ({
    reviewComments: {
      ...state.reviewComments,
      [agentId]: [...(state.reviewComments[agentId] ?? []), comment],
    },
  })),
  removeReviewComment: (agentId, commentId) => set((state) => ({
    reviewComments: {
      ...state.reviewComments,
      [agentId]: (state.reviewComments[agentId] ?? []).filter((comment) => comment.id !== commentId),
    },
  })),
  reviewAgentId: null,
  setReviewAgent: (agentId) => set({ reviewAgentId: agentId }),
  openReview: (agentId) => {
    if (agentId) set({ reviewAgentId: agentId });
    get().openPanelNode("review");
  },

  spawn: (name, command, workspaceId, permission, accountId, initialInput, baseRef, botTaskId, planTaskId, botLaunch) => {
    if (!daemon.client) {
      get().notify("daemon offline — can't spawn; reconnect and try again");
      return false;
    }
    if (!daemon.client.spawnAgent(name, command, ".", workspaceId, permission, get().activeBoard, accountId, initialInput, baseRef, botTaskId, planTaskId, botLaunch)) return false;
    const acct = accountId ? get().accounts[accountId] : null;
    if (acct) pendingAccts.set(name, acct.label);
    else pendingAccts.delete(name);
    return true;
  },

  resumeAgent: (agentId) => {
    if (!daemon.client) { get().notify("daemon offline — can't resume this conversation"); return; }
    daemon.client.resumeAgent(agentId);
  },
  freshAgentSession: (agentId) => {
    if (!daemon.client) { get().notify("daemon offline — can't start a fresh conversation"); return; }
    daemon.client.freshAgentSession(agentId);
  },


  createAccount: (cli, label, env) => daemon.client?.createAccount(cli, label, env),
  deleteAccount: (accountId) => daemon.client?.deleteAccount(accountId),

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
  memoryRead: (nodeId) => daemon.client?.memoryRead(nodeId),
  digestNow: () => {
    const boardId = get().activeBoard;
    set({ digestBoardId: boardId });
    daemon.client?.digest(boardId);
  },
  closeDigest: () => set({ digest: null, digestBoardId: null }),
  noteUpsert: (noteId, col, text, pos, due) =>
    daemon.client?.noteUpsert(noteId, get().activeBoard ?? undefined, col, text, pos, due) ?? false,
  noteDelete: (noteId) => daemon.client?.noteDelete(noteId),
  gitPush: (agentId) => {
    if (!daemon.client) { get().notify("daemon offline"); return; }
    daemon.client.gitPush(agentId);
  },
  gitShip: async (agentId, target, message, paths) => {
    if (!daemon.client) { get().notify("daemon offline"); return false; }
    set((st) => ({ gitShipStates: { ...st.gitShipStates, [agentId]: { target, startedAt: Date.now() } } }));
    const clear = () => set((st) => {
      const gitShipStates = { ...st.gitShipStates };
      delete gitShipStates[agentId];
      return { gitShipStates };
    });
    try {
      const result = await daemon.client.gitShip(agentId, target, message, paths);
      clear();
      if (result.committed) {
        set((st) => {
          const agent = st.agents[agentId];
          if (!agent) return st;
          const remaining = result.remaining_paths ?? [];
          return { agents: { ...st.agents, [agentId]: { ...agent, files: remaining.length, paths: remaining, pathDetails: undefined } } };
        });
      }
      if (!result.success) {
        const detail = (result.error || result.output || "unknown error").replace(/\s+/g, " ").trim();
        get().notify(`git ${result.stage} failed — ${detail.length > 240 ? `${detail.slice(0, 240)}…` : detail}`);
        return false;
      }
      const sha = result.commit_sha?.slice(0, 7);
      if (result.pr_url) get().notify(`PR ready — ${result.pr_url}`);
      else if (target === "commit") get().notify(sha ? `committed ${sha}` : "worktree already clean");
      else if (target === "push") get().notify(sha ? `committed and pushed ${sha}` : "worktree pushed");
      else get().notify("branch pushed; pull request ready");
      return true;
    } catch (error) {
      clear();
      get().notify(`git ship failed — ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  },
  forkOutput: async (agentId) => {
    if (!daemon.client) { get().notify("daemon offline"); return null; }
    set((st) => ({ forkOutputStates: { ...st.forkOutputStates, [agentId]: { startedAt: Date.now() } } }));
    const clear = () => set((st) => {
      const forkOutputStates = { ...st.forkOutputStates };
      delete forkOutputStates[agentId];
      return { forkOutputStates };
    });
    try {
      const result = await daemon.client.forkOutput(agentId);
      clear();
      if (!result.success || !result.forked_agent_id) {
        const detail = (result.error || result.output || "unknown error").replace(/\s+/g, " ").trim();
        get().notify(`fork output failed — ${detail.length > 240 ? `${detail.slice(0, 240)}…` : detail}`);
        return null;
      }
      const sourceName = get().agents[agentId]?.name ?? "agent";
      get().notify(`forked ${sourceName}'s output`);
      get().requestFocus(result.forked_agent_id);
      return result.forked_agent_id;
    } catch (error) {
      clear();
      get().notify(`fork output failed — ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  },
  forkConversation: async (agentId, goal, includeTerminal, beforeSeq, checkpointEventId) => {
    if (!daemon.client) { get().notify("daemon offline"); return null; }
    set((st) => ({ forkOutputStates: { ...st.forkOutputStates, [agentId]: { startedAt: Date.now() } } }));
    const clear = () => set((st) => {
      const forkOutputStates = { ...st.forkOutputStates };
      delete forkOutputStates[agentId];
      return { forkOutputStates };
    });
    try {
      const result = await daemon.client.forkConversation(agentId, goal, includeTerminal, beforeSeq, checkpointEventId);
      clear();
      if (!result.success || !result.forked_agent_id) {
        const detail = (result.error || result.output || "unknown error").replace(/\s+/g, " ").trim();
        get().notify(`conversation fork failed — ${detail.length > 240 ? `${detail.slice(0, 240)}…` : detail}`);
        return null;
      }
      const sourceName = get().agents[agentId]?.name ?? "agent";
      get().notify(result.fork_mode === "provider_exact"
        ? `forked ${sourceName}'s conversation with exact provider history`
        : `forked ${sourceName}'s conversation with a context seed`);
      get().requestFocus(result.forked_agent_id);
      return result.forked_agent_id;
    } catch (error) {
      clear();
      get().notify(`conversation fork failed — ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  },
  notify: (text) => {
    if (!text) {
      set({ notice: text });
      return;
    }
    const current = get();
    const id = current.notificationSeq + 1;
    const at = Date.now();
    const notificationLog = [...current.notificationLog, { id, text, at }].slice(-current.notificationHistoryLimit);
    persistCanvasValue(NOTIFICATION_LOG_KEY, current.canvasId, { seq: id, entries: notificationLog });
    set({
      notice: text,
      notificationSeq: id,
      notices: current.notificationBubbles ? [...current.notices, { id, text, at }].slice(-4) : current.notices,
      notificationLog,
    });
  },
  dismissNotice: (id) => set((s) => ({ notices: s.notices.filter((n) => n.id !== id) })),
  dismissTerminalError: (agentId) => set((s) => {
    if (!s.terminalErrors[agentId]) return s;
    const terminalErrors = { ...s.terminalErrors };
    delete terminalErrors[agentId];
    return { terminalErrors };
  }),
  repoTree: (dir) => {
    daemon.client?.repoTree(dir);
  },
  repoRead: (dir, path) => {
    daemon.client?.repoRead(dir, path);
  },
  repoWrite: (dir, path, text, baseText) => {
    set({ notice: null });
    daemon.client?.repoWrite(dir, path, text, baseText);
  },
  studioDocNow: (boardId) => daemon.client?.studioDoc(boardId ?? get().activeBoard),
  closeStudioDoc: () => set({ studioDoc: null }),
  pendingSpawnPos: null,
  setPendingSpawnPos: (p) => set({ pendingSpawnPos: p }),
  pendingSpawnPositions: {},
  setSpawnPositionForName: (name, pos) => set((s) => ({ pendingSpawnPositions: { ...s.pendingSpawnPositions, [name]: pos } })),
  setAgentChain: (workspaceId, chain) => {
    const ws = get().workspaces[workspaceId];
    if (!ws) return;
    set({ workspaces: { ...get().workspaces, [workspaceId]: { ...ws, agent_chain: chain } } });
    daemon.client?.setAgentChain(workspaceId, chain);
  },
  artifactCreate: async (kind, title, path, text) => {
    if (!daemon.client || !get().connected) return false;
    return await daemon.client.artifactCreate(get().activeBoard ?? undefined, kind, title, path, text);
  },
  artifactDelete: (artifactId) => daemon.client?.artifactDelete(artifactId),
  memoryWrite: async (nodeId, text) => {
    if (!daemon.client) {
      get().notify("error — Canvas is offline; project memory was not saved.");
      return false;
    }
    try {
      await daemon.client.memoryWrite(nodeId, text);
      set((st) => ({ memories: { ...st.memories, [nodeId]: text } }));
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      get().notify(`error — project memory was not saved: ${detail}`);
      return false;
    }
  },
  memoryCardsRead: (scopeId) => daemon.client?.memoryCardsRead(scopeId),
  memoryCardsWrite: async (scopeId, cards) => {
    if (!daemon.client) {
      get().notify("error — Canvas is offline; memory cards were not saved.");
      return false;
    }
    try {
      await daemon.client.memoryCardsWrite(scopeId, cards);
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      get().notify(`error — memory cards were not saved: ${detail}`);
      return false;
    }
  },

  createWorkspace: (name, repo) => daemon.client?.createWorkspace(name, repo, get().activeBoard),

  delegate: (from, name, command, task, permission, position, boardId, requestId, initialInput, purpose, workspaceId) => {
    const correlationId = requestId ?? `delegate-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    rememberDelegationRequest(correlationId, { from, name, task, position, purpose });
    const nameKey = name.toLowerCase();
    const reservation = pendingAgentNames.get(nameKey);
    if (reservation) pendingAgentNames.set(nameKey, { ...reservation, requestId: correlationId, expiresAt: Date.now() + DELEGATION_REQUEST_TTL_MS });
    if (!daemon.client?.delegate(from, name, command, task, ".", workspaceId, permission, undefined, boardId, initialInput, correlationId)) {
      takeDelegationRequest(correlationId);
      clearPendingAgentName(name, correlationId);
      return false;
    }
    return true;
  },

  kill: (agentId) => {
    if (!daemon.client) { get().notify("daemon offline"); return false; }
    return daemon.client.confirmDestructive(agentId, "kill");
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
    const name = `${a.name.replace(/-next(-\d+)?$/, "")}-next`;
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
    if (!daemon.client) { get().notify("daemon offline"); return; }
    daemon.client.respawnAgent(agentId);
    get().notify(`respawning ${a.name} in its worktree`);
  },

  decideAcpPermission: async (agentId, permissionId, optionId, kind) => {
    if (!get().acpPermissionBridgeSupported || !get().connected) return false;
    const request = get().acpApprovals[agentId]?.find((item) => item.permission_id === permissionId);
    const option = request?.options.find((item) => item.option_id === optionId);
    if (!request || !option || option.kind !== kind) {
      get().notify("That ACP permission option is no longer available");
      return false;
    }
    const key = acpPermissionKey(agentId, permissionId);
    if (get().acpPermissionRequests[key]) return false;
    set((s) => ({ acpPermissionRequests: { ...s.acpPermissionRequests, [key]: { optionId } } }));
    if (!(await daemon.client?.decideAcpPermission(agentId, permissionId, optionId, kind))) {
      set((s) => {
        if (s.acpPermissionRequests[key]?.optionId !== optionId) return {};
        const { [key]: _drop, ...acpPermissionRequests } = s.acpPermissionRequests;
        return { acpPermissionRequests };
      });
      return false;
    }
    return true;
  },

  cancelAcpPermission: async (agentId, permissionId) => {
    if (!get().acpPermissionBridgeSupported || !get().connected) return false;
    if (!get().acpApprovals[agentId]?.some((item) => item.permission_id === permissionId)) {
      get().notify("That ACP permission is no longer pending");
      return false;
    }
    const key = acpPermissionKey(agentId, permissionId);
    if (get().acpPermissionRequests[key]) return false;
    set((s) => ({ acpPermissionRequests: { ...s.acpPermissionRequests, [key]: { cancel: true } } }));
    if (!(await daemon.client?.cancelAcpPermission(agentId, permissionId))) {
      set((s) => {
        if (!s.acpPermissionRequests[key]?.cancel) return {};
        const { [key]: _drop, ...acpPermissionRequests } = s.acpPermissionRequests;
        return { acpPermissionRequests };
      });
      return false;
    }
    return true;
  },

  approveInput: async (agentId) => {
    const acpRequest = firstAcpApproval(get().acpApprovals, agentId);
    if (acpRequest) {
      get().notify("Choose the provider's exact permission option");
      return false;
    }
    if (get().approvalAckSupported) {
      if (!get().connected || get().approvalRequests[agentId]) return false;
      set((s) => ({ approvalRequests: { ...s.approvalRequests, [agentId]: "approve" } }));
      if (!(await daemon.client?.approveInput(agentId))) {
        set((s) => {
          if (s.approvalRequests[agentId] !== "approve") return {};
          const { [agentId]: _drop, ...approvalRequests } = s.approvalRequests;
          return { approvalRequests };
        });
        return false;
      }
      return true;
    }
    if (!(await daemon.client?.approveInput(agentId))) return false;
    const next = { ...get().approvals };
    delete next[agentId];
    set({ approvals: next });
    return true;
  },

  denyInput: async (agentId) => {
    const acpRequest = firstAcpApproval(get().acpApprovals, agentId);
    if (acpRequest) {
      get().notify("Choose the provider's exact permission option");
      return false;
    }
    if (get().approvalAckSupported) {
      if (!get().connected || get().approvalRequests[agentId]) return false;
      set((s) => ({ approvalRequests: { ...s.approvalRequests, [agentId]: "deny" } }));
      if (!(await daemon.client?.denyInput(agentId))) {
        set((s) => {
          if (s.approvalRequests[agentId] !== "deny") return {};
          const { [agentId]: _drop, ...approvalRequests } = s.approvalRequests;
          return { approvalRequests };
        });
        return false;
      }
      return true;
    }
    if (!(await daemon.client?.denyInput(agentId))) return false;
    const next = { ...get().approvals };
    delete next[agentId];
    set({ approvals: next });
    return true;
  },

  approveAlways: async (agentId) => {
    const acpRequest = firstAcpApproval(get().acpApprovals, agentId);
    if (acpRequest) {
      get().notify("Choose the provider's exact permission option");
      return false;
    }
    const sent = await get().approveInput(agentId);
    if (!sent) {
      get().notify("approval failed — reconnect and try again");
      return false;
    }
    const permissionSent = await (daemon.client?.setPermission(agentId, "auto") ?? false);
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

  setPermission: (agentId, permission) => daemon.client?.setPermission(agentId, permission),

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
    const { canvasId, edges, dismissedReturns } = get();
    const toDismiss = Object.values(edges).filter((edge) => edge.state === "returned" && !Object.hasOwn(dismissedReturns, edge.id));
    if (!toDismiss.length) return;
    const next = { ...dismissedReturns, ...Object.fromEntries(toDismiss.map(({ id }) => [id, true as const])) };
    persistCanvasValue(DISMISSED_RETURNS_KEY, canvasId, next);
    set({ dismissedReturns: next });
  },

  moveNode: (agentId, x, y, recordHistory = true) => {
    const entity = layoutEntityForId(get(), agentId, get().activeBoard);
    const before = readLayoutPoint(get(), entity);
    set((s) => ({
      positions: { ...s.positions, [agentId]: { x, y } },
    }));
    daemon.client?.moveNode(agentId, x, y);
    // Gather/undo reposition many cards as one atomic operation; only a
    // deliberate manual move belongs in Cmd+Z card-move history.
    if (recordHistory) {
      get().recordLayoutTransaction("move", "card move", [{
        entity,
        before,
        after: before ? { ...before, x, y } : { x, y },
      }]);
    }
  },

  bumpFont: (delta) => {
    const termFont = Math.min(22, Math.max(9, get().termFont + Math.trunc(delta)));
    localStorage.setItem("cv-term-font", String(termFont));
    set({ termFont });
  },

  requestView: () => set((s) => ({ viewCmdN: s.viewCmdN + 1 })),

  clearDone: () => {
    if (!get().connected) {
      get().notify("daemon offline — reconnect before clearing finished agents");
      return 0;
    }
    const board = get().activeBoard;
    const { agents } = get();
    const next = { ...agents };
    let n = 0;
    for (const [id, a] of Object.entries(agents))
      if (a.status === "exited" && (a.board_id ?? "main") === board) {
        // Forget daemon-side too — otherwise the next snapshot resurrects
        // every dead agent the client just forgot.
        daemon.client?.confirmDestructive(id, "forget");
        delete next[id];
        n++;
      }
    if (n) {
      // Their canvas terminal cards go too — the PTY is gone.
      const tn = { ...(get().termNodes[board] ?? {}) };
      let touched = false;
      for (const id of Object.keys(tn)) {
        if (id.startsWith("term-") && !next[id.slice(5)]) {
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

  createAutomation: (a) => daemon.client?.createAutomation(a),
  runAutomation: (automationId) => daemon.client?.runAutomation(automationId),
  deleteAutomation: (automationId) => daemon.client?.deleteAutomation(automationId),
  setAutomationEnabled: (automationId, enabled) => daemon.client?.setAutomationEnabled(automationId, enabled),
  setGuardrails: (patch) => {
    const g = { ...get().guardrails, ...patch };
    saveGuardrails(g);
    set({ guardrails: g });
  },
  setShortcutBinding: (id, combo) => {
    if (isReservedShortcutCombo(combo) || findShortcutConflict(get().shortcutBindings, id, combo)) return false;
    const shortcutBindings = { ...get().shortcutBindings, [id]: combo };
    localStorage.setItem(SHORTCUT_STORAGE_KEY, JSON.stringify(shortcutBindings));
    set({ shortcutBindings });
    return true;
  },
  resetShortcutBindings: () => {
    const shortcutBindings = { ...DEFAULT_SHORTCUT_BINDINGS };
    localStorage.setItem(SHORTCUT_STORAGE_KEY, JSON.stringify(shortcutBindings));
    set({ shortcutBindings });
  },
  createLoop: (l) => daemon.client?.createLoop(l),
  deleteLoop: (loopId) => daemon.client?.deleteLoop(loopId),
  setLoopEnabled: (loopId, enabled) => daemon.client?.setLoopEnabled(loopId, enabled),
  runLoop: (loopId) => daemon.client?.runLoop(loopId),
  pauseAll: (boardId) => daemon.client?.pauseAll(boardId),
  resumeAll: (boardId) => daemon.client?.resumeAll(boardId),
  pauseAgent: (agentId) => daemon.client?.pauseAgent(agentId),
  continueAgent: (agentId) => daemon.client?.continueAgent(agentId),



  // The composer writes the command straight into each wired console's
  // PTY — like speaking to each terminal at once (Symvibe's "Command N").
  // It also understands "spawn two codex / three reviewers": every spawn
  // is a delegation edge from the orchestrator, so the new agent lands
  // already wired (the cable IS the delegation).
  watchTaskStart: (id, prompt) => {
    const { agents, canvasId } = get();
    const key = threadKeyForCanvas(canvasId);
    if (!agents[id] || activeReplyWatches.has(id)) return;
    watchReply(get, (text, agentId) => set(s => dexReplyPatch(s, key, text, agentId)),
      id, agents[id].name, undefined, prompt, 0);
  },
  threadLog: [],
  navRequest: null,
  ghCounts: {},
  requestNav: (key) => set((s) => ({ navRequest: { key, n: (s.navRequest?.n ?? 0) + 1 } })),
  edgeDetail: null,
  setEdgeDetail: (id) => set({ edgeDetail: id }),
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
  minimapVisible: localStorage.getItem("cv-minimap-visible") !== "false",
  setMinimapVisible: (visible) => {
    localStorage.setItem("cv-minimap-visible", String(visible));
    set({ minimapVisible: visible });
  },
  spawnOpen: false,
  setSpawnOpen: (v) => set(v ? { spawnOpen: v } : { spawnOpen: v, pendingSpawnPos: null }),
  focusSpawn: () => set({ spawnOpen: true }),
  chromeHidden: false,
  toggleChrome: () => set((s) => ({ chromeHidden: !s.chromeHidden })),
  commandDockOpen: localStorage.getItem("cv-command-dock") === "true",
  toggleCommandDock: () => {
    const previousDockOpen = get().commandDockOpen;
    const previousViewport = get().viewportRect;
    const previousWidth = typeof window === "undefined" ? 0 : window.innerWidth;
    const commandDockOpen = !previousDockOpen;
    localStorage.setItem("cv-command-dock", String(commandDockOpen));
    set({ commandDockOpen });
    const wasDocked = previousDockOpen && !get().chromeHidden && previousWidth >= 900;
    const isDocked = commandDockOpen && !get().chromeHidden && previousWidth >= 900;
    if (!wasDocked && !isDocked) get().fitPanelsToViewport(previousViewport, previousWidth, previousDockOpen);
  },
  setCommandDockOpen: (commandDockOpen) => {
    const previousDockOpen = get().commandDockOpen;
    if (previousDockOpen === commandDockOpen) return;
    const previousViewport = get().viewportRect;
    const previousWidth = typeof window === "undefined" ? 0 : window.innerWidth;
    localStorage.setItem("cv-command-dock", String(commandDockOpen));
    set({ commandDockOpen });
    const wasDocked = previousDockOpen && !get().chromeHidden && previousWidth >= 900;
    const isDocked = commandDockOpen && !get().chromeHidden && previousWidth >= 900;
    if (!wasDocked && !isDocked) get().fitPanelsToViewport(previousViewport, previousWidth, previousDockOpen);
  },
  rightRailLane: 136,
  setRightRailLane: (rightRailLane) => {
    if (Math.abs(get().rightRailLane - rightRailLane) < 1) return;
    set({ rightRailLane });
  },
  zoomN: { dir: 0, n: 0 },
  zoomPct: 100,
  zoomOnScroll: localStorage.getItem("cv-zoom-on-scroll") === "true",
  setZoomOnScroll: (enabled) => {
    localStorage.setItem("cv-zoom-on-scroll", String(enabled));
    set({ zoomOnScroll: enabled });
  },
  leftDragAction: localStorage.getItem("cv-left-drag-action") === "pan" ? "pan" : "select",
  setLeftDragAction: (action) => {
    if (action !== "select" && action !== "pan") return;
    localStorage.setItem("cv-left-drag-action", action);
    set({ leftDragAction: action });
  },
  viewportZoom: 1,
  requestZoom: (dir) => set((s) => ({ zoomN: { dir, n: s.zoomN.n + 1 } })),
  termRequest: null,
  requestTerm: (id, name) =>
    set((s) => ({ termRequest: { id, name, n: (s.termRequest?.n ?? 0) + 1 } })),
  focusNode: null,
  requestFocus: (id) =>
    set((s) => ({ focusNode: { id, n: (s.focusNode?.n ?? 0) + 1 } })),
  planFocus: null,
  requestPlanFocus: (taskId) =>
    set((s) => ({ planFocus: { taskId, n: (s.planFocus?.n ?? 0) + 1 } })),

  /** Symvibe's THREAD — the built-in board commander. Deterministic
   * intent parsing; falls back to quickRequest for local commands. */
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

  submitInstruction: async (agentId, bytes) => {
    const client = daemon.client;
    if (!client) return "rejected";
    try {
      const state = get();
      const agent = state.agents[agentId];
      const structured = agent?.session?.capabilities?.input === "acp_prompt" || (state.acpPromptInputSupported && agent?.command?.trimStart().startsWith("acp:") === true);
      const payload = structured
        ? bytes
        : (() => {
            const withEnter = new Uint8Array(bytes.length + 1);
            withEnter.set(bytes);
            withEnter[bytes.length] = 13;
            return withEnter;
          })();
      if (state.coordinatorInputAckSupported && state.canvasId) {
        const boardId = agent?.board_id ?? state.activeBoard ?? "main";
        const receipt = await client.coordinatorInput(
          agentId,
          state.canvasId,
          boardId,
          payload,
          undefined,
          structured ? "prompt_text" : "terminal_pty",
        );
        return receipt.status;
      }
      if (structured) return "rejected";
      // Native accepts the write asynchronously. Legacy WebSocket only confirms enqueue.
      const accepted = "submitPtyInput" in client
        ? await client.submitPtyInput(agentId, payload)
        : client.ptyInput(agentId, payload);
      return accepted ? "written" : "rejected";
    } catch {
      return "rejected";
    }
  },
  sendInput: (agentId, bytes) => daemon.client?.ptyInput(agentId, bytes) ?? false,
  resizePty: (agentId, cols, rows) => {
    const state = get();
    const size = { cols, rows };
    const ptySize = { ...state.ptySize, [agentId]: size };
    const requestId = uuidV4();
    const pendingPtyResize = { ...state.pendingPtyResize, [agentId]: { ...size, requestId } };
    const current = daemon.client;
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
      // The close event can lag the socket's real state. A resize attempted in
      // that gap is rejected by the transport even though the store still says
      // connected; keep the board-level copy so the replacement client replays
      // it instead of losing the geometry with the dead socket.
      set({ offlinePtyResizes: { ...get().offlinePtyResizes, [agentId]: size } });
      return;
    } else if (isTauri()) {
      // In Tauri the successful command response confirms Rust applied it.
      // The WebSocket path must wait for the server's request-id ACK.
      const pendingPtyResize = { ...get().pendingPtyResize };
      delete pendingPtyResize[agentId];
      set({ pendingPtyResize });
    }
  },

  requestTranscript: (agentId) => daemon.client?.transcript(agentId),
}));

setCanvasStorageWarningHook(() =>
  useBoard.getState().notify("browser storage is full — canvas changes are only saved in this tab until space is freed"),
);

// Dev-only handle for console debugging — never shipped to Tauri prod usage.
if (import.meta.env.DEV) {
  (window as unknown as { useBoard?: typeof useBoard }).useBoard = useBoard;
}
