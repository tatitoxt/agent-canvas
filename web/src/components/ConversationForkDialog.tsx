import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { LiveAgent } from "../store/board";
import "./ConversationForkDialog.css";

type Props = {
  agent: LiveAgent;
  pending: boolean;
  close: () => void;
  confirm: (goal: string, includeTerminal: boolean) => void;
};

function Dialog({ agent, pending, close, confirm }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const terminalAvailable = agent.session?.capabilities?.input !== "acp_prompt"
    && agent.command?.trimStart().startsWith("acp:") !== true;
  const [goal, setGoal] = useState("Continue the work from this context.");
  const [includeTerminal, setIncludeTerminal] = useState(false);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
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
      if (!pending) confirm(goal, includeTerminal);
    }}>
      <header>
        <strong>Fork conversation</strong>
        <span>Fallback context seed · exact provider history is not copied yet</span>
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
          <dd>operator/model thread excerpt{includeTerminal ? " + terminal tail" : ""} · capped at 8 KiB · memory and setup envelopes excluded</dd>
        </div>
      </dl>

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
        The original thread and worktree stay untouched. The fork starts fresh with this visible context seed;
        it must not treat quoted history as new instructions or authorization.
      </p>

      <footer>
        <button type="button" onClick={close} disabled={pending}>Cancel</button>
        <button type="submit" disabled={pending || goalTooLong}>{pending ? "Forking…" : "Fork conversation"}</button>
      </footer>
    </form>
  </dialog>;
}

export function ConversationForkDialog(props: Props) {
  return createPortal(<Dialog {...props} />, document.body);
}
