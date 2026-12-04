import { create } from "zustand";
import { createConnectionSlice, getDaemonClient, getPendingCanvasClient, TOKEN } from "./board-connect";
import { createDexSlice } from "./board-dex";
import type { SessionDescriptor, SnapshotMemoryCard } from "../daemon/client";
import { isTauri } from "../daemon/tauriClient";
import type { AgentStatus, StatusSource } from "../board/types";
import { PANEL_META } from "../components/panelMeta";
import { ptyBufferCursor, ptyBufferWindow, recordPtyBuffer } from "../board/ptyBufferMeta";
import { hasDirtyVaultPins, saveVaultDraftEditors, saveVaultDraftsBeforeUnmount, vaultDraftSavers } from "../board/vaultDraftRegistry";
import { initialNodes } from "../board/mockData";
import { planGatherLayout, type GatherRect } from "./gatherLayout";
import { DELEGATION_REQUEST_TTL_MS, rememberDelegationRequest, takeDelegationRequest } from "./delegationRequests";
import { describeAgentCommands } from "../agentChoices";
import {
  createVaultSlice,
  invalidateVaultReads,
  vaultSessionNow,
} from "./board-vault";
export { vaultPinMutationKey } from "./board-vault";

const DEX_MAX_PARALLEL_AGENTS = 8;

const DEX_HELP =
  [
    "Agents: @<agent> <msg> · @all <msg> · check/focus <agent> · approve/deny <agent>",
    `Run: spawn <cli> [task <text>] · parallel <N> <cli> <task> (up to ${DEX_MAX_PARALLEL_AGENTS} agents)`,
    "Control: kill <agent|all> · pause/resume <agent|all> · resume session <agent>",
    "Boards: switch to/board <name> · new board <name> · apply/save preset <name> · status · dossier/summary",
    "Canvas: open <panel> · fit view · gather · undo · hide/show chrome · bigger/smaller text · close panels · clear done",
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
    `Panels: open <name> — ${Object.keys(DEX_PANEL_ALIASES).sort().join(", ")}`,
    `CLIs: ${describeAgentCommands()}`,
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
};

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
  usage?: { input_tokens: number; output_tokens: number } | null;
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
  const beforeEnd = sentAtEnd ?? Math.max(
    ptyBufferWindow(before)?.end ?? 0,
    ptyBufferCursor(agentId) ?? 0,
    initial?.output_bytes ?? 0,
  );
  const collect = () => {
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

type ThreadLine = { role: "you" | "thread"; text: string; agentId?: string };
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
        (line.agentId === undefined || typeof line.agentId === "string"),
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

function canvasStorageKey(baseKey: string, canvasId: string | null | undefined) {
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
): ThreadLine[] {
  const progressUpdate = role === "thread" && agentId && /^… .*: still monitoring\b/.test(text);
  const retained = progressUpdate
    ? log.filter((line) => !(
        line.role === "thread" &&
        line.agentId === agentId &&
        /^… .*: still monitoring\b/.test(line.text)
      ))
    : log;
  const next = [...retained.slice(-(MAX_THREAD_LINES - 1)), { role, text, agentId }];
  try {
    const { serialized } = serializeThreadLogForStorage(next);
    if (storageKey) localStorage.setItem(storageKey, serialized);
  } catch {
    /* storage full — keep it in memory */
  }
  return next;
}

function dexReplyPatch(state: BoardState, originKey: string | null, text: string, agentId?: string) {
  if (originKey && originKey !== threadKeyForCanvas(state.canvasId)) {
    logLine(loadThreadLog(originKey), "thread", text, agentId, originKey);
    return state;
  }
  return { threadLog: logLine(state.threadLog, "thread", text, agentId, originKey) };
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
  { id: "supervised", label: "Supervised", hint: "approve every command + edit" },
  { id: "auto_accept", label: "Auto accept edits", hint: "edits apply silently, commands still ask" },
  { id: "auto", label: "Auto", hint: "agent decides, you review at the end" },
  { id: "full", label: "Full access", hint: "no prompts" },
] as const;

export type BoardState = {
  connected: boolean;
  /** Whether the connected daemon can freeze/resume PTY child processes. */
  processSuspendSupported: boolean;
  /** Whether the daemon confirms approval/denial before clearing pending gates. */
  approvalAckSupported: boolean;
  /** A client exists and is waiting for its first snapshot (canvas identity included). */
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
  /** Opaque identity of the SQLite canvas backing this snapshot. */
  canvasId: string | null;
  cliIdentities: Record<string, { account?: string | null; model?: string | null; source?: string | null }>;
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
  spawn: (name: string, command: string, workspaceId?: string, permission?: string, accountId?: string, initialInput?: string) => boolean;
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
  clearDone: () => number;
  /** Local short-request router (Deska-style): runs instant commands
   * client-side — no agent spawn, no token spend. Returns feedback text. */
  quickRequest: (text: string) => string | Promise<string>;
  /** THREAD — the board-commander chat log + intent runner. */
  threadLog: ThreadLine[];
  threadSend: (text: string) => void;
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
  sysNotify,
  persistCanvasValue,
  loadCanvasValue,
  loadThreadLogForCanvas,
  loadOrchestratorsForCanvas,
  loadLedgerForCanvas,
  normalizeSavedShapes,
  logLine,
  threadKeyForCanvas,
  DISMISSED_RETURNS_KEY,
};

const dexSliceDeps = {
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
  connected: false,
  processSuspendSupported: !/^win/i.test(navigator.platform),
  approvalAckSupported: false,
  // Don't allow create actions in the brief render before the initial daemon
  // snapshot establishes the active canvas/board identity.
  snapshotPending: Boolean(TOKEN) || isTauri(),
  agents: {},
  activityLines: {},
  boards: { main: "Main" },
  activeBoard: "main",
  edges: {},
  dismissedReturns: {},
  workspaces: {},
  repoUrl: null,
  canvasId: null,
  cliIdentities: {},
  accounts: {},
  memories: {},
  memoryCards: {},
  digest: null,
  digestBoardId: null,
  notice: null,
  notices: [],
  terminalErrors: {},
  repoEntriesByDir: {},
  repoFiles: {},
  repoFileVersions: {},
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
    if (persist && pos) daemon.client?.moveNode(id, pos.x, pos.y);
  },
  orchSizes: (() => {
    try { return JSON.parse(localStorage.getItem("cv-orchsizes") ?? "{}"); } catch { return {}; }
  })(),
  resizeOrchestrator: (id, w, h, persist = true, boardId = get().activeBoard, pos) => {
    const next = { ...get().orchSizes, [`${boardId}:${id}`]: { w: Math.max(292, w), h: Math.max(190, h) } };
    if (persist) localStorage.setItem("cv-orchsizes", JSON.stringify(next));
    set({ orchSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (persist && pos) daemon.client?.moveNode(id, pos.x, pos.y);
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
    if (persist && pos) daemon.client?.moveNode(id, pos.x, pos.y);
  },
  workspaceSizes: {},
  resizeWorkspace: (id, w, h, pos) => {
    const next = { ...get().workspaceSizes, [id]: { w: Math.max(520, w), h: Math.max(320, h) } };
    persistCanvasValue("cv-workspacesizes", get().canvasId, next);
    set({ workspaceSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (pos) daemon.client?.moveNode(id, pos.x, pos.y);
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
    return daemon.client.createBoard(name);
  },

  pendingBoardCopy: null,
  duplicateBoard: () => {
    if (!daemon.client) { get().notify("daemon offline"); return; }
    const src = get().activeBoard;
    set({ pendingBoardCopy: { src } });
    daemon.client.createBoard(`${get().boards[src] ?? src} copy`);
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
  deleteBoard: (boardId) => daemon.client?.deleteBoard(boardId),
  deleteEdge: (edgeId) => daemon.client?.deleteDelegation(edgeId),
  deleteWorkspace: (workspaceId) => daemon.client?.deleteWorkspace(workspaceId),
  diffTexts: {},
  requestDiff: (agentId) => daemon.client?.diffDetail(agentId),

  spawn: (name, command, workspaceId, permission, accountId, initialInput) => {
    if (!daemon.client) {
      get().notify("daemon offline — can't spawn; reconnect and try again");
      return false;
    }
    if (!daemon.client.spawnAgent(name, command, ".", workspaceId, permission, get().activeBoard, accountId, initialInput)) return false;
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
  webNodeAdd: (url) => {
    const board = get().activeBoard;
    const id = `web-${Math.random().toString(16).slice(2, 10)}`;
    set((st) => ({
      webNodes: { ...st.webNodes, [board]: { ...(st.webNodes[board] ?? {}), [id]: url } },
    }));
    const next = get().webNodes;
    persistCanvasValue("cv-webnodes", get().canvasId, next);
    daemon.client?.moveNode(id, 300 + Math.random() * 200, 140 + Math.random() * 160);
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
    daemon.client?.setAgentChain(workspaceId, chain);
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
  anchors: (() => {
    try { return JSON.parse(localStorage.getItem("cv-anchors") ?? "{}"); } catch { return {}; }
  })(),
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
    rememberDelegationRequest(correlationId, { from, name, position, purpose });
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

  approveInput: async (agentId) => {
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
    set((s) => ({
      positions: { ...s.positions, [agentId]: { x, y } },
      // Gather/undo reposition many cards as one atomic operation; only a
      // deliberate manual move belongs in Cmd+Z card-move history.
      ...(recordHistory ? { moveHistory: [...s.moveHistory.slice(-49), { id: agentId, prev: s.positions[agentId] }] } : {}),
    }));
    daemon.client?.moveNode(agentId, x, y);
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
    if (last.prev) daemon.client?.moveNode(last.id, last.prev.x, last.prev.y);
    set({ positions: next, moveHistory: moveHistory.slice(0, -1) });
    return true;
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
  createLoop: (l) => daemon.client?.createLoop(l),
  deleteLoop: (loopId) => daemon.client?.deleteLoop(loopId),
  setLoopEnabled: (loopId, enabled) => daemon.client?.setLoopEnabled(loopId, enabled),
  runLoop: (loopId) => daemon.client?.runLoop(loopId),
  pauseAll: (boardId) => daemon.client?.pauseAll(boardId),
  resumeAll: (boardId) => daemon.client?.resumeAll(boardId),
  pauseAgent: (agentId) => daemon.client?.pauseAgent(agentId),
  continueAgent: (agentId) => daemon.client?.continueAgent(agentId),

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
        daemon.client?.moveNode(a.id, r.x, r.y);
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

  sendInput: (agentId, bytes) => daemon.client?.ptyInput(agentId, bytes) ?? false,
  resizePty: (agentId, cols, rows) => {
    const state = get();
    const size = { cols, rows };
    const ptySize = { ...state.ptySize, [agentId]: size };
    const requestId = crypto.randomUUID();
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

// Dev-only handle for console debugging — never shipped to Tauri prod usage.
if (import.meta.env.DEV) {
  (window as unknown as { useBoard?: typeof useBoard }).useBoard = useBoard;
}
