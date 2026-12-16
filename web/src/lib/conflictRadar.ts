export type ConflictRadarAgent = {
  id: string;
  name: string;
  paths?: string[];
  pathDetails?: Array<{ original_path?: string }>;
  workspace_id?: string | null;
  worktree?: string;
  repo?: string;
  branch?: string;
};

export type ConflictRadarEntry = {
  scope: string;
  path: string;
  agents: Array<{ id: string; name: string }>;
};

function normalizePath(path: string) {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function conflictScope(agent: ConflictRadarAgent) {
  if (agent.repo) return `repo:${normalizePath(agent.repo)}`;
  const worktree = normalizePath(agent.worktree ?? "");
  const marker = "/.canvas-worktrees/";
  const index = worktree.indexOf(marker);
  if (index > 0) return `repo:${worktree.slice(0, index)}`;
  if (agent.workspace_id) return `workspace:${agent.workspace_id}`;
  return null;
}

/** Detect dirty paths independently touched by multiple agents in the same
 * repository scope. This is intentionally conservative: identical paths in
 * different projects are common and are not merge conflicts. */
export function detectWorktreeConflicts(agents: ConflictRadarAgent[]): ConflictRadarEntry[] {
  const byScope = new Map<string, Map<string, Map<string, { id: string; name: string }>>>();
  for (const agent of agents) {
    if (!agent.worktree && !agent.branch) continue;
    const scope = conflictScope(agent);
    if (!scope) continue;
    const rawPaths = agent.paths ?? [];
    const paths = new Set(rawPaths.map(normalizePath).filter(Boolean));
    // A rename source no longer exists at its old path in this worktree, but
    // merging it with a branch that edits that source still collides.
    if (agent.pathDetails?.length === rawPaths.length) {
      for (const detail of agent.pathDetails) {
        if (detail.original_path) paths.add(normalizePath(detail.original_path));
      }
    }
    if (!paths.size) continue;
    let scoped = byScope.get(scope);
    if (!scoped) {
      scoped = new Map();
      byScope.set(scope, scoped);
    }
    for (const path of paths) {
      let owners = scoped.get(path);
      if (!owners) {
        owners = new Map();
        scoped.set(path, owners);
      }
      owners.set(agent.id, { id: agent.id, name: agent.name });
    }
  }

  const conflicts: ConflictRadarEntry[] = [];
  for (const [scope, paths] of byScope) {
    for (const [path, owners] of paths) {
      if (owners.size < 2) continue;
      conflicts.push({
        scope,
        path,
        agents: [...owners.values()].sort((a, b) => a.name.localeCompare(b.name)),
      });
    }
  }
  return conflicts.sort((a, b) => a.path.localeCompare(b.path) || a.scope.localeCompare(b.scope));
}

export function conflictCountByAgent(conflicts: ConflictRadarEntry[]) {
  const counts = new Map<string, number>();
  for (const conflict of conflicts) {
    for (const agent of conflict.agents) counts.set(agent.id, (counts.get(agent.id) ?? 0) + 1);
  }
  return counts;
}
