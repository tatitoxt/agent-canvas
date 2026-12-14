import { useEffect, useRef, useState, type PointerEvent } from "react";
import { previewRegion, type PreviewAnnotation } from "../lib/preview";
import "./PreviewRegion.css";

type Props = {
  saved: PreviewAnnotation | null;
  drawing: boolean;
  cancel: () => void;
  commit: (value: PreviewAnnotation | null) => void;
};

function point(e: PointerEvent<HTMLDivElement>) {
  const rect = e.currentTarget.getBoundingClientRect();
  return { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
}

export function PreviewRegion({ saved, drawing, cancel, commit }: Props) {
  const start = useRef<{ id: number; x: number; y: number } | null>(null);
  const [draft, setDraft] = useState<PreviewAnnotation | null>(null);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!drawing) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [drawing, cancel]);

  function update(e: PointerEvent<HTMLDivElement>, finish = false) {
    if (start.current?.id !== e.pointerId) return;
    const viewport = { width: e.currentTarget.clientWidth, height: e.currentTarget.clientHeight };
    const region = previewRegion(start.current, point(e), viewport);
    setDraft(region ? { region, viewport, comment: "" } : null);
    if (finish) {
      start.current = null;
      setEditing(!!region);
    }
  }
  const region = (drawing ? draft : saved)?.region;
  if (!drawing && !saved) return null;
  return <>
    {drawing && !editing && <div className="cv-region-draw nodrag nopan nowheel nokey"
      aria-label="Draw preview region" role="group"
      onPointerDown={e => {
        if (e.button !== 0 || !e.isPrimary || start.current) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { id: e.pointerId, ...point(e) };
      }}
      onPointerMove={e => update(e)}
      onPointerUp={e => update(e, true)}
      onLostPointerCapture={e => {
        if (start.current?.id === e.pointerId) { start.current = null; setDraft(null); }
      }}
    />}
    {region && <div className="cv-region-box" data-testid="preview-region" style={{
      left: region.x * 100 + "%", top: region.y * 100 + "%",
      width: region.width * 100 + "%", height: region.height * 100 + "%",
    }} />}
    <form className="cv-region-bar nodrag nopan nokey" onSubmit={e => {
      e.preventDefault();
      if (editing && draft) commit(draft);
    }}>
      {drawing ? <>
        {editing && draft ? <>
          <input autoFocus aria-label="Region comment" placeholder="What needs attention?" maxLength={400}
            value={draft.comment} onChange={e => setDraft({ ...draft, comment: e.target.value })} />
          <button type="submit">Save</button>
        </> : <span>Drag to mark a region</span>}
        <button type="button" onClick={cancel}>Cancel</button>
      </> : <>
        <span title={saved?.comment}>Annotated region{saved?.comment && " · " + saved.comment}</span>
        <button type="button" onClick={() => commit(null)}>Clear</button>
      </>}
    </form>
  </>;
}
