import { BotLabel } from "./BotIdentity";
import { useBotReminders, refreshBotReminders } from "../store/botReminders";
import {
  activeBotRuns,
  botRunsNeedingReview,
  refreshBotRuns,
  useBotRuns,
  type BoardBotRun,
} from "../store/botRuns";
import { getDaemonClient } from "../store/board-connect";
import { blankTask } from "../store/canvasTask";
import { inboxItems } from "../store/inbox";
import { Icon } from "./icons";
import "./InboxPanel.css";
import type { Bot } from "../store/bots";
import type { SnapshotPlanTask } from "../daemon/client";
import { useEffect, useRef, useState } from "react";
import { acpPermissionKey, firstAcpApproval, useBoard } from "../store/board";
import { panelRoot } from "./panelChrome";
import { EmptyState } from "./EmptyState";

const rowStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 2,
  width: "100%",
  textAlign: "left",
  padding: "9px 12px",
  borderRadius: 10,
  border: "none",
  background: "transparent",
  cursor: "pointer",
  color: "var(--cv-ink)",
};

const groupLabel: React.CSSProperties = {
  fontSize: "var(--cv-text-xxs)",
  fontWeight: 400,
  letterSpacing: "0.02em",
  color: "var(--cv-ink-faint)",
  padding: "10px 12px 4px",
};

function botRunProfile(run: BoardBotRun): Bot {
  return run.bot ?? {
    id: run.bot_id,
    name: "Deleted bot",
    workspace: "",
    cli: "codex",
    instructions: "",
    memory: "",
  };
}

function botRunTime(value?: string | null) {
  if (!value) return "not started";
  return new Date(value.replace(" ", "T") + "Z").toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function openBotRun(run: BoardBotRun) {
  const open = () => {
    const state = useBoard.getState();
    const panels = state.panelNodes[run.board];
    const target = panels?.[run.task_id] ? run.task_id : run.agent_id;
    if (!target) return false;
    state.requestNav("canvas");
    if (panels?.[target]?.collapsed) state.collapsePanelNode(target, false);
    state.bringCardToFront(target);
    state.requestFocus(target);
    return true;
  };
  const state = useBoard.getState();
  if (run.board === state.activeBoard) return open();
  void Promise.resolve(state.setActiveBoard(run.board)).then((ok) => {
    if (ok) open();
  });
  return true;
}

function BotExecutionCard({ run, review }: { run: BoardBotRun; review: boolean }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const panels = useBoard((s) => s.panelNodes[run.board]);
  const agent = useBoard((s) => (run.agent_id ? s.agents[run.agent_id] : undefined));
  const bot = botRunProfile(run);
  const canOpen = Boolean(panels?.[run.task_id] || agent);
  const status = run.state.replaceAll("_", " ");
  const detail = run.error || (run.state === "interrupted"
    ? "The host restarted while this run was active. Review the result before retrying."
    : run.state === "ended"
      ? "The process ended. Review the thread before retrying."
      : run.state === "spawn_failed"
        ? "The run failed before the agent started."
        : run.state === "released"
          ? "The run was cancelled before completion."
          : bot.instructions);

  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(false), 4000);
    return () => window.clearTimeout(timer);
  }, [confirming]);

  async function act(action: "mark_reviewed" | "cancel") {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const client = getDaemonClient();
      if (!client) throw new Error("Reconnect to continue.");
      await client.bots(run.board, { kind: action, execution_id: run.execution_id });
      refreshBotRuns();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  return <section className="bot-review" data-bot-execution={run.execution_id}>
    <BotLabel bot={bot}/>
    <small>{status} · {run.origin} · {botRunTime(run.finished_at ?? run.started_at ?? run.created)}</small>
    {detail && <p>{detail}</p>}
    {error && <small role="alert">{error}</small>}
    <footer>
      <button className="cv-mini-btn" disabled={!canOpen} title={canOpen ? "Open the bot conversation" : "The conversation card is no longer on this canvas"} onClick={() => openBotRun(run)}>Open thread</button>
      {review ? <button className="cv-mini-btn" style={{color:"var(--cv-accent)"}} disabled={busy} onClick={() => void act("mark_reviewed")}>{busy ? "Reviewing…" : "Mark reviewed"}</button> :
        <button className="cv-mini-btn" style={confirming ? {color:"var(--cv-danger, #c66)"} : undefined} disabled={busy} title={run.state === "started" ? "Stop this bot process" : "Release this pre-launch reservation"} onClick={() => {
          if (!confirming) setConfirming(true);
          else void act("cancel");
        }}>{busy ? "Cancelling…" : confirming ? "Confirm cancel" : "Cancel run"}</button>}
    </footer>
  </section>;
}

function NotificationGroup({ label, count, actions, children }: {
  label: string; count: number; actions?: React.ReactNode; children: React.ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <section className="cv-inbox-section">
      <div className="cv-inbox-heading">
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Icon name="bell" size={14} />{label}<span>{count}</span><Icon name="ph-caret-right" size={12} />
        </button>
        {open && actions}
      </div>
      {open ? <div className="cv-inbox-stream">{children}</div> : <div className="cv-inbox-folded" aria-hidden="true" />}
    </section>
  );
}

/** Deska-style inbox: work grouped by what it needs from you — agents
 * waiting on input, blocked runs, delegations still in flight. */
export function InboxPanel({ onOpenAgent }: { onOpenAgent: (id: string) => void }) {
  const [batchAction, setBatchAction] = useState<"approveInput" | "denyInput" | null>(null);
  const [autoChoice,setAutoChoice]=useState<{id:string;line:string;permissionId?:number;optionId?:string}|null>(null);
  const batchInProgress = useRef(false);
  const agents = useBoard((s) => s.agents);
  const notificationLog = useBoard((s) => s.notificationLog);
  const activityLines = useBoard((s) => s.activityLines);
  const edges = useBoard((s) => s.edges);
  const dismissedReturns = useBoard((s) => s.dismissedReturns);
  const approvals = useBoard((s) => s.approvals);
  const planTasks = useBoard((s) => s.planTasks);
  const boards = useBoard((s) => s.boards);
  useEffect(()=>{
    if(autoChoice && approvals[autoChoice.id]!==autoChoice.line) setAutoChoice(null);
  },[autoChoice,approvals]);
  const approvalRequests = useBoard((s) => s.approvalRequests);
  const acpApprovals = useBoard((s) => s.acpApprovals);
  const acpPermissionRequests = useBoard((s) => s.acpPermissionRequests);
  const attention = useBoard((s) => s.attention);

  const alerts = Object.entries(attention).map(([id, reason]) => ({
    id,
    reason,
    name: agents[id]?.name ?? id.slice(0, 8),
  }));
  const held = Object.entries(approvals).map(([id, line]) => ({
    id,
    line,
    name: agents[id]?.name ?? id.slice(0, 8),
    pending: Boolean(approvalRequests[id]),
  }));
  const acpHeldIds = new Set(
    Object.entries(acpApprovals)
      .filter(([, queue]) => queue.length > 0)
      .map(([agentId]) => agentId),
  );
  // Bulk actions are only safe for legacy terminal command patterns. Structured
  // ACP permissions each carry provider-specific consequences and exact option
  // identities, so they must be reviewed and answered one at a time.
  const actionableHeld = held.filter((h) => !h.pending && !acpHeldIds.has(h.id));
  const sendApprovals = async (action: "approveInput" | "denyInput", label: string) => {
    if (batchInProgress.current) return;
    batchInProgress.current = true;
    setBatchAction(action);
    let sent = 0;
    try {
      for (const item of actionableHeld) {
        if (await useBoard.getState()[action](item.id)) sent += 1;
      }
      const failed = actionableHeld.length - sent;
      useBoard.getState().notify(
        failed === 0
          ? `${label}: ${sent} command${sent === 1 ? "" : "s"} sent`
          : `${label}: ${sent} sent, ${failed} failed — reconnect and retry`,
      );
    } finally {
      batchInProgress.current = false;
      setBatchAction(null);
    }
  };
  const botRuns = useBotRuns();
  const botReviews = botRunsNeedingReview(botRuns);
  const runningBots = activeBotRuns(botRuns);
  const { needsYou, possiblyWaiting, inFlight, done, planQuestions } =
    inboxItems({ agents, edges, approvals, attention, dismissedReturns, planTasks, botReviews });
  const reminders = useBotReminders();
  const boardPanels=useBoard(s=>s.panelNodes[s.activeBoard]);
  const board=useBoard(s=>s.activeBoard);
  const canvas=useBoard(s=>s.canvasId);
  const ready=useBoard(s=>s.botAccess&&s.connected&&!s.snapshotPending);
  const [senders,setSenders]=useState<Map<string,Bot>>(new Map());
  const agentIds=Object.keys(agents).sort().join(",");
  useEffect(()=>{
    let active=true;
    setSenders(new Map());
    if(!ready || !agentIds) return;
    const sync=()=>{
      getDaemonClient()?.bots(board,{kind:"list"}).then(({bots,runs})=>{
        if(!active) return;
        const byId=new Map(bots.map(bot=>[bot.id,bot]));
        const next=new Map<string,Bot>();
        for(const run of runs){
          const bot=byId.get(run.bot_id);
          if(bot && run.agent_id) next.set(run.agent_id,bot);
        }
        setSenders(next);
      }).catch(()=>{ /* Existing task cards still identify their agent offline. */ });
    };
    sync();
    window.addEventListener("cv-bot-pin",sync);
    return ()=>{active=false;window.removeEventListener("cv-bot-pin",sync)};
  },[board,canvas,ready,agentIds]);
  const sender=(id:string,name:string)=>{
    const bot=senders.get(id) ?? Object.values(boardPanels??{}).find(p=>p.task?.agentId===id && p.task.bot)?.task?.bot;
    return bot ? <BotLabel bot={bot}/> : name;
  };
  const [skipError,setSkipError] = useState("");
  const recentNotifications = [...notificationLog].reverse();
  const empty = reminders.length === 0 && recentNotifications.length === 0 &&
    held.length === 0 && alerts.length === 0 && needsYou.length === 0 && possiblyWaiting.length === 0 &&
    inFlight.length === 0 && done.length === 0 && planQuestions.length === 0 &&
    botReviews.length === 0 && runningBots.length === 0;
  const openPlanTask = (task: SnapshotPlanTask) => {
    const state = useBoard.getState();
    const open = () => {
      state.openPanelNode("plan");
      const fresh = useBoard.getState();
      if (fresh.panelNodes[task.board_id]?.["panel-plan"]?.collapsed) fresh.collapsePanelNode("panel-plan", false);
      fresh.requestPlanFocus(task.id);
    };
    if (task.board_id === state.activeBoard) {
      open();
      return;
    }
    void Promise.resolve(state.setActiveBoard(task.board_id)).then((ok) => {
      if (ok) open();
    });
  };
  const notificationTime = (at: number) => {
    const date = new Date(at);
    const today = new Date();
    const sameDay = date.toDateString() === today.toDateString();
    return date.toLocaleString(undefined, sameDay
      ? { hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  };

  return (
    <div
      data-panel="inbox"
      style={{ ...panelRoot, padding: "12px 10px" }}
    >
      <div style={{ flex: 1, overflowY: "auto", display: empty ? "flex" : undefined, flexDirection: empty ? "column" : undefined }}>
        {reminders.length>0 && <div style={groupLabel}>Scheduled reviews</div>}
        {skipError && <p role="alert">{skipError}</p>}
        {reminders.map(({ticket,bot,due})=><section key={ticket} className="bot-review">
          <BotLabel bot={bot}/>
          <small>{bot.cli} · {new Date(due.replace(" ","T")+"Z").toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})}</small>
          <p>{bot.instructions}</p>
          <footer>
          <button className="cv-mini-btn" style={{color:"var(--cv-accent)"}} onClick={()=>{
            const s=useBoard.getState();
            const existing=Object.entries(s.panelNodes[s.activeBoard]??{}).find(([,n])=>n.task?.ticket===ticket);
            if (s.panelNodes[s.activeBoard]?.["panel-inbox"]) s.closePanelNode("panel-inbox");
            s.requestNav("canvas");
            if (existing) {
              const [id,node]=existing;
              if(node.collapsed) s.collapsePanelNode(id, false);
              s.bringCardToFront(id); s.requestFocus(id);
            } else s.openPanelNode("task",undefined,undefined,{...blankTask,bot,ticket,cli:bot.cli,workspace:bot.workspace,text:"Follow the scheduled review instructions."});
          }}>Review on canvas</button>{" "}
          <button className="cv-mini-btn" onClick={async()=>{
            setSkipError("");
            try {
              const client=getDaemonClient();
              if (!client) throw new Error("Reconnect to skip.");
              await client.bots(useBoard.getState().activeBoard,{kind:"skip",ticket});
            } catch(e) {setSkipError(String(e));}
            finally {refreshBotReminders();}
          }}>Skip this time</button></footer>
        </section>)}
        {botReviews.length > 0 && (
          <NotificationGroup label="Bot results" count={botReviews.length}>
            {botReviews.map((run) => (
              <BotExecutionCard key={`${run.board}:${run.execution_id}`} run={run} review />
            ))}
          </NotificationGroup>
        )}
        {runningBots.length > 0 && (
          <NotificationGroup label="Bot runs in progress" count={runningBots.length}>
            {runningBots.map((run) => (
              <BotExecutionCard key={`${run.board}:${run.execution_id}`} run={run} review={false} />
            ))}
          </NotificationGroup>
        )}
        {empty && (
          <EmptyState
            icon="inbox"
            title="Nothing needs you"
            hint="blocked · approvals · plan questions · alerts · bot results · returns"
          >
            Agents and bots report here when they pause for input, hit a gated command, finish work, or return a delegation.
          </EmptyState>
        )}
        {alerts.length > 0 && (
          <NotificationGroup label="Automation alerts" count={alerts.length} actions={<button
                style={{ background: "none", border: "none", color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", cursor: "pointer" }}
                onClick={() => useBoard.getState().dismissAlert("*")}
              >
                clear all
              </button>}>
            {alerts.map((a) => (
              <div key={a.id} style={{ ...rowStyle, cursor: "default", position: "relative" }}>
                <button
                  style={{ position: "absolute", right: 8, top: 8, background: "none", border: "none", color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", cursor: "pointer" }}
                  title="dismiss"
                  onClick={() => useBoard.getState().dismissAlert(a.id)}
                >
                  ×
                </button>
                <button
                  style={{ ...rowStyle, padding: 0 }}
                  className="inbox-row"
                  onClick={() => onOpenAgent(a.id)}
                >
                  <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600 }}>{sender(a.id,a.name)}</span>
                  <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", paddingRight: 14 }}>{a.reason}</span>
                </button>
              </div>
            ))}
          </NotificationGroup>
        )}
        {held.length > 0 && (
          <NotificationGroup label="Approvals" count={held.length} actions={held.length > 1 && (
                <span style={{ display: "flex", gap: 8 }}>
                  <button
                    title="approve every held command"
                    style={{ border: "none", background: "none", cursor: "pointer", fontSize: "var(--cv-text-xxs)", fontWeight: 600, color: "var(--cv-done)" }}
                    disabled={actionableHeld.length === 0 || batchAction !== null}
                    onClick={() => void sendApprovals("approveInput", "Approve all")}
                  >
                    {batchAction === "approveInput" ? "sending…" : "approve all"}
                  </button>
                  <button
                    title="deny every held command"
                    style={{ border: "none", background: "none", cursor: "pointer", fontSize: "var(--cv-text-xxs)", fontWeight: 600, color: "var(--cv-danger, #c66)" }}
                    disabled={actionableHeld.length === 0 || batchAction !== null}
                    onClick={() => void sendApprovals("denyInput", "Deny all")}
                  >
                    {batchAction === "denyInput" ? "sending…" : "deny all"}
                  </button>
                </span>
              )}>
            {held.map((h) => (
              <div key={h.id} className="approval-card">
                <div className="approval-title">
                  <button type="button" className="approval-sender" title="open the terminal" onClick={()=>onOpenAgent(h.id)}>
                    {sender(h.id,h.name)}
                  </button>
                  <button className="approval-focus" aria-label="Focus agent on canvas" title="Focus agent on canvas" onClick={()=>useBoard.getState().requestFocus(h.id)}>
                    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="10" cy="10" r="6"/><path d="M10 1v4m0 10v4M1 10h4m10 0h4"/><circle cx="10" cy="10" r="1"/></svg>
                  </button>
                </div>
                {(() => {
                  const acpRequest = firstAcpApproval(acpApprovals, h.id);
                  return <>
                    <small>{acpRequest ? "structured agent · tool permission" : `${(agents[h.id]?.permission ?? "supervised").replace(/_/g," ")} · command request`}</small>
                    <code className="cv-inbox-command" title={acpRequest ? acpRequest.title : h.line}>{acpRequest?.title ?? h.line}</code>
                    {acpRequest?.detail && (
                      <details className="cv-inbox-permission-details">
                        <summary>permission details</summary>
                        <code>{acpRequest.detail}</code>
                      </details>
                    )}
                  </>;
                })()}
                {h.pending ? <span role="status">Awaiting confirmation</span> :
                  autoChoice?.id===h.id && autoChoice.line===h.line ?
                  <div className="approval-confirm" role="group" aria-label="Confirm automatic approval">
                    <strong>{firstAcpApproval(acpApprovals, h.id) ? "Allow this tool always?" : "Switch this agent to Auto?"}</strong>
                    <p>{firstAcpApproval(acpApprovals, h.id) ? "Grant the provider's exact remembered allow option. This never changes the agent's terminal permission mode." : "Allow this command and stop asking for future commands from this agent. You can switch back in its terminal."}</p>
                    <div className="approval-buttons">
                      <button autoFocus onClick={()=>setAutoChoice(null)}>Cancel</button>
                      <button disabled={batchAction!==null} onClick={()=>{
                        setAutoChoice(null);
                        const state=useBoard.getState();
                        if(state.approvals[h.id]===h.line) {
                          const acpRequest = firstAcpApproval(state.acpApprovals, h.id);
                          if (acpRequest && autoChoice?.permissionId != null && autoChoice.optionId) {
                            void state.decideAcpPermission(h.id, autoChoice.permissionId, autoChoice.optionId, "allow_always");
                          } else {
                            void state.approveAlways(h.id);
                          }
                        }
                      }}>{firstAcpApproval(acpApprovals, h.id) ? "Allow always" : "Enable Auto"}</button>
                    </div>
                  </div> :
                  (() => {
                    const acpRequest = firstAcpApproval(acpApprovals, h.id);
                    if (acpRequest) {
                      const key = acpPermissionKey(h.id, acpRequest.permission_id);
                      const pendingDecision = acpPermissionRequests[key];
                      const inFlight = Boolean(pendingDecision);
                      return <div className="approval-buttons">
                        {acpRequest.options.map((option) => (
                          <button
                            key={option.option_id}
                            aria-label={option.name}
                            className={option.kind === "allow_once" ? "approval-allow" : option.kind.startsWith("reject") ? "approval-deny" : undefined}
                            title={`${option.kind.replaceAll("_", " ")} · ${option.option_id}`}
                            style={{ textTransform: "none" }}
                            disabled={batchAction !== null || inFlight}
                            onClick={() => {
                              if (option.kind === "allow_always") {
                                setAutoChoice({ id: h.id, line: h.line, permissionId: acpRequest.permission_id, optionId: option.option_id });
                              }
                              else void useBoard.getState().decideAcpPermission(h.id, acpRequest.permission_id, option.option_id, option.kind);
                            }}
                          >
                            {pendingDecision?.optionId === option.option_id ? "sending…" : option.name}
                          </button>
                        ))}
                        <button
                          type="button"
                          title="cancel the whole provider turn instead of selecting an advertised option"
                          style={{ textTransform: "none" }}
                          disabled={batchAction !== null || inFlight}
                          onClick={() => void useBoard.getState().cancelAcpPermission(h.id, acpRequest.permission_id)}
                        >
                          {acpPermissionRequests[key]?.cancel ? "cancelling…" : "cancel turn"}
                        </button>
                      </div>;
                    }
                    return <div className="approval-buttons">
                      <button aria-label="allow" className="approval-allow" title="Allow this command once" disabled={batchAction!==null} onClick={()=>useBoard.getState().approveInput(h.id)}>
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="m3 8 3 3 7-7"/></svg>allow
                      </button>
                      <button aria-label="deny" className="approval-deny" title="Deny this command" disabled={batchAction!==null} onClick={()=>useBoard.getState().denyInput(h.id)}>
                        <Icon name="x" size={13}/>deny
                      </button>
                      <button aria-label="always" title="Review automatic approval for this agent" disabled={batchAction!==null} onClick={()=>setAutoChoice({id:h.id,line:h.line})}>always</button>
                    </div>;
                  })()}
              </div>
            ))}
          </NotificationGroup>
        )}
        {planQuestions.length > 0 && (
          <NotificationGroup label="Plan questions" count={planQuestions.length}>
            {planQuestions.map((task) => {
              const agentName = task.agent_id ? agents[task.agent_id]?.name ?? task.agent_id.slice(0, 8) : null;
              return (
                <button key={task.id} style={rowStyle} className="inbox-row" onClick={() => openPlanTask(task)} title="Open this question in Plan">
                  <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600 }}>{task.task_key || `#${task.id}`} — {task.title}</span>
                  <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink)", lineHeight: 1.4, overflowWrap: "anywhere" }}>{task.pending_question}</span>
                  <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>{boards[task.board_id] ?? task.board_id} · {task.state}{agentName ? ` · ${agentName}` : ""}</span>
                </button>
              );
            })}
          </NotificationGroup>
        )}
        {needsYou.length > 0 && (
          <NotificationGroup label="Needs you" count={needsYou.length}>
            {needsYou.map((a) => (
              <div key={a.id} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <button style={{ ...rowStyle, flex: 1 }} className="inbox-row" onClick={() => onOpenAgent(a.id)}>
                  <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600 }}>{sender(a.id,a.name)}</span>
                  <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {activityLines[a.id] ?? a.lastLine ?? "blocked"}
                  </span>
                </button>
                <button
                  className="cv-mini-btn"
                  title="center the canvas on this agent's card"
                  style={{ color: "var(--cv-ink-dim)", flexShrink: 0 }}
                  onClick={() => useBoard.getState().requestFocus(a.id)}
                >
                  ⌖
                </button>
                {(["↵", "y", "n", "esc"] as const).map((k) => (
                  <button
                    key={k}
                    className="cv-mini-btn"
                    title={`type ${k === "↵" ? "enter" : k === "esc" ? "escape" : `'${k}'`} into ${a.name}'s terminal`}
                    style={{ minWidth: 26, color: "var(--cv-ink-dim)", fontFamily: "var(--cv-font-mono)", flexShrink: 0 }}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      const seq = k === "↵" ? "\r" : k === "esc" ? "\x1b" : k;
                      useBoard.getState().sendInput(a.id, new TextEncoder().encode(seq));
                    }}
                  >
                    {k}
                  </button>
                ))}
              </div>
            ))}
          </NotificationGroup>
        )}
        {possiblyWaiting.length > 0 && (
          <NotificationGroup label="Possibly waiting" count={possiblyWaiting.length}>
            <div className="cv-inbox-caption" style={{ ...groupLabel, paddingTop: 0, textTransform: "none", fontWeight: 400 }}>
              Inferred from terminal output. Check the terminal before responding.
            </div>
            {possiblyWaiting.map((a) => (
              <button key={a.id} style={rowStyle} className="inbox-row" onClick={() => onOpenAgent(a.id)}>
                <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600 }}>{sender(a.id,a.name)}</span>
                <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {activityLines[a.id] ?? a.lastLine ?? "prompt-like terminal output detected"}
                </span>
              </button>
            ))}
          </NotificationGroup>
        )}
        {recentNotifications.length > 0 && (
          <NotificationGroup label="Recent notifications" count={recentNotifications.length} actions={<button
                style={{ background: "none", border: "none", color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", cursor: "pointer" }}
                onClick={() => useBoard.getState().clearNotificationLog()}
              >
                dismiss all
              </button>}>
            {recentNotifications.map((n) => {
              const error = n.text.startsWith("error");
              return (
                <div
                  key={n.id}
                  className="inbox-row"
                  style={{
                    ...rowStyle,
                    cursor: "default",
                    border: "1px solid var(--cv-hairline)",
                    background: "var(--cv-ink-fill-control)",
                  }}
                  title={n.text}
                >
                  <span style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
                    <span>{error ? "Error" : "Notification"}</span>
                    <time dateTime={new Date(n.at).toISOString()}>{notificationTime(n.at)}</time>
                  </span>
                  <span style={{ fontSize: "var(--cv-text-xs)", color: "var(--cv-ink)", lineHeight: 1.4, overflowWrap: "anywhere" }}>{n.text}</span>
                </div>
              );
            })}
          </NotificationGroup>
        )}
        {inFlight.length > 0 && (
          <NotificationGroup label="Delegations in flight" count={inFlight.length}>
            {inFlight.map((e) => (
              <button
                key={e.id}
                style={rowStyle}
                className="inbox-row"
                title="Open this delegation's full record"
                onClick={() => useBoard.getState().setEdgeDetail(e.id)}
              >
                <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600 }}>{e.task}</span>
                <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>delegated</span>
              </button>
            ))}
          </NotificationGroup>
        )}
        {done.length > 0 && (
          <NotificationGroup label="Returned" count={done.length} actions={<button
                title="Hide these returns from Inbox without removing their history"
                style={{ background: "none", border: "none", color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", cursor: "pointer" }}
                onClick={() => useBoard.getState().clearReturned()}
              >
                clear
              </button>}>
            {done.map((e) => (
              <button
                key={e.id}
                style={rowStyle}
                className="inbox-row"
                title="Open this delegation's full record"
                onClick={() => useBoard.getState().setEdgeDetail(e.id)}
              >
                <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600 }}>{e.task}</span>
                <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-done)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {e.result ?? "returned"}
                </span>
              </button>
            ))}
          </NotificationGroup>
        )}
      </div>
    </div>
  );
}
