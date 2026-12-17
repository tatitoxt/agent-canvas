import { describe, expect, it } from "vitest";
import type { SnapshotPlanTask } from "../daemon/client";
import { suggestPlanDependencies } from "./planDependencySuggestions";

function task(id: number, overrides: Partial<SnapshotPlanTask> = {}): SnapshotPlanTask {
  return {
    id,
    board_id: "main",
    workspace_id: "workspace-1",
    task_key: null,
    title: `Task ${id}`,
    brief: "",
    state: "doing",
    autonomy: "review",
    priority: 0,
    agent_id: `agent-${id}`,
    pending_question: null,
    finish_summary: null,
    rejected_reason: null,
    created_by: "operator",
    created_at: "2026-01-01 00:00:00",
    updated_at: "2026-01-01 00:00:00",
    started_at: null,
    finished_at: null,
    depends_on: [],
    blocked_by: [],
    ready: false,
    artifact_ids: [],
    ...overrides,
  };
}

function agent(id: string, name: string, paths = ["src/shared.ts"]) {
  return {
    id,
    name,
    repo: "/repo",
    worktree: `/repo/.canvas-worktrees/${id}`,
    paths,
  };
}

describe("suggestPlanDependencies", () => {
  it("orders the lower-priority overlapping task behind the higher-priority one", () => {
    const upstream = task(1, { priority: 10 });
    const downstream = task(2, { priority: 1 });
    const suggestions = suggestPlanDependencies(
      [upstream, downstream],
      [agent("agent-1", "builder"), agent("agent-2", "reviewer")],
    );

    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({
      upstreamId: 1,
      downstreamId: 2,
      paths: ["src/shared.ts"],
    });
    expect(suggestions[0].agents.map((row) => row.id)).toEqual(["agent-1", "agent-2"]);
  });

  it("treats review work as closer to completion than doing work", () => {
    const reviewTask = task(3, { state: "review", priority: -5 });
    const doingTask = task(4, { state: "doing", priority: 99 });
    const suggestions = suggestPlanDependencies(
      [reviewTask, doingTask],
      [agent("agent-3", "finisher"), agent("agent-4", "worker")],
    );

    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ upstreamId: 3, downstreamId: 4 });
  });

  it("skips pairs already ordered transitively or ordered in the opposite direction", () => {
    const foundation = task(1);
    const middle = task(2, { depends_on: [1] });
    const leaf = task(3, { depends_on: [2] });
    const reverse = task(4, { depends_on: [1] });
    const tasks = [foundation, middle, leaf, reverse];

    expect(suggestPlanDependencies(tasks, [agent("agent-1", "one"), agent("agent-3", "three")])).toEqual([]);
    expect(suggestPlanDependencies(tasks, [agent("agent-1", "one"), agent("agent-4", "four")])).toEqual([]);

    const reverseFirst = task(5, { depends_on: [6] });
    const reverseSecond = task(6);
    expect(suggestPlanDependencies([reverseFirst, reverseSecond], [agent("agent-5", "five"), agent("agent-6", "six")])).toEqual([]);
  });

  it("does not suggest edges across isolated Plan scopes", () => {
    const first = task(1, { workspace_id: "workspace-1" });
    const second = task(2, { workspace_id: "workspace-2" });
    expect(suggestPlanDependencies([first, second], [agent("agent-1", "one"), agent("agent-2", "two")])).toEqual([]);
  });

  it("ignores terminal tasks and ambiguous agent assignments", () => {
    const done = task(1, { state: "done" });
    const active = task(2);
    expect(suggestPlanDependencies([done, active], [agent("agent-1", "done"), agent("agent-2", "active")])).toEqual([]);

    const ambiguousA = task(5, { agent_id: "shared" });
    const ambiguousB = task(6, { agent_id: "shared" });
    const other = task(7);
    expect(suggestPlanDependencies([ambiguousA, ambiguousB, other], [
      { ...agent("shared", "shared"), paths: ["src/shared.ts"] },
      agent("agent-7", "other"),
    ])).toEqual([]);
  });
});
