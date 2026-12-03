import { useEffect, useState } from "react";
import { useBoard } from "../store/board";

const field: React.CSSProperties = {
  fontSize: "var(--cv-text-xxs)",
  fontWeight: 400,
  letterSpacing: "0.02em",
  color: "var(--cv-ink-faint)",
  margin: "12px 0 4px",
};

const stateColor: Record<string, string> = {
  delegated: "var(--cv-waiting)",
  returned: "var(--cv-done)",
  failed: "var(--cv-blocked)",
};

/** Delegation detail — the edge as a record: who delegated what to whom,
 * what came back, and what it touched. Opened by clicking an edge. */
export function DelegationPanel({
  edgeId,
  onClose,
  onOpenAgent,
}: {
  edgeId: string;
  onClose: () => void;
  onOpenAgent: (id: string, name: string) => void;
}) {
  const edge = useBoard((s) => s.edges[edgeId]);
  const agents = useBoard((s) => s.agents);
  const edges = useBoard((s) => s.edges);
  const orchestrators = useBoard((s) => s.orchestrators);
  const canvasId = useBoard((s) => s.canvasId);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [replayPending, setReplayPending] = useState(false);
  const [replayUncertain, setReplayUncertain] = useState(false);
  const [confirmReplay, setConfirmReplay] = useState<string | null>(null);
  const [replayRequestId, setReplayRequestId] = useState<string | null>(null);
  const [replayName, setReplayName] = useState<string | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);
  const replayFailure = useBoard((s) => replayRequestId ? s.delegationFailures[replayRequestId] : undefined);
  const dismissDelegationFailure = useBoard((s) => s.dismissDelegationFailure);
  const sameTaskRunning = edge ? Object.values(edges).some((candidate) =>
    candidate.id !== edge.id && candidate.from === edge.from && candidate.task === edge.task && candidate.state === "delegated",
  ) : false;
  const replayEdgeExists = !!(edge && replayName && Object.values(edges).some((candidate) =>
    candidate.from === edge.from && candidate.task === edge.task && agents[candidate.to]?.name === replayName,
  ));
  const replayChildRunning = !!(replayName && !replayEdgeExists && Object.values(agents).some((agent) =>
    agent.name === replayName && agent.status !== "exited",
  ));
  useEffect(() => {
    if (replayFailure && replayRequestId) {
      setReplayPending(false);
      setReplayUncertain(false);
      setConfirmReplay(null);
      setReplayError(replayFailure);
      dismissDelegationFailure(replayRequestId);
      return;
    }
    if (sameTaskRunning || replayEdgeExists) {
      setReplayPending(false);
      setReplayUncertain(false);
      setConfirmReplay(null);
      return;
    }
    if (!replayPending) return;
    // A timeout cannot prove the spawn failed. Keep the UI in an explicit
    // uncertain state so a delayed acceptance cannot cause a duplicate task.
    const timeout = window.setTimeout(() => {
      setReplayPending(false);
      setReplayUncertain(true);
    }, 15_000);
    return () => window.clearTimeout(timeout);
  }, [replayPending, sameTaskRunning, replayEdgeExists, replayFailure, replayRequestId, dismissDelegationFailure]);
  if (!edge) return null;

  const from = agents[edge.from];
  const to = agents[edge.to];
  const inputDeliveryUnconfirmed = edge.state === "failed" && edge.failure_reason === "input_delivery_unconfirmed";
  const reviewRequired = replayUncertain || inputDeliveryUnconfirmed;
  const confirmationKey = JSON.stringify([canvasId, edge.id, edge.to, replayUncertain, inputDeliveryUnconfirmed]);
  const replayConfirmed = confirmReplay === confirmationKey;

  return (
    <div
      className="glass"
      style={{
        position: "absolute",
        right: 16,
        top: 64,
        width: 300,
        zIndex: 25,
        padding: "14px 14px 12px",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 2,
        }}
      >
        <span style={{ fontSize: "var(--cv-text-sm)", fontWeight: 600, color: "var(--cv-ink)" }}>
          delegation
        </span>
        <button
          onClick={onClose}
          style={{ background: "none", border: "none", color: "var(--cv-ink-faint)", cursor: "pointer", fontSize: "var(--cv-text-sm)" }}
        >
          ✕
        </button>
      </div>
      <div role="status" aria-label={`Delegation status: ${edge.state}`} style={{ fontSize: "var(--cv-text-xxs)", color: stateColor[edge.state] ?? "var(--cv-ink-dim)" }}>
        <strong>{to?.runtime_connection === "unavailable" ? "Worker connection unavailable in this window" : edge.state === "returned" ? "Result received" : edge.state === "failed" ? "Failed" : to?.status === "exited" ? "Worker exited; result not confirmed" : "In progress"}</strong>
        {edge.state === "delegated" && (
          <div style={{ marginTop: 3, lineHeight: 1.4, color: "var(--cv-ink-dim)" }}>
            {to?.status === "exited" ? "The worker process ended without a recorded result." : "Waiting for the worker to return a result."}
          </div>
        )}
        {edge.state === "returned" && <div style={{ marginTop: 3, lineHeight: 1.4, color: "var(--cv-ink-dim)" }}>The worker completed this task and returned its result below.</div>}
      </div>
      {edge.state === "failed" && (
        <div style={{ marginTop: 4, fontSize: "var(--cv-text-xxs)", lineHeight: 1.45, color: "var(--cv-blocked)" }}>
          {inputDeliveryUnconfirmed
            ? "The task may have reached the worker. Review its terminal and worktree before replaying."
            : <>Worker ended without a <code>CANVAS_RESULT</code> summary. Review its terminal output, then replay this task with a fresh worker if needed.</>}
        </div>
      )}

      <div style={field}>From</div>
      <button
        onClick={() => from && onOpenAgent(edge.from, from.name)}
        style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontSize: "var(--cv-text-sm)", fontWeight: 600, color: "var(--cv-ink)", fontFamily: "inherit" }}
      >
        {from?.name ?? edge.from.slice(0, 8)}
        <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", marginLeft: 6 }}>
          {from?.command}
        </span>
      </button>

      <div style={field}>To</div>
      <button
        onClick={() => to && (to.status !== "exited" || inputDeliveryUnconfirmed) && onOpenAgent(edge.to, to.name)}
        aria-label={inputDeliveryUnconfirmed && to ? `Open ${to.name} terminal` : undefined}
        style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontSize: "var(--cv-text-sm)", fontWeight: 600, color: "var(--cv-ink)", fontFamily: "inherit" }}
      >
        {to?.name ?? edge.to.slice(0, 8)}
        <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", marginLeft: 6 }}>
          {to?.command}{to ? ` · ${to.status}` : ""}
        </span>
      </button>

      <div style={field}>Task</div>
      <div style={{ fontSize: "var(--cv-text-xs)", color: "var(--cv-ink)", lineHeight: 1.45 }}>{edge.task}</div>

      {edge.result != null && (
        <>
          <div style={field}>Result</div>
          <div style={{ fontSize: "var(--cv-text-xs)", color: "var(--cv-ink)", lineHeight: 1.45 }}>{edge.result}</div>
        </>
      )}

      <div style={field}>Files changed</div>
      <div style={{ fontSize: "var(--cv-text-xs)", color: "var(--cv-ink)" }}>
        {edge.files ?? 0} file{(edge.files ?? 0) === 1 ? "" : "s"}
        {to?.branch && (
          <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", marginLeft: 8, fontFamily: "var(--cv-font-mono)" }}>
            ⎇ {to.branch}
          </span>
        )}
      </div>
      {(to?.paths?.length ?? 0) > 0 && (
        <div
          style={{
            marginTop: 6,
            fontSize: "var(--cv-text-xxs)",
            fontFamily: "var(--cv-font-mono)",
            color: "var(--cv-ink-dim)",
            maxHeight: 120,
            overflowY: "auto",
            lineHeight: 1.6,
          }}
        >
          {to!.paths!.slice(0, 40).map((p) => (
            <div key={p}>{p}</div>
          ))}
          {to!.paths!.length > 40 && <div>…{to!.paths!.length - 40} more</div>}
        </div>
      )}
      {to && (edge.files ?? 0) > 0 && (
        <DiffBlock agentId={edge.to} />
      )}

      {to?.runtime_connection === "unavailable" && <div role="status">The session record and ticket are preserved. Reopen Canvas to retry the connection before replaying.</div>}
      {to && edge.state !== "delegated" && (
        <button
          onClick={() => {
            if (to?.runtime_connection === "unavailable" || replayPending || sameTaskRunning || replayChildRunning) return;
            if (reviewRequired && !replayConfirmed) {
              setConfirmReplay(confirmationKey);
              return;
            }
            const board = useBoard.getState();
            const retryName = `${to.name}-retry-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
            const requestId = globalThis.crypto?.randomUUID?.() ?? `replay-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            setReplayName(retryName);
            setReplayRequestId(requestId);
            setReplayError(null);
            setReplayUncertain(false);
            setConfirmReplay(null);
            const sent = board.delegate(
              edge.from,
              retryName,
              to.command ?? "bash",
              edge.task,
              to.permission,
              undefined,
              agents[edge.from]?.board_id ?? orchestrators[edge.from]?.board ?? undefined,
              requestId,
              `You are ${to.command ?? "the delegated agent"}, replaying a task for the orchestrator. Complete it and print exactly one final line in this format: CANVAS_RESULT: <concise findings or outcome>. Do not print the marker before the work is complete.\n\nTask:\n${edge.task}`,
              "replay",
            );
            board.notify(sent
              ? `replay requested for ${to.name} — waiting for daemon confirmation`
              : "replay was not sent — daemon connection unavailable; reconnect and retry");
            setReplayPending(sent);
            if (!sent) {
              setReplayRequestId(null);
              setReplayName(null);
            }
          }}
          disabled={to?.runtime_connection === "unavailable" || replayPending || sameTaskRunning || replayChildRunning}
          title={to?.runtime_connection === "unavailable" ? "This window has no connection to the previous worker. Reopen Canvas before replaying." : replayChildRunning
            ? "The replay worker is still running; wait for it to finish"
            : sameTaskRunning
            ? "This task already has a running retry"
            : replayConfirmed
              ? inputDeliveryUnconfirmed
                ? "Confirm replay after reviewing the worker’s terminal and worktree"
                : "Click again to send another replay after checking the board"
            : replayUncertain
              ? "The outcome is unknown. Check the board for the retry worker before confirming another replay."
            : inputDeliveryUnconfirmed
              ? "Review the worker’s terminal and worktree before confirming replay"
            : replayPending
              ? "Waiting for the daemon to accept the retry"
              : "Run this same task again — spawns a fresh child agent wired to the same delegator"}
          style={{
            marginTop: 10,
            width: "100%",
            border: "1px solid var(--cv-border)",
            borderRadius: 8,
            background: "var(--cv-panel)",
            color: "var(--cv-accent)",
            fontSize: "var(--cv-text-xs)",
            fontWeight: 600,
            padding: "7px 0",
            cursor: replayPending || sameTaskRunning || replayChildRunning ? "wait" : "pointer",
            opacity: replayPending || sameTaskRunning || replayChildRunning ? 0.65 : 1,
          }}
        >
          {replayPending ? "replay requested…"
            : replayChildRunning ? "replay worker running…"
              : sameTaskRunning ? "same task running…"
                : replayConfirmed ? inputDeliveryUnconfirmed ? "confirm replay after reviewing work" : "confirm replay after checking board"
                  : replayUncertain ? "replay outcome unknown — check board"
                  : "↺ replay this delegation"}
        </button>
      )}
      {replayError && <div role="status" style={{ marginTop: 6, color: "var(--cv-blocked)", fontSize: "var(--cv-text-xxs)" }}>
        Replay failed to start: {replayError}
      </div>}
      <button
        onClick={() => {
          if (confirmDelete) {
            useBoard.getState().deleteEdge(edge.id);
            onClose();
          } else {
            setConfirmDelete(true);
            setTimeout(() => setConfirmDelete(false), 2500);
          }
        }}
        title="Remove this delegation record and its edge from the board"
        style={{
          marginTop: 6,
          width: "100%",
          border: `1px solid ${confirmDelete ? "#e5484d" : "var(--cv-border)"}`,
          borderRadius: 8,
          background: "transparent",
          color: confirmDelete ? "#e5484d" : "var(--cv-ink-dim)",
          fontSize: "var(--cv-text-xxs)",
          fontWeight: 600,
          padding: "5px 0",
          cursor: "pointer",
        }}
      >
        {confirmDelete ? "remove this record? click again" : "✕ remove record"}
      </button>
    </div>
  );
}

/** Expandable unified diff of what the child produced — the edge's
 * payload rendered, not just counted. Fetched on demand from the daemon. */
function DiffBlock({ agentId }: { agentId: string }) {
  const [open, setOpen] = useState(false);
  const diff = useBoard((s) => s.diffTexts[agentId]);
  const requestDiff = useBoard((s) => s.requestDiff);
  return (
    <div style={{ marginTop: 8 }}>
      <button
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) requestDiff(agentId);
        }}
        style={{
          border: "none",
          background: "transparent",
          color: "var(--cv-accent)",
          fontSize: "var(--cv-text-xxs)",
          cursor: "pointer",
          padding: 0,
        }}
      >
        {open ? "hide diff ▾" : "view diff ▸"}
      </button>
      {open && (
        <pre
          style={{
            marginTop: 6,
            fontSize: "var(--cv-text-xxs)",
            fontFamily: "var(--cv-font-mono)",
            color: "var(--cv-ink-dim)",
            background: "rgba(0,0,0,0.3)",
            border: "1px solid var(--cv-glass-edge)",
            borderRadius: 8,
            padding: "8px 10px",
            maxHeight: 240,
            overflow: "auto",
            whiteSpace: "pre",
            lineHeight: 1.5,
          }}
        >
          {diff ?? "loading…"}
        </pre>
      )}
    </div>
  );
}
