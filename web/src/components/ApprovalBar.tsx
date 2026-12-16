import { useEffect, useMemo, useState } from "react";
import { useBoard } from "../store/board";
import { Icon } from "./icons";
import "./ApprovalBar.css";

const mono: React.CSSProperties = {
  fontFamily: "var(--cv-mono, ui-monospace, monospace)",
  fontSize: "var(--cv-text-xxs)",
};

function actionButton(tone: "allow" | "deny" | "neutral"): React.CSSProperties {
  const color = tone === "allow" ? "var(--cv-done)" : tone === "deny" ? "var(--cv-blocked)" : "var(--cv-ink)";
  return {
    border: `1px solid color-mix(in srgb, ${color} 34%, var(--cv-glass-edge))`,
    borderRadius: 8,
    background: tone === "neutral" ? "rgba(255,255,255,0.045)" : `color-mix(in srgb, ${color} 9%, transparent)`,
    color,
    cursor: "pointer",
    flex: "none",
    fontSize: "var(--cv-text-xxs)",
    fontWeight: 650,
    minHeight: 28,
    padding: "0 10px",
    whiteSpace: "nowrap",
  };
}

/** Global approval bar — a persistent bottom-center surface whenever any
 * supervised terminal is waiting. Inbox remains the full queue; this bar makes
 * the next decision impossible to miss without opening a panel first. */
export function ApprovalBar({ rightLane = 0, suspended = false }: { rightLane?: number; suspended?: boolean }) {
  const approvals = useBoard((s) => s.approvals);
  const approvalRequests = useBoard((s) => s.approvalRequests);
  const agents = useBoard((s) => s.agents);
  const approveInput = useBoard((s) => s.approveInput);
  const approveAlways = useBoard((s) => s.approveAlways);
  const denyInput = useBoard((s) => s.denyInput);
  const openPanelNode = useBoard((s) => s.openPanelNode);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmAlways, setConfirmAlways] = useState<string | null>(null);
  const [expandedCommand, setExpandedCommand] = useState(false);

  const held = useMemo(
    () => Object.entries(approvals)
      .map(([id, line]) => ({ id, line, name: agents[id]?.name ?? "agent" })),
    [approvals, agents],
  );
  const currentIndex = Math.max(0, held.findIndex((item) => item.id === selectedId));
  const current = held[currentIndex];
  useEffect(() => {
    setConfirmAlways(null);
    setExpandedCommand(false);
  }, [current?.id, current?.line]);
  useEffect(() => {
    if (!confirmAlways) return;
    const timeout = window.setTimeout(() => setConfirmAlways(null), 8_000);
    return () => window.clearTimeout(timeout);
  }, [confirmAlways]);

  if (!current) return null;
  const pendingDecision = Boolean(approvalRequests[current.id]);
  const many = held.length > 1;
  const move = (delta: number) => {
    const next = held[(currentIndex + delta + held.length) % held.length];
    if (next) setSelectedId(next.id);
  };

  return (
    <div
      data-testid="global-approval-bar-frame"
      style={{
        position: "absolute",
        left: 0,
        right: rightLane,
        bottom: "calc(var(--cv-control-clearance, 64px) + 46px)",
        zIndex: 41,
        display: suspended ? "none" : "flex",
        justifyContent: "center",
        pointerEvents: "none",
      }}
    >
      <section
        data-testid="global-approval-bar"
        role="alert"
        aria-label={`${held.length} command approval${held.length === 1 ? "" : "s"} pending`}
        className="glass"
        style={{
          width: `min(720px, calc(100vw - ${rightLane + 28}px))`,
          minHeight: 48,
          borderColor: "color-mix(in srgb, var(--cv-waiting) 28%, var(--cv-glass-edge))",
          borderRadius: 13,
          boxShadow: "0 14px 38px rgba(0,0,0,0.32)",
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 10,
          padding: "8px 10px 8px 12px",
          pointerEvents: "auto",
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 8,
            height: 8,
            borderRadius: 999,
            background: "var(--cv-waiting)",
            boxShadow: "0 0 0 4px color-mix(in srgb, var(--cv-waiting) 14%, transparent)",
            flex: "none",
          }}
        />
        <div style={{ flex: "1 1 180px", minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 7, minWidth: 0 }}>
            <strong style={{ color: "var(--cv-ink)", fontSize: "var(--cv-text-xxs)", fontWeight: 700, flex: "none" }}>
              {held.length} approval{held.length === 1 ? "" : "s"}
            </strong>
            <span style={{ color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", flex: "none" }}>
              {current.name}{many ? ` · ${currentIndex + 1}/${held.length}` : ""}
            </span>
          </div>
          <button
            type="button"
            className="cv-approval-command"
            aria-expanded={expandedCommand}
            title={expandedCommand ? "collapse command preview" : "show full command"}
            onClick={() => setExpandedCommand((expanded) => !expanded)}
            style={{
              ...mono,
              color: "var(--cv-waiting)",
              maxHeight: expandedCommand ? 96 : undefined,
              overflow: expandedCommand ? "auto" : "hidden",
              textOverflow: expandedCommand ? undefined : "ellipsis",
              whiteSpace: expandedCommand ? "pre-wrap" : "nowrap",
              wordBreak: "break-word",
            }}
          >
            {current.line}
          </button>
        </div>
        {many && (
          <div style={{ display: "flex", alignItems: "center", gap: 3, flex: "none" }}>
            <button type="button" className="cv-mini-btn" aria-label="previous approval" title="previous approval" onClick={() => move(-1)}>‹</button>
            <button type="button" className="cv-mini-btn" aria-label="next approval" title="next approval" onClick={() => move(1)}>›</button>
          </div>
        )}
        {confirmAlways === current.id ? (
          <div style={{ display: "flex", alignItems: "center", gap: 6, flex: "none" }}>
            <span style={{ color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", whiteSpace: "nowrap" }}>auto for {current.name}?</span>
            <button type="button" style={actionButton("neutral")} onClick={() => setConfirmAlways(null)}>cancel</button>
            <button
              type="button"
              style={actionButton("allow")}
              disabled={pendingDecision}
              onClick={() => {
                setConfirmAlways(null);
                void approveAlways(current.id);
              }}
            >
              enable auto
            </button>
          </div>
        ) : (
          <div style={{ display: "flex", alignItems: "center", gap: 6, flex: "none" }}>
            <button type="button" style={actionButton("allow")} disabled={pendingDecision} onClick={() => void approveInput(current.id)}>
              {approvalRequests[current.id] === "approve" ? "allowing…" : "allow"}
            </button>
            <button type="button" style={actionButton("neutral")} disabled={pendingDecision} onClick={() => setConfirmAlways(current.id)}>
              always
            </button>
            <button type="button" style={actionButton("deny")} disabled={pendingDecision} onClick={() => void denyInput(current.id)}>
              {approvalRequests[current.id] === "deny" ? "denying…" : "deny"}
            </button>
          </div>
        )}
        <button
          type="button"
          className="cv-mini-btn"
          title="open Inbox approval queue"
          aria-label="open Inbox approval queue"
          style={{ flex: "none" }}
          onClick={() => openPanelNode("inbox")}
        >
          <Icon name="inbox" size={13} />
        </button>
      </section>
    </div>
  );
}
