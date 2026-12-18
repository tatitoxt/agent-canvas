import { useEffect, useMemo, useState } from "react";
import { acpPermissionKey, firstAcpApproval, useBoard } from "../store/board";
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
    maxWidth: "100%",
    minHeight: 28,
    minWidth: 0,
    overflowWrap: "anywhere",
    padding: "0 10px",
    whiteSpace: "normal",
  };
}

/** Global approval bar — a persistent bottom-center surface whenever any
 * supervised terminal is waiting. Inbox remains the full queue; this bar makes
 * the next decision impossible to miss without opening a panel first. */
export function ApprovalBar({ rightLane = 0, suspended = false }: { rightLane?: number; suspended?: boolean }) {
  const approvals = useBoard((s) => s.approvals);
  const approvalRequests = useBoard((s) => s.approvalRequests);
  const acpApprovals = useBoard((s) => s.acpApprovals);
  const acpPermissionRequests = useBoard((s) => s.acpPermissionRequests);
  const agents = useBoard((s) => s.agents);
  const approveInput = useBoard((s) => s.approveInput);
  const approveAlways = useBoard((s) => s.approveAlways);
  const denyInput = useBoard((s) => s.denyInput);
  const decideAcpPermission = useBoard((s) => s.decideAcpPermission);
  const cancelAcpPermission = useBoard((s) => s.cancelAcpPermission);
  const openPanelNode = useBoard((s) => s.openPanelNode);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmAlways, setConfirmAlways] = useState<{ agentId: string; permissionId?: number; optionId?: string } | null>(null);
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
  const acpRequest = firstAcpApproval(acpApprovals, current.id);
  const acpKey = acpRequest ? acpPermissionKey(current.id, acpRequest.permission_id) : null;
  const pendingDecision = Boolean(approvalRequests[current.id]) || Boolean(acpKey && acpPermissionRequests[acpKey]);
  // Preserve the provider's advertised ordering exactly; Canvas must not
  // re-rank a sensitive choice set toward allow or reject.
  const acpOptions = acpRequest?.options ?? [];
  const confirmingAcp = confirmAlways?.agentId === current.id && Boolean(acpRequest);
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
        aria-label={`${held.length} approval${held.length === 1 ? "" : "s"} pending`}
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
            alignSelf: acpRequest ? "flex-start" : "center",
            marginTop: acpRequest ? 5 : 0,
          }}
        />
        <div style={{ flex: "1 1 180px", minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 7, minWidth: 0 }}>
            <strong style={{ color: "var(--cv-ink)", fontSize: "var(--cv-text-xxs)", fontWeight: 700, flex: "none" }}>
              {held.length} approval{held.length === 1 ? "" : "s"}
            </strong>
            <span style={{ color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", flex: "0 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {current.name}{many ? ` · ${currentIndex + 1}/${held.length}` : ""}
            </span>
          </div>
          <button
            type="button"
            className="cv-approval-command"
            aria-expanded={expandedCommand}
            title={expandedCommand
              ? (acpRequest ? "collapse permission details" : "collapse command preview")
              : (acpRequest ? "show full permission details" : "show full command")}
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
            {acpRequest ? (expandedCommand && acpRequest.detail ? acpRequest.detail : acpRequest.title) : current.line}
          </button>
        </div>
        {many && (
          <div style={{ display: "flex", alignItems: "center", gap: 3, flex: "none" }}>
            <button type="button" className="cv-mini-btn" aria-label="previous approval" title="previous approval" onClick={() => move(-1)}>‹</button>
            <button type="button" className="cv-mini-btn" aria-label="next approval" title="next approval" onClick={() => move(1)}>›</button>
          </div>
        )}
        {confirmAlways?.agentId === current.id ? (
          <div style={{ display: "flex", alignItems: "center", gap: 6, flex: confirmingAcp ? "1 0 100%" : "none", flexWrap: "wrap", justifyContent: confirmingAcp ? "flex-end" : "flex-start", order: confirmingAcp ? 1 : 0 }}>
            <span style={{ color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", whiteSpace: "normal", minWidth: 0, overflowWrap: "anywhere" }}>
              {acpRequest
                ? `allow always “${acpRequest.options.find((option) => option.option_id === confirmAlways?.optionId)?.name ?? "selected option"}” for ${current.name}?`
                : `auto for ${current.name}?`}
            </span>
            <button type="button" style={actionButton("neutral")} onClick={() => setConfirmAlways(null)}>cancel</button>
            <button
              type="button"
              style={actionButton("allow")}
              disabled={pendingDecision}
              onClick={() => {
                setConfirmAlways(null);
                if (acpRequest && confirmAlways?.permissionId != null && confirmAlways.optionId) {
                  void decideAcpPermission(current.id, confirmAlways.permissionId, confirmAlways.optionId, "allow_always");
                } else {
                  void approveAlways(current.id);
                }
              }}
            >
              {acpRequest ? "allow always" : "enable auto"}
            </button>
          </div>
        ) : acpRequest ? (
          <div style={{ display: "flex", alignItems: "center", gap: 6, flex: "1 0 100%", flexWrap: "wrap", justifyContent: "flex-end", order: 1 }}>
            {acpOptions.map((option) => {
              const pendingOption = acpKey ? acpPermissionRequests[acpKey]?.optionId : undefined;
              const pendingThis = pendingOption === option.option_id;
              const tone = option.kind.startsWith("allow") ? "allow" as const : "deny" as const;
              return (
                <button
                  key={option.option_id}
                  type="button"
                  style={actionButton(option.kind === "allow_always" ? "neutral" : tone)}
                  disabled={pendingDecision}
                  title={`${option.kind.replaceAll("_", " ")} · ${option.option_id}`}
                  onClick={() => {
                    if (option.kind === "allow_always") {
                      setConfirmAlways({ agentId: current.id, permissionId: acpRequest.permission_id, optionId: option.option_id });
                    }
                    else void decideAcpPermission(current.id, acpRequest.permission_id, option.option_id, option.kind);
                  }}
                >
                  {pendingThis ? "sending…" : option.name}
                </button>
              );
            })}
            <button
              type="button"
              style={actionButton("neutral")}
              disabled={pendingDecision}
              title="cancel the whole provider turn instead of selecting an advertised option"
              onClick={() => void cancelAcpPermission(current.id, acpRequest.permission_id)}
            >
              {acpKey && acpPermissionRequests[acpKey]?.cancel ? "cancelling…" : "cancel turn"}
            </button>
          </div>
        ) : (
          <div style={{ display: "flex", alignItems: "center", gap: 6, flex: "none" }}>
            <button type="button" style={actionButton("allow")} disabled={pendingDecision} onClick={() => void approveInput(current.id)}>
              {approvalRequests[current.id] === "approve" ? "allowing…" : "allow"}
            </button>
            <button type="button" style={actionButton("neutral")} disabled={pendingDecision} onClick={() => setConfirmAlways({ agentId: current.id })}>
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
