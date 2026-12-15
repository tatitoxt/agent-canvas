import { useEffect, useState } from "react";
import { useBoard } from "../store/board";
import { getDaemonClient } from "../store/board-connect";
import { panelRoot } from "./panelChrome";
import { EmptyState } from "./EmptyState";
import { usePanelActions } from "./panelCtx";
import type { DirtyPath } from "../daemon/client";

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

function statusLetter(detail: DirtyPath | undefined): string {
  if (!detail) return "M";
  const index = detail.index_status;
  const worktree = detail.worktree_status;
  if (index === "?" || worktree === "?") return "?";
  if (index === "R" || worktree === "R") return "R";
  if (index === "C" || worktree === "C") return "C";
  if (index === "A") return "A";
  if (index === "D" || worktree === "D") return "D";
  if (index === "T" || worktree === "T") return "T";
  if (index === "U" || worktree === "U") return "U";
  if (index !== " ") return index;
  if (worktree !== " ") return worktree;
  return "M";
}

/** Source control — every agent worktree on the board: its branch, the
 * files it touched and a push action. Deska-style: one row per tree,
 * paths under it, push on the right. */
export function SourceControlPanel() {
  const agents = useBoard((s) => s.agents);
  const { openTerm } = usePanelActions();
  const activeBoard = useBoard((s) => s.activeBoard);
  const shipStates = useBoard((s) => s.gitShipStates);
  const [messageDrafts, setMessageDrafts] = useState<Record<string, string>>({});
  // `undefined` means the operator has not made a choice yet, so the whole
  // current dirty list is selected. Once any selection control is touched the
  // array becomes explicit: files appearing later start unchecked instead of
  // silently joining a reviewed selection.
  const [chosenPaths, setChosenPaths] = useState<Record<string, string[] | undefined>>({});
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setChosenPaths((current) => {
      let changed = false;
      const next: Record<string, string[] | undefined> = {};
      for (const [agentId, selection] of Object.entries(current)) {
        if (selection === undefined || !agents[agentId]) {
          changed = true;
          continue;
        }
        const available = new Set(agents[agentId]?.paths ?? []);
        const kept = selection.filter((path) => available.has(path));
        next[agentId] = kept;
        if (kept.length !== selection.length || kept.some((path, index) => selection[index] !== path)) changed = true;
      }
      if (Object.keys(current).length !== Object.keys(next).length) changed = true;
      return changed ? next : current;
    });
  }, [agents]);

  const selectedFor = (agentId: string, paths: string[]) => {
    const selection = chosenPaths[agentId];
    if (selection === undefined) return paths;
    const chosen = new Set(selection);
    return paths.filter((path) => chosen.has(path));
  };

  const ship = (agentId: string, target: "commit" | "push" | "pr") => {
    const agent = useBoard.getState().agents[agentId];
    const dirtyPaths = agent?.paths ?? [];
    // The daemon caps detailed paths at 200 without a separate truncation
    // flag. At the cap, fall back to legacy all-file shipping instead of
    // pretending the visible list is certainly complete.
    const completeList = (agent?.files ?? 0) === dirtyPaths.length && dirtyPaths.length < 200;
    const selected = completeList ? selectedFor(agentId, dirtyPaths) : dirtyPaths;
    // Capable daemons receive even an all-checked list explicitly so files
    // created after the reviewed scan cannot silently join the commit. Older
    // daemons cannot honor that protection; only an untouched default
    // selection falls back to legacy stage-everything compatibility there.
    const explicitSelection = chosenPaths[agentId] !== undefined;
    const selectiveSupported = getDaemonClient()?.supportsSelectiveGitShip() ?? false;
    const selection = completeList && dirtyPaths.length > 0 && (explicitSelection || selectiveSupported) ? selected : null;
    void useBoard.getState().gitShip(agentId, target, messageDrafts[agentId], selection).then((ok) => {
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
        {trees.map((a) => {
          const paths = a.paths ?? [];
          const completeList = (a.files ?? 0) === paths.length && paths.length < 200;
          const selected = selectedFor(a.id, paths);
          const selectedSet = new Set(selected);
          const setSelected = (next: string[]) => setChosenPaths((current) => ({ ...current, [a.id]: next }));
          const detailsAligned = a.pathDetails?.length === paths.length;
          const expanded = expandedPaths[a.id] === true;
          const visiblePaths = expanded ? paths : paths.slice(0, 8);
          return (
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
                  {completeList ? (
                    <>
                      <div style={{ display: "flex", alignItems: "center", gap: 7, margin: "2px 0 4px", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
                        <span>{selected.length}/{paths.length} selected</span>
                        <button type="button" onClick={() => setSelected([...paths])} style={{ border: "none", background: "transparent", color: "var(--cv-accent)", padding: 0, cursor: "pointer", fontSize: "inherit" }}>all</button>
                        <button type="button" onClick={() => setSelected([])} style={{ border: "none", background: "transparent", color: "var(--cv-accent)", padding: 0, cursor: "pointer", fontSize: "inherit" }}>none</button>
                      </div>
                      {visiblePaths.map((path, index) => {
                        const detail = detailsAligned ? a.pathDetails?.[index] : undefined;
                        const label = statusLetter(detail);
                        return (
                        <label key={`${index}:${path}`} style={{ ...mono, display: "flex", alignItems: "center", gap: 6, fontSize: "var(--cv-text-xxs)", color: "var(--cv-waiting)", overflow: "hidden", whiteSpace: "nowrap" }}>
                          <input
                            type="checkbox"
                            checked={selectedSet.has(path)}
                            aria-label={`select ${path}`}
                            onChange={() => {
                              const next = new Set(selected);
                              if (next.has(path)) next.delete(path);
                              else next.add(path);
                              setSelected(paths.filter((candidate) => next.has(candidate)));
                            }}
                            style={{ margin: 0, flex: "none" }}
                          />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }} title={detail?.original_path ? `${detail.original_path} → ${path}` : path}>{label}&nbsp;{path}</span>
                        </label>
                        );
                      })}
                      {paths.length > 8 && (
                        <div style={{ ...mono, display: "flex", alignItems: "center", gap: 7, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
                          <span>{expanded ? `showing all ${paths.length} files` : `+${paths.length - 8} more hidden`}</span>
                          <button
                            type="button"
                            aria-label={`${expanded ? "show fewer" : "show all"} files for ${a.name}`}
                            onClick={() => setExpandedPaths((current) => ({ ...current, [a.id]: !expanded }))}
                            style={{ border: "none", background: "transparent", color: "var(--cv-accent)", padding: 0, cursor: "pointer", fontSize: "inherit" }}
                          >
                            {expanded ? "show less" : "show all"}
                          </button>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      {paths.slice(0, 8).map((path, index) => {
                        const detail = detailsAligned ? a.pathDetails?.[index] : undefined;
                        return (
                        <div key={`${index}:${path}`} style={{ ...mono, fontSize: "var(--cv-text-xxs)", color: "var(--cv-waiting)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={detail?.original_path ? `${detail.original_path} → ${path}` : path}>
                          {statusLetter(detail)}&nbsp;{path}
                        </div>
                        );
                      })}
                      <div style={{ ...mono, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
                        file list truncated; shipping uses all dirty files
                      </div>
                    </>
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
                      disabled={Boolean(shipStates[a.id]) || (completeList && selected.length === 0)}
                      title={completeList && selected.length !== paths.length ? `commit ${selected.length} selected file${selected.length === 1 ? "" : "s"} from ${a.branch ?? a.name}` : `commit ${a.branch ?? a.name}`}
                      onClick={() => ship(a.id, "commit")}
                      style={{ flex: "none" }}
                    >
                      {shipStates[a.id]?.target === "commit" ? "committing…" : "commit"}
                    </button>
                  )}
                  <button
                    className="cv-mini-btn"
                    disabled={Boolean(shipStates[a.id])}
                    title={completeList && selected.length !== paths.length ? (selected.length === 0 ? `push ${a.branch ?? a.name} without committing dirty files` : `commit ${selected.length} selected file${selected.length === 1 ? "" : "s"} if needed and push ${a.branch ?? a.name}`) : `commit if needed and push ${a.branch ?? a.name}`}
                    onClick={() => ship(a.id, "push")}
                    style={{ flex: "none" }}
                  >
                    {shipStates[a.id]?.target === "push" ? "pushing…" : "push"}
                  </button>
                  <button
                    className="cv-mini-btn"
                    disabled={Boolean(shipStates[a.id])}
                    title={completeList && selected.length !== paths.length ? (selected.length === 0 ? `push ${a.branch ?? a.name} and open a pull request without committing dirty files` : `commit ${selected.length} selected file${selected.length === 1 ? "" : "s"} if needed, push and open a pull request for ${a.branch ?? a.name}`) : `commit if needed, push and open a pull request for ${a.branch ?? a.name}`}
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
          );
        })}
      </div>
    </div>
  );
}
