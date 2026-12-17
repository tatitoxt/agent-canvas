import { useEffect, useState, type PointerEvent } from "react";
import type { PreviewElementSelection } from "../lib/preview";
import "./PreviewRegion.css";

type Props = {
  saved: PreviewElementSelection | null;
  active: boolean;
  inspect: (point: { x: number; y: number }, viewport: { width: number; height: number }) => PreviewElementSelection;
  cancel: () => void;
  commit: (value: PreviewElementSelection | null) => void;
};

function point(e: PointerEvent<HTMLDivElement>) {
  const rect = e.currentTarget.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
  };
}

function describe(selection: PreviewElementSelection) {
  if (selection.element) return `${selection.element.tag} — ${selection.element.selector}`;
  if (selection.domAccess === "cross-origin-blocked") return "DOM blocked · point only";
  if (selection.domAccess === "unavailable") return "DOM unavailable · point only";
  return "Point captured";
}

function captureStatus(selection: PreviewElementSelection) {
  if (selection.element) return selection.element.tag;
  if (selection.domAccess === "cross-origin-blocked") return "DOM blocked · point only";
  if (selection.domAccess === "unavailable") return "DOM unavailable · point only";
  return "Point captured";
}

function compactDescription(selection: PreviewElementSelection) {
  return selection.element?.tag ?? "point";
}

/** Click-to-grab overlay for a web preview. It deliberately uses a transparent
 * hit surface over the iframe: the page cannot swallow the first click while
 * picking, and Escape/commenting behave exactly like region annotation. */
export function PreviewGrab({ saved, active, inspect, cancel, commit }: Props) {
  const [draft, setDraft] = useState<PreviewElementSelection | null>(null);
  useEffect(() => {
    if (!active) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [active, cancel]);

  const shown = active ? draft : saved;
  if (!active && !saved) return null;
  return <>
    {active && !draft && <div
      className="cv-region-draw cv-grab-draw nodrag nopan nowheel nokey"
      aria-label="Grab preview element"
      role="group"
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary) return;
        e.preventDefault();
        const viewport = { width: e.currentTarget.clientWidth, height: e.currentTarget.clientHeight };
        setDraft(inspect(point(e), viewport));
      }}
    />}
    {shown && <>
      <div
        className="cv-grab-marker"
        data-testid="preview-grab-marker"
        aria-hidden="true"
        style={{ left: shown.point.x * 100 + "%", top: shown.point.y * 100 + "%" }}
      />
      {shown.element && <div
        className="cv-grab-element-box"
        data-testid="preview-grab-element"
        aria-hidden="true"
        style={{
          left: shown.element.rect.x * 100 + "%",
          top: shown.element.rect.y * 100 + "%",
          width: shown.element.rect.width * 100 + "%",
          height: shown.element.rect.height * 100 + "%",
        }}
      />}
    </>}
    <form className={`cv-region-bar nodrag nopan nokey${active && draft ? " cv-grab-bar-editing" : ""}`} onSubmit={(e) => {
      e.preventDefault();
      if (active && draft) commit(draft);
    }}>
      {active ? <>
        {draft ? <>
          <span className="cv-grab-status" title={describe(draft)}>{captureStatus(draft)}</span>
          <div className="cv-grab-edit">
            <input
              autoFocus
              aria-label="Element comment"
              placeholder="What needs attention?"
              maxLength={400}
              value={draft.comment}
              onChange={(e) => setDraft({ ...draft, comment: e.target.value })}
            />
            <button type="submit">Save</button>
            <button type="button" onClick={cancel}>Cancel</button>
          </div>
        </> : <>
          <span>Click an element in the page</span>
          <button type="button" onClick={cancel}>Cancel</button>
        </>}
      </> : <>
        <span title={saved ? describe(saved) : undefined}>
          Grabbed {saved ? compactDescription(saved) : "element"}{saved?.comment ? " · " + saved.comment : ""}
        </span>
        <button type="button" onClick={() => commit(null)}>Clear</button>
      </>}
    </form>
  </>;
}
