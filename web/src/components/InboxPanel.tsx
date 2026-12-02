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
  const needsYou = Object.values(agents).filter((a) => a.status === "blocked");
  const possiblyWaiting = Object.values(agents).filter(
    (a) => a.status === "waiting" && a.statusSource !== "process" && a.statusSource !== "canvas",
  );
  const inFlight = Object.values(edges).filter((e) => e.state === "delegated");
  const done = Object.values(edges).filter((e) => e.state === "returned" && !Object.hasOwn(dismissedReturns, e.id));
  const empty =
    held.length === 0 && alerts.length === 0 && needsYou.length === 0 && possiblyWaiting.length === 0 &&
    inFlight.length === 0 && done.length === 0;

  return (
    <div
      data-panel="inbox"
      style={{ ...panelRoot, padding: "12px 8px" }}
    >
      <div style={{ flex: 1, overflowY: "auto", display: empty ? "flex" : undefined, flexDirection: empty ? "column" : undefined }}>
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
          <>
            <div style={{ ...groupLabel, color: "var(--cv-blocked)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span>Automation alerts</span>
              <button
                style={{ background: "none", border: "none", color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", cursor: "pointer" }}
                onClick={() => useBoard.getState().dismissAlert("*")}
              >
                clear all
              </button>
            </div>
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
          </>
        )}
        {held.length > 0 && (
          <>
            <div style={{ ...groupLabel, color: "var(--cv-waiting)", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              Approve commands
              {held.length > 1 && (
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
              )}
            </div>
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
                      awaiting daemon confirmation
                    </span>
                  )}
                  <span
                    style={{
                      fontSize: "var(--cv-text-xxs)",
                      color: "var(--cv-ink-dim)",
                      fontFamily: "var(--cv-font-mono)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      maxWidth: "100%",
                      display: "block",
                      textAlign: "left",
                    }}
                    title={h.line}
                  >
                    {h.line}
                  </span>
                </button>
                <span style={{ display: "flex", gap: 6, marginTop: 4 }}>
                  <button
                    className="cv-mini-btn"
                    title="center the canvas on this agent's card"
                    style={{ padding: "2px 8px", color: "var(--cv-ink-dim)" }}
                    onClick={() => useBoard.getState().requestFocus(h.id)}
                  >
                    ⌖
                  </button>
                  <button
                    className="cv-mini-btn"
                    disabled={h.pending || batchAction !== null}
                    style={{ padding: "2px 11px", color: "var(--cv-done)" }}
                    onClick={() => useBoard.getState().approveInput(h.id)}
                  >
                    {h.pending ? "sending…" : "allow"}
                  </button>
                  <button
                    className="cv-mini-btn"
                    disabled={h.pending || batchAction !== null}
                    style={{ padding: "2px 11px", color: "var(--cv-blocked)" }}
                    onClick={() => useBoard.getState().denyInput(h.id)}
                  >
                    {h.pending ? "sending…" : "deny"}
                  </button>
                  <button
                    className="cv-mini-btn"
                    disabled={h.pending || batchAction !== null}
                    style={{ padding: "2px 11px", color: "var(--cv-waiting)" }}
                    title="Allow this one and stop asking — agent moves to auto"
                    onClick={() => useBoard.getState().approveAlways(h.id)}
                  >
                    {h.pending ? "sending…" : "always"}
                  </button>
                </span>
              </div>
            ))}
          </>
        )}
        {needsYou.length > 0 && (
          <>
            <div style={groupLabel}>Needs you</div>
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
                  style={{ padding: "2px 8px", color: "var(--cv-ink-dim)", flexShrink: 0 }}
                  onClick={() => useBoard.getState().requestFocus(a.id)}
                >
                  ⌖
                </button>
                {(["↵", "y", "n", "esc"] as const).map((k) => (
                  <button
                    key={k}
                    className="cv-mini-btn"
                    title={`type ${k === "↵" ? "enter" : k === "esc" ? "escape" : `'${k}'`} into ${a.name}'s terminal`}
                    style={{ padding: "2px 8px", color: "var(--cv-ink-dim)", fontFamily: "var(--cv-font-mono)", flexShrink: 0 }}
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
          </>
        )}
        {possiblyWaiting.length > 0 && (
          <>
            <div style={{ ...groupLabel, color: "var(--cv-ink-faint)" }}>Possibly waiting</div>
            <div style={{ ...groupLabel, paddingTop: 0, textTransform: "none", fontWeight: 400 }}>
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
          </>
        )}
        {inFlight.length > 0 && (
          <>
            <div style={groupLabel}>Delegations in flight</div>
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
          </>
        )}
        {done.length > 0 && (
          <>
            <div style={{ ...groupLabel, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span>Returned</span>
              <button
                title="Hide these returns from Inbox without removing their history"
                style={{ background: "none", border: "none", color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", cursor: "pointer" }}
                onClick={() => useBoard.getState().clearReturned()}
              >
                clear
              </button>
            </div>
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
          </>
        )}
      </div>
    </div>
  );
}
