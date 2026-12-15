import { useEffect, useMemo, useState } from "react";
import { orderedAgents, useBoard, type LiveAgent, type LiveWorkspace } from "../store/board";
import type { Bot } from "../store/bots";
import { getDaemonClient } from "../store/board-connect";
import { ProjectThread } from "./ProjectThread";
import { commandBinary, isChatAgentCommand } from "../agentChoices";
import { Icon } from "./icons";
import { CliMark } from "./CliMark";
import { cliMeta } from "../board/nodes";
import { BotFace } from "./BotIdentity";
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


function formatBytes(bytes?: number) {
  if (!bytes) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function dirtyStatus(detail?: { index_status: string; worktree_status: string }) {
  if (!detail) return "?";
  return `${detail.index_status}${detail.worktree_status}`.replace(/\s/g, "") || "?";
}

function trimOuterBlankLines(text: string) {
  return text.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/(?:\r?\n[ \t]*)+$/, "");
}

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
  const [gitAgent, setGitAgent] = useState<string | null>(null);
  const [detailAgent, setDetailAgent] = useState<string | null>(null);
  const agentsRecord = useBoard((s) => s.agents);
  const workspaces = useBoard((s) => s.workspaces);
  const boards = useBoard((s) => s.boards);
  const panelNodes = useBoard((s) => s.panelNodes);
  const botAccess = useBoard((s) => s.botAccess);
  const connected = useBoard((s) => s.connected);
  const [botDirectory, setBotDirectory] = useState<Record<string, { bot: Bot }>>({});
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
  const botLinks = useMemo(() => {
    const byAgent = new Map<string, { bot: Bot }>();
    const byRun = new Map<string, { bot: Bot }>();
    const claimedRuns = new Set<string>();
    for (const nodes of Object.values(panelNodes)) {
      for (const node of Object.values(nodes)) {
        const task = node.task;
        if (!task?.bot) continue;
        const link = { bot: task.bot };
        if (task.agentId) byAgent.set(task.agentId, link);
        if (task.run) {
          byRun.set(task.run, link);
          if (task.agentId) claimedRuns.add(task.run);
        }
      }
    }
    return { byAgent, byRun, claimedRuns };
  }, [panelNodes]);
  const botBoardKey = [...new Set(agents.map((agent) => agent.board_id ?? "main"))].sort().join("|");
  const agentBoardKey = agents.map((agent) => `${agent.board_id ?? "main"}:${agent.id}`).sort().join("|");
  useEffect(() => {
    if (!botAccess || !connected || !detailAgent) {
      setBotDirectory({});
      return;
    }
    const client = getDaemonClient();
    if (!client) return;
    const boardsToRead = botBoardKey.split("|").filter(Boolean);
    if (!boardsToRead.length) {
      setBotDirectory({});
      return;
    }
    let active = true;
    void Promise.all(boardsToRead.map(async (board) => {
      try {
        return await client.bots(board, { kind: "list" });
      } catch {
        return null;
      }
    })).then((results) => {
      if (!active) return;
      const directory: Record<string, { bot: Bot }> = {};
      for (const data of results) {
        if (!data) continue;
        const profiles = new Map(data.bots.map((bot) => [bot.id, bot]));
        for (const run of data.runs) {
          const bot = run.bot ?? profiles.get(run.bot_id);
          if (bot && run.agent_id) directory[run.agent_id] = { bot };
        }
      }
      setBotDirectory(directory);
    });
    return () => { active = false; };
    // agentBoardKey captures add/remove/board moves without refetching on every
    // status or terminal-output update.
  }, [botAccess, connected, detailAgent, botBoardKey, agentBoardKey]);
  const groups = useMemo(() => groupAgents(agents, workspaces, boards), [agents, workspaces, boards]);
  const needle = query.trim().toLowerCase();
  const visibleGroups = useMemo(() => {
    if (!needle) return groups;
    return groups.flatMap(group => {
      if (`${group.title} ${group.subtitle}`.toLowerCase().includes(needle)) return [group];
      const matches = group.agents.filter(agent => {
        // Search the CLI identity, not hidden flags, environment variables or prompts.
        const cli = commandBinary(agent.command ?? "bash");
        return [agent.name, agent.account_label, cli, cliMeta(cli).label, agent.branch, agent.worktree,
          activityLines[agent.id] ?? agent.lastLine].some(value => value?.toLowerCase().includes(needle));
      });
      return matches.length ? [{ ...group, agents: matches }] : [];
    });
  }, [activityLines, groups, needle]);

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

  const openAgentReview = (agent: LiveAgent) => {
    const open = () => useBoard.getState().openReview(agent.id);
    const boardId = agent.board_id ?? "main";
    if (boardId === activeBoard) {
      open();
      return;
    }
    void Promise.resolve(setActiveBoard(boardId)).then((changed) => {
      if (changed !== false) open();
    });
  };

  const agentRow = (agent: LiveAgent) => {
    const cli = commandBinary(agent.command ?? "bash");
    const meta = cliMeta(cli);
    const alert = attention[agent.id];
    const activity = activityLines[agent.id] ?? agent.lastLine;
    const chat = isChatAgentCommand(agent.command);
    const expanded = chat && openThread === agent.id;
    const detailed = detailAgent === agent.id;
    const status = alert ? "blocked" : agent.status;
    const files = agent.files ?? 0;
    const canPush = Boolean(agent.branch || agent.worktree);
    const hasGit = canPush || files > 0;
    const showGit = hasGit && gitAgent === agent.id;
    const terminal = () => openTerm({ id: agent.id, name: agent.name });
    const gitLabel = agent.branch || agent.worktree || agent.name;
    const summary = agent.branch || activity;
    const account = [meta.label === agent.name ? null : meta.label, agent.account_label, agent.permission].filter(Boolean).join(" · ");
    const boardId = agent.board_id ?? "main";
    const workspaceName = agent.workspace_id ? workspaces[agent.workspace_id]?.name ?? "Missing workspace" : boards[boardId] ?? "Main";
    const usage = agent.usage;
    const outputSize = formatBytes(agent.output_bytes);
    const directBotLink = botLinks.byAgent.get(agent.id) ?? botDirectory[agent.id];
    const runBotLink = botLinks.claimedRuns.has(agent.name) ? undefined : botLinks.byRun.get(agent.name);
    const botLink = botAccess ? directBotLink ?? runBotLink : undefined;
    const botMemory = botLink && !botLink.bot.memory_off ? trimOuterBlankLines(botLink.bot.memory) : "";
    const paths = agent.paths ?? [];
    const detailsAligned = agent.pathDetails?.length === paths.length;
    return (
      <div key={agent.id} data-testid={`command-agent-${agent.id}`}
        className="cv-agent-entry" data-active={expanded || showGit || detailed}>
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
          <button type="button" className="cv-project-tool cv-detail-toggle" title={`Details for ${agent.name}`}
            aria-label={`Details for ${agent.name}`} aria-expanded={detailed}
            onClick={() => {
              setDetailAgent(detailed ? null : agent.id);
              if (!detailed) setGitAgent(null);
            }}>
            <Icon name="ph-caret-right" size={12} />
          </button>
          {hasGit && (
            <button type="button" className="cv-project-tool" title={`Git actions for ${gitLabel}`}
              aria-label={`Git actions for ${agent.name}`} aria-expanded={showGit}
              onClick={() => {
                setGitAgent(showGit ? null : agent.id);
                if (!showGit) setDetailAgent(null);
              }}>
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
        {detailed && (
          <div className="cv-agent-detail" data-testid={`command-agent-detail-${agent.id}`}>
            <dl className="cv-agent-detail-grid">
              <dt>Provider</dt><dd title={agent.command}>{meta.label}</dd>
              <dt>Project</dt><dd title={workspaceName}>{workspaceName}</dd>
              {agent.permission && <><dt>Permission</dt><dd>{agent.permission}</dd></>}
              {agent.branch && <><dt>Branch</dt><dd title={agent.branch}>{agent.branch}</dd></>}
              {agent.worktree && <><dt>Worktree</dt><dd title={agent.worktree}>{agent.worktree}</dd></>}
              {usage && <><dt>Tokens</dt><dd>{usage.input_tokens.toLocaleString()} in · {usage.output_tokens.toLocaleString()} out</dd></>}
              {outputSize && <><dt>Terminal</dt><dd>{outputSize}{agent.private ? " · operator-only" : ""}</dd></>}
              {agent.restored && <><dt>Session</dt><dd>restored after reconnect</dd></>}
            </dl>
            {alert && <div className="cv-agent-attention"><b>Needs you</b><span>{alert}</span></div>}
            {activity && <div className="cv-agent-activity"><span>Latest activity</span><p>{activity}</p></div>}
            {paths.length > 0 && (
              <div className="cv-agent-paths" aria-label={`Changed files for ${agent.name}`}>
                <span>{files} changed file{files === 1 ? "" : "s"}</span>
                {paths.slice(0, 4).map((path, index) => {
                  const detail = detailsAligned ? agent.pathDetails?.[index] : undefined;
                  return <code key={`${index}:${path}`} title={detail?.original_path ? `${detail.original_path} → ${path}` : path}>{dirtyStatus(detail)} {path}</code>;
                })}
                {paths.length > 4 && <small>+{paths.length - 4} more in Source Control</small>}
              </div>
            )}
            {botLink && (
              <div className="cv-agent-bot">
                <BotFace bot={botLink.bot} size={28} />
                <div className="cv-agent-bot-copy">
                  <b>Bot · {botLink.bot.name}</b>
                  <div className="cv-agent-bot-context">
                    <span>Instructions</span>
                    <p tabIndex={0}>{botLink.bot.instructions}</p>
                  </div>
                  {botLink.bot.memory_off ? <small>Memory off</small> : botMemory ? (
                    <div className="cv-agent-bot-context">
                      <span>Memory</span>
                      <p tabIndex={0}>{botMemory}</p>
                    </div>
                  ) : <small>No saved memory</small>}
                </div>
              </div>
            )}
            <div className="cv-agent-detail-actions">
              <button className="cv-mini-btn" type="button" onClick={terminal}>Terminal</button>
              <button className="cv-mini-btn" type="button" onClick={() => jumpToAgent(agent)}>Focus</button>
              {files > 0 && <button className="cv-mini-btn" type="button" onClick={() => openAgentReview(agent)}>Review diff</button>}
            </div>
          </div>
        )}
        {showGit && (
          <div className="cv-agent-git" role="group" aria-label={`Git for ${agent.name}`}>
            <span title={gitLabel}>{gitLabel}</span>
            {files > 0 && <button className="cv-mini-btn" title={`review ${agent.name}'s uncommitted diff`}
              onClick={event => { event.stopPropagation(); openAgentReview(agent); }}>Review</button>}
            {canPush && <button className="cv-mini-btn" title={`push ${gitLabel}`}
              onClick={() => gitPush(agent.id)}>Push</button>}
          </div>
        )}
        {expanded && (
          <ProjectThread agent={agent} canvas={canvas} />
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
