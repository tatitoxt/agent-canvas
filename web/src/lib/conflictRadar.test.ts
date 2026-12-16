import { describe, expect, it } from "vitest";
import { conflictCountByAgent, detectWorktreeConflicts } from "./conflictRadar";

describe("conflict radar", () => {
  it("detects the same dirty path across agents in one workspace", () => {
    const conflicts = detectWorktreeConflicts([
      { id: "a", name: "Builder", workspace_id: "w1", worktree: "/repo/.canvas-worktrees/a", paths: ["src/app.ts", "README.md"] },
      { id: "b", name: "Reviewer", workspace_id: "w1", worktree: "/repo/.canvas-worktrees/b", paths: ["src/app.ts"] },
      { id: "c", name: "Docs", workspace_id: "w1", worktree: "/repo/.canvas-worktrees/c", paths: ["docs/guide.md"] },
    ]);
    expect(conflicts).toEqual([
      {
        scope: "repo:/repo",
        path: "src/app.ts",
        agents: [
          { id: "a", name: "Builder" },
          { id: "b", name: "Reviewer" },
        ],
      },
    ]);
    expect(conflictCountByAgent(conflicts)).toEqual(new Map([["a", 1], ["b", 1]]));
  });

  it("does not flag identical paths in different workspaces or repos", () => {
    expect(detectWorktreeConflicts([
      { id: "a", name: "A", workspace_id: "w1", worktree: "/repo-one/.canvas-worktrees/a", paths: ["README.md"] },
      { id: "b", name: "B", workspace_id: "w2", worktree: "/repo-two/.canvas-worktrees/b", paths: ["README.md"] },
    ])).toEqual([]);
    expect(detectWorktreeConflicts([
      { id: "a", name: "A", worktree: "/repo-one/.canvas-worktrees/a", paths: ["README.md"] },
      { id: "b", name: "B", worktree: "/repo-two/.canvas-worktrees/b", paths: ["README.md"] },
    ])).toEqual([]);
  });

  it("derives a shared repo scope from canvas worktree paths when workspace metadata is absent", () => {
    const conflicts = detectWorktreeConflicts([
      { id: "a", name: "A", worktree: "/repo/.canvas-worktrees/a", paths: ["./src/app.ts"] },
      { id: "b", name: "B", worktree: "/repo/.canvas-worktrees/b", paths: ["src/app.ts"] },
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].scope).toBe("repo:/repo");
  });

  it("uses the shared repo scope for mixed workspace and board tasks", () => {
    const conflicts = detectWorktreeConflicts([
      { id: "a", name: "Workspace task", workspace_id: "w1", worktree: "/repo/.canvas-worktrees/a", paths: ["src/app.ts"] },
      { id: "b", name: "Board task", worktree: "/repo/.canvas-worktrees/b", paths: ["src/app.ts"] },
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].agents.map((agent) => agent.id).sort()).toEqual(["a", "b"]);
  });

  it("uses the daemon's authoritative repo scope across relative worktree paths", () => {
    const conflicts = detectWorktreeConflicts([
      { id: "a", name: "Workspace task", workspace_id: "w1", worktree: ".canvas-worktrees/a", repo: "/repo/", paths: ["src/app.ts"] },
      { id: "b", name: "Board task", worktree: ".canvas-worktrees/b", repo: "/repo", paths: ["src/app.ts"] },
      { id: "c", name: "Other repo", workspace_id: "w2", worktree: ".canvas-worktrees/c", repo: "/other", paths: ["src/app.ts"] },
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].scope).toBe("repo:/repo");
    expect(conflicts[0].agents.map((agent) => agent.id).sort()).toEqual(["a", "b"]);
  });

  it("treats a rename source as a collision path", () => {
    const conflicts = detectWorktreeConflicts([
      {
        id: "a",
        name: "A",
        workspace_id: "w1",
        worktree: "/repo/.canvas-worktrees/a",
        paths: ["src/new-name.ts"],
        pathDetails: [{ original_path: "src/old-name.ts" }],
      },
      { id: "b", name: "B", workspace_id: "w1", worktree: "/repo/.canvas-worktrees/b", paths: ["src/old-name.ts"] },
    ]);
    expect(conflicts.map((conflict) => conflict.path)).toEqual(["src/old-name.ts"]);
  });

  it("ignores clean trees, duplicate paths inside one agent and unknown scopes", () => {
    expect(detectWorktreeConflicts([
      { id: "a", name: "A", workspace_id: "w1", worktree: "/repo/.canvas-worktrees/a", paths: [] },
      { id: "b", name: "B", workspace_id: "w1", worktree: "/repo/.canvas-worktrees/b", paths: ["src/app.ts", "src/app.ts"] },
      { id: "c", name: "C", branch: "canvas/c", paths: ["src/app.ts"] },
    ])).toEqual([]);
  });
});
