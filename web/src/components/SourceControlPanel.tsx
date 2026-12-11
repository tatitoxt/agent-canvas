import { useState } from "react";
import { useBoard } from "../store/board";
import { panelRoot } from "./panelChrome";
import { EmptyState } from "./EmptyState";
import { usePanelActions } from "./panelCtx";

const groupLabel: React.CSSProperties = {
  fontSize: "var(--cv-text-xxs)",
  fontWeight: 400,
  letterSpacing: "0.02em",
  color: "var(--cv-ink-faint)",
  padding: "10px 12px 4px",
};

const card: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  width: "100%",
  textAlign: "left",
  padding: "9px 12px",
  borderRadius: 10,
  border: "none",
  background: "transparent",
  color: "var(--cv-ink)",
};

const mono: React.CSSProperties = {
  fontFamily: "var(--cv-mono, ui-monospace, monospace)",
  fontSize: "var(--cv-text-xxs)",
  color: "var(--cv-ink-dim)",
};

const STATUS_COLOR: Record<string, string> = {
  working: "var(--cv-working)",
  waiting: "var(--cv-waiting)",
  blocked: "var(--cv-blocked)",
  done: "var(--cv-done)",
  idle: "var(--cv-idle)",
  exited: "var(--cv-idle)",
};

/** Source control — every agent worktree on the board: its branch, the
 * files it touched and a push action. Deska-style: one row per tree,
 * paths under it, push on the right. */
export function SourceControlPanel() {
  const agents = useBoard((s) => s.agents);
  const { openTerm } = usePanelActions();
  const activeBoard = useBoard((s) => s.activeBoard);
  const shipStates = useBoard((s) => s.gitShipStates);
  const [messageDrafts, setMessageDrafts] = useState<Record<string, string>>({});

  const ship = (agentId: string, target: "commit" | "push" | "pr") => {
    void useBoard.getState().gitShip(agentId, target, messageDrafts[agentId]).then((ok) => {
      if (!ok) return;
      setMessageDrafts((drafts) => {
        const next = { ...drafts };
        delete next[agentId];
        return next;
      });
    });
  };

  const trees = Object.values(agents)
    .filter((a) => (a.board_id ?? "main") === activeBoard)
    // Exited agents stay visible while their worktree still has changes —
    // the changed-file list and push action must survive the exit.
    .filter((a) => (a.worktree || a.branch) && (a.status !== "exited" || (a.files ?? 0) > 0));
  const dirty = trees.reduce((n, a) => n + (a.files ?? 0), 0);

  return (
    <div
      style={{
        ...panelRoot,
        display: "flex",
        flexDirection: "column",
        padding: "12px 10px",
      }}
    >
      <div
        style={{
          padding: "0 12px 8px",
          display: "flex",
          justifyContent: "flex-end",
          alignItems: "center",
          userSelect: "none",
          flexShrink: 0,
        }}
      >
        <span style={{ fontSize: "var(--cv-text-xxs)", fontWeight: 500, color: "var(--cv-ink-faint)" }}>
          {trees.length} {trees.length === 1 ? "tree" : "trees"}
          {dirty > 0 ? ` · ${dirty} changed` : ""}
        </span>
      </div>
      <div style={{ flex: 1, overflowY: "auto" }}>
        {trees.length === 0 && (
          <EmptyState compact icon="worktrees" title="No worktrees in flight">
            Spawn an agent in a workspace and its branch shows up here — dirty files, commit, push and PR.
          </EmptyState>
        )}
        {trees.map((a) => (
          <div key={a.id}>
            <div style={groupLabel}>
              <span
                style={{
                  display: "inline-block",
                  width: 6,
                  height: 6,
                  borderRadius: 99,
                  background: STATUS_COLOR[a.status] ?? "var(--cv-idle)",
                  marginRight: 6,
                }}
              />
              {a.name}
            </div>
            <div style={{ ...card, cursor: "default" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ ...mono, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={a.branch}>
                  {a.branch ?? "—"}
                </span>
              </div>
              <div style={{ ...mono, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={a.worktree}>
                {a.worktree}
              </div>
              {(a.files ?? 0) > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 1, marginTop: 2 }}>
                  {(a.paths ?? []).slice(0, 8).map((p) => (
                    <div key={p} style={{ ...mono, fontSize: "var(--cv-text-xxs)", color: "var(--cv-waiting)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      M&nbsp;{p}
                    </div>
                  ))}
                  {(a.paths ?? []).length > 8 && (
                    <div style={{ ...mono, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
                      +{(a.paths ?? []).length - 8} more
                    </div>
                  )}
                </div>
              ) : (
                <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>clean tree</div>
              )}
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 6 }}>
                {(a.files ?? 0) > 0 && (
                  <input
                    value={messageDrafts[a.id] ?? ""}
                    onChange={(event) => setMessageDrafts((drafts) => ({ ...drafts, [a.id]: event.target.value }))}
                    placeholder="commit message"
                    aria-label={`commit message for ${a.name}`}
                    style={{
                      flex: "1 1 180px",
                      minWidth: 0,
                      boxSizing: "border-box",
                      border: "1px solid var(--cv-hairline)",
                      borderRadius: 8,
                      background: "var(--cv-ink-fill-control)",
                      color: "var(--cv-ink)",
                      fontSize: "var(--cv-text-xxs)",
                      padding: "6px 8px",
                      outline: "none",
                    }}
                  />
                )}
                <div style={{ display: "flex", alignItems: "center", gap: 6, flex: "none" }}>
                  {(a.files ?? 0) > 0 && (
                    <button
                      className="cv-mini-btn"
                      disabled={Boolean(shipStates[a.id])}
                      title={`commit ${a.branch ?? a.name}`}
                      onClick={() => ship(a.id, "commit")}
                      style={{ flex: "none" }}
                    >
                      {shipStates[a.id]?.target === "commit" ? "committing…" : "commit"}
                    </button>
                  )}
                  <button
                    className="cv-mini-btn"
                    disabled={Boolean(shipStates[a.id])}
                    title={`commit if needed and push ${a.branch ?? a.name}`}
                    onClick={() => ship(a.id, "push")}
                    style={{ flex: "none" }}
                  >
                    {shipStates[a.id]?.target === "push" ? "pushing…" : "push"}
                  </button>
                  <button
                    className="cv-mini-btn"
                    disabled={Boolean(shipStates[a.id])}
                    title={`commit if needed, push and open a pull request for ${a.branch ?? a.name}`}
                    onClick={() => ship(a.id, "pr")}
                    style={{ flex: "none" }}
                  >
                    {shipStates[a.id]?.target === "pr" ? "shipping…" : "PR"}
                  </button>
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <button
                  title={`open ${a.name}'s terminal`}
                  onClick={() => openTerm({ id: a.id, name: a.name })}
                  style={{ border: "none", background: "transparent", color: "var(--cv-accent)", fontSize: "var(--cv-text-xxs)", fontWeight: 600, padding: 0, cursor: "pointer" }}
                >
                  open terminal →
                </button>
                <button
                  title={`review ${a.name}'s uncommitted diff`}
                  onClick={(event) => {
                    event.stopPropagation();
                    useBoard.getState().openReview(a.id);
                  }}
                  style={{ border: "none", background: "transparent", color: "var(--cv-accent)", fontSize: "var(--cv-text-xxs)", fontWeight: 600, padding: 0, cursor: "pointer" }}
                >
                  review diff
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
