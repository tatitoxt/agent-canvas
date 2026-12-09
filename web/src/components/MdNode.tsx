import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { NodeResizer, type NodeProps, type Node } from "@xyflow/react";
import type { MdNodeData } from "../board/types";
import { resolveMarkdownNotePath, resolveNotePath, resolveVaultFilePath } from "./notePath";
import { headingLineFor } from "./noteHeadings";
import { useBoard, vaultPinMutationKey } from "../store/board";
import { countRender } from "../lib/renderProbe";
import { Icon } from "./icons";
import { normalizeVaultRoot } from "../board/vaultIdentity";
import { pinnedVaultDrafts } from "../board/vaultDraftRegistry";
import { useChromeResizeGuard } from "../board/chromeResizeGuard";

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

type MdNodeProps = NodeProps<Node<MdNodeData>>;

export const MdNode = memo(function MdNode(props: MdNodeProps) {
  const boardId = useBoard((s) => s.activeBoard);
  const canvasId = useBoard((s) => s.canvasId);
  const { id, data } = props;
  return <PinnedNote key={JSON.stringify([canvasId, boardId, id, data.vaultDir, data.path])}
    {...props} boardId={boardId} canvasId={canvasId} />;
});

function matchesVault(pinnedDir: string | undefined, activeDir: string): boolean {
  return Boolean(pinnedDir && activeDir && normalizeVaultRoot(pinnedDir) === normalizeVaultRoot(activeDir));
}

function PinnedNote({ id, data, selected, boardId, canvasId }: MdNodeProps & { boardId: string; canvasId: string | null }) {
  countRender("MdNode", id);
  const chromeResizeGuard = useChromeResizeGuard(id);
  const activeVaultDir = useBoard((s) => s.vaultDir);
  const vaultMatches = matchesVault(data.vaultDir, activeVaultDir);
  const vaultIdentityKnown = Boolean(data.vaultDir);
  const mutating = useBoard((s) => !!data.vaultDir && s.vaultPinMutations.has(vaultPinMutationKey(data.vaultDir, data.path)));
  const text = useBoard((s) => matchesVault(data.vaultDir, s.vaultDir) ? s.mdContents[data.path] : undefined);
  const entries = useBoard((s) => s.vaultEntries);
  const mdNodeRemove = useBoard((s) => s.mdNodeRemove);
  const mdNodeBindVault = useBoard((s) => s.mdNodeBindVault);
  const resizeMdNode = useBoard((s) => s.resizeMdNode);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text ?? "");
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [binding, setBinding] = useState(false);
  const savingRef = useRef(false);
  const dirty = useRef(false);
  const draftRef = useRef(draft);
  const editBase = useRef(text ?? "");
  const editVaultDir = useRef<string | undefined>(undefined);
  const heading = useBoard((s) => s.mdHeadings[s.activeBoard]?.[id]);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrolledFor = useRef<number | null>(null);
  const basename = data.path.split("/").pop() ?? data.path;

  const startEditing = () => {
    editVaultDir.current = data.vaultDir;
    editBase.current = text ?? "";
    setDraft(editBase.current);
    dirty.current = false;
    setConflict(false);
    setSaveFailed(false);
    setEditing(true);
  };

  const saveDraft = useCallback(async (isCurrent: () => boolean = () => true) => {
    const state = useBoard.getState();
    const { path } = data;
    const vaultDir = editVaultDir.current;
    if (!dirty.current) return true;
    if (conflict || savingRef.current) return false;
    if (!vaultDir || !matchesVault(vaultDir, state.vaultDir) || state.canvasId !== canvasId || state.activeBoard !== boardId ||
      state.mdNodes[boardId]?.[id] !== path || state.mdNodeVaults[boardId]?.[id] !== vaultDir) {
      state.notify("The pinned note's vault is not active. Switch back to save your draft.");
      return false;
    }
    savingRef.current = true;
    setSaving(true);
    setSaveFailed(false);
    const snapshot = draftRef.current;
    try {
      if (!await state.vaultWrite(path, snapshot, editBase.current, false, vaultDir)) {
        setSaveFailed(true);
        return false;
      }
      if (!isCurrent()) return false;
      editBase.current = snapshot;
      if (draftRef.current !== snapshot) return false;
      dirty.current = false;
      setConflict(false);
      setEditing(false);
      return true;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [boardId, canvasId, conflict, data.path, id]);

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

  useEffect(() => {
    const registration = Symbol();
    pinnedVaultDrafts.set(registration, { id, canvasId, boardId, isDirty: () => dirty.current, save: saveDraft });
    return () => { pinnedVaultDrafts.delete(registration); };
  }, [id, canvasId, boardId, saveDraft]);

  const rebind = async () => {
    if (dirty.current || savingRef.current || binding) return;
    const state = useBoard.getState();
    if (state.canvasId !== canvasId || state.activeBoard !== boardId ||
      state.mdNodes[boardId]?.[id] !== data.path || state.mdNodeVaults[boardId]?.[id] !== data.vaultDir) return;
    setBinding(true);
    try {
      await mdNodeBindVault(id);
    } finally {
      setBinding(false);
    }
  };

  useEffect(() => {
    if (!dirty.current) {
      const next = text ?? "";
      editBase.current = next;
      setDraft(next);
    } else if (text !== undefined) {
      setConflict(text !== editBase.current && text !== draft);
    }
  }, [text, draft]);

  useEffect(() => {
    if (!vaultMatches) return;
    const tick = () => {
      const state = useBoard.getState();
      if (state.vaultDir === activeVaultDir) state.vaultPeek(data.path);
    };
    tick();
    const t = setInterval(tick, POLL_MS);
    return () => clearInterval(t);
  }, [data.path, data.vaultDir, activeVaultDir, vaultMatches]);

  const openLinkedNote = (name: string, kind: "wiki" | "markdown" = "wiki") => {
    const base = name.split("#")[0].trim();
    const path = kind === "markdown"
      ? resolveMarkdownNotePath(entries, base, data.path)
      : resolveNotePath(entries, base);
    if (path) void useBoard.getState().vaultOpenNote(path);
  };
  const resolveEmbed = (name: string) => {
    const isImage = IMAGE_RE.test(name);
    const path = resolveVaultFilePath(entries, name, data.path) ?? (isImage ? null : resolveNotePath(entries, name));
    return path ? { path, text: useBoard.getState().mdContents[path] } : null;
  };

  return (
    <div ref={rootRef} className="glass-panel" style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", overflow: "hidden", borderRadius: 12, border: "1px solid var(--cv-glass-edge)" }}>
      <NodeResizer isVisible={selected} minWidth={260} minHeight={180} shouldResize={chromeResizeGuard} handleClassName="cv-node-resize-handle" lineClassName="cv-node-resize-line"
        onResizeEnd={(_, p) => resizeMdNode(id, Math.round(p.width), Math.round(p.height), true, boardId, { x: p.x, y: p.y })} />
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 10px", borderBottom: "1px solid var(--cv-glass-edge)", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>
        <img src="/obsidian.svg" alt="" width={12} height={12} />
        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{basename}</span>
        {editing && vaultMatches ? (
          <>
            <span role="status" style={{ fontSize: "var(--cv-text-xxs)", color: conflict ? "var(--cv-blocked)" : dirty.current ? "var(--cv-waiting)" : "var(--cv-ink-faint)" }}>
              {conflict ? "CHANGED IN OBSIDIAN" : dirty.current ? "UNSAVED" : "EDITING"}
            </span>
            {conflict && <button className="nodrag" disabled={saving || mutating} onClick={() => { setDraft(text ?? ""); editBase.current = text ?? ""; dirty.current = false; setConflict(false); setSaveFailed(false); }} style={toolButton}>Reload</button>}
            <button className="nodrag" disabled={!dirty.current || conflict || saving || mutating} onClick={() => void saveDraft()} style={toolButton}>{saving ? "Saving…" : "Save"}</button>
            <button className="nodrag" disabled={saving || mutating} onClick={() => { setDraft(text ?? ""); editBase.current = text ?? ""; dirty.current = false; setConflict(false); setEditing(false); }} style={toolButton}>Cancel</button>
          </>
        ) : (
          <>
            <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-waiting)" }}>{vaultMatches ? "LIVE VAULT" : vaultIdentityKnown ? "OTHER VAULT" : "VAULT UNRESOLVED"}</span>
            {vaultMatches && <button className="nodrag" disabled={text === undefined || mutating} aria-label={`Edit ${basename}`} title="Edit this vault note" onClick={startEditing} style={toolButton}>Edit</button>}
          </>
        )}
        <button className="nodrag cv-card-btn cv-card-close" aria-label={`Remove ${basename} from board`} title="Remove from board" onClick={() => mdNodeRemove(id)}
          style={{ opacity: selected ? 1 : 0, pointerEvents: selected ? "auto" : "none" }}><Icon name="ph-x" size={12} /></button>
      </div>
      {editing && vaultMatches && saveFailed && (
        <div role="alert" style={{ padding: "4px 10px", color: "var(--cv-blocked)", fontSize: "var(--cv-text-xxs)" }}>
          Save not confirmed. Your draft is still here; retry Save when the vault is available.
        </div>
      )}
      {!vaultMatches ? <div style={{ padding: 12, color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", display: "flex", flexDirection: "column", gap: 8 }}>
        <span>{vaultIdentityKnown ? "This note is pinned from another vault." : "This older pin has no saved vault identity."}{" "}
          {dirty.current || saving ? "Switch back to the original vault and save or cancel your draft before rebinding." : "Switch to its original vault or intentionally rebind it; same-path notes can differ."}</span>
        <button className="nodrag" disabled={!activeVaultDir || dirty.current || saving || binding} onClick={rebind} style={toolButton}>{binding ? "Checking note…" : vaultIdentityKnown ? "Rebind to current vault" : "Bind to current vault"}</button>
      </div> : text == null ? <div style={{ padding: 12, color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)" }}>Loading note…</div> : editing ? (
        <textarea
          aria-label={`Edit ${basename}`}
          className="nodrag nowheel"
          value={draft}
          readOnly={saving || mutating}
          spellCheck={false}
          onChange={(event) => { draftRef.current = event.target.value; setDraft(draftRef.current); dirty.current = true; }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "s") { event.preventDefault(); if (!mutating) void saveDraft(); }
            if (event.key === "Escape" && !mutating && !savingRef.current) { setDraft(text); editBase.current = text; dirty.current = false; setEditing(false); setConflict(false); }
          }}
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
}

const toolButton: React.CSSProperties = {
  border: "1px solid var(--cv-glass-edge)", borderRadius: 999, padding: "3px 10px",
  background: "var(--cv-glass-hi)", color: "var(--cv-text-main)", fontSize: "var(--cv-text-xxs)",
  cursor: "pointer", whiteSpace: "nowrap",
};
