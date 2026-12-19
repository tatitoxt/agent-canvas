import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isChatAgentCommand } from "../agentChoices";
import { prepareDocumentReview, type ReviewDocument } from "../lib/reviewContext";
import { useBoard } from "../store/board";
import { Icon } from "./icons";
import { actionBtn } from "./panelChrome";
import { notifyDeliveryReceipt } from "../lib/delivery";
import "./DocumentReview.css";

export function DocumentReview(doc: ReviewDocument) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="cv-mini-btn nodrag" style={actionBtn}
      title={doc.kind === "note" ? "Review saved note with agent" : "Review artifact with agent"}
      onClick={() => setOpen(true)}>
      <Icon name="thread" size={13} /> Review
    </button>
    {open && createPortal(<ReviewDialog doc={doc} close={() => setOpen(false)} />, document.body)}
  </>;
}

function ReviewDialog({ doc, close }: { doc: ReviewDocument; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");
  const [{ source, kind, context, board, canvas }] = useState(() => ({
    source: doc.source, kind: doc.kind, context: prepareDocumentReview(doc),
    board: useBoard.getState().activeBoard, canvas: useBoard.getState().canvasId,
  }));
  const agents = useBoard(s => s.agents);
  const connected = useBoard(s => s.connected);
  const current = useBoard(s => s.activeBoard === board && s.canvasId === canvas);
  const choices = Object.values(agents).filter(a => (a.board_id ?? "main") === board &&
    a.status !== "done" && a.status !== "exited" && isChatAgentCommand(a.command));
  const selected = choices.find(a => a.id === target);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const reason = !current ? "Board changed. Reopen review." : !connected ? "Offline. Reconnect to send."
    : !context ? "No excerpt fits. Check the document and its name."
    : !choices.length ? "Start a chat agent on this board to review this document." : "";
  return <dialog ref={ref} className="cv-document-review nokey nodrag nowheel" aria-label="Review document"
    onCancel={close} onKeyDown={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}>
    <header>{kind === "note" ? "Saved note" : "Artifact"} · {context?.bytes ?? 0} bytes{context?.truncated && " · Excerpt only"}</header>
    <h3>{source}</h3>
    <pre>{context?.excerpt}</pre>
    <p>Included: {kind} excerpt{context?.truncated ? " (trimmed to fit)" : ""} · no screenshot or other attachments</p>
    <label>Send for review
      <select value={selected?.id ?? ""} disabled={!!reason}
        onChange={e => { setTarget(e.target.value); setError(""); }}>
        <option value="">Choose an agent</option>
        {choices.map(a => <option key={a.id} value={a.id}>{a.name} · {a.status}</option>)}
      </select>
    </label>
    {(reason || error) && <p role="status">{reason || error}</p>}
    <footer>
      <button type="button" onClick={close}>Cancel</button>
      <button type="button" disabled={!!reason || !selected} onClick={() => {
        if (!context || !selected || reason) return;
        if (!useBoard.getState().sendAgentMessage(selected.id, context.prompt, (receipt) => {
          notifyDeliveryReceipt(useBoard.getState().notify, `${kind} review`, selected.name, receipt);
        })) {
          setError("Not queued. Check the agent’s pending messages and connection.");
          return;
        }
        close();
      }}>Send for review</button>
    </footer>
  </dialog>;
}
