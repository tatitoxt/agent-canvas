import { useMemo, useState } from "react";
import { orderedAgents, useBoard, type LiveAgent, type LiveWorkspace } from "../store/board";
import { ProjectThread } from "./ProjectThread";
import { isChatAgentCommand } from "../agentChoices";
import { Icon } from "./icons";
import { CliMark } from "./CliMark";
import { cliMeta } from "../board/nodes";
import { EmptyState } from "./EmptyState";
import { panelRoot } from "./panelChrome";
import { usePanelActions } from "./panelCtx";

const STATUS_COLOR: Record<string, string> = {
  working: "var(--cv-working)",
  waiting: "var(--cv-waiting)",
  blocked: "var(--cv-blocked)",
  paused: "var(--cv-waiting)",
  done: "var(--cv-done)",
  idle: "var(--cv-idle)",
  exited: "var(--cv-idle)",
};

const mono: React.CSSProperties = {
  fontFamily: "var(--cv-font-mono)",
  fontSize: "var(--cv-text-xxs)",
  color: "var(--cv-ink-dim)",
};

type ProjectGroup = {
  key: string;
  title: string;
  subtitle: string;
  boardId?: string | null;
  repo?: string;
  workspace?: LiveWorkspace;
  agents: LiveAgent[];
};

function repoLabel(repo?: string) {
  if (!repo) return "";
  const clean = repo.replace(/[\\/]+$/, "");
  return clean.split(/[\\/]/).pop() || clean;
}

function statusRank(agent: LiveAgent, attention?: string) {
  if (attention) return 0;
  if (agent.status === "waiting") return 1;
  if (agent.status === "working") return 2;
  if (agent.status === "paused") return 3;
  if (agent.status === "exited") return 5;
  return 4;
}

function groupAgents(
  agents: LiveAgent[],
  workspaces: Record<string, LiveWorkspace>,
  boards: Record<string, string>,
): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();

  for (const workspace of Object.values(workspaces)) {
    groups.set(`workspace:${workspace.id}`, {
      key: `workspace:${workspace.id}`,
      title: workspace.name,
      subtitle: repoLabel(workspace.repo) || workspace.repo,
      boardId: workspace.board_id,
      repo: workspace.repo,
      workspace,
      agents: [],
    });
  }

  for (const agent of agents) {
    const boardId = agent.board_id ?? "main";
    const workspace = agent.workspace_id ? workspaces[agent.workspace_id] : undefined;
    const key = workspace ? `workspace:${workspace.id}` : `board:${boardId}`;
    if (!groups.has(key)) {
      groups.set(key, workspace
        ? {
            key,
            title: workspace.name,
            subtitle: repoLabel(workspace.repo) || workspace.repo,
            boardId: workspace.board_id,
            repo: workspace.repo,
            workspace,
            agents: [],
          }
        : {
            key,
            title: boards[boardId] ?? "Main",
            subtitle: "unassigned agents",
            boardId,
            agents: [],
          });
    }
    groups.get(key)!.agents.push(agent);
  }

  return [...groups.values()]
    .map((group) => ({
      ...group,
      agents: orderedAgents(group.agents).sort((a, b) => statusRank(a) - statusRank(b) || a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => {
      const aLive = a.agents.some((agent) => agent.status === "working" || agent.status === "waiting") ? 0 : 1;
      const bLive = b.agents.some((agent) => agent.status === "working" || agent.status === "waiting") ? 0 : 1;
      return aLive - bLive || a.title.localeCompare(b.title);
    });
}

/** Command Center — the linear control-plane view over the spatial canvas:
 * projects/worktrees first, agents/chats underneath, with fast jump and ship
 * actions. It complements Mission Map instead of replacing it. */
export function CommandCenterPanel() {
  return <CommandCenterContent style={{ ...panelRoot, padding: "12px 10px" }} />;
}

/** Shared command-center body. The canvas panel supplies the floating-panel
 * frame; the dock supplies a fixed screen-edge frame. */
export function CommandCenterContent({ style }: { style: React.CSSProperties }) {
  const canvas = useBoard(s => s.canvasId);
  return <ProjectList key={canvas} style={style} canvas={canvas} />;
}

function ProjectList({ style, canvas }: { style: React.CSSProperties; canvas: string | null }) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [openThread, setOpenThread] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const agentsRecord = useBoard((s) => s.agents);
  const workspaces = useBoard((s) => s.workspaces);
  const boards = useBoard((s) => s.boards);
  const activeBoard = useBoard((s) => s.activeBoard);
  const attention = useBoard((s) => s.attention);
  const activityLines = useBoard((s) => s.activityLines);
  const requestFocus = useBoard((s) => s.requestFocus);
  const setActiveBoard = useBoard((s) => s.setActiveBoard);
  const gitPush = useBoard((s) => s.gitPush);
  const bringCardToFront = useBoard((s) => s.bringCardToFront);
  const { openTerm } = usePanelActions();
  const [query, setQuery] = useState("");

  const agents = useMemo(() => Object.values(agentsRecord), [agentsRecord]);
  const groups = useMemo(() => groupAgents(agents, workspaces, boards), [agents, workspaces, boards]);
  const needle = query.trim().toLowerCase();
  const visibleGroups = useMemo(() => groups
    .map((group) => {
      const projectMatches = needle && `${group.title} ${group.subtitle}`.toLowerCase().includes(needle);
      return {
        ...group,
        agents: needle && !projectMatches
          ? group.agents.filter((agent) =>
              [agent.name, agent.command ?? "", agent.branch ?? "", agent.worktree ?? "", activityLines[agent.id] ?? agent.lastLine ?? ""]
                .join(" ")
                .toLowerCase()
                .includes(needle),
            )
          : group.agents,
      };
    })
    .filter((group) =>
      !needle ||
      group.agents.length > 0 ||
      `${group.title} ${group.subtitle}`.toLowerCase().includes(needle),
    ), [activityLines, groups, needle]);

  const totals = useMemo(() => ({
    projects: groups.length,
    agents: agents.length,
    live: agents.filter((a) => a.status === "working" || a.status === "waiting").length,
    files: agents.reduce((n, a) => n + (a.files ?? 0), 0),
  }), [agents, groups.length]);

  const jumpToAgent = (agent: LiveAgent) => {
    const boardId = agent.board_id ?? "main";
    if (boardId === activeBoard) {
      bringCardToFront(agent.id);
      requestFocus(agent.id);
      return;
    }
    void Promise.resolve(setActiveBoard(boardId)).then((changed) => {
      if (changed !== false) window.setTimeout(() => {
        bringCardToFront(agent.id);
        requestFocus(agent.id);
      }, 90);
    });
  };

  const agentRow = (agent: LiveAgent) => {
    const cli = (agent.command ?? "bash").split(/\s+/)[0];
    const meta = cliMeta(cli);
    const alert = attention[agent.id];
    const activity = activityLines[agent.id] ?? agent.lastLine;
    const chat = isChatAgentCommand(agent.command);
    const expanded = chat && openThread === agent.id;
    const status = alert ? "blocked" : agent.status;
    return (
      <div
        key={agent.id}
        data-testid={`command-agent-${agent.id}`}
        style={{
          border: "1px solid var(--cv-glass-edge)",
          borderRadius: 10,
          background: alert ? "color-mix(in srgb, var(--cv-blocked) 5%, transparent)" : "transparent",
          padding: "7px 8px 7px 9px",
          display: "flex",
          flexDirection: "column",
          gap: 5,
        }}
      >
        <div style={{ display: "grid", gridTemplateColumns: "8px minmax(0,1fr) auto", alignItems: "center", gap: 8 }}>
          <span
            aria-label={status}
            style={{ width: 7, height: 7, borderRadius: 99, background: STATUS_COLOR[status] ?? "var(--cv-idle)" }}
          />
          <button
            onClick={(e) => {
              e.stopPropagation();
              jumpToAgent(agent);
            }}
            title={`focus ${agent.name} on the canvas`}
            style={{
              border: "none",
              background: "transparent",
              color: "var(--cv-ink)",
              padding: 0,
              minWidth: 0,
              textAlign: "left",
              cursor: "pointer",
            }}
          >
            <div style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {agent.name}
            </div>
            <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: meta.color }}>
                <CliMark cli={cli} color={meta.color} size={10} />
                {meta.label}
              </span>
              {agent.permission ? ` · ${agent.permission}` : ""}
              {agent.account_label ? ` · ${agent.account_label}` : ""}
            </div>
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            {(agent.branch || agent.worktree) && (
              <button
                className="cv-mini-btn"
                title={`push ${agent.branch ?? agent.name}`}
                onClick={() => gitPush(agent.id)}
              >
                push
              </button>
            )}
            {(agent.files ?? 0) > 0 && (
              <button
                className="cv-mini-btn"
                title={`review ${agent.name}'s uncommitted diff`}
                onClick={(event) => {
                  event.stopPropagation();
                  useBoard.getState().openReview(agent.id);
                }}
              >
                review
              </button>
            )}
            <button
              className="cv-mini-btn"
              title={`open ${agent.name}'s terminal`}
              onClick={() => openTerm({ id: agent.id, name: agent.name })}
            >
              terminal
            </button>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6, minWidth: 0 }}>
          {agent.branch && (
            <span style={{ ...mono, maxWidth: "46%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={agent.branch}>
              {agent.branch}
            </span>
          )}
          {(agent.files ?? 0) > 0 && (
            <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-waiting)", flex: "none" }}>
              {agent.files} file{agent.files === 1 ? "" : "s"}
            </span>
          )}
          {chat && (
            <button className="cv-mini-btn" aria-label={`Chat with ${agent.name}`}
              aria-expanded={expanded} onClick={() => setOpenThread(expanded ? null : agent.id)}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, color: expanded ? "var(--cv-accent)" : undefined }}>
              <Icon name="thread" size={12} /> Chat
            </button>
          )}
          <span style={{ flex: 1 }} />
          <span style={{ fontSize: "var(--cv-text-xxs)", color: alert ? "var(--cv-blocked)" : "var(--cv-ink-faint)", flex: "none" }}>
            {alert ? "needs you" : status}
          </span>
        </div>
        {activity && (
          <div
            title={activity}
            style={{
              fontSize: "var(--cv-text-xxs)",
              color: "var(--cv-ink-faint)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {activity}
          </div>
        )}
        {expanded && (
          <ProjectThread agent={agent} canvas={canvas} draft={drafts[agent.id] ?? ""}
            setDraft={text => setDrafts(prev => ({ ...prev, [agent.id]: text }))} />
        )}
      </div>
    );
  };

  return (
    <div style={style}>
      <div style={{ padding: "0 12px 8px", flexShrink: 0 }}>
        <input
          aria-label="Filter projects and agents"
          placeholder="filter projects, agents, branches…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{
            width: "100%",
            boxSizing: "border-box",
            background: "var(--cv-ink-fill-control)",
            border: "1px solid var(--cv-hairline)",
            borderRadius: 9,
            height: 30,
            padding: "0 10px",
            fontSize: "var(--cv-text-xs)",
            color: "var(--cv-ink)",
            outline: "none",
          }}
        />
        <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", paddingTop: 6 }}>
          {totals.projects} project{totals.projects !== 1 && "s"} · {totals.agents} agent{totals.agents !== 1 && "s"} · {totals.live} live · {totals.files} changed file{totals.files !== 1 && "s"}
        </div>
      </div>
      <div data-testid="command-center-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 9, paddingBottom: 4 }}>
        {visibleGroups.length === 0 && (
          <EmptyState compact icon="panels" title={needle ? "No matching projects" : "No projects yet"}>
            {needle ? "Clear the filter or try a branch, CLI, or agent name." : "Create a workspace or spawn an agent and it appears here."}
          </EmptyState>
        )}
        {visibleGroups.map((group) => {
          const live = group.agents.filter((a) => a.status === "working" || a.status === "waiting").length;
          const files = group.agents.reduce((n, a) => n + (a.files ?? 0), 0);
          const folded = !!collapsed[group.key];
          const toggle = () => setCollapsed(prev => ({ ...prev, [group.key]: !folded }));
          const groupBoard = group.boardId ?? group.workspace?.board_id ?? group.agents[0]?.board_id ?? "main";
          return (
            <section key={group.key} data-testid={`command-project-${group.key}`} style={{ display: "flex", flexDirection: "column", gap: 5 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
                <button type="button" className="cv-project-toggle" aria-label={`Toggle ${group.title} agents`}
                  aria-expanded={!folded}
                  onClick={toggle}>
                  <Icon name="ph-caret-right" size={12} />
                </button>
                <button
                  onClick={() => {
                    if (groupBoard !== activeBoard) void setActiveBoard(groupBoard);
                    else toggle();
                  }}
                  title={groupBoard === activeBoard ? `${folded ? "Expand" : "Collapse"} ${group.title}` : `switch to ${boards[groupBoard] ?? groupBoard}`}
                  style={{
                    border: "none",
                    background: "transparent",
                    padding: "2px 0 3px",
                    minWidth: 0,
                    flex: 1,
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "baseline", gap: 7, minWidth: 0 }}>
                    <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 650, color: "var(--cv-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {group.title}
                    </span>
                    {groupBoard !== activeBoard && (
                      <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-accent)", flex: "none" }}>
                        {boards[groupBoard] ?? groupBoard}
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={group.repo}>
                    {group.subtitle || "project"} · {group.agents.length} agent{group.agents.length === 1 ? "" : "s"}
                    {live ? ` · ${live} live` : ""}
                    {files ? ` · ${files} file${files === 1 ? "" : "s"}` : ""}
                  </div>
                </button>
              </div>
              {folded ? null : group.agents.length === 0 ? (
                <div style={{ margin: "0 12px", border: "1px dashed var(--cv-glass-edge)", borderRadius: 9, padding: "7px 9px", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
                  No agents in this project yet.
                </div>
              ) : (
                group.agents.map(agentRow)
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
