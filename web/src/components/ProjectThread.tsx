import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useBoard, type LiveAgent } from "../store/board";
import { projectDraftBlock, projectMessageError, projectThreadBlock, threadEntryKind } from "../store/projectThread";
import { Icon } from "./icons";
import { useThreadDraft } from "../store/threadDraft";
import "./ProjectThread.css";

export function ProjectThread({ agent, canvas, project }: {
  agent: Pick<LiveAgent, "id" | "name">;
  project?: string;
  canvas: string | null;
}) {
  const [draft, setDraft] = useThreadDraft(canvas, agent.id);
  const input = useRef<HTMLInputElement>(null);
  const log = useBoard(s => s.threadLog);
  const block = useBoard(s => projectThreadBlock(s, agent.id, canvas));
  const draftBlocked = useBoard(s => !!projectDraftBlock(s, agent.id, canvas));
  const [failed, setFailed] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const lines = useMemo(() => log.filter(line => line.agentId === agent.id), [agent.id, log]);
  const latest = lines.at(-1);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (el && (stickToBottom.current || latest?.role === "you")) el.scrollTop = el.scrollHeight;
  }, [latest]);
  const error = block || projectMessageError(draft);
  return (
    <section className="cv-project-thread nodrag nopan nowheel nokey" aria-label={`Thread with ${agent.name}`}>
      <div className="cv-project-log" ref={scroll} role="log" aria-label="Recent messages" tabIndex={0}
        onScroll={event => {
          const el = event.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 12;
        }}>
        {!lines.length && <div className="cv-thread-empty">
          {project ? <strong>What should {agent.name} work on in {project}?</strong>
            : "Messages and delivery updates will appear here."}
          {project && !draft && !draftBlocked && (
            <div className="cv-task-starters" role="group" aria-label="Draft a task">
              {[
                ["Fix a bug", "Reproduce and fix this bug, then add a regression test: "],
                ["Review a change", "Review without editing. Check for regressions in "],
                ["Plan a task", "Propose a plan without editing files for "],
              ].map(([label, prompt]) => (
                <button type="button" key={label} onClick={() => {
                  setDraft(prompt);
                  setFailed(false);
                  input.current?.focus();
                }}>{label}</button>
              ))}
            </div>
          )}
        </div>}
        {lines.map((line, i) => {
          const kind = threadEntryKind(line);
          const partial = `… ${agent.name}: still monitoring; latest output (partial): `;
          const reply = `← ${agent.name}: `;
          const isPartial = kind === "activity" && line.text.startsWith(partial);
          const isReply = kind === "reply" && line.text.startsWith(reply);
          if (isPartial && lines[i + 1]?.role === "thread" &&
              lines[i + 1].text.startsWith(reply + line.text.slice(partial.length))) return null;
          if (kind === "receipt" && line.text === `${agent.name}: input queued by Canvas; collecting reply.`) {
            return <details key={i} data-kind="receipt"><summary>Queued in terminal</summary>{line.text}</details>;
          }
          return <div key={i} data-role={line.role} data-kind={kind}>
            {(isPartial || isReply) && <strong className="cv-thread-author">{agent.name}{isPartial ? " · Partial output" : ""}</strong>}
            {isPartial ? line.text.slice(partial.length) : isReply ? line.text.slice(reply.length) : line.text}
          </div>;
        })}
      </div>
      <form onKeyDown={e => e.stopPropagation()} onSubmit={event => {
        event.preventDefault();
        if (error || !draft.trim()) return;
        const sent = useBoard.getState().sendProjectMessage(canvas, agent.id, draft);
        setFailed(!sent);
        if (sent) setDraft("");
      }}>
        <input ref={input} aria-label={`Message ${agent.name}`} placeholder={`Message ${agent.name}…`} value={draft}
          autoComplete="off" disabled={draftBlocked} onChange={e => { setDraft(e.target.value); setFailed(false); }} />
        <button type="submit" disabled={!!error || !draft.trim()} aria-label="Send message">
          <Icon name="arrowup" size={15} />
        </button>
      </form>
      <small role="status">{error || (failed ? "Not queued. Check delivery before retrying."
        : project ? `${project} · ${agent.name} · Via terminal` : "Via terminal · Local history")}</small>
    </section>
  );
}
