import { useEffect, useMemo, useState } from "react";
import type { SnapshotPlanTask } from "../daemon/client";
import { getDaemonClient } from "../store/board-connect";
import { acpPermissionKey, firstAcpApproval, useBoard } from "../store/board";
import "./MobileTriage.css";

function taskKey(task: SnapshotPlanTask): string {
  return task.task_key ?? `#${task.id}`;
}

function PlanQuestionCard({ task, readOnly }: { task: SnapshotPlanTask; readOnly: boolean }) {
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const notify = useBoard((s) => s.notify);
  const boards = useBoard((s) => s.boards);
  const agents = useBoard((s) => s.agents);
  const question = task.pending_question ?? "";

  useEffect(() => {
    setAnswer("");
    setError("");
  }, [question, task.id]);

  const submit = async () => {
    const client = getDaemonClient();
    const text = answer.trim();
    if (!client || !text || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.planTasks({
        op: "answer",
        task_id: task.id,
        answer: text,
        expected_question: question || null,
      });
      notify(`Answer sent to ${taskKey(task)}.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="mobile-triage-card" data-testid={`mobile-plan-question-${task.id}`}>
      <div className="mobile-triage-card-head">
        <span className="mobile-triage-dot question" aria-hidden="true" />
        <div>
          <strong>{task.title}</strong>
          <small>{taskKey(task)} · {boards[task.board_id] ?? task.board_id}{task.agent_id ? ` · ${agents[task.agent_id]?.name ?? "agent"}` : ""}</small>
        </div>
      </div>
      <p className="mobile-triage-question">{question}</p>
      {readOnly ? (
        <div className="mobile-triage-readonly">Watch access is read-only.</div>
      ) : (
        <>
          <textarea
            aria-label={`Answer ${task.title}`}
            placeholder="Write the decision or instruction…"
            rows={3}
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
          />
          {error && <div className="mobile-triage-error" role="alert">{error}</div>}
          <button type="button" className="mobile-triage-action primary" disabled={busy || !answer.trim()} onClick={() => void submit()}>
            {busy ? "sending…" : "send answer"}
          </button>
        </>
      )}
    </article>
  );
}

/** One-thumb remote triage: the next command approvals and Plan questions,
 * without the spatial canvas chrome. It deliberately cannot spawn agents or
 * edit the board — pairing is for decisions away from the desk. */
export function MobileTriage() {
  const connected = useBoard((s) => s.connected);
  const snapshotPending = useBoard((s) => s.snapshotPending);
  const operatorAccess = useBoard((s) => s.botAccess);
  const approvals = useBoard((s) => s.approvals);
  const approvalRequests = useBoard((s) => s.approvalRequests);
  const acpApprovals = useBoard((s) => s.acpApprovals);
  const acpPermissionRequests = useBoard((s) => s.acpPermissionRequests);
  const agents = useBoard((s) => s.agents);
  const attention = useBoard((s) => s.attention);
  const planTasks = useBoard((s) => s.planTasks);
  const approveInput = useBoard((s) => s.approveInput);
  const approveAlways = useBoard((s) => s.approveAlways);
  const denyInput = useBoard((s) => s.denyInput);
  const decideAcpPermission = useBoard((s) => s.decideAcpPermission);
  const cancelAcpPermission = useBoard((s) => s.cancelAcpPermission);
  const [confirmAlways, setConfirmAlways] = useState<{ agentId: string; permissionId?: number; optionId?: string } | null>(null);
  const [decisionBusy, setDecisionBusy] = useState<string | null>(null);

  useEffect(() => {
    useBoard.getState().connect("");
    const theme = localStorage.getItem("cv-theme") ?? "obsidian";
    document.documentElement.dataset.theme = theme;
    document.title = "Siurana triage";
    // The credential is fragment-carried, so changing it does not navigate or
    // reload by itself. A stale operator socket must never survive when the
    // operator pastes/scans a watch token into the same tab.
    const reloadForCredentialChange = () => window.location.reload();
    window.addEventListener("hashchange", reloadForCredentialChange);
    return () => window.removeEventListener("hashchange", reloadForCredentialChange);
  }, []);

  useEffect(() => {
    if (!confirmAlways) return;
    const timeout = window.setTimeout(() => setConfirmAlways(null), 15_000);
    return () => window.clearTimeout(timeout);
  }, [confirmAlways]);

  const held = useMemo(() => Object.entries(approvals)
    .map(([id, line]) => ({ id, line, name: agents[id]?.name ?? "agent" }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)), [agents, approvals]);
  const questions = useMemo(() => Object.values(planTasks)
    .filter((task) => task.pending_question)
    .sort((a, b) => b.priority - a.priority || a.id - b.id), [planTasks]);
  const alerts = useMemo(() => Object.entries(attention)
    .map(([id, reason]) => ({ id, reason, name: agents[id]?.name ?? "agent" }))
    .sort((a, b) => a.name.localeCompare(b.name)), [agents, attention]);
  const waitingCount = held.length + questions.length + alerts.length;

  const decide = async (agentId: string, action: "allow" | "always" | "deny") => {
    if (decisionBusy) return;
    setDecisionBusy(`${agentId}:${action}`);
    try {
      if (action === "allow") await approveInput(agentId);
      else if (action === "always") await approveAlways(agentId);
      else await denyInput(agentId);
      setConfirmAlways(null);
    } finally {
      setDecisionBusy(null);
    }
  };

  const decideAcp = async (agentId: string, permissionId: number, optionId: string, kind: import("../daemon/client").AcpPermissionKind) => {
    if (decisionBusy) return;
    setDecisionBusy(`${agentId}:acp:${permissionId}`);
    try {
      await decideAcpPermission(agentId, permissionId, optionId, kind);
    } finally {
      setDecisionBusy(null);
    }
  };

  const cancelAcp = async (agentId: string, permissionId: number) => {
    if (decisionBusy) return;
    setDecisionBusy(`${agentId}:acp:${permissionId}:cancel`);
    try {
      await cancelAcpPermission(agentId, permissionId);
    } finally {
      setDecisionBusy(null);
    }
  };

  return (
    <main className="mobile-triage" data-testid="mobile-triage">
      <header className="mobile-triage-hero">
        <div>
          <span className="mobile-triage-kicker">remote triage</span>
          <h1>{!connected ? "Reconnecting" : waitingCount ? `${waitingCount} item${waitingCount === 1 ? "" : "s"} need${waitingCount === 1 ? "s" : ""} you` : "Nothing needs you"}</h1>
        </div>
        <span className={connected ? "mobile-triage-status connected" : "mobile-triage-status"}>
          {connected ? (snapshotPending ? "syncing" : "live") : "offline"}
        </span>
      </header>

      {!operatorAccess && connected && !snapshotPending && (
        <div className="mobile-triage-watch" role="status">
          Watch access is live but read-only. Pair with Control access to approve commands or answer agents.
        </div>
      )}

      {held.length > 0 && (
        <section className="mobile-triage-section" aria-labelledby="mobile-approvals-title">
          <h2 id="mobile-approvals-title">Approvals</h2>
          {held.map((item) => {
            const acpRequest = firstAcpApproval(acpApprovals, item.id);
            const acpKey = acpRequest ? acpPermissionKey(item.id, acpRequest.permission_id) : null;
            const pending = Boolean(approvalRequests[item.id]) || Boolean(acpKey && acpPermissionRequests[acpKey]);
            const busy = decisionBusy?.startsWith(`${item.id}:`) || pending;
            return (
              <article className="mobile-triage-card" data-testid={`mobile-approval-${item.id}`} key={item.id}>
                <div className="mobile-triage-card-head">
                  <span className="mobile-triage-dot approval" aria-hidden="true" />
                  <div>
                    <strong>{item.name}</strong>
                    <small>{acpRequest ? "tool permission" : "held command"}</small>
                  </div>
                </div>
                <code className="mobile-triage-command">{acpRequest?.title ?? item.line}</code>
                {acpRequest?.detail && (
                  <details className="mobile-triage-details">
                    <summary>permission details</summary>
                    <small className="mobile-triage-detail">{acpRequest.detail}</small>
                  </details>
                )}
                {operatorAccess ? (
                  confirmAlways?.agentId === item.id ? (
                    <div className="mobile-triage-actions confirm">
                      <span>{acpRequest ? `Allow this tool always for ${item.name}?` : `Always allow matching commands for ${item.name}?`}</span>
                      <button type="button" className="mobile-triage-action" disabled={busy} onClick={() => setConfirmAlways(null)}>cancel</button>
                      <button
                        type="button"
                        className="mobile-triage-action primary"
                        disabled={busy}
                        onClick={() => {
                          if (acpRequest && confirmAlways?.permissionId != null && confirmAlways.optionId) {
                            void decideAcp(item.id, confirmAlways.permissionId, confirmAlways.optionId, "allow_always").finally(() => setConfirmAlways(null));
                          } else {
                            void decide(item.id, "always");
                          }
                        }}
                      >{acpRequest ? "allow always" : "enable auto"}</button>
                    </div>
                  ) : (
                    <div className="mobile-triage-actions">
                      {acpRequest ? <>
                        {acpRequest.options.map((option) => (
                          <button
                            key={option.option_id}
                            type="button"
                            className={`mobile-triage-action${option.kind === "allow_once" ? " primary" : option.kind.startsWith("reject") ? " danger" : ""}`}
                            disabled={busy}
                            title={`${option.kind.replaceAll("_", " ")} · exact provider option`}
                            onClick={() => {
                              if (option.kind === "allow_always") {
                                setConfirmAlways({ agentId: item.id, permissionId: acpRequest.permission_id, optionId: option.option_id });
                              }
                              else void decideAcp(item.id, acpRequest.permission_id, option.option_id, option.kind);
                            }}
                          >
                            {(acpKey && acpPermissionRequests[acpKey]?.optionId === option.option_id) || decisionBusy === `${item.id}:acp:${acpRequest.permission_id}` ? "sending…" : option.name}
                          </button>
                        ))}
                        <button
                          type="button"
                          className="mobile-triage-action"
                          disabled={busy}
                          title="cancel the whole provider turn instead of selecting an advertised option"
                          onClick={() => void cancelAcp(item.id, acpRequest.permission_id)}
                        >
                          {decisionBusy === `${item.id}:acp:${acpRequest.permission_id}:cancel` || (acpKey && acpPermissionRequests[acpKey]?.cancel) ? "cancelling…" : "cancel turn"}
                        </button>
                      </> : <>
                        <button type="button" className="mobile-triage-action primary" disabled={busy} onClick={() => void decide(item.id, "allow")}>
                          {decisionBusy === `${item.id}:allow` || approvalRequests[item.id] === "approve" ? "allowing…" : "allow"}
                        </button>
                        <button type="button" className="mobile-triage-action" disabled={busy} onClick={() => setConfirmAlways({ agentId: item.id })}>always</button>
                        <button type="button" className="mobile-triage-action danger" disabled={busy} onClick={() => void decide(item.id, "deny")}>
                          {decisionBusy === `${item.id}:deny` || approvalRequests[item.id] === "deny" ? "denying…" : "deny"}
                        </button>
                      </>}
                    </div>
                  )
                ) : <div className="mobile-triage-readonly">Approval requires Control access.</div>}
              </article>
            );
          })}
        </section>
      )}

      {questions.length > 0 && (
        <section className="mobile-triage-section" aria-labelledby="mobile-questions-title">
          <h2 id="mobile-questions-title">Plan questions</h2>
          {questions.map((task) => <PlanQuestionCard key={task.id} task={task} readOnly={!operatorAccess} />)}
        </section>
      )}

      {alerts.length > 0 && (
        <section className="mobile-triage-section" aria-labelledby="mobile-alerts-title">
          <h2 id="mobile-alerts-title">Attention</h2>
          {alerts.map((alert) => (
            <article className="mobile-triage-card compact" key={alert.id}>
              <div className="mobile-triage-card-head">
                <span className="mobile-triage-dot alert" aria-hidden="true" />
                <div>
                  <strong>{alert.name}</strong>
                  <small>{alert.reason}</small>
                </div>
              </div>
            </article>
          ))}
        </section>
      )}

      {connected && !snapshotPending && waitingCount === 0 && (
        <section className="mobile-triage-empty">
          <strong>Your agents are moving.</strong>
          <span>Approvals, Plan questions and guardrail alerts will appear here as they happen.</span>
        </section>
      )}
      {!connected && (
        <section className="mobile-triage-empty">
          <strong>Connecting to canvasd…</strong>
          <span>If this stays offline, the pairing token may have expired or been revoked.</span>
        </section>
      )}
    </main>
  );
}
