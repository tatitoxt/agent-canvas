import { uuidV4 } from "../lib/uuid";
import { taskCommand, taskPrompt } from "./canvasTask";
import { besideTask } from "./spawnLayout";
import { dispatchVaultResults } from "./vaultSearchResults";
import { CanvasClient, type AcpPermissionRequest, type ServerMsg, type SessionDescriptor } from "../daemon/client";
import { bootstrapToken } from "../lib/bootstrapToken";
import { isTauri, TauriCanvasClient } from "../daemon/tauriClient";
import { replayedPtyBytes } from "../board/ptyAccounting";
import { resetPtyBufferWindow, seedPtyBufferWindow } from "../board/ptyBufferMeta";
import { resetScreen } from "../board/ptyScreen";
import { saveVaultDraftEditors, vaultDraftEditors, vaultDraftSavers } from "../board/vaultDraftRegistry";
import { takeDelegationRequest, takeLegacyDelegationRequest } from "./delegationRequests";
import {
  failPendingVaultReads,
  invalidateVaultReads,
  pendingVaultListingState,
  pendingVaultReadState,
  vaultPinRead,
  vaultSessionNow,
} from "./board-vault";
import type { BoardState, LiveAgent, LiveEdge } from "./board";
import { coordinatorInputInFlight, forgetCoordinatorReceipt, markCoordinatorUnconfirmed, pendingCoordinatorReceipts, takeCoordinatorInputWatch } from "./coordinatorRequests";
import type { SnapshotCoordinatorInput } from "../daemon/client";
import { migratePendingPlanUiCanvas } from "./planUi";

type DaemonTransport = CanvasClient | TauriCanvasClient;

export const TOKEN = bootstrapToken();

let client: DaemonTransport | null = null;
let pendingCanvasClient: DaemonTransport | null = null;
let pendingActivity: Record<string, string> = {};
let activityFlush: ReturnType<typeof setTimeout> | null = null;

export function getDaemonClient(): DaemonTransport | null {
  return client;
}

export function getPendingCanvasClient(): DaemonTransport | null {
  return pendingCanvasClient;
}

type ConnectionSet = (partial: Partial<BoardState> | ((state: BoardState) => Partial<BoardState>)) => void;
type ConnectionGet = () => BoardState;

type Point = { x: number; y: number };
type Rect = { x: number; y: number; w: number; h: number };

function releaseFailedBotSpawn(get: ConnectionGet, transport: DaemonTransport | null, name: string) {
  for (const [boardId, nodes] of Object.entries(get().panelNodes)) {
    for (const [panelId, panel] of Object.entries(nodes)) {
      const task = panel.task;
      if (!task?.bot || task.run !== name) continue;
      void transport?.bots(boardId, {
        kind: "release",
        bot_id: task.bot.id,
        ticket: task.ticket,
        task_id: panelId,
        run: name,
      }).then((result) => {
        if (!result || transport !== getDaemonClient()) return;
        window.dispatchEvent(new Event("cv-bot-runs-changed"));
        const live = get();
        const current = live.panelNodes[boardId]?.[panelId]?.task;
        // spawn_failed is a server-side pre-launch verdict. Once the release
        // RPC itself is confirmed, restoring the draft is safe even when the
        // atomic launch already audited its reservation as terminally failed.
        if (current?.run === name && !current.agentId) {
          live.updateCanvasTask(panelId, { ...current, run: undefined, started: undefined, agentId: undefined });
          live.notify(result.reminder_restored
            ? "Could not start the bot task. The reminder is due again."
            : "Could not start the bot task. The draft was restored.");
        }
      }).catch(() => undefined);
      return;
    }
  }
}

type ConnectionSliceDeps = {
  clearPendingAgentName: (name: string, requestId?: string) => void;
  pendingAccts: Map<string, string>;
  pendingPtyChunks: Map<string, Uint8Array[]>;
  ptySkipBytes: Map<string, number>;
  getAgentSpawnPositions: (
    count: number,
    viewport: { left: number; top: number; right: number; bottom: number } | null,
    occupied: Rect[],
    size?: { w: number; h: number },
    origin?: Point | null,
  ) => Point[];
  DEFAULT_AGENT_CARD_SIZE: { w: number; h: number };
  AGENT_CARD_GAP: number;
  sysNotify: (title: string, body: string, focusId?: string, kind?: "approval" | "return") => void;
  persistCanvasValue: <T>(baseKey: string, canvasId: string | null | undefined, value: T) => boolean;
  loadCanvasValue: <T>(baseKey: string, canvasId: string | null, previousCanvasId: string | null, current: T, mergePendingValues?: (restored: T, pending: T) => T) => T;
  loadThreadLogForCanvas: (canvasId: string | null, previousCanvasId: string | null, currentLog: BoardState["threadLog"]) => BoardState["threadLog"];
  loadOrchestratorsForCanvas: (canvasId: string | null, previousCanvasId: string | null, current: BoardState["orchestrators"]) => BoardState["orchestrators"];
  loadLedgerForCanvas: (canvasId: string | null, previousCanvasId: string | null, current: BoardState["acctLedger"]) => BoardState["acctLedger"];
  loadNotificationCenterForCanvas: (
    canvasId: string | null,
    previousCanvasId: string | null,
    current: { seq: number; entries: BoardState["notificationLog"] },
    maxEntries?: number,
  ) => { seq: number; entries: BoardState["notificationLog"] };
  normalizeSavedShapes: (raw: BoardState["shapes"]) => BoardState["shapes"];
  logLine: (log: BoardState["threadLog"], role: BoardState["threadLog"][number]["role"], text: string, agentId?: string, storageKey?: string | null, metadata?: Pick<BoardState["threadLog"][number], "coordinatorReceiptId">) => BoardState["threadLog"];
  threadKeyForCanvas: (canvasId: string | null | undefined) => string | null;
  DISMISSED_RETURNS_KEY: string;
  DISMISSED_RECOVERY_BACKUPS_KEY: string;
};

function groupAcpApprovals(requests: AcpPermissionRequest[]): Record<string, AcpPermissionRequest[]> {
  const grouped: Record<string, AcpPermissionRequest[]> = {};
  for (const request of requests) {
    const queue = grouped[request.agent_id] ?? [];
    if (!queue.some((item) => item.permission_id === request.permission_id)) queue.push(request);
    grouped[request.agent_id] = queue;
  }
  return grouped;
}


function acpPermissionDecisionText(decision: string): string {
  if (decision.startsWith("selected:")) {
    const kind = decision.split(":")[1];
    if (kind === "allow_once") return "allowed once";
    if (kind === "allow_always") return "allowed always";
    if (kind === "reject_once") return "rejected once";
    if (kind === "reject_always") return "rejected always";
    return "resolved";
  }
  if (decision === "cancelled") return "cancelled";
  if (decision === "session_closed") return "closed with the session";
  if (decision.startsWith("response_failed:")) return "response failed";
  return decision;
}

function acpApprovalLine(queue: AcpPermissionRequest[] | undefined): string | undefined {
  const first = queue?.[0];
  if (!first) return undefined;
  const suffix = queue.length > 1 ? ` (+${queue.length - 1} more)` : "";
  return `ACP permission: ${first.title}${suffix}`;
}

function restoreCoordinatorReceipts(
  log: BoardState["threadLog"],
  canvasId: string,
  receipts: SnapshotCoordinatorInput[],
  approvals: Record<string, string>,
  logLine: ConnectionSliceDeps["logLine"],
  threadKeyForCanvas: ConnectionSliceDeps["threadKeyForCanvas"],
) {
  const storageKey = threadKeyForCanvas(canvasId);
  const byId = new Map(receipts.map((receipt) => [receipt.request_id, receipt]));
  for (const request of pendingCoordinatorReceipts(canvasId)) {
    const { requestId, agentId, boardId, label } = request;
    const receipt = byId.get(requestId);
    const status = receipt?.agent_id === agentId && receipt.board_id === boardId ? receipt.status : "pending";
    let message: string | null = null;
    let newlyReportedUnconfirmed = false;
    switch (status) {
      case "written":
        message = `${label}: input queued by Canvas before reopening. Open the terminal to check the result.`;
        break;
      case "held": {
        const detail = approvals[agentId]
          ? "Review the current approval in the terminal."
          : "The earlier approval is no longer available. Check the terminal before retrying.";
        message = `${label}: input was held for approval before reopening. ${detail}`;
        break;
      }
      case "denied":
        message = `${label}: input denied by the agent's policy before reopening.`;
        break;
      case "rejected":
        message = `${label}: input rejected before reopening.`;
        break;
      default:
        if (request.unconfirmedReported !== true && !coordinatorInputInFlight(canvasId, agentId)) {
          message = `${label}: delivery unconfirmed after reopening. Check the terminal before retrying.`;
          newlyReportedUnconfirmed = true;
        }
    }
    if (!message) continue;
    if (!log.some((line) => line.coordinatorReceiptId === requestId && line.text === message)) {
      log = logLine(log, "thread", message, agentId, storageKey, { coordinatorReceiptId: requestId });
    }
    if (status === "pending") {
      if (newlyReportedUnconfirmed) markCoordinatorUnconfirmed(canvasId, requestId);
    } else {
      forgetCoordinatorReceipt(canvasId, requestId);
    }
  }
  return log;
}

function workspaceSpawnPlacement(
  state: BoardState,
  agentId: string,
  workspaceId: string,
  size: { w: number; h: number },
  gap: number,
): { x: number; y: number; row: number } | null {
  const stepY = size.h + gap;
  const siblings = Object.values(state.agents)
    .filter((a) => a.id !== agentId && a.workspace_id === workspaceId)
    .map((agent, index) => ({ agent, index }))
    .sort((a, b) => (a.agent.seenAt ?? 0) - (b.agent.seenAt ?? 0) || a.index - b.index)
    .map(({ agent }) => agent);
  const occupied = siblings.map((a, index) => {
    const explicit = state.positions[a.id];
    const position = explicit ?? { x: 24, y: 64 + index * stepY };
    return {
      ...position,
      w: state.agentSizes[a.id]?.w ?? size.w,
      h: state.agentSizes[a.id]?.h ?? size.h,
    };
  });
  const fits = (x: number, y: number) => !occupied.some((r) =>
    x < r.x + r.w + 18 && x + size.w + 18 > r.x && y < r.y + r.h + 18 && y + size.h + 18 > r.y,
  );
  for (let row = 0; row < 200; row += 1) {
    const candidate = { x: 24, y: 64 + row * stepY, row };
    if (fits(candidate.x, candidate.y)) return candidate;
  }
  return null;
}

export function createConnectionSlice(set: ConnectionSet, get: ConnectionGet, deps: ConnectionSliceDeps): Pick<BoardState, "connect"> {
  const {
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
  } = deps;
  return {
  connect: (token: string) => {
    const t = token || TOKEN;
    // A client whose socket already closed is dead weight — drop it so a
    // manual "connect" click (or the auto-reconnect timer) can retry.
    if (client && client.isClosed()) client = null;
    if (client || pendingCanvasClient || (!t && !isTauri())) return;
    let deferredCanvasEvents: Array<() => void> | null = null;
    let canvasSwitchVetoed = false;
    const pendingSessionUpdates = new Map<string, SessionDescriptor>();
    set({ snapshotPending: true });
    const handlers = {
      onControl: (msg: ServerMsg, draftsSaved = false) => {
        if (canvasSwitchVetoed || (client !== connection && pendingCanvasClient !== connection)) return;
        if (deferredCanvasEvents) {
          deferredCanvasEvents.push(() => handlers.onControl(msg));
          return;
        }
        const { agents, edges } = get();
        switch (msg.type) {
          case "notice":
            get().notify(msg.message);
            break;
          case "spawn_failed":
            clearPendingAgentName(msg.name);
            get().notify(`${msg.name}: ${msg.message}`);
            releaseFailedBotSpawn(get, connection, msg.name);
            break;
          case "bots_changed":
            window.dispatchEvent(new Event("cv-bot-runs-changed"));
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
            clearPendingAgentName(msg.name);
            set({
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
                  private: msg.private === true,
                  session: pendingSessionUpdates.get(msg.agent_id) ?? msg.session ?? null,
                },
              },
            });
            pendingSessionUpdates.delete(msg.agent_id);
            const launch = Object.values(get().panelNodes[msg.board_id ?? "main"] ?? {})
              .find(n => n.task && n.task.run === msg.name && (n.task.bot ? true : taskCommand(n.task) === msg.command))?.task;
            if (launch && !launch.agentId) get().watchTaskStart(msg.agent_id, taskPrompt(launch));
            if (launch?.bot) window.dispatchEvent(new Event("cv-bot-runs-changed"));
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
              get().moveNode(msg.agent_id, pSpawn.x, pSpawn.y, false);
            }
            const namedSpawn = get().pendingSpawnPositions[msg.name];
            if (namedSpawn) {
              const pendingSpawnPositions = { ...get().pendingSpawnPositions };
              delete pendingSpawnPositions[msg.name];
              set({ pendingSpawnPositions });
              get().moveNode(msg.agent_id, namedSpawn.x, namedSpawn.y, false);
            }
            // Workspace children need a frozen birth position. Their implicit
            // fallback is a vertical stack, so a child inserted after an
            // explicitly-positioned sibling otherwise reuses row zero and lands
            // exactly on top of it (the fork-output audit caught this).
            if (!pSpawn && !namedSpawn && msg.workspace_id && !get().positions[msg.agent_id]) {
              const st = get();
              const spot = workspaceSpawnPlacement(st, msg.agent_id, msg.workspace_id, DEFAULT_AGENT_CARD_SIZE, AGENT_CARD_GAP);
              if (spot) {
                const wsSize = st.workspaceSizes[msg.workspace_id] ?? { w: 900, h: 540 };
                const neededHeight = 100 + (spot.row + 1) * (DEFAULT_AGENT_CARD_SIZE.h + AGENT_CARD_GAP);
                if (neededHeight > wsSize.h) {
                  get().resizeWorkspace(msg.workspace_id, Math.max(wsSize.w, 520), neededHeight, undefined, false);
                }
                get().moveNode(msg.agent_id, spot.x, spot.y, false);
              }
            }
            // An unclaimed loose spawn also needs a stable birth position;
            // the viewport-relative fallback otherwise re-evaluates on every
            // board recompute and can teleport the card during PTY flushes.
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
              const task = Object.values(st.panelNodes[spawnBoard] ?? {}).find(n =>
                n.task && n.task.run === msg.name && taskCommand(n.task) === msg.command);
              const spot = (task && besideTask(task, occupied)) ?? getAgentSpawnPositions(1, st.viewportRect, occupied)[0];
              if (spot) get().moveNode(msg.agent_id, spot.x, spot.y, false);
            }
            get().queueOnboardingHint("spawn");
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
            // Agents and plan tasks of the dead workspace are detached but stay
            // on the board. The daemon retires scoped keys at the same time.
            const agents = { ...get().agents };
            for (const a of Object.values(agents)) {
              if (a.workspace_id === msg.workspace_id) {
                agents[a.id] = { ...a, workspace_id: null };
              }
            }
            const planTasks = { ...get().planTasks };
            for (const [id, task] of Object.entries(planTasks)) {
              if (task.workspace_id === msg.workspace_id) {
                planTasks[Number(id)] = { ...task, workspace_id: null, task_key: null };
              }
            }
            set({ workspaces: rest, agents, planTasks });
            break;
          }
          case "board_created": {
            set({
              boards: { ...get().boards, [msg.board_id]: msg.name },
            });
            const pendingActivation = get().pendingBoardActivation;
            if (pendingActivation?.name === msg.name) {
              set({ pendingBoardActivation: null });
              if (Date.now() - pendingActivation.at < 120_000) void get().setActiveBoard(msg.board_id);
            }
            // duplicateBoard queued a client-side copy: clone the source
            // board's shapes/notes/panels/web cards into the new board.
            const dup = get().pendingBoardCopy;
            if (dup) {
              set({ pendingBoardCopy: null });
              const src = dup.src;
              const dst = msg.board_id;
              // Cards with unique identities must be duplicated under fresh ids.
              // Sharing an id across boards couples the flat position map and can
              // make a later move/size write overwrite the other copy. Singleton
              // panels keep their semantic ids; they already are one-per-board.
              const idMap = new Map<string, string>();
              const remapId = (id: string) => {
                const unique = id.startsWith("panel-task-") || /^(shape|card|md|web)-/.test(id);
                if (!unique) return id;
                let next = idMap.get(id);
                if (!next) {
                  const prefix = id.startsWith("panel-task-") ? "panel-task" : id.split("-")[0];
                  next = `${prefix}-${uuidV4()}`;
                  idMap.set(id, next);
                }
                return next;
              };
              const cloneCards = <T,>(all: Record<string, Record<string, T>>, key: string, transform?: (value: T, id: string) => T) => {
                const copied: Record<string, T> = {};
                for (const [oldId, value] of Object.entries(all[src] ?? {})) {
                  const id = remapId(oldId);
                  copied[id] = transform ? transform(value, id) : value;
                }
                const next = { ...all, [dst]: { ...(all[dst] ?? {}), ...copied } };
                persistCanvasValue(key, get().canvasId, next);
                return next;
              };
              const shapes = cloneCards(get().shapes, "cv-shapes", (shape, id) => ({ ...shape, id }));
              const mdNodes = cloneCards(get().mdNodes, "cv-mdnodes");
              const mdNodeVaults = cloneCards(get().mdNodeVaults, "cv-mdnode-vaults");
              const mdNodeSizes = { ...get().mdNodeSizes };
              for (const [oldId, id] of idMap) {
                const size = mdNodeSizes[`${src}:${oldId}`] ?? mdNodeSizes[oldId];
                if (size && oldId.startsWith("md-")) mdNodeSizes[`${dst}:${id}`] = { ...size };
              }
              persistCanvasValue("cv-mdnodesizes", get().canvasId, mdNodeSizes);
              const panelNodes = cloneCards(get().panelNodes, "cv-panelnodes", (panel, id) => {
                if (!id.startsWith("panel-task-") || !panel.task) return panel;
                // A copied task is a copy of the draft, not another handle to
                // the original run/worktree (agents intentionally stay behind).
                const { run: _run, started: _started, agentId: _agentId, ticket: _ticket, ...draft } = panel.task;
                return { ...panel, task: draft };
              });
              const webNodes = cloneCards(get().webNodes, "cv-webnodes");
              const webNodeSizes = { ...get().webNodeSizes };
              for (const [oldId, id] of idMap) {
                const size = webNodeSizes[`${src}:${oldId}`];
                if (size && oldId.startsWith("web-")) webNodeSizes[`${dst}:${id}`] = { ...size };
              }
              persistCanvasValue("cv-webnodesizes", get().canvasId, webNodeSizes);
              // positions is a flat id → {x,y} map: copy the entries for the
              // cards we just cloned so they land in the same spots.
              const positions = { ...get().positions };
              const copyPosition = (oldId: string) => {
                const id = remapId(oldId);
                if (positions[oldId]) positions[id] = { ...positions[oldId] };
              };
              for (const id of [
                ...Object.keys(get().shapes[src] ?? {}),
                ...Object.keys(get().mdNodes[src] ?? {}),
                ...Object.keys(get().panelNodes[src] ?? {}),
                ...Object.keys(get().webNodes[src] ?? {}),
              ]) copyPosition(id);
              set({ shapes, mdNodes, mdNodeVaults, mdNodeSizes, panelNodes, webNodes, webNodeSizes, positions });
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
            if (get().activeBoard === msg.board_id) {
              patch.activeBoard = "main";
              try {
                const u = new URL(location.href);
                u.searchParams.set("board", "main");
                history.replaceState(null, "", u);
              } catch { /* file:// or odd embeds */ }
            }
            set(patch);
            break;
          }
          case "diff_detail":
            set({
              diffTexts: { ...get().diffTexts, [msg.agent_id]: msg.diff },
              diffVersions: { ...get().diffVersions, [msg.agent_id]: (get().diffVersions[msg.agent_id] ?? 0) + 1 },
            });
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
              const planTasks = { ...get().planTasks };
              for (const [id, task] of Object.entries(planTasks)) {
                if (task.workspace_id === msg.node_id) {
                  planTasks[Number(id)] = { ...task, board_id: msg.board_id };
                }
              }
              set({
                workspaces: {
                  ...get().workspaces,
                  [msg.node_id]: { ...w, board_id: msg.board_id },
                },
                planTasks,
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
              const previousStatus = agents[msg.agent_id].status;
              if (msg.status === "exited") {
                const pendingPtyResize = { ...get().pendingPtyResize };
                delete pendingPtyResize[msg.agent_id];
                set({ pendingPtyResize });
                // Bot executions derive their review state from process exits.
                // Refresh immediately rather than letting Inbox/badge lag the
                // fifteen-second operator poll.
                window.dispatchEvent(new Event("cv-bot-runs-changed"));
              }
              if ((msg.status === "done" || msg.status === "exited") && previousStatus !== "done" && previousStatus !== "exited") {
                get().queueOnboardingHint("complete");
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
          case "usage":
            if (agents[msg.agent_id]) {
              set({ agents: { ...get().agents, [msg.agent_id]: { ...get().agents[msg.agent_id], usage: msg.usage } } });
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
                    pathDetails: msg.path_details,
                    branch: msg.branch ?? agents[msg.agent_id].branch,
                  },
                },
              });
            }
            break;
          case "needs_approval": {
            set({ approvals: { ...get().approvals, [msg.agent_id]: msg.line } });
            const name = get().agents[msg.agent_id]?.name ?? msg.agent_id;
            sysNotify(`${name} needs approval`, "Review the pending command in Inbox.", msg.agent_id, "approval");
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
            const heldWatch = get().canvasId
              ? takeCoordinatorInputWatch(get().canvasId!, msg.agent_id)
              : undefined;
            if (msg.approved) heldWatch?.startWatch();
            heldWatch?.resolve?.(msg.approved ? "approved" : "denied");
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
            if (!msg.pending && get().canvasId) {
              takeCoordinatorInputWatch(get().canvasId!, msg.agent_id)?.resolve?.("unconfirmed");
            }
            get().notify(msg.message);
            break;
          }
          case "acp_permission_needed": {
            const request = msg.request;
            set((s) => {
              const current = s.acpApprovals[request.agent_id] ?? [];
              const queue = [
                ...current.filter((item) => item.permission_id !== request.permission_id),
                request,
              ].slice(-32);
              const acpApprovals = { ...s.acpApprovals, [request.agent_id]: queue };
              const line = acpApprovalLine(queue);
              return {
                acpApprovals,
                approvals: line ? { ...s.approvals, [request.agent_id]: line } : s.approvals,
              };
            });
            const name = get().agents[request.agent_id]?.name ?? request.agent_id;
            sysNotify(`${name} needs tool approval`, request.title, request.agent_id, "approval");
            break;
          }
          case "acp_permission_resolved": {
            const key = `${msg.agent_id}:${msg.permission_id}`;
            const current = get().acpApprovals[msg.agent_id] ?? [];
            const resolved = current.find((item) => item.permission_id === msg.permission_id);
            const queue = current.filter((item) => item.permission_id !== msg.permission_id);
            const acpApprovals = { ...get().acpApprovals };
            if (queue.length) acpApprovals[msg.agent_id] = queue;
            else delete acpApprovals[msg.agent_id];
            const approvals = { ...get().approvals };
            const nextLine = acpApprovalLine(queue);
            if (nextLine) approvals[msg.agent_id] = nextLine;
            else delete approvals[msg.agent_id];
            const acpPermissionRequests = { ...get().acpPermissionRequests };
            delete acpPermissionRequests[key];
            set({ acpApprovals, approvals, acpPermissionRequests });
            if (resolved) {
              const name = get().agents[msg.agent_id]?.name ?? msg.agent_id;
              set((s) => ({ threadLog: logLine(s.threadLog, "thread", `ACP permission ${acpPermissionDecisionText(msg.decision)} for ${name}: ${resolved.title}`, msg.agent_id, threadKeyForCanvas(s.canvasId)) }));
            }
            break;
          }
          case "acp_permission_decision_failed": {
            const key = `${msg.agent_id}:${msg.permission_id}`;
            const acpPermissionRequests = { ...get().acpPermissionRequests };
            delete acpPermissionRequests[key];
            const current = get().acpApprovals[msg.agent_id] ?? [];
            let queue = current;
            if (!msg.pending) queue = current.filter((item) => item.permission_id !== msg.permission_id);
            const acpApprovals = { ...get().acpApprovals };
            if (queue.length) acpApprovals[msg.agent_id] = queue;
            else delete acpApprovals[msg.agent_id];
            const approvals = { ...get().approvals };
            const nextLine = acpApprovalLine(queue);
            if (nextLine) approvals[msg.agent_id] = nextLine;
            else delete approvals[msg.agent_id];
            set({ acpPermissionRequests, acpApprovals, approvals });
            const name = get().agents[msg.agent_id]?.name ?? msg.agent_id;
            set((s) => ({ threadLog: logLine(s.threadLog, "thread", `ACP permission decision failed for ${name}: ${msg.message}`, msg.agent_id, threadKeyForCanvas(s.canvasId)) }));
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
              : takeLegacyDelegationRequest(msg.from, childName);
            const matchedRequestId = msg.request_id ?? (
              pending && "requestId" in pending && typeof pending.requestId === "string"
                ? pending.requestId
                : undefined
            );
            if (matchedRequestId) clearPendingAgentName(childName, matchedRequestId);
            if (pending?.position) get().moveNode(msg.to, pending.position.x, pending.position.y, false);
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
              ) }));
            }
            break;
          }
          case "delegation_already_accepted": {
            const pending = takeDelegationRequest(msg.request_id);
            const name = pending?.name ?? msg.to;
            clearPendingAgentName(name, msg.request_id);
            if (pending?.position) get().moveNode(msg.to, pending.position.x, pending.position.y, false);
            if (!edges[msg.edge_id]) {
              set({
                edges: {
                  ...edges,
                  [msg.edge_id]: {
                    id: msg.edge_id,
                    from: msg.from,
                    to: msg.to,
                    task: pending?.task ?? "",
                    created_at: new Date().toISOString(),
                    state: "delegated",
                  },
                },
              });
            }
            const detail = `Delegation for ${name} was already accepted as ticket ${msg.edge_id}.`;
            if (get().orchestrators[msg.from]) {
              set((s) => ({ threadLog: logLine(s.threadLog, "thread", detail, msg.to, threadKeyForCanvas(s.canvasId)) }));
            }
            get().notify(detail);
            break;
          }
          case "delegation_dispatch_uncertain": {
            const pending = takeDelegationRequest(msg.request_id);
            const name = pending?.name ?? msg.name;
            clearPendingAgentName(name, msg.request_id);
            const detail = `Dispatch for ${name} is unconfirmed. ${msg.message} Check the board before sending a new request.`;
            if (get().orchestrators[msg.from]) {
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
            const name = pending?.name ?? msg.name;
            clearPendingAgentName(name, msg.request_id);
            const from = pending?.from ?? msg.from;
            const orchestrator = get().orchestrators[from];
            if (orchestrator) {
              set((s) => ({ threadLog: logLine(s.threadLog, "thread", `parallel worker ${name} failed to start: ${msg.message}`, undefined, threadKeyForCanvas(s.canvasId)) }));
            }
            get().notify(`could not start ${name}: ${msg.message}`);
            break;
          }
          case "result": {
            const edge = edges[msg.edge_id];
            if (edge) {
              const to = get().agents[edge.to]?.name ?? edge.to;
              sysNotify(`${to} returned`, "Open Inbox to review the result.", edge.to, "return");
              const orchestrator = get().orchestrators[edge.from];
              if (orchestrator) {
                set((s) => ({ threadLog: logLine(
                  s.threadLog,
                  "thread",
                  `parallel worker ${to} returned: ${msg.summary || "completed"}${msg.files ? ` (${msg.files} changed file${msg.files === 1 ? "" : "s"})` : ""}`,
                  edge.to,
                  threadKeyForCanvas(s.canvasId),
                ) }));
              }
              set({
                edges: {
                  ...edges,
                  [msg.edge_id]: {
                    ...edge,
                    result: msg.summary,
                    files: msg.files,
                    state: "returned",
                  },
                },
              });
            }
            break;
          }
          case "delegation_failed": {
            const edge = edges[msg.edge_id];
            if (edge) {
              const orchestrator = get().orchestrators[edge.from];
              if (orchestrator) {
                const name = get().agents[edge.to]?.name ?? edge.to;
                set((s) => ({ threadLog: logLine(
                  s.threadLog,
                  "thread",
                  `parallel worker ${name} failed before returning a result`,
                  edge.to,
                  threadKeyForCanvas(s.canvasId),
                ) }));
              }
              set({
                edges: {
                  ...edges,
                  [msg.edge_id]: { ...edge, state: "failed" },
                },
              });
            }
            break;
          }
          case "plan_tasks_changed": {
            const planTasks = { ...get().planTasks };
            for (const [id, task] of Object.entries(planTasks)) {
              if (task.board_id === msg.board_id) delete planTasks[Number(id)];
            }
            for (const task of msg.tasks) planTasks[task.id] = task;
            set({ planTasks });
            break;
          }
          case "session_updated": {
            const agents = get().agents;
            const agent = agents[msg.agent_id];
            if (agent) {
              set({
                agents: {
                  ...agents,
                  [msg.agent_id]: {
                    ...agent,
                    session: msg.session,
                  },
                },
              });
            } else {
              // ACP startup classification can win the race against the spawn
              // announcement because the runtime/control-plane writers are
              // separate. Hold it only until that agent's Spawned arrives.
              pendingSessionUpdates.set(msg.agent_id, msg.session);
            }
            break;
          }
          case "thread_changed":
            set({
              threadRevisions: {
                ...get().threadRevisions,
                [msg.agent_id]: (get().threadRevisions[msg.agent_id] ?? 0) + 1,
              },
            });
            break;
          case "snapshot": {
            const snapshotCanvasId = msg.canvas_id ?? null;
            const { canvasId: previousCanvasId, activeBoard, panelNodes } = get();
            const changingCanvas = snapshotCanvasId !== previousCanvasId;
            if (changingCanvas && !draftsSaved) {
              const ids = Object.entries(panelNodes[activeBoard] ?? {})
                .filter(([, node]) => node.panel === "vault").map(([id]) => id);
              const editors = [...vaultDraftSavers.values()].filter((editor) => ids.includes(editor.panelId));
              if (editors.some((editor) => editor.draft() !== null)) {
                const session = vaultSessionNow();
                const isCurrent = () => pendingCanvasClient === connection && vaultSessionNow() === session &&
                  get().canvasId === previousCanvasId && get().activeBoard === activeBoard;
                // The replacement connection can acknowledge Vault writes, but
                // its board events must follow the snapshot, not mutate the old canvas.
                deferredCanvasEvents = [];
                pendingCanvasClient = connection;
                client = null;
                set({ connected: false });
                const veto = () => {
                  canvasSwitchVetoed = true;
                  get().notify("Canvas switch canceled; the Vault draft is still open. Copy it before reloading, or reconnect to the original canvas.");
                  if (connection instanceof CanvasClient) connection.close();
                  else {
                    connection.dispose();
                    handlers.onClose();
                  }
                };
                void saveVaultDraftEditors(editors, isCurrent).then((release) => {
                  const events = deferredCanvasEvents;
                  deferredCanvasEvents = null;
                  try {
                    if (pendingCanvasClient !== connection) return;
                    if (!release || !isCurrent()) {
                      veto();
                      return;
                    }
                    pendingCanvasClient = null;
                    client = connection;
                    handlers.onControl(msg, true);
                    for (const dispatch of events ?? []) dispatch();
                    if (client === connection) {
                      set({ connected: true });
                      if (get().vaultDir) get().vaultList(get().vaultDir);
                    }
                  } finally {
                    release?.();
                  }
                }, () => {
                  deferredCanvasEvents = null;
                  if (pendingCanvasClient === connection) veto();
                });
                return;
              }
            }
            if (changingCanvas) {
              invalidateVaultReads();
              if (snapshotCanvasId && previousCanvasId === null) migratePendingPlanUiCanvas(snapshotCanvasId);
            }
            const agents = Object.fromEntries(
              msg.agents.map((a) => [
                a.agent_id,
                {
                  id: a.agent_id,
                  name: a.name,
                  command: a.command,
                  permission: a.permission ?? "supervised",
                  status: a.status as LiveAgent["status"],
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
                  repo: a.repo || undefined,
                  session: a.session ?? null,
                  output_bytes: a.output_bytes,
                  usage: a.usage,
                  restored: true,
                  resumable: a.resumable ?? false,
                  private: a.private === true,
                  files: a.files ?? 0,
                  paths: a.paths ?? [],
                  pathDetails: a.path_details,
                  branch: a.branch ?? undefined,
                },
              ]),
            );
            const pendingPtyResize = Object.fromEntries(
              Object.entries(get().pendingPtyResize).filter(([agentId]) => agents[agentId]),
            );
            const accounts = Object.fromEntries(
              (msg.accounts ?? []).map((a) => [a.account_id, a]),
            );
            const artifacts = Object.fromEntries(
              (msg.artifacts ?? []).map((a) => [a.artifact_id, a]),
            );
            const planTasks = Object.fromEntries(
              (msg.plan_tasks ?? []).map((task) => [task.id, task]),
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
                  result: d.result ?? undefined,
                  files: d.files,
                  state: d.state as LiveEdge["state"],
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
            const notificationCenter = loadNotificationCenterForCanvas(snapshotCanvasId, previousCanvasId, {
              seq: get().notificationSeq,
              entries: get().notificationLog,
            }, get().notificationHistoryLimit);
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
            const ptyBuffers = { ...get().ptyBuffers };
            ptySkipBytes.clear();
            for (const a of msg.agents) {
              ptySkipBytes.set(a.agent_id, replayedPtyBytes(a.output_bytes));
              pendingPtyChunks.delete(a.agent_id);
              if (a.status === "exited") continue;
              delete ptyBuffers[a.agent_id];
              resetPtyBufferWindow(a.agent_id);
              const replayBytes = replayedPtyBytes(a.output_bytes);
              seedPtyBufferWindow(a.agent_id, Math.max(0, (a.output_bytes ?? 0) - replayBytes));
              resetScreen(a.agent_id);
              get().ptyListeners[a.agent_id]?.forEach((cb) => cb(null));
            }
            set({
              botAccess: isTauri() || msg.bot_access === true,
              snapshotPending: false,
              agents,
              pendingPtyResize,
              ptyBuffers,
              positions,
              ...(changingCanvas ? { moveHistory: [], redoHistory: [] } : {}),
              edges,
              dismissedReturns: loadCanvasValue(DISMISSED_RETURNS_KEY, snapshotCanvasId, previousCanvasId, get().dismissedReturns),
              notificationLog: notificationCenter.entries,
              notificationSeq: notificationCenter.seq,
              workspaces,
              approvals: msg.approvals ?? {},
              acpApprovals: groupAcpApprovals(msg.acp_approvals ?? []),
              approvalRequests: {},
              acpPermissionRequests: {},
              approvalAckSupported: msg.features?.includes("approval_ack") ?? false,
              coordinatorInputAckSupported: msg.features?.includes("coordinator_input_ack") ?? false,
              acpPromptInputSupported: msg.features?.includes("acp_prompt_input") ?? false,
              acpPermissionBridgeSupported: msg.features?.includes("acp_permission_bridge") ?? false,
              agentThreadsSupported: msg.features?.includes("agent_threads") ?? false,
              planTaskLaunchSupported: msg.features?.includes("plan_task_launch") ?? false,
              botAtomicLaunchSupported: msg.features?.includes("bot_atomic_launch") ?? false,
              botRunReviewSupported: msg.features?.includes("bot_run_review_cancel") ?? false,
              planTaskDependencyEditSupported: msg.features?.includes("plan_task_dependency_edit") ?? false,
              planTaskDependencyCasSupported: msg.features?.includes("plan_task_dependency_cas") ?? false,
              repoUrl: msg.repo_url ?? null,
              gitAvailability: msg.git_availability ?? "missing",
              canvasId: snapshotCanvasId,
              recoveryBackupFile: snapshotCanvasId && typeof msg.recovery_backup_file === "string"
                && /^board\.db\.corrupt-[0-9]+(?:-[0-9]+)?$/.test(msg.recovery_backup_file)
                ? msg.recovery_backup_file
                : null,
              dismissedRecoveryBackups: loadCanvasValue(
                DISMISSED_RECOVERY_BACKUPS_KEY, snapshotCanvasId, previousCanvasId,
                snapshotCanvasId ? get().dismissedRecoveryBackups : {},
              ) ?? {},
              threadLog: (() => {
                const loaded = loadThreadLogForCanvas(snapshotCanvasId, previousCanvasId, get().threadLog);
                return snapshotCanvasId && msg.features?.includes("coordinator_input_recovery")
                  ? restoreCoordinatorReceipts(loaded, snapshotCanvasId, msg.coordinator_input_receipts ?? [], msg.approvals ?? {}, logLine, threadKeyForCanvas)
                  : loaded;
              })(),
              orchestrators: loadOrchestratorsForCanvas(snapshotCanvasId, previousCanvasId, get().orchestrators),
              webNodes: loadCanvasValue("cv-webnodes", snapshotCanvasId, previousCanvasId, get().webNodes),
              webNodeSizes: loadCanvasValue("cv-webnodesizes", snapshotCanvasId, previousCanvasId, get().webNodeSizes),
              previewUrls: loadCanvasValue("cv-previewurls", snapshotCanvasId, previousCanvasId, get().previewUrls) ?? {},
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
              cliAvailability: msg.cli_availability ?? null,
              automations,
              loops,
              boards: { main: "Main", ...boards },
              accounts,
              notes,
              artifacts,
              planTasks,
              ...(tnTouched ? { termNodes } : {}),
            });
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
              if (hit && hit !== get().activeBoard) {
                get().setActiveBoard(hit, changingCanvas);
              } else if (!hit && previousCanvasId === null && get().activeBoard === "main") {
                try {
                  const u = new URL(location.href);
                  u.searchParams.set("board", "main");
                  history.replaceState(null, "", u);
                } catch { /* file:// or odd embeds */ }
              }
            }
            break;
          }
          case "studio_doc_md":
            set({ studioDoc: msg.text });
            break;
          case "vault_listing":
            const listing = pendingVaultListingState();
            if (listing) {
              if (listing.dir === msg.dir && connection instanceof CanvasClient && !connection.supportsVaultListResult) {
                listing.finish(msg.entries);
              }
            } else if (msg.dir === get().vaultDir) {
              set((state) => ({
                vaultEntries: msg.entries,
                ...(!state.vaultListing || state.vaultListing.dir === msg.dir ? { vaultListing: { dir: msg.dir, status: "ready" } } : {}),
              }));
            }
            break;
          case "vault_list_result":
            const listResult = pendingVaultListingState();
            if (listResult?.id === msg.request_id && listResult.dir === msg.dir) {
              listResult.finish(msg.entries, msg.error);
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
            if (msg.dir === get().vaultDir) {
              set({ vaultHits: msg.hits });
              dispatchVaultResults(msg);
            }
            break;
          case "vault_graph": {
            if (msg.dir !== get().vaultDir) break;
            const bridge = get().obsidianBridge;
            const heartbeat = bridge?.state?.heartbeatAt ? Date.parse(bridge.state.heartbeatAt) : Number.NaN;
            const bridgeFresh = Boolean(
              bridge?.dir === msg.dir &&
              bridge.state &&
              bridge.state.protocol === 1 &&
              bridge.state.reason !== "unloaded" &&
              Number.isFinite(heartbeat) &&
              Date.now() - heartbeat < 14_000,
            );
            if (!bridgeFresh) set({ vaultGraph: { nodes: msg.nodes, edges: msg.edges } });
            break;
          }
          case "vault_discovered":
            set({ vaultKnown: msg.vaults });
            break;
          case "obsidian_bridge_installed": {
            if (msg.dir === get().vaultDir) {
              const previous = get().obsidianBridge?.dir === msg.dir ? get().obsidianBridge : null;
              set({
                obsidianBridge: {
                  dir: msg.dir,
                  installed: true,
                  version: msg.version,
                  state: previous?.state ?? null,
                  graph: previous?.graph ?? null,
                  outbox: previous?.outbox ?? [],
                },
              });
              get().obsidianBridgeStatus();
              get().notify("Canvas Bridge files installed. Enable it in Obsidian → Settings → Community plugins; if already enabled, toggle it off/on or restart Obsidian.");
            }
            break;
          }
          case "obsidian_bridge_status": {
            if (msg.dir !== get().vaultDir) break;
            const previousAcks = new Set((get().obsidianBridge?.outbox ?? []).map((ack) => ack.id));
            const freshErrors = (msg.outbox ?? []).filter((ack) => {
              if (ack.ok || previousAcks.has(ack.id)) return false;
              const at = ack.at ? Date.parse(ack.at) : Number.NaN;
              return !Number.isFinite(at) || Date.now() - at < 30_000;
            });
            const freshSyncs = (msg.outbox ?? []).filter((ack) => {
              if (!ack.ok || ack.type !== "sync_now" || previousAcks.has(ack.id)) return false;
              const at = ack.at ? Date.parse(ack.at) : Number.NaN;
              return !Number.isFinite(at) || Date.now() - at < 30_000;
            });
            const snapshot = {
              dir: msg.dir,
              installed: msg.installed,
              version: msg.version ?? null,
              state: msg.state ?? null,
              graph: msg.graph ?? null,
              outbox: msg.outbox ?? [],
            };
            const heartbeat = msg.state?.heartbeatAt ? Date.parse(msg.state.heartbeatAt) : Number.NaN;
            const bridgeFresh = Boolean(
              msg.state &&
              msg.state.protocol === 1 &&
              msg.state.reason !== "unloaded" &&
              Number.isFinite(heartbeat) &&
              Date.now() - heartbeat < 14_000,
            );
            const previousGraph = get().obsidianBridge?.graph;
            const graphChanged = Boolean(
              msg.graph &&
              (!previousGraph || msg.graph.updatedAt !== previousGraph.updatedAt),
            );
            const previousActiveFile = get().obsidianBridge?.state?.activeFile ?? null;
            const activeFile = bridgeFresh ? msg.state?.activeFile ?? null : null;
            const activeFileChanged = Boolean(activeFile && activeFile !== previousActiveFile);
            const previousVaultEvent = get().obsidianBridge?.state?.lastVaultEvent;
            const vaultEvent = msg.state?.lastVaultEvent;
            const isNewVaultEvent = Boolean(
              bridgeFresh &&
              vaultEvent?.at &&
              (!previousVaultEvent ||
                previousVaultEvent.at !== vaultEvent.at ||
                previousVaultEvent.kind !== vaultEvent.kind ||
                previousVaultEvent.path !== vaultEvent.path ||
                previousVaultEvent.oldPath !== vaultEvent.oldPath),
            );
            set((state) => {
              const patch: Partial<BoardState> = { obsidianBridge: snapshot };
              if (msg.graph && bridgeFresh && graphChanged) {
                patch.vaultGraph = {
                  nodes: [...new Set([...state.vaultEntries.filter((entry) => entry.toLowerCase().endsWith(".md")), ...msg.graph.nodes])],
                  edges: msg.graph.edges,
                };
              }
              return patch;
            });
            if (activeFileChanged && activeFile && get().obsidianFollow && get().vaultFile?.path !== activeFile) {
              const currentPath = get().vaultFile?.path;
              const dirty = vaultDraftEditors(msg.dir, currentPath).some((editor) => editor.draft() !== null);
              if (dirty) {
                get().notify("Obsidian follow kept the current note open because it has unsaved changes.");
              } else {
                void get().vaultOpenNote(activeFile);
              }
            }
            if (isNewVaultEvent && vaultEvent?.path) {
              // The plugin sees official-Obsidian vault events before the next
              // manual refresh. Structural events refresh listings; modify
              // events only reload content, so active typing in Obsidian does
              // not make Canvas rescan the whole vault every few seconds.
              if (vaultEvent.kind !== "modify") get().vaultList(msg.dir);
              if (vaultEvent.kind === "modify") {
                if (get().vaultFile?.path === vaultEvent.path) void get().vaultRead(vaultEvent.path, false);
                if (get().mdContents[vaultEvent.path] !== undefined && get().vaultFile?.path !== vaultEvent.path) {
                  get().vaultPeek(vaultEvent.path);
                }
              }
            }
            for (const ack of freshSyncs) {
              if (ack.result?.synced === true) get().notify("Obsidian metadata synced");
            }
            for (const ack of freshErrors) {
              get().notify(`Obsidian Bridge command failed: ${ack.error ?? "unknown error"}`);
            }
            break;
          }
          case "obsidian_bridge_command_queued":
            break;
          case "vault_file":
            if (msg.dir && msg.dir !== get().vaultDir) break;
            set((s) => ({ mdContents: { ...s.mdContents, [msg.path]: msg.text } }));
            break;
          case "vault_file_changed": {
            if (msg.dir && msg.dir !== get().vaultDir) break;
            const state = get();
            // Large writes invalidate by reference instead of broadcasting the
            // whole note. Refresh only content this client already cares about;
            // other boards/clients do not pay the markdown transfer cost.
            if (state.vaultFile?.path === msg.path || state.vaultFileRequestPath === msg.path) {
              void state.vaultRead(msg.path, false);
            } else if (state.mdContents[msg.path] !== undefined) {
              state.vaultPeek(msg.path);
            }
            break;
          }
          case "vault_read_result": {
            const read = pendingVaultReadState();
            if (read?.id === msg.request_id && read.dir === msg.dir && read.path === msg.path) {
              read.finish(msg.text, msg.error);
            }
            const pinRead = vaultPinRead(msg.request_id);
            if (pinRead?.dir === msg.dir && pinRead.path === msg.path) pinRead.finish(msg.text, msg.error);
            break;
          }
          case "vault_peeked":
            if (msg.dir && msg.dir !== get().vaultDir) break;
            set({ mdContents: { ...get().mdContents, [msg.path]: msg.text } });
            break;
          case "vault_asset_data": {
            if (msg.dir && msg.dir !== get().vaultDir) break;
            const previous = get().vaultAssets[msg.path];
            if (previous?.startsWith("blob:")) URL.revokeObjectURL(previous);
            const value = msg.encoding === "url" ? msg.data : `data:${msg.mime};base64,${msg.data}`;
            set({ vaultAssets: { ...get().vaultAssets, [msg.path]: value } });
            break;
          }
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
              const id = msg.agent_id;
              const agent = get().agents[id];
              const linked = agent && Object.values(get().panelNodes[agent.board_id ?? "main"] ?? {})
                .some(n => n.task?.agentId === id || n.task?.run === agent.name);
              set(st => ({
                terminalErrors: { ...st.terminalErrors, [id]: msg.message },
                ...(linked ? { threadLog: logLine(st.threadLog, "thread", "Terminal error: " + msg.message,
                  id, threadKeyForCanvas(st.canvasId)) } : {}),
              }));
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
          default:
            break;
        }
      },
      onPty: (agentId: string, bytes: Uint8Array) => {
        if (canvasSwitchVetoed || (client !== connection && pendingCanvasClient !== connection)) return;
        if (deferredCanvasEvents) deferredCanvasEvents.push(() => handlers.onPty(agentId, bytes));
        else get().receivePty(agentId, bytes);
      },
      // Transport-level failures (a rejected Tauri invoke — e.g. a spawn
      // that died before its PTY existed) never arrive as control messages;
      // without this the click appears to do nothing.
      onError: (message: string) => {
        const detail = message.length > 240 ? `${message.slice(0, 240)}…` : message;
        get().notify(`error — ${detail}`);
      },
      onSpawnError: (name: string) => {
        // Terminal placements are correlated by their unique spawn name, so
        // a failed request cannot consume a concurrent terminal's position.
        const pendingTermPositions = { ...get().pendingTermPositions };
        if (pendingTermPositions[name]) {
          delete pendingTermPositions[name];
          set({ pendingTermPositions });
        }
        // Tauri reports a spawn failure asynchronously. A bot reservation has
        // already been consumed by then, so release it exactly once the invoke
        // is known to have failed instead of leaving the task permanently
        // waiting for an agent that will never exist.
        releaseFailedBotSpawn(get, client, name);
      },
      onClose: () => {
        if (client !== connection && pendingCanvasClient !== connection) return;
        client = null;
        pendingCanvasClient = null;
        deferredCanvasEvents = null;
        failPendingVaultReads();
        set({ connected: false, botAccess: false, snapshotPending: false });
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
        const requestId = uuidV4();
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
      // Re-mount the saved vault after (re)connect — a vaultList() sent
      // before the socket opens would be silently dropped.
      const dir = get().vaultDir || (() => {
        try { return localStorage.getItem("cv-vault-dir") ?? ""; } catch { return ""; }
      })();
      if (dir) {
        get().vaultList(dir);
      } else {
        // First run on Tauri: auto-mount the user's real vault
        // (~/Documents/Orkelya-Memory when it exists).
        void client?.defaultVaultDir?.().then((d) => {
          if (d && !get().vaultDir) get().vaultList(d);
        });
      }
      // Offer the vaults the real Obsidian install already registered.
      client?.vaultDiscover();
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
  };
}
