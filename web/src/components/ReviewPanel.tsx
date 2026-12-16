import { useCallback, useEffect, useMemo } from "react";
import { orderedAgents, useBoard } from "../store/board";
import { panelRoot } from "./panelChrome";
import { EmptyState } from "./EmptyState";
import { usePanelActions } from "./panelCtx";
import { DiffView } from "./DiffView";
import { buildReviewPrompt } from "../lib/reviewContext";
import { isChatAgentCommand } from "../agentChoices";
import type { DiffFile, DiffHunk } from "../lib/unifiedDiff";
import { conflictCountByAgent, detectWorktreeConflicts } from "../lib/conflictRadar";

const mono: React.CSSProperties = {
  fontFamily: "var(--cv-mono, ui-monospace, monospace)",
  fontSize: "var(--cv-text-xxs)",
};

/** Review panel — one worktree at a time, with the agent's uncommitted output
 * rendered as files and hunks instead of a raw wall of diff text. */
export function ReviewPanel() {
  const agents = useBoard((s) => s.agents);
  const activeBoard = useBoard((s) => s.activeBoard);
  const diffTexts = useBoard((s) => s.diffTexts);
  const requestDiff = useBoard((s) => s.requestDiff);
  const reviewAgentId = useBoard((s) => s.reviewAgentId);
  const setReviewAgent = useBoard((s) => s.setReviewAgent);
  const sendAgentMessage = useBoard((s) => s.sendAgentMessage);
  const forkOutput = useBoard((s) => s.forkOutput);
  const forkOutputStates = useBoard((s) => s.forkOutputStates);
  const notify = useBoard((s) => s.notify);
  const { openTerm } = usePanelActions();

  const trees = useMemo(
    () =>
      orderedAgents(Object.values(agents))
        .filter((agent) => (agent.board_id ?? "main") === activeBoard)
        .filter((agent) => (agent.worktree || agent.branch) && (agent.status !== "exited" || (agent.files ?? 0) > 0)),
    [agents, activeBoard],
  );

  const selected = trees.find((agent) => agent.id === reviewAgentId) ?? trees[0];

  const selectedId = selected?.id;
  const selectedFiles = selected?.files ?? 0;

  useEffect(() => {
    if (selectedId && selectedId !== reviewAgentId) setReviewAgent(selectedId);
  }, [selectedId, reviewAgentId, setReviewAgent]);

  useEffect(() => {
    if (selectedId) requestDiff(selectedId);
  }, [selectedId, selectedFiles, requestDiff]);

  const diff = selected ? diffTexts[selected.id] : undefined;
  const dirty = trees.reduce((count, agent) => count + (agent.files ?? 0), 0);
  const conflicts = useMemo(() => {
    // Cross-worktree collisions are real even when the collaborating agents
    // were placed on different Spaces. Compute globally, then surface entries
    // that involve at least one worktree visible in this Review queue.
    const visible = new Set(trees.map((agent) => agent.id));
    const allTrees = orderedAgents(Object.values(agents))
      .filter((agent) => (agent.worktree || agent.branch) && (agent.status !== "exited" || (agent.files ?? 0) > 0));
    return detectWorktreeConflicts(allTrees)
      .filter((conflict) => conflict.agents.some((agent) => visible.has(agent.id)));
  }, [agents, trees]);
  const conflictCounts = useMemo(() => conflictCountByAgent(conflicts), [conflicts]);
  const selectedName = selected?.name;
  const canChat = selected ? isChatAgentCommand(selected.command) : false;
  const addToChat = useCallback((file: DiffFile, hunk?: DiffHunk) => {
    if (!selectedId) return;
    const sent = sendAgentMessage(selectedId, buildReviewPrompt(file, hunk));
    notify(sent ? `review context queued for ${selectedName ?? "agent"}` : "review context was not sent");
  }, [selectedId, selectedName, sendAgentMessage, notify]);
  const forkPending = selectedId ? Boolean(forkOutputStates[selectedId]) : false;
  const forkSelectedOutput = useCallback(() => {
    if (!selectedId || forkPending) return;
    void forkOutput(selectedId).then((forkedId) => {
      if (forkedId) setReviewAgent(forkedId);
    });
  }, [selectedId, forkPending, forkOutput, setReviewAgent]);

  return (
    <div style={{ ...panelRoot, padding: "10px 12px" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "0 2px 8px",
          borderBottom: "1px solid var(--cv-glass-edge)",
          flex: "none",
        }}
      >
        <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
          {trees.length} {trees.length === 1 ? "worktree" : "worktrees"}
          {dirty > 0 ? ` · ${dirty} changed` : ""}
          {conflicts.length > 0 ? ` · ${conflicts.length} shared` : ""}
        </span>
        {selected && (
          <>
            <button
              className="cv-mini-btn"
              title={`reload diff for ${selected.name}`}
              onClick={() => requestDiff(selected.id)}
            >
              refresh
            </button>
            <button
              className="cv-mini-btn"
              title={`fork ${selected.name}'s files into a fresh worktree/agent (conversation is not copied)`}
              disabled={forkPending}
              onClick={forkSelectedOutput}
            >
              {forkPending ? "forking…" : "fork output"}
            </button>
            <button
              className="cv-mini-btn"
              title="copy the visible unified diff"
              disabled={!diff}
              onClick={() => {
                if (!diff) return;
                if (!navigator.clipboard) {
                  notify("clipboard unavailable");
                  return;
                }
                void navigator.clipboard.writeText(diff).then(
                  () => notify("diff copied"),
                  () => notify("could not copy diff"),
                );
              }}
            >
              copy diff
            </button>
            <button
              className="cv-mini-btn"
              title={`open ${selected.name}'s terminal`}
              onClick={() => openTerm({ id: selected.id, name: selected.name })}
            >
              terminal
            </button>
          </>
        )}
      </div>

      {conflicts.length > 0 && (
        <div
          data-testid="conflict-radar"
          style={{
            flex: "none",
            margin: "8px 0 0",
            padding: "8px 10px",
            border: "1px solid color-mix(in srgb, var(--cv-waiting) 34%, var(--cv-glass-edge))",
            borderRadius: 10,
            background: "color-mix(in srgb, var(--cv-waiting) 8%, transparent)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, fontSize: "var(--cv-text-xxs)" }}>
            <strong style={{ color: "var(--cv-waiting)", fontWeight: 650 }}>Conflict radar</strong>
            <span style={{ color: "var(--cv-ink-faint)" }}>
              {conflicts.length} uncommitted file{conflicts.length === 1 ? "" : "s"} touched by multiple worktrees
            </span>
          </div>
          {conflicts.slice(0, 4).map((conflict) => (
            <div key={`${conflict.scope}:${conflict.path}`} style={{ ...mono, display: "flex", gap: 8, minWidth: 0, color: "var(--cv-ink-dim)" }}>
              <code style={{ flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={conflict.path}>{conflict.path}</code>
              <span style={{ flex: "0 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--cv-ink-faint)" }} title={conflict.agents.map((agent) => agent.name).join(", ")}>
                {conflict.agents.map((agent) => agent.name).join(" + ")}
              </span>
            </div>
          ))}
          {conflicts.length > 4 && (
            <div style={{ ...mono, color: "var(--cv-ink-faint)" }}>+{conflicts.length - 4} more shared files</div>
          )}
        </div>
      )}

      {trees.length === 0 ? (
        <EmptyState compact icon="worktrees" title="No worktrees to review">
          Spawn an agent in a workspace and its uncommitted output appears here as a file-by-file review.
        </EmptyState>
      ) : (
        <>
          <div
            style={{
              display: "flex",
              gap: 6,
              overflowX: "auto",
              padding: "8px 0",
              flex: "none",
            }}
          >
            {trees.map((agent) => {
              const active = selected?.id === agent.id;
              return (
                <button
                  key={agent.id}
                  onClick={() => setReviewAgent(agent.id)}
                  title={`review ${agent.name}`}
                  style={{
                    flex: "0 0 auto",
                    width: 168,
                    border: `1px solid ${active ? "var(--cv-accent)" : "var(--cv-glass-edge)"}`,
                    borderRadius: 10,
                    background: active ? "rgba(255,255,255,0.07)" : "rgba(255,255,255,0.025)",
                    color: "var(--cv-ink)",
                    padding: "7px 9px",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <div style={{ fontSize: "var(--cv-text-xxs)", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {agent.name}
                  </div>
                  <div style={{ ...mono, marginTop: 3, color: "var(--cv-ink-faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={agent.branch}>
                    {agent.branch ?? "—"}
                  </div>
                  <div style={{ marginTop: 4, display: "flex", alignItems: "center", gap: 5, fontSize: "var(--cv-text-xxs)", color: (agent.files ?? 0) > 0 ? "var(--cv-waiting)" : "var(--cv-ink-faint)" }}>
                    <span>{(agent.files ?? 0) > 0 ? `${agent.files} changed` : "clean"}</span>
                    {(conflictCounts.get(agent.id) ?? 0) > 0 && (
                      <span
                        title={`${conflictCounts.get(agent.id)} shared uncommitted file${conflictCounts.get(agent.id) === 1 ? "" : "s"} touched by another worktree`}
                        style={{ color: "var(--cv-waiting)", fontWeight: 650 }}
                      >
                        · overlap
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
          <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
            <DiffView diff={diff} emptyLabel={selected ? "clean tree" : "select a worktree"} onAddToChat={canChat ? addToChat : undefined} />
          </div>
        </>
      )}
    </div>
  );
}
