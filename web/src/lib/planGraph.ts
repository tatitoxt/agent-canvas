import type { SnapshotPlanTask } from "../daemon/client";

export type PlanGraphLayoutNode = {
  task: SnapshotPlanTask;
  x: number;
  y: number;
  layer: number;
  lane: string;
};

export type PlanGraphLayoutEdge = {
  id: string;
  from: number;
  to: number;
  path: string;
  redundant: boolean;
};

export type PlanGraphLayout = {
  nodes: PlanGraphLayoutNode[];
  edges: PlanGraphLayoutEdge[];
  lanes: { key: string; label: string; y: number; height: number }[];
  width: number;
  height: number;
  nodeWidth: number;
  nodeHeight: number;
};

export const PLAN_GRAPH_NODE_WIDTH = 218;
export const PLAN_GRAPH_NODE_HEIGHT = 86;
const COLUMN_GAP = 272;
const ROW_GAP = 104;
const LEFT_PAD = 24;
const TOP_PAD = 34;
const LANE_PAD = 22;

function dependencyLayer(task: SnapshotPlanTask, byId: Map<number, SnapshotPlanTask>, memo: Map<number, number>, visiting = new Set<number>()): number {
  const cached = memo.get(task.id);
  if (cached !== undefined) return cached;
  if (visiting.has(task.id)) return 0;
  visiting.add(task.id);
  let layer = 0;
  for (const depId of task.depends_on) {
    const dep = byId.get(depId);
    if (dep) layer = Math.max(layer, dependencyLayer(dep, byId, memo, visiting) + 1);
  }
  visiting.delete(task.id);
  memo.set(task.id, layer);
  return layer;
}

function dependsTransitively(
  task: SnapshotPlanTask | undefined,
  target: number,
  byId: Map<number, SnapshotPlanTask>,
  seen = new Set<number>(),
): boolean {
  if (!task || seen.has(task.id)) return false;
  seen.add(task.id);
  for (const depId of task.depends_on) {
    if (depId === target) return true;
    if (dependsTransitively(byId.get(depId), target, byId, seen)) return true;
  }
  return false;
}

/** True when a direct dependency edge adds no routing information because
 * another direct dependency already depends on it transitively. */
export function isTransitivePlanEdge(task: SnapshotPlanTask, dependencyId: number, byId: Map<number, SnapshotPlanTask>): boolean {
  return task.depends_on.some((otherId) =>
    otherId !== dependencyId && dependsTransitively(byId.get(otherId), dependencyId, byId),
  );
}

/** Build curved upstream edges against a node-position map. */
function planGraphEdges(
  tasks: SnapshotPlanTask[],
  positions: Map<number, { x: number; y: number }>,
): PlanGraphLayoutEdge[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const edges: PlanGraphLayoutEdge[] = [];
  for (const task of tasks) {
    const to = positions.get(task.id);
    if (!to) continue;
    for (const depId of task.depends_on) {
      const from = positions.get(depId);
      if (!from) continue;
      const x1 = from.x + PLAN_GRAPH_NODE_WIDTH;
      const y1 = from.y + PLAN_GRAPH_NODE_HEIGHT / 2;
      const x2 = to.x;
      const y2 = to.y + PLAN_GRAPH_NODE_HEIGHT / 2;
      const bend = Math.max(42, Math.min(120, Math.abs(x2 - x1) / 2));
      edges.push({
        id: `${depId}-${task.id}`,
        from: depId,
        to: task.id,
        path: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`,
        redundant: isTransitivePlanEdge(task, depId, byId),
      });
    }
  }
  return edges;
}

/** Deterministic workspace swimlane/topological layout for the Plan graph.
 * The layout is deliberately local and pure so Kanban, Graph and tests all
 * read the same dependency semantics without a second graph backend. */
export function layoutPlanGraph(
  tasks: SnapshotPlanTask[],
  laneLabel: (workspaceId: string | null) => string,
): PlanGraphLayout {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const layerMemo = new Map<number, number>();
  const laneOrder = [...new Set(tasks.map((task) => task.workspace_id ?? ""))].sort((a, b) => {
    if (!a) return -1;
    if (!b) return 1;
    return laneLabel(a).localeCompare(laneLabel(b));
  });
  const laneIndex = new Map(laneOrder.map((lane, index) => [lane, index]));
  const buckets = new Map<string, SnapshotPlanTask[]>();
  let maxLayer = 0;
  for (const task of tasks) {
    const layer = dependencyLayer(task, byId, layerMemo);
    maxLayer = Math.max(maxLayer, layer);
    const lane = task.workspace_id ?? "";
    const key = `${lane}\n${layer}`;
    const bucket = buckets.get(key) ?? [];
    bucket.push(task);
    buckets.set(key, bucket);
  }
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => b.priority - a.priority || a.id - b.id);
  }

  const laneHeights = laneOrder.map((lane) => {
    let rows = 1;
    for (let layer = 0; layer <= maxLayer; layer += 1) {
      rows = Math.max(rows, buckets.get(`${lane}\n${layer}`)?.length ?? 0);
    }
    return rows * ROW_GAP + LANE_PAD * 2;
  });
  const laneYs: number[] = [];
  let cursorY = 0;
  for (const height of laneHeights) {
    laneYs.push(cursorY);
    cursorY += height;
  }

  const nodes: PlanGraphLayoutNode[] = [];
  const positions = new Map<number, { x: number; y: number }>();
  for (const task of tasks) {
    const lane = task.workspace_id ?? "";
    const laneAt = laneIndex.get(lane) ?? 0;
    const layer = layerMemo.get(task.id) ?? 0;
    const bucket = buckets.get(`${lane}\n${layer}`) ?? [];
    const row = Math.max(0, bucket.findIndex((item) => item.id === task.id));
    const x = LEFT_PAD + layer * COLUMN_GAP;
    const y = laneYs[laneAt] + TOP_PAD + row * ROW_GAP;
    const node = { task, x, y, layer, lane };
    nodes.push(node);
    positions.set(task.id, { x, y });
  }
  nodes.sort((a, b) => a.y - b.y || a.x - b.x || a.task.id - b.task.id);

  const edges = planGraphEdges(tasks, positions);

  return {
    nodes,
    edges,
    lanes: laneOrder.map((lane, index) => ({
      key: lane,
      label: laneLabel(lane || null),
      y: laneYs[index],
      height: laneHeights[index],
    })),
    width: LEFT_PAD * 2 + (maxLayer + 1) * COLUMN_GAP,
    height: Math.max(cursorY, ROW_GAP + LANE_PAD * 2),
    nodeWidth: PLAN_GRAPH_NODE_WIDTH,
    nodeHeight: PLAN_GRAPH_NODE_HEIGHT,
  };
}

/** Return the dependency path that would close a cycle if `taskId` were
 * saved with `nextDependsOn`, or null when the edit keeps the graph acyclic.
 * Paths follow upstream edges, so `[a, b, task]` means `a` already waits for
 * the edited task through `b`. */
export function dependencyCyclePath(
  tasks: SnapshotPlanTask[],
  taskId: number,
  nextDependsOn: number[],
): number[] | null {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const dependenciesFor = (id: number) => id === taskId ? nextDependsOn : byId.get(id)?.depends_on ?? [];
  const visit = (id: number, path: number[], seen: Set<number>): number[] | null => {
    if (id === taskId) return path;
    if (seen.has(id)) return null;
    seen.add(id);
    for (const depId of dependenciesFor(id)) {
      const found = visit(depId, [...path, depId], seen);
      if (found) return found;
    }
    return null;
  };
  for (const depId of nextDependsOn) {
    const found = visit(depId, [depId], new Set<number>());
    if (found) return found;
  }
  return null;
}

export function planTaskLineage(tasks: SnapshotPlanTask[], selectedId: number): { upstream: Set<number>; downstream: Set<number> } {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const upstream = new Set<number>();
  const downstream = new Set<number>();
  const walkUp = (id: number) => {
    const task = byId.get(id);
    if (!task) return;
    for (const dep of task.depends_on) {
      if (upstream.has(dep)) continue;
      upstream.add(dep);
      walkUp(dep);
    }
  };
  const walkDown = (id: number) => {
    for (const task of tasks) {
      if (!task.depends_on.includes(id) || downstream.has(task.id)) continue;
      downstream.add(task.id);
      walkDown(task.id);
    }
  };
  walkUp(selectedId);
  walkDown(selectedId);
  return { upstream, downstream };
}
