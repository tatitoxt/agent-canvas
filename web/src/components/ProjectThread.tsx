import { taskFailure } from "../store/taskOutput";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ThreadEvent } from "../daemon/client";
import { useBoard, type LiveAgent } from "../store/board";
import { getDaemonClient } from "../store/board-connect";
import { durableThreadLines, formatStructuredInstructions, parseCanvasInstructionPrompt, projectDraftBlock, projectMessageError, projectThreadBlock, threadEntryKind, visibleCanvasTaskText, type DurableThreadLine } from "../store/projectThread";
import { Icon } from "./icons";
import { useThreadDraft } from "../store/threadDraft";
import { ConversationForkDialog, conversationForkCheckpoints } from "./ConversationForkDialog";
import "./ProjectThread.css";


function metadataString(line: DurableThreadLine, key: string) {
  const value = line.event?.metadata?.[key];
  return typeof value === "string" && value.trim() ? value : "";
}

function metadataBool(line: DurableThreadLine, key: string) {
  return line.event?.metadata?.[key] === true;
}

function toolLocations(line: DurableThreadLine) {
  const value = line.event?.metadata?.locations;
  if (!Array.isArray(value)) return [];
  return value.flatMap((location) => {
    if (!location || typeof location !== "object") return [];
    const record = location as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path : "";
    if (!path) return [];
    const lineNumber = typeof record.line === "number" ? `:${record.line}` : "";
    return [`${path}${lineNumber}`];
  });
}

function toolStatusLabel(status: string) {
  return status ? status.replaceAll("_", " ") : "updated";
}

function SystemInstructionRow({ text }: { text: string }) {
  if (!text) return <div data-kind="system">Canvas sent initial instructions.</div>;
  const bot = parseCanvasInstructionPrompt(text);
  if (bot) {
    return <details data-kind="system">
      <summary>
        <span className="cv-thread-summary-label"><span className="cv-thread-disclosure"><Icon name="ph-caret-right" size={10} /></span><span>Canvas prepared {bot.bot}</span></span>
        <span className="cv-thread-system-meta">bot setup</span>
      </summary>
      <div className="cv-thread-system-detail">
        <strong>Instructions</strong>
        <div>{bot.instructions}</div>
        {bot.memory && <><strong>Memory</strong><div>{bot.memory}</div></>}
        <strong>Task</strong>
        <div>{bot.task}</div>
        {bot.attachmentCount > 0 && <div className="cv-thread-system-note">{bot.attachmentCount} attached file{bot.attachmentCount === 1 ? "" : "s"} included as reference data.</div>}
      </div>
    </details>;
  }
  const structured = formatStructuredInstructions(text);
  if (structured) {
    return <details data-kind="system">
      <summary>
        <span className="cv-thread-summary-label"><span className="cv-thread-disclosure"><Icon name="ph-caret-right" size={10} /></span><span>Canvas sent structured instructions</span></span>
        <span className="cv-thread-system-meta">details</span>
      </summary>
      <div className="cv-thread-system-detail cv-thread-system-raw">{structured}</div>
    </details>;
  }
  return <div data-kind="system">Canvas instructions: {text}</div>;
}

function DurableThreadRow({ line, provider, onForkCheckpoint }: { line: DurableThreadLine; provider?: string; onForkCheckpoint?: (eventId: string) => void }) {
  if (line.kind === "system") return <SystemInstructionRow text={line.text} />;
  if (line.kind === "thought") {
    return <details data-kind="thought">
      <summary>
        <span className="cv-thread-summary-label"><span className="cv-thread-disclosure"><Icon name="ph-caret-right" size={10} /></span><span>Reasoning{metadataBool(line, "truncated") ? " · truncated" : ""}</span></span>
      </summary>
      <div>{line.text}</div>
    </details>;
  }
  if (line.kind === "tool") {
    const title = metadataString(line, "title") || line.text.split("\n", 1)[0] || "Tool call";
    const status = toolStatusLabel(metadataString(line, "status"));
    const detail = line.text.startsWith(title) ? line.text.slice(title.length).trim() : line.text;
    const locations = toolLocations(line);
    return <details data-kind="tool" open={status === "failed"}>
      <summary>
        <span className="cv-thread-summary-label"><span className="cv-thread-disclosure"><Icon name="ph-caret-right" size={10} /></span><span>{title}</span></span>
        <span className="cv-thread-tool-status" data-status={status.replaceAll(" ", "-")}>{status}{metadataBool(line, "preview_truncated") ? " · truncated" : ""}</span>
      </summary>
      {detail && <div className="cv-thread-tool-detail">{detail}</div>}
      {locations.length > 0 && <div className="cv-thread-tool-locations">{locations.join("\n")}</div>}
    </details>;
  }
  if (line.kind === "reply") {
    return <div data-role="thread" data-kind="reply">
      <div className="cv-thread-reply-heading">
        <strong className="cv-thread-author">{provider || "Agent"} · ACP</strong>
        {onForkCheckpoint && line.event && (
          <button
            type="button"
            className="cv-thread-fork-action"
            title={`Fork conversation from checkpoint #${line.event.seq}`}
            aria-label={`Fork conversation from checkpoint #${line.event.seq}`}
            onClick={() => onForkCheckpoint(line.event!.event_id)}
          >
            <Icon name="pr-branch" size={12} />
          </button>
        )}
      </div>
      {line.text}
    </div>;
  }
  return <div data-role={line.role} data-kind={line.kind}>{line.text}</div>;
}

export function ProjectThread({ agent, canvas, project, taskPrompt, provider }: {
  taskPrompt?: string;
  provider?: string;
  agent: Pick<LiveAgent, "id" | "name" | "command" | "session">;
  project?: string;
  canvas: string | null;
}) {
  const [draft, setDraft] = useThreadDraft(canvas, agent.id);
  const input = useRef<HTMLInputElement>(null);
  const log = useBoard(s => s.threadLog);
  const connected = useBoard(s => s.connected);
  const threadRevision = useBoard(s => s.threadRevisions[agent.id] ?? 0);
  const agentThreadsSupported = useBoard(s => s.agentThreadsSupported);
  const block = useBoard(s => projectThreadBlock(s, agent.id, canvas));
  const draftBlocked = useBoard(s => !!projectDraftBlock(s, agent.id, canvas));
  const [failed, setFailed] = useState(false);
  const [forkCheckpointEventId, setForkCheckpointEventId] = useState<string | null>(null);
  const [forkOpen, setForkOpen] = useState(false);
  const [durable, setDurable] = useState<{ supported: boolean; events: ThreadEvent[] }>({ supported: false, events: [] });
  const liveAgent = useBoard(s => s.agents[agent.id]);
  const structuredAcp = liveAgent?.session?.capabilities?.input === "acp_prompt"
    || liveAgent?.command?.trimStart().startsWith("acp:") === true
    || agent.session?.capabilities?.input === "acp_prompt"
    || agent.command?.trimStart().startsWith("acp:") === true;
  const transportLabel = structuredAcp ? "Via ACP" : "Via terminal";
  const scroll = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const lines = useMemo(() => log.filter(line => line.agentId === agent.id), [agent.id, log]);
  useEffect(() => {
    const client = getDaemonClient();
    if (!connected || !agentThreadsSupported || !client?.agentThreadsSupported) {
      setDurable({ supported: false, events: [] });
      return;
    }
    let cancelled = false;
    client.threadEvents(agent.id, 0, 200, undefined, client.agentThreadLiveSupported).then((data) => {
      if (!cancelled) setDurable({ supported: true, events: data.events });
    }).catch(() => {
      if (!cancelled) setDurable({ supported: true, events: [] });
    });
    return () => {
      cancelled = true;
    };
  }, [agent.id, agentThreadsSupported, connected, threadRevision]);
  const durableRows = useMemo(
    () => durableThreadLines(durable.events, lines, taskPrompt),
    [durable.events, lines, taskPrompt],
  );
  const forkCheckpointIds = useMemo(
    () => new Set(conversationForkCheckpoints(durable.events).map((event) => event.event_id)),
    [durable.events],
  );
  const forkConversation = useBoard(s => s.forkConversation);
  const forkPending = useBoard(s => Boolean(s.forkOutputStates[agent.id]));
  const openForkCheckpoint = liveAgent ? (eventId: string) => {
    setForkCheckpointEventId(eventId);
    setForkOpen(true);
  } : undefined;
  const latest = lines.at(-1);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (el && (stickToBottom.current || latest?.role === "you")) el.scrollTop = el.scrollHeight;
  }, [latest, durableRows]);
  const error = block || projectMessageError(draft);
  const initialInstructions = taskPrompt ? parseCanvasInstructionPrompt(taskPrompt) : null;
  return (
    <section className="cv-project-thread nodrag nopan nowheel nokey" aria-label={`Thread with ${agent.name}`}>
      <div className="cv-project-log" ref={scroll} role="log" aria-label="Recent messages" tabIndex={0}
        onScroll={event => {
          const el = event.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 12;
        }}>
        {taskPrompt && <>
          {initialInstructions && <SystemInstructionRow text={taskPrompt} />}
          <div data-role="you" data-kind="message">{visibleCanvasTaskText(taskPrompt)}</div>
        </>}
        {!lines.length && !durableRows.length && taskPrompt && <span className="cv-thread-empty">{block || "Waiting for output…"}</span>}
        {!lines.length && !durableRows.length && !taskPrompt && <div className="cv-thread-empty">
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
          if (taskPrompt && kind === "activity" && line.text.startsWith("Terminal error: ")) {
            return <details key={i} open data-kind="failure">
              <summary>Terminal error · {provider}</summary>
              <div>{line.text.slice("Terminal error: ".length)}</div>
            </details>;
          }
          if (taskPrompt && (isPartial || isReply)) {
            const body = line.text.slice(isPartial ? partial.length : reply.length);
            const failure = taskFailure(body);
            if (failure) return <details key={i} open data-kind="failure">
              <summary>{failure} · {provider}</summary>
              <div>{body}</div>
            </details>;
            const incomplete = isPartial || body.includes("(partial;") || body.includes("(CLI returned to prompt;");
            return <div key={i} data-kind={incomplete ? "activity" : "reply"}>
              <strong className="cv-thread-author">{provider}{incomplete ? " · Terminal output" : ""}</strong>
              {body}
            </div>;
          }
          if (kind === "receipt" && line.text === `${agent.name}: input queued by Canvas; collecting reply.`) {
            return <details key={i} data-kind="receipt"><summary>Queued in terminal</summary>{line.text}</details>;
          }
          return <div key={i} data-role={line.role} data-kind={kind}>
            {(isPartial || isReply) && <strong className="cv-thread-author">{agent.name}{isPartial ? " · Partial output" : ""}</strong>}
            {isPartial ? line.text.slice(partial.length) : isReply ? line.text.slice(reply.length) : line.text}
          </div>;
        })}
        {durableRows.map((line) => (
          <DurableThreadRow
            key={line.key}
            line={line}
            provider={provider}
            onForkCheckpoint={line.event && forkCheckpointIds.has(line.event.event_id) ? openForkCheckpoint : undefined}
          />
        ))}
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
        : project ? `${project} · ${agent.name} · ${transportLabel} · ${durable.supported ? "Durable" : "Local"} history` : `${transportLabel} · ${durable.supported ? "Durable" : "Local"} history`)}</small>
      {forkOpen && liveAgent && (
        <ConversationForkDialog
          agent={liveAgent}
          pending={forkPending}
          initialCheckpointEventId={forkCheckpointEventId ?? undefined}
          close={() => setForkOpen(false)}
          confirm={(goal, includeTerminal, beforeSeq, checkpointEventId) => {
            setForkOpen(false);
            void forkConversation(agent.id, goal, includeTerminal, beforeSeq, checkpointEventId);
          }}
        />
      )}
    </section>
  );
}
