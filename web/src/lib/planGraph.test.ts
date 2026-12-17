import { describe, expect, it } from "vitest";
import type { SnapshotPlanTask } from "../daemon/client";
import { dependencyCyclePath, isTransitivePlanEdge, layoutPlanGraph, planTaskLineage, PLAN_GRAPH_NODE_HEIGHT, PLAN_GRAPH_NODE_WIDTH } from "./planGraph";

function task(overrides: Partial<SnapshotPlanTask> & { id: number }): SnapshotPlanTask {
  return {
    board_id: "main",
    workspace_id: null,
    task_key: null,
    title: `task ${overrides.id}`,
    brief: "",
    state: "todo",
    autonomy: "review",
    priority: 0,
    agent_id: null,
    pending_question: null,
    finish_summary: null,
    rejected_reason: null,
    created_by: "operator",
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:00:00Z",
    started_at: null,
    finished_at: null,
    depends_on: [],
    blocked_by: [],
    ready: true,
    artifact_ids: [],
    ...overrides,
  };
}

describe("plan graph layout", () => {
  it("layers dependencies left to right and groups swimlanes", () => {
    const tasks = [
      task({ id: 1, title: "root" }),
      task({ id: 2, title: "child", depends_on: [1], workspace_id: "w1" }),
      task({ id: 3, title: "grandchild", depends_on: [2], workspace_id: "w1" }),
    ];
    const layout = layoutPlanGraph(tasks, (workspace) => workspace === "w1" ? "Workspace one" : "Board");
    const nodes = Object.fromEntries(layout.nodes.map((node) => [node.task.id, node]));
    expect(nodes[1].layer).toBe(0);
    expect(nodes[2].layer).toBe(1);
    expect(nodes[3].layer).toBe(2);
    expect(nodes[2].x).toBeGreaterThan(nodes[1].x);
    expect(nodes[3].x).toBeGreaterThan(nodes[2].x);
    expect(nodes[1].lane).toBe("");
    expect(nodes[2].lane).toBe("w1");
    expect(layout.lanes.map((lane) => lane.label)).toEqual(["Board", "Workspace one"]);
    expect(layout.width).toBeGreaterThanOrEqual(nodes[3].x + PLAN_GRAPH_NODE_WIDTH);
    expect(layout.height).toBeGreaterThanOrEqual(nodes[3].y + PLAN_GRAPH_NODE_HEIGHT);
  });

  it("marks shortcut edges redundant when a longer path already proves the dependency", () => {
    const chain = [
      task({ id: 1 }),
      task({ id: 2, depends_on: [1] }),
      task({ id: 3, depends_on: [1, 2] }),
    ];
    const byId = new Map(chain.map((item) => [item.id, item]));
    expect(isTransitivePlanEdge(chain[2], 1, byId)).toBe(true);
    expect(isTransitivePlanEdge(chain[2], 2, byId)).toBe(false);
    const layout = layoutPlanGraph([
      task({ id: 1 }),
      task({ id: 2, depends_on: [1] }),
      task({ id: 3, depends_on: [1, 2] }),
    ], () => "Board");
    expect(layout.edges.find((edge) => edge.from === 1 && edge.to === 3)?.redundant).toBe(true);
    expect(layout.edges.find((edge) => edge.from === 1 && edge.to === 2)?.redundant).toBe(false);
  });

  it("returns upstream and downstream lineage without the selected task", () => {
    const tasks = [
      task({ id: 1 }),
      task({ id: 2, depends_on: [1] }),
      task({ id: 3, depends_on: [2] }),
      task({ id: 4 }),
    ];
    const lineage = planTaskLineage(tasks, 2);
    expect([...lineage.upstream].sort()).toEqual([1]);
    expect([...lineage.downstream].sort()).toEqual([3]);
    expect(lineage.upstream.has(2)).toBe(false);
    expect(lineage.upstream.has(4)).toBe(false);
  });

  it("detects direct and indirect dependency-edit cycles before saving", () => {
    const tasks = [
      task({ id: 1 }),
      task({ id: 2, depends_on: [1] }),
      task({ id: 3, depends_on: [2] }),
      task({ id: 4 }),
    ];
    expect(dependencyCyclePath(tasks, 1, [3])).toEqual([3, 2, 1]);
    expect(dependencyCyclePath(tasks, 2, [2])).toEqual([2]);
    expect(dependencyCyclePath(tasks, 3, [4])).toBeNull();
  });

  it("places urgent independent tasks before older lower-priority tasks in the same column", () => {
    const layout = layoutPlanGraph([
      task({ id: 10, priority: -1 }),
      task({ id: 11, priority: 5 }),
    ], () => "Board");
    const nodes = Object.fromEntries(layout.nodes.map((node) => [node.task.id, node]));
    expect(nodes[11].x).toBe(nodes[10].x);
    expect(nodes[11].y).toBeLessThan(nodes[10].y);
  });
});
