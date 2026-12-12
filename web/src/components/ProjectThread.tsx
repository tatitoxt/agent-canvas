import { useLayoutEffect, useRef, useState } from "react";
import { useBoard, type LiveAgent } from "../store/board";
import { projectMessageError, projectThreadBlock } from "../store/projectThread";
import { Icon } from "./icons";
import "./ProjectThread.css";

export function ProjectThread({ agent, canvas, initialDraft, onDraft }: {
  agent: LiveAgent;
  canvas: string | null;
  initialDraft: string;
  onDraft: (text: string) => void;
}) {
  const [draft, setDraft] = useState(initialDraft);
  const log = useBoard(s => s.threadLog);
  const block = useBoard(s => projectThreadBlock(s, agent.id, canvas));
  const [failed, setFailed] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const lines = log.filter(line => line.agentId === agent.id);
  const latest = lines.at(-1);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [latest]);
  const error = block || projectMessageError(draft);
  return (
    <section className="cv-project-thread nodrag nopan nowheel nokey" aria-label={`Thread with ${agent.name}`}>
      <div className="cv-project-log" ref={scroll} role="log" aria-label="Recent messages" tabIndex={0}>
        {!lines.length && <span>Messages and delivery updates will appear here.</span>}
        {lines.map((line, i) =>
          <div key={i} data-role={line.role}>{line.text}</div>
        )}
      </div>
      <form onKeyDown={e => e.stopPropagation()} onSubmit={event => {
        event.preventDefault();
        if (error || !draft.trim()) return;
        const sent = useBoard.getState().sendProjectMessage(canvas, agent.id, draft);
        setFailed(!sent);
        if (sent) { setDraft(""); onDraft(""); }
      }}>
        <input aria-label={`Message ${agent.name}`} placeholder={`Message ${agent.name}…`} value={draft}
          autoComplete="off" disabled={!!block} onChange={e => { setDraft(e.target.value); onDraft(e.target.value); setFailed(false); }} />
        <button type="submit" disabled={!!error || !draft.trim()} aria-label="Send message">
          <Icon name="arrowup" size={15} />
        </button>
      </form>
      <small role="status">{error || (failed ? "Not queued. Check delivery before retrying." : "Via terminal · Local history")}</small>
    </section>
  );
}
