import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ThreadEvent } from "../daemon/client";
import type { LiveAgent } from "../store/board";
import { getDaemonClient } from "../store/board-connect";
import "./ConversationForkDialog.css";

type Props = {
  agent: LiveAgent;
  pending: boolean;
  close: () => void;
  confirm: (goal: string, includeTerminal: boolean, beforeSeq?: number, checkpointEventId?: string) => void;
  /** Optional durable event to preselect when the dialog opens from a turn. */
  initialCheckpointEventId?: string;
};

function previewText(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

function checkpointLabel(event: ThreadEvent) {
  const role = event.kind === "operator_input" ? "Operator input" : "Finished turn";
  const preview = previewText(event.body);
  return `#${event.seq} · ${role}${preview ? ` — ${preview.slice(0, 88)}` : ""}`;
}

export function conversationForkCheckpoints(events: ThreadEvent[]): ThreadEvent[] {
  const usable = events
    .filter((event) => event.kind === "operator_input" || event.kind === "model_message");
  const lastModelByTurn = new Map<string, ThreadEvent>();
  for (const event of usable) {
    if (event.kind === "model_message") lastModelByTurn.set(event.request_id ?? event.event_id, event);
  }
  // ACP turn drafts share one request id and are committed only when the turn
  // closes. The checkpoint must be the last model row for that request, not a
  // middle message in a multi-message turn. PTY threads do not have
  // authoritative model output; operator inputs are the honest fallback.
  const finishedTurns = [...lastModelByTurn.values()].sort((a, b) => a.seq - b.seq);
  return (finishedTurns.length ? finishedTurns : usable.filter((event) => event.kind === "operator_input"))
    .slice(-24)
    .reverse();
}

function Dialog({ agent, pending, close, confirm, initialCheckpointEventId }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const terminalAvailable = agent.session?.capabilities?.input !== "acp_prompt"
    && agent.command?.trimStart().startsWith("acp:") !== true;
  const [goal, setGoal] = useState("Continue the work from this context.");
  const [includeTerminal, setIncludeTerminal] = useState(false);
  const [threadEvents, setThreadEvents] = useState<ThreadEvent[] | null>(null);
  const [checkpoint, setCheckpoint] = useState(initialCheckpointEventId ?? "");
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const cutoffSupported = getDaemonClient()?.conversationForkBeforeSeqSupported === true;
  useEffect(() => {
    const client = getDaemonClient();
    if (!client?.agentThreadsSupported || !client.conversationForkBeforeSeqSupported) {
      setThreadEvents([]);
      return;
    }
    let cancelled = false;
    client.threadEvents(agent.id, 0, 200, undefined, true).then((data) => {
      if (!cancelled) setThreadEvents(data.events);
    }).catch(() => {
      if (!cancelled) setThreadEvents([]);
    });
    return () => {
      cancelled = true;
    };
  }, [agent.id]);
  const checkpoints = useMemo(() => conversationForkCheckpoints(threadEvents ?? []), [threadEvents]);
  const checkpointValue = checkpoint && checkpoints.some((event) => event.event_id === checkpoint)
    ? checkpoint
    : (checkpoints[0]?.event_id ?? "");
  const selectedCheckpoint = checkpoints.find((event) => event.event_id === checkpointValue);
  const beforeSeq = selectedCheckpoint ? selectedCheckpoint.seq + 1 : undefined;
  const contextLoading = threadEvents === null;
  const goalBytes = new TextEncoder().encode(goal).length;
  const goalTooLong = goalBytes > 1200;
  const destination = [agent.command, agent.account_label ? `account ${agent.account_label}` : "", agent.permission]
    .filter(Boolean)
    .join(" · ");
  return <dialog
    ref={ref}
    className="cv-conversation-fork nokey nodrag nowheel"
    aria-label="Fork conversation"
    onCancel={close}
    onKeyDown={(event) => event.stopPropagation()}
    onPointerDown={(event) => event.stopPropagation()}
  >
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!pending && !contextLoading) confirm(goal, includeTerminal, beforeSeq, selectedCheckpoint?.event_id);
    }}>
      <header>
        <strong>Fork conversation</strong>
        <span>Exact copy when the provider supports it · visible seed otherwise</span>
      </header>

      <dl>
        <div>
          <dt>Origin</dt>
          <dd>{agent.name}{agent.branch ? ` · ${agent.branch}` : ""}</dd>
        </div>
        <div>
          <dt>Destination</dt>
          <dd>fresh copied worktree · {destination || "same agent settings"}</dd>
        </div>
        <div>
          <dt>Context</dt>
          <dd>{selectedCheckpoint ? `through durable checkpoint #${selectedCheckpoint.seq}` : "latest durable thread excerpt"}{includeTerminal ? " + current terminal tail (not checkpointed)" : ""} · exact copy only at the latest finished turn when the provider supports it; otherwise a capped 8 KiB seed that excludes memory and setup envelopes</dd>
        </div>
      </dl>

      {cutoffSupported ? (
        <label className="cv-fork-checkpoint">
          <span>Context checkpoint</span>
          <select
            value={checkpointValue}
            disabled={contextLoading || !checkpoints.length}
            onChange={(event) => setCheckpoint(event.target.value)}
          >
            {contextLoading && <option value="">Loading durable checkpoints…</option>}
            {!contextLoading && !checkpoints.length && <option value="">No durable operator/model checkpoints</option>}
            {checkpoints.map((event) => (
              <option key={event.event_id} value={event.event_id}>{checkpointLabel(event)}</option>
            ))}
          </select>
          <small>
            {selectedCheckpoint
              ? "When a visible seed is used, it excludes durable messages after this immutable checkpoint, even if the source keeps working."
              : "Without a durable checkpoint the seed uses the latest available context at submit time."}
          </small>
        </label>
      ) : (
        <div className="cv-fork-checkpoint" data-unsupported="true">
          <span>Context checkpoint</span>
          <small>This daemon cannot pin a durable checkpoint; update the Canvas daemon to select one. The seed uses latest context at submit time.</small>
        </div>
      )}

      <label className="cv-fork-goal">
        <span>What should the fork do?</span>
        <textarea
          autoFocus
          rows={4}
          maxLength={1200}
          value={goal}
          onChange={(event) => setGoal(event.target.value)}
        />
        <small data-over={goalTooLong || undefined}>{goalBytes}/1,200 bytes</small>
      </label>

      {terminalAvailable && (
        <label className="cv-fork-terminal">
          <input
            type="checkbox"
            checked={includeTerminal}
            onChange={(event) => setIncludeTerminal(event.target.checked)}
          />
          <span>Include a bounded terminal output excerpt as historical data (may contain visible secrets)</span>
        </label>
      )}

      <p>
        The original thread and worktree stay untouched. The copied worktree is current; only conversation context
        honors the checkpoint. Exact provider copy is used only when the live provider supports it and the selected checkpoint is the latest
        finished turn and carries the provider's full session state; it is not replayed as old Canvas messages. Older checkpoints or unsupported providers use the visible seed, which must not treat quoted
        history as new instructions or authorization.
      </p>

      <footer>
        <button type="button" onClick={close} disabled={pending}>Cancel</button>
        <button type="submit" disabled={pending || goalTooLong || contextLoading}>{pending ? "Forking…" : "Fork conversation"}</button>
      </footer>
    </form>
  </dialog>;
}

export function ConversationForkDialog(props: Props) {
  return createPortal(<Dialog {...props} />, document.body);
}
