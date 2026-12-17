import type { SnapshotPlanTask } from "../daemon/client";
import { detectWorktreeConflicts, type ConflictRadarAgent } from "./conflictRadar";

export type PlanDependencySuggestion = {
  upstreamId: number;
  downstreamId: number;
  paths: string[];
  agents: Array<{ id: string; name: string; taskId: number }>;
};

const ACTIVE_STATES = new Set(["proposed", "todo", "doing", "review"]);
const STATE_RANK: Record<string, number> = {
  proposed: 1,
  todo: 2,
  doing: 3,
  review: 4,
};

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

function upstreamFirst(a: SnapshotPlanTask, b: SnapshotPlanTask): [SnapshotPlanTask, SnapshotPlanTask] {
  const stateDelta = (STATE_RANK[b.state] ?? 0) - (STATE_RANK[a.state] ?? 0);
  if (stateDelta !== 0) return stateDelta > 0 ? [b, a] : [a, b];
  if (a.priority !== b.priority) return a.priority > b.priority ? [a, b] : [b, a];
  return a.id < b.id ? [a, b] : [b, a];
}

/** Derive conservative ordering hints from the same dirty-file overlap data
 * shown by Conflict Radar. Suggestions stay local and heuristic: they never
 * mutate the graph by themselves, and they only pair tasks whose existing
 * Plan scope can legally hold a dependency edge. */
export function suggestPlanDependencies(
  tasks: SnapshotPlanTask[],
  agents: ConflictRadarAgent[],
): PlanDependencySuggestion[] {
  const activeTasks = tasks.filter((task) => ACTIVE_STATES.has(task.state));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const tasksByAgent = new Map<string, SnapshotPlanTask[]>();
  for (const task of activeTasks) {
    if (!task.agent_id) continue;
    const rows = tasksByAgent.get(task.agent_id) ?? [];
    rows.push(task);
    tasksByAgent.set(task.agent_id, rows);
  }

  const suggestions = new Map<string, PlanDependencySuggestion>();
  for (const conflict of detectWorktreeConflicts(agents)) {
    const participants = conflict.agents
      .map((agent) => {
        const assigned = tasksByAgent.get(agent.id) ?? [];
        return assigned.length === 1 ? { agent, task: assigned[0] } : null;
      })
      .filter((participant): participant is { agent: { id: string; name: string }; task: SnapshotPlanTask } => participant !== null);

    for (let leftIndex = 0; leftIndex < participants.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < participants.length; rightIndex += 1) {
        const left = participants[leftIndex];
        const right = participants[rightIndex];
        if (left.task.id === right.task.id) continue;
        if (left.task.board_id !== right.task.board_id) continue;
        if ((left.task.workspace_id ?? null) !== (right.task.workspace_id ?? null)) continue;

        const [upstream, downstream] = upstreamFirst(left.task, right.task);
        if (dependsTransitively(downstream, upstream.id, byId)) continue;
        if (dependsTransitively(upstream, downstream.id, byId)) continue;

        const key = `${upstream.id}->${downstream.id}`;
        const existing = suggestions.get(key) ?? {
          upstreamId: upstream.id,
          downstreamId: downstream.id,
          paths: [],
          agents: [],
        };
        if (!existing.paths.includes(conflict.path)) existing.paths.push(conflict.path);
        for (const participant of [left, right]) {
          if (!existing.agents.some((agent) => agent.id === participant.agent.id)) {
            existing.agents.push({
              id: participant.agent.id,
              name: participant.agent.name,
              taskId: participant.task.id,
            });
          }
        }
        suggestions.set(key, existing);
      }
    }
  }

  return [...suggestions.values()]
    .map((suggestion) => ({
      ...suggestion,
      paths: suggestion.paths.sort((a, b) => a.localeCompare(b)),
      agents: suggestion.agents.sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.downstreamId - b.downstreamId || a.upstreamId - b.upstreamId);
}
