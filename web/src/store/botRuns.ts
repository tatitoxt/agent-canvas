import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { useBoard } from "./board";
import { getDaemonClient } from "./board-connect";
import type { Bot, BotData, BotRun } from "./bots";

type BoardRuns = Record<string, { bots: Bot[]; runs: BotRun[] }>;
export type BoardBotRun = BotRun & { board: string };

const emptyBoards: BoardRuns = {};
const useQueue = create<{ scope: string; boards: BoardRuns }>(() => ({ scope: "", boards: emptyBoards }));
let revision = 0;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshInFlight = false;
let refreshQueued = false;

function refreshBotRunsNow() {
  const { boards, canvasId, connected, botAccess, botRunReviewSupported, snapshotPending } = useBoard.getState();
  const client = getDaemonClient();
  if (!botAccess || !botRunReviewSupported || !client || !connected || snapshotPending || !canvasId || !client.bots) return;
  const boardIds = Object.keys(boards).sort();
  if (!boardIds.length) return;
  const scope = JSON.stringify([canvasId, boardIds]);
  const request = ++revision;
  refreshInFlight = true;
  const resultsPromise: Promise<Array<readonly [string, BotData] | null>> = client.allBoardBotRunsSupported
    ? client.bots("", { kind: "list_runs" }).then((data) => {
      const grouped = new Map(boardIds.map((board) => [board, [] as BotRun[]]));
      for (const run of data.runs ?? []) grouped.get(run.board_id)?.push(run);
      return boardIds.map((board): readonly [string, BotData] => [board, {
        reminders: [],
        bots: [],
        runs: grouped.get(board) ?? [],
      }]);
    }).catch(() => [])
    : Promise.all(boardIds.map(async (board) => {
      try {
        return [board, await client.bots(board, { kind: "list" })] as const;
      } catch {
        return null;
      }
    }));
  void resultsPromise.then((results) => {
    if (request !== revision || client !== getDaemonClient()) return;
    const successful = results.filter((result): result is NonNullable<typeof result> => Boolean(result));
    if (!successful.length) return;
    const old = useQueue.getState();
    const next: BoardRuns = {};
    for (const board of boardIds) {
      if (old.boards[board]) next[board] = old.boards[board];
    }
    for (const [board, data] of successful) {
      next[board] = { bots: data.bots ?? [], runs: data.runs ?? [] };
    }
    if (scope !== old.scope || JSON.stringify(old.boards) !== JSON.stringify(next)) {
      useQueue.setState({ scope, boards: next });
    }
  }).finally(() => {
    refreshInFlight = false;
    if (refreshQueued) {
      refreshQueued = false;
      refreshBotRuns();
    }
  });
}

/** Operator-only bot execution state across every board. The bell and Inbox
 * read this single store, so both count the same durable execution ids.
 * Board discovery can emit one event per board in a burst; coalesce those
 * triggers because every refresh already reads the latest board list. */
export function refreshBotRuns() {
  if (refreshInFlight) {
    refreshQueued = true;
    revision++;
    return;
  }
  if (refreshTimer !== null) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshBotRunsNow();
  }, 120);
}

if (typeof window !== "undefined") {
  window.addEventListener("cv-bot-runs-changed", refreshBotRuns);
}

export function flattenBotRuns(boards: BoardRuns): BoardBotRun[] {
  return Object.entries(boards).flatMap(([board, data]) =>
    data.runs.map((run) => ({ ...run, board })));
}

export function botRunsNeedingReview(runs: BoardBotRun[]) {
  return runs.filter((run) =>
    ["ended", "spawn_failed", "interrupted", "released"].includes(run.state) && !run.reviewed_at);
}

export function activeBotRuns(runs: BoardBotRun[]) {
  return runs.filter((run) => run.state === "reserved" || run.state === "started");
}

export function useBotRuns(poll = false) {
  const scope = useBoard((s) => s.botAccess && s.botRunReviewSupported && s.connected && !s.snapshotPending && s.canvasId
    ? JSON.stringify([s.canvasId, Object.keys(s.boards).sort()])
    : "");
  useEffect(() => {
    if (!poll || !scope) return;
    refreshBotRuns();
    const timer = window.setInterval(refreshBotRuns, 15000);
    return () => {
      ++revision;
      window.clearInterval(timer);
      useQueue.setState({ scope: "", boards: emptyBoards });
    };
  }, [scope, poll]);
  const boards = useQueue((s) => (!poll && scope === s.scope ? s.boards : emptyBoards));
  return useMemo(() => flattenBotRuns(boards), [boards]);
}
