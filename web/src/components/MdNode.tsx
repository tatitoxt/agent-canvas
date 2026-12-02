import { lazy, memo, Suspense, useEffect, useRef, useState } from "react";
import { NodeResizer, type NodeProps, type Node } from "@xyflow/react";
import type { MdNodeData } from "../board/types";
import { resolveNotePath } from "./notePath";
import { headingLineFor } from "./noteHeadings";
import { useBoard } from "../store/board";
import { countRender } from "../lib/renderProbe";
import { Icon } from "./icons";
import { normalizeVaultRoot } from "../board/vaultIdentity";

/** The Obsidian-style reading view is the heavy half of the old VaultPanel —
 * it lazy-loads so vault rendering stays out of the base canvas bundle.
 * Notes show the same "Loading note…" filler they already use while the
 * vault fetch is in flight, so the swap is invisible in practice. */
const ReadingView = lazy(() =>
  import("./noteView").then((m) => ({ default: m.ReadingView })),
);

const noteLoading = (
  <div style={{ padding: 12, color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)" }}>Loading note…</div>
);

/** A live Obsidian vault note pinned as an interactive canvas window. */
const POLL_MS = 4000;
const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|ico)$/i;

export const MdNode = memo(function MdNode({ id, data, selected }: NodeProps<Node<MdNodeData>>) {
  countRender("MdNode", id);
  const activeVaultDir = useBoard((s) => s.vaultDir);
  const vaultMatches = Boolean(activeVaultDir && data.vaultDir) && normalizeVaultRoot(data.vaultDir ?? "") === normalizeVaultRoot(activeVaultDir);
  const vaultIdentityKnown = Boolean(data.vaultDir);
  const text = useBoard((s) => vaultMatches ? s.mdContents[data.path] : undefined);
  const entries = useBoard((s) => s.vaultEntries);
  const mdNodeRemove = useBoard((s) => s.mdNodeRemove);
  const mdNodeBindVault = useBoard((s) => s.mdNodeBindVault);
  const resizeMdNode = useBoard((s) => s.resizeMdNode);
  const boardId = useBoard((s) => s.activeBoard);
  const vaultWrite = useBoard((s) => s.vaultWrite);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text ?? "");
  const draftRef = useRef(draft);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const dirty = useRef(false);
  const editBase = useRef(text ?? "");
  const savingText = useRef<string | null>(null);
  const basename = data.path.split("/").pop() ?? data.path;
  const heading = useBoard((s) => s.mdHeadings[s.activeBoard]?.[id]);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrolledFor = useRef<number | null>(null);

  // Pinned-at-heading: scroll the reading view to the heading the user was
  // reading when they pinned the note. Runs once per mount — the 4s poll
  // must never yank the scroll back while the user reads elsewhere.
  useEffect(() => {
    if (!heading || text == null || editing) return;
    if (scrolledFor.current != null) return;
    const line = headingLineFor(text, heading);
    if (line == null) return;
    let tries = 0;
    const t = setInterval(() => {
      const el = rootRef.current?.querySelector(`#vh-${line}`);
      if (el) {
        el.scrollIntoView({ block: "start" });
        scrolledFor.current = line;
        clearInterval(t);
      } else if (++tries > 20) clearInterval(t);
    }, 100);
    return () => clearInterval(t);
  }, [heading, text == null, editing]);

  const saveDraft = async () => {
    if (saving || conflict || !dirty.current) return;
    const textToSave = draftRef.current;
    savingText.current = textToSave;
    setSaving(true);
    const saved = await vaultWrite(data.path, textToSave, editBase.current);
    setSaving(false);
    savingText.current = null;
    setSaveFailed(!saved);
    if (saved) {
      editBase.current = textToSave;
      setConflict(false);
      if (draftRef.current === textToSave) {
        dirty.current = false;
        setEditing(false);
      } else {
        // The snapshot was saved, but newer keystrokes remain in the editor.
        dirty.current = true;
      }
    }
  };

  useEffect(() => {
    if (!dirty.current) {
      draftRef.current = text ?? "";
      setDraft(text ?? "");
    }
    else if (text !== undefined && text !== editBase.current) {
      if (text === savingText.current) {
        // Ignore the VaultFile echo for our own in-flight write. The correlated
        // write result below still decides whether the editor can close.
        editBase.current = text;
        setConflict(false);
      } else {
        setConflict(true);
      }
    }
  }, [text]);

  useEffect(() => {
    if (!vaultMatches) return;
    const tick = () => useBoard.getState().vaultPeek(data.path);
    tick();
    const t = setInterval(tick, POLL_MS);
    return () => clearInterval(t);
  }, [data.path, data.vaultDir, activeVaultDir, vaultMatches]);

  const openLinkedNote = (name: string) => {
    const base = name.split("#")[0].trim();
    const path = resolveNotePath(entries, base);
    if (path) void useBoard.getState().vaultOpenNote(path);
  };
  const resolveEmbed = (name: string) => {
    const isImage = IMAGE_RE.test(name);
    const path = entries.find((entry) => entry === name || entry.endsWith(`/${name}`) ||
      (!isImage && (entry === `${name}.md` || entry.endsWith(`/${name}.md`) || entry.replace(/\.md$/, "") === name)));
    return path ? { path, text: useBoard.getState().mdContents[path] } : null;
  };

  return (
    <div ref={rootRef} className="glass-panel" style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", overflow: "hidden", borderRadius: 12, border: "1px solid var(--cv-glass-edge)" }}>
      <NodeResizer isVisible={selected} minWidth={260} minHeight={180} handleClassName="cv-node-resize-handle" lineClassName="cv-node-resize-line"
        onResizeEnd={(_, p) => resizeMdNode(id, Math.round(p.width), Math.round(p.height), true, boardId, { x: p.x, y: p.y })} />
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 10px", borderBottom: "1px solid var(--cv-glass-edge)", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>
        <img src="/obsidian.svg" alt="" width={12} height={12} />
        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{basename}</span>
        {editing && vaultMatches ? (
          <>
            <span role="status" style={{ fontSize: "var(--cv-text-xxs)", color: conflict || saveFailed ? "var(--cv-blocked)" : dirty.current ? "var(--cv-waiting)" : "var(--cv-ink-faint)" }}>
              {conflict ? "CHANGED IN OBSIDIAN" : saveFailed ? "SAVE FAILED" : saving ? "SAVING" : dirty.current ? "UNSAVED" : "EDITING"}
            </span>
            {conflict && <button className="nodrag" onClick={() => { draftRef.current = text ?? ""; setDraft(text ?? ""); editBase.current = text ?? ""; dirty.current = false; setConflict(false); setSaveFailed(false); }} style={toolButton}>Reload</button>}
            <button className="nodrag" disabled={!vaultMatches || !dirty.current || conflict || saving} onClick={() => { if (vaultMatches) void saveDraft(); }} style={toolButton}>{saving ? "Saving…" : "Save"}</button>
            <button className="nodrag" onClick={() => { draftRef.current = text ?? ""; setDraft(text ?? ""); editBase.current = text ?? ""; dirty.current = false; setConflict(false); setEditing(false); }} style={toolButton}>Cancel</button>
          </>
        ) : (
          <>
            <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-waiting)" }}>{vaultMatches ? "LIVE VAULT" : vaultIdentityKnown ? "OTHER VAULT" : "VAULT UNRESOLVED"}</span>
            {vaultMatches && <button className="nodrag" aria-label={`Edit ${basename}`} title="Edit this vault note" onClick={() => { draftRef.current = text ?? ""; setDraft(text ?? ""); editBase.current = text ?? ""; dirty.current = false; setConflict(false); setSaveFailed(false); setEditing(true); }} style={toolButton}>Edit</button>}
          </>
        )}
        <button className="nodrag cv-card-btn cv-card-close" aria-label={`Remove ${basename} from board`} title="Remove from board" onClick={() => mdNodeRemove(id)}
          style={{ opacity: selected ? 1 : 0, pointerEvents: selected ? "auto" : "none" }}><Icon name="ph-x" size={12} /></button>
      </div>
      {!vaultMatches ? <div style={{ padding: 12, color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", display: "flex", flexDirection: "column", gap: 8 }}><span>{vaultIdentityKnown ? "This note is pinned from another vault." : "This older pin has no saved vault identity."} Switch to its original vault or intentionally rebind it; same-path notes can differ.</span><button className="nodrag" disabled={!activeVaultDir} onClick={() => mdNodeBindVault(id)} style={toolButton}>{vaultIdentityKnown ? "Rebind to current vault" : "Bind to current vault"}</button></div> : text == null ? <div style={{ padding: 12, color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)" }}>Loading note…</div> : editing ? (
        <textarea
          aria-label={`Edit ${basename}`}
          className="nodrag nowheel"
          value={draft}
          readOnly={saving}
          spellCheck={false}
          onChange={(event) => { draftRef.current = event.target.value; setDraft(event.target.value); dirty.current = true; setSaveFailed(false); }}
          onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === "s") { event.preventDefault(); void saveDraft(); } if (event.key === "Escape") { draftRef.current = text ?? ""; setDraft(text); editBase.current = text ?? ""; dirty.current = false; setEditing(false); setConflict(false); setSaveFailed(false); } }}
          style={{ flex: 1, minHeight: 0, width: "100%", boxSizing: "border-box", resize: "none", border: 0, outline: 0, padding: "14px 16px", background: "var(--cv-bg)", color: "var(--cv-text-main)", font: "13px/1.65 var(--cv-font-mono, ui-monospace, monospace)" }}
        />
      ) : (
        <Suspense fallback={noteLoading}>
          <ReadingView text={text} entries={entries} onLink={openLinkedNote}
            embedLookup={resolveEmbed}
            embedFetch={(path) => useBoard.getState().vaultPeek(path)}
            embedAsset={(path) => useBoard.getState().vaultAssets[path]}
            embedAssetFetch={(path) => useBoard.getState().vaultAsset(path)} />
        </Suspense>
      )}
    </div>
  );
});

const toolButton: React.CSSProperties = {
  border: "1px solid var(--cv-glass-edge)", borderRadius: 6, padding: "3px 7px",
  background: "var(--cv-glass-hi)", color: "var(--cv-text-main)", fontSize: "var(--cv-text-xxs)",
  cursor: "pointer", whiteSpace: "nowrap",
};
