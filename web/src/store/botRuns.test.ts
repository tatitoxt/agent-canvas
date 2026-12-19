import { expect, it } from "vitest";
import { activeBotRuns, botRunsNeedingReview, flattenBotRuns } from "./botRuns";
import type { BotRun } from "./bots";

function run(execution_id: string, state: string, reviewed_at: string | null = null): BotRun {
  return {
    execution_id,
    board_id: "main",
    bot_id: "bot",
    task_id: `panel-task-${execution_id}`,
    run: `Task ${execution_id}`,
    created: "2026-01-01 00:00:00",
    agent_id: null,
    state,
    origin: "manual",
    dedupe_key: execution_id,
    started_at: null,
    finished_at: null,
    error: null,
    reviewed_at,
    thread_id: null,
    status: "unconfirmed",
  };
}

it("flattens bot executions across boards with their durable board scope", () => {
  const flat = flattenBotRuns({
    main: { bots: [], runs: [run("one", "ended")] },
    second: { bots: [], runs: [run("two", "started")] },
  });
  expect(flat.map((item) => [`${item.board}`, item.execution_id])).toEqual([
    ["main", "one"],
    ["second", "two"],
  ]);
});

it("needs review exactly for unreviewed terminal or ambiguous executions", () => {
  const runs = [
    { ...run("ended", "ended"), board: "main" },
    { ...run("failed", "spawn_failed"), board: "main" },
    { ...run("interrupted", "interrupted"), board: "main" },
    { ...run("reviewed", "ended", "2026-01-01 00:01:00"), board: "main" },
    { ...run("cancelled", "released"), board: "main" },
    { ...run("active", "started"), board: "main" },
  ];
  expect(botRunsNeedingReview(runs).map((item) => item.execution_id)).toEqual([
    "ended",
    "failed",
    "interrupted",
    "cancelled",
  ]);
});

it("tracks only pre-launch and live executions as cancellable active runs", () => {
  const runs = [
    { ...run("reserved", "reserved"), board: "main" },
    { ...run("started", "started"), board: "main" },
    { ...run("ended", "ended"), board: "main" },
    { ...run("failed", "spawn_failed"), board: "main" },
  ];
  expect(activeBotRuns(runs).map((item) => item.execution_id)).toEqual(["reserved", "started"]);
});
