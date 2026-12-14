import { useBotReminders, refreshBotReminders } from "../store/botReminders";
import { getDaemonClient } from "../store/board-connect";
import { blankTask } from "../store/canvasTask";
import { inboxItems } from "../store/inbox";
import { Icon } from "./icons";
import "./InboxPanel.css";
import { useRef, useState } from "react";
import { useBoard } from "../store/board";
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
  const batchInProgress = useRef(false);
  const agents = useBoard((s) => s.agents);
  const activityLines = useBoard((s) => s.activityLines);
  const edges = useBoard((s) => s.edges);
  const dismissedReturns = useBoard((s) => s.dismissedReturns);
  const approvals = useBoard((s) => s.approvals);
  const approvalRequests = useBoard((s) => s.approvalRequests);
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
  const actionableHeld = held.filter((h) => !h.pending);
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
  const { needsYou, possiblyWaiting, inFlight, done } =
    inboxItems({ agents, edges, approvals, attention, dismissedReturns });
  const reminders = useBotReminders();
  const [skipError,setSkipError] = useState("");
  const empty = reminders.length === 0 &&
    held.length === 0 && alerts.length === 0 && needsYou.length === 0 && possiblyWaiting.length === 0 &&
    inFlight.length === 0 && done.length === 0;

  return (
    <div
      data-panel="inbox"
      style={{ ...panelRoot, padding: "12px 10px" }}
    >
      <div style={{ flex: 1, overflowY: "auto", display: empty ? "flex" : undefined, flexDirection: empty ? "column" : undefined }}>
        {reminders.length>0 && <div style={groupLabel}>Scheduled reviews</div>}
        {skipError && <p role="alert">{skipError}</p>}
        {reminders.map(({ticket,bot,due})=><section key={ticket} style={{padding:12,borderRadius:12,background:"var(--cv-ink-fill-control)",marginBottom:8,overflowWrap:"anywhere"}}>
          <strong>{bot.name}</strong> · <small>{bot.cli} · {new Date(due.replace(" ","T")+"Z").toLocaleString()}</small>
          <p>{bot.instructions}</p>
          <button className="cv-mini-btn" style={{color:"var(--cv-accent)"}} onClick={()=>{
            const s=useBoard.getState();
            const existing=Object.entries(s.panelNodes[s.activeBoard]??{}).find(([,n])=>n.task?.ticket===ticket);
            if (s.panelNodes[s.activeBoard]?.["panel-inbox"]) s.closePanelNode("panel-inbox");
            s.requestNav("canvas");
            if (existing) {
              const [id,node]=existing;
              if(node.collapsed) s.collapsePanelNode(id);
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
          }}>Skip this time</button>
        </section>)}
        {empty && (
          <EmptyState
            icon="inbox"
            title="Nothing needs you"
            hint="blocked · approvals · alerts · returns"
          >
            Agents report here when they pause for input, hit a gated command, or return a delegation.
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
                  <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600 }}>{a.name}</span>
                  <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", paddingRight: 14 }}>{a.reason}</span>
                </button>
              </div>
            ))}
          </NotificationGroup>
        )}
        {held.length > 0 && (
          <NotificationGroup label="Approve commands" count={held.length} actions={held.length > 1 && (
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
              <div key={h.id} style={{ ...rowStyle, cursor: "default" }}>
                <button
                  style={{ ...rowStyle, padding: 0 }}
                  className="inbox-row"
                  title="open the terminal"
                  onClick={() => onOpenAgent(h.id)}
                >
                  <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600 }}>
                    {h.name}
                    <span style={{ fontSize: "var(--cv-text-xxs)", fontWeight: 500, color: "var(--cv-ink-faint)", marginLeft: 6, letterSpacing: "0.02em" }}>
                      {(agents[h.id]?.permission ?? "supervised").replace(/_/g, " ")}
                    </span>
                  </span>
                  {h.pending && (
                    <span role="status" style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-waiting)" }}>
                      Awaiting confirmation
                    </span>
                  )}
                  <span className="cv-inbox-command"
                    style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", fontFamily: "var(--cv-font-mono)" }}
                    title={h.line}
                  >
                    {h.line}
                  </span>
                </button>
                <span className="cv-inbox-actions">
                  <button
                    className="cv-mini-btn"
                    title="center the canvas on this agent's card"
                    style={{ color: "var(--cv-ink-dim)" }}
                    onClick={() => useBoard.getState().requestFocus(h.id)}
                  >
                    ⌖
                  </button>
                  <button
                    className="cv-mini-btn"
                    disabled={h.pending || batchAction !== null}
                    style={{ color: "var(--cv-done)" }}
                    onClick={() => useBoard.getState().approveInput(h.id)}
                  >
                    {h.pending ? "sending…" : "allow"}
                  </button>
                  <button
                    className="cv-mini-btn"
                    disabled={h.pending || batchAction !== null}
                    style={{ color: "var(--cv-blocked)" }}
                    onClick={() => useBoard.getState().denyInput(h.id)}
                  >
                    {h.pending ? "sending…" : "deny"}
                  </button>
                  <button
                    className="cv-mini-btn"
                    disabled={h.pending || batchAction !== null}
                    style={{ color: "var(--cv-waiting)" }}
                    title="Allow this one and stop asking — agent moves to auto"
                    onClick={() => useBoard.getState().approveAlways(h.id)}
                  >
                    {h.pending ? "sending…" : "always"}
                  </button>
                </span>
              </div>
            ))}
          </NotificationGroup>
        )}
        {needsYou.length > 0 && (
          <NotificationGroup label="Needs you" count={needsYou.length}>
            {needsYou.map((a) => (
              <div key={a.id} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <button style={{ ...rowStyle, flex: 1 }} className="inbox-row" onClick={() => onOpenAgent(a.id)}>
                  <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600 }}>{a.name}</span>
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
                <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600 }}>{a.name}</span>
                <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {activityLines[a.id] ?? a.lastLine ?? "prompt-like terminal output detected"}
                </span>
              </button>
            ))}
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
