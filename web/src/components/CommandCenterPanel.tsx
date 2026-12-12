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
  if (agent.status === "blocked") return 0;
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
  const [drafts] = useState(() => new Map<string, string>());
  const [gitAgent, setGitAgent] = useState<string | null>(null);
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
  const visibleGroups = useMemo(() => !needle ? groups : groups
    .map((group) => {
      const projectMatches = needle && `${group.title} ${group.subtitle}`.toLowerCase().includes(needle);
      return {
        ...group,
        agents: needle && !projectMatches
          ? group.agents.filter((agent) =>
              [agent.name, agent.account_label ?? "", agent.command ?? "", agent.branch ?? "", agent.worktree ?? "", activityLines[agent.id] ?? agent.lastLine ?? ""]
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
    const files = agent.files ?? 0;
    const canPush = Boolean(agent.branch || agent.worktree);
    const hasGit = canPush || files > 0;
    const showGit = hasGit && gitAgent === agent.id;
    const terminal = () => openTerm({ id: agent.id, name: agent.name });
    const gitLabel = agent.branch || agent.worktree || agent.name;
    const summary = agent.branch || activity;
    const account = [meta.label === agent.name ? null : meta.label, agent.account_label, agent.permission].filter(Boolean).join(" · ");
    return (
      <div key={agent.id} data-testid={`command-agent-${agent.id}`}
        className="cv-agent-entry" data-active={expanded || showGit}>
        <div className="cv-agent-line">
          <button className="cv-agent-identity" type="button"
            title={chat ? `Chat with ${agent.name}` : `open ${agent.name}'s terminal`}
            aria-label={chat ? `Chat with ${agent.name}` : `Open ${agent.name}'s terminal`}
            aria-expanded={chat ? expanded : undefined}
            onClick={chat ? () => setOpenThread(expanded ? null : agent.id) : terminal}>
            <CliMark cli={cli} color={meta.color} size={17} />
            <span className="cv-agent-title">{agent.name}</span>
            {chat && <Icon name="thread" size={13} />}
          </button>
          {hasGit && (
            <button type="button" className="cv-project-tool" title={`Git actions for ${gitLabel}`}
              aria-label={`Git actions for ${agent.name}`} aria-expanded={showGit}
              onClick={() => setGitAgent(showGit ? null : agent.id)}>
              <Icon name="git" size={15} />
              {files > 0 && <span>{files > 99 ? "99+" : files}</span>}
            </button>
          )}
          <button className="cv-project-tool" type="button" title={`focus ${agent.name} on the canvas`}
            aria-label={`Focus ${agent.name} on the canvas`} onClick={event => { event.stopPropagation(); jumpToAgent(agent); }}>
            <Icon name="center-agent" size={15} />
          </button>
          {chat && (
            <button className="cv-project-tool" type="button" title={`open ${agent.name}'s terminal`}
              aria-label={`Open ${agent.name}'s terminal`} onClick={terminal}>
              <Icon name="terminal" size={16} />
            </button>
          )}
        </div>
        <div className="cv-agent-meta">
          <span title={account}>{account}</span>
          <span className="cv-agent-status" title={alert || status}>
            <i style={{ backgroundColor: STATUS_COLOR[status] }} />{alert ? "needs you" : status}
          </span>
        </div>
        {summary && !expanded && !showGit && (
          <div className="cv-agent-output" title={[agent.branch, activity].filter(Boolean).join("\n")}>{summary}</div>
        )}
        {showGit && (
          <div className="cv-agent-git" role="group" aria-label={`Git for ${agent.name}`}>
            <span title={gitLabel}>{gitLabel}</span>
            {files > 0 && <button className="cv-mini-btn" title={`review ${agent.name}'s uncommitted diff`}
              onClick={event => { event.stopPropagation(); useBoard.getState().openReview(agent.id); }}>Review</button>}
            {canPush && <button className="cv-mini-btn" title={`push ${gitLabel}`}
              onClick={() => gitPush(agent.id)}>Push</button>}
          </div>
        )}
        {expanded && (
          <ProjectThread agent={agent} canvas={canvas} initialDraft={drafts.get(agent.id) ?? ""}
            onDraft={text => { if (text) drafts.set(agent.id, text); else drafts.delete(agent.id); }} />
        )}
      </div>
    );
  };

  return (
    <div style={style} className="cv-projects">
      <div className="cv-project-search">
        <Icon name="search" size={15} />
        <input aria-label="Filter projects and agents" placeholder="Find projects, agents or branches"
          value={query} onChange={e => setQuery(e.target.value)} />
        {query && <button className="cv-project-tool" aria-label="Clear filter" onClick={() => setQuery("")}>
          <Icon name="x" size={13} />
        </button>}
      </div>
      <div className="cv-project-summary">
        {totals.projects} project{totals.projects !== 1 && "s"} · {totals.agents} agent{totals.agents !== 1 && "s"} · {totals.live} live
        {totals.files > 0 && ` · ${totals.files} changed file${totals.files === 1 ? "" : "s"}`}
      </div>
      <div className="cv-project-scroll nowheel" data-testid="command-center-scroll">
        {visibleGroups.length === 0 && (
          <EmptyState compact icon="panels" title={needle ? "No matching projects" : "No projects yet"}>
            {needle ? "Clear the filter or try a branch, CLI, or agent name." : "Create a workspace or spawn an agent and it appears here."}
          </EmptyState>
        )}
        {visibleGroups.map(group => {
          const folded = !!collapsed[group.key];
          const board = group.boardId ?? group.workspace?.board_id ?? group.agents[0]?.board_id ?? "main";
          return (
            <section key={group.key} data-testid={`command-project-${group.key}`}>
              <div className="cv-project-head">
                <button className="cv-project-toggle" aria-label={`Toggle ${group.title} agents`}
                  title={group.repo ?? group.subtitle} aria-expanded={!folded}
                  onClick={() => setCollapsed(prev => ({ ...prev, [group.key]: !folded }))}>
                  <Icon name="ph-caret-right" size={12} />
                  <Icon name={folded ? "ph-folder" : "ph-folder-open"} size={16} />
                  <strong>{group.title}</strong>
                  <span>{group.agents.length}</span>
                </button>
                {board !== activeBoard && (
                  <button className="cv-project-board" title={`switch to ${boards[board] ?? board}`}
                    onClick={() => void setActiveBoard(board)}>{boards[board] ?? board}</button>
                )}
              </div>
              {!folded && (group.agents.length ? group.agents.map(agentRow) :
                <div className="cv-project-empty">No agents in this project yet.</div>)}
            </section>
          );
        })}
      </div>
    </div>
  );
}
