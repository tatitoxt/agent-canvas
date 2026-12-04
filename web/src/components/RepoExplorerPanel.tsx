import { lazy, Suspense, useEffect, useState } from "react";
import { useBoard } from "../store/board";
import { panelRoot } from "./panelChrome";
import { languageForPath } from "./codeLanguage";

const CodeEditorSurface = lazy(() => import("./CodeEditorSurface"));

type LocalCodeDraft = { version: 1; draft: string; baseText: string };
const localDraftKey = (dir: string, path: string) => `cv-code-draft:${JSON.stringify([dir, path])}`;
function readLocalDraft(dir: string, path: string): LocalCodeDraft | null {
  try {
    const value = sessionStorage.getItem(localDraftKey(dir, path));
    if (!value) return null;
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") return null;
    const candidate = parsed as Partial<LocalCodeDraft>;
    return candidate.version === 1 && typeof candidate.draft === "string" && typeof candidate.baseText === "string"
      ? candidate as LocalCodeDraft
      : null;
  } catch {
    return null;
  }
}
function writeLocalDraft(dir: string, path: string, draft: string, baseText: string) {
  try {
    sessionStorage.setItem(localDraftKey(dir, path), JSON.stringify({ version: 1, draft, baseText } satisfies LocalCodeDraft));
  } catch {
    // Editing remains available if browser storage is unavailable or full.
  }
}
function clearLocalDraft(dir: string, path: string) {
  try { sessionStorage.removeItem(localDraftKey(dir, path)); } catch { /* storage may be unavailable */ }
}

/** Code editor with a workspace file tree and independent open-file tabs. */
export function RepoExplorerPanel() {
  const workspaces = useBoard((s) => s.workspaces);
  const entriesByDir = useBoard((s) => s.repoEntriesByDir);
  const cachedFiles = useBoard((s) => s.repoFiles);
  const repoTree = useBoard((s) => s.repoTree);
  const repoFileVersions = useBoard((s) => s.repoFileVersions);
  const repoRead = useBoard((s) => s.repoRead);
  const repoWrite = useBoard((s) => s.repoWrite);
  const notice = useBoard((s) => s.notice);
  const explorerDir = useBoard((s) => s.explorerDir);
  const explorerRequest = useBoard((s) => s.explorerRequest);
  const acknowledgeExplorerRequest = useBoard((s) => s.acknowledgeExplorerRequest);
  const repos = [...new Set([...Object.values(workspaces).map((w) => w.repo), ...(explorerDir ? [explorerDir] : [])])];
  const [dir, setDir] = useState<string>(explorerDir ?? repos[0] ?? "");
  const [sel, setSel] = useState<string | null>(null);
  const [openFiles, setOpenFiles] = useState<string[]>([]);
  const entries = Object.prototype.hasOwnProperty.call(entriesByDir, dir) ? entriesByDir[dir] : [];
  const fileKey = sel ? `${dir}\u0000${sel}` : "";
  const file = sel ? cachedFiles[fileKey] ?? null : null;
  const fileVersion = fileKey ? repoFileVersions[fileKey] ?? 0 : 0;
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [baseText, setBaseText] = useState("");
  const [editingTarget, setEditingTarget] = useState<{ dir: string; path: string } | null>(null);
  const [editSessionId, setEditSessionId] = useState(0);
  const [recoveredDraft, setRecoveredDraft] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [navigationNotice, setNavigationNotice] = useState("");
  const [pendingNavigation, setPendingNavigation] = useState<{ kind: "select" | "close"; path: string } | null>(null);
  const [saveRequest, setSaveRequest] = useState<{ dir: string; path: string; text: string } | null>(null);
  const [reloadRequest, setReloadRequest] = useState<{ dir: string; path: string; previousVersion: number; sessionId: number; isConflict: boolean } | null>(null);
  const [reloadNotice, setReloadNotice] = useState("");
  const [reloadDiskText, setReloadDiskText] = useState<string | null>(null);
  const [conflictResolution, setConflictResolution] = useState<"merged" | "overwrite" | null>(null);
  const hasUnsavedDraft = editing && draft !== baseText;
  const continueWithoutSaving = (pending: { kind: "select" | "close"; path: string }) => {
    if (pending.kind === "select") {
      setOpenFiles((current) => current.includes(pending.path) ? current : [...current, pending.path]);
      setSel(pending.path);
      repoRead(dir, pending.path);
    } else {
      const remaining = openFiles.filter((openPath) => openPath !== pending.path);
      setOpenFiles(remaining);
      if (sel === pending.path) {
        const next = remaining[Math.max(0, openFiles.indexOf(pending.path) - 1)] ?? remaining[0] ?? null;
        setSel(next);
        if (next && !cachedFiles[`${dir}\u0000${next}`]) repoRead(dir, next);
      }
    }
    setEditing(false);
    setEditingTarget(null);
    setSaveError("");
    setNavigationNotice("");
    setReloadRequest(null);
    setReloadDiskText(null);
    setConflictResolution(null);
  };

  // Per-agent file buttons aim the explorer at a worktree — follow them
  // unless that would discard the active draft.
  useEffect(() => {
    if (!explorerRequest) return;
    if (!explorerRequest.dir) {
      acknowledgeExplorerRequest(explorerRequest.id);
      return;
    }
    if (explorerRequest.dir === dir) {
      acknowledgeExplorerRequest(explorerRequest.id);
      setNavigationNotice("");
      return;
    }
    if (hasUnsavedDraft) {
      setNavigationNotice("Save or discard this draft before changing workspaces.");
      return;
    }
    acknowledgeExplorerRequest(explorerRequest.id);
    setNavigationNotice("");
    setDir(explorerRequest.dir);
  }, [explorerRequest, dir, hasUnsavedDraft, acknowledgeExplorerRequest]);

  useEffect(() => {
    if (!file) return;
    if (saving && saveRequest?.dir === dir && file.path === saveRequest.path && file.text === saveRequest.text) {
      setSaving(false);
      setEditing(false);
      setSaveError("");
      setBaseText(file.text);
      clearLocalDraft(saveRequest.dir, saveRequest.path);
      setRecoveredDraft(false);
      setReloadRequest(null);
      setReloadDiskText(null);
      setConflictResolution(null);
      const pending = pendingNavigation;
      setPendingNavigation(null);
      // This is already an explicit Save and continue decision. Bypass the
      // unsaved-draft guard in selectFile/closeFile, whose effect closure can
      // still see the pre-save editing state until React commits these updates.
      if (pending) continueWithoutSaving(pending);
    } else if (!editing || file.path !== sel) {
      setBaseText(file.text);
    }
  }, [file, saving, editing, sel, draft, saveRequest, dir, pendingNavigation, continueWithoutSaving]);

  useEffect(() => {
    if (!reloadRequest) return;
    if (!editing || editSessionId !== reloadRequest.sessionId || !editingTarget || editingTarget.dir !== reloadRequest.dir || editingTarget.path !== reloadRequest.path) {
      setReloadRequest(null);
      return;
    }
    if (!file || reloadRequest.dir !== dir || reloadRequest.path !== file.path || fileVersion <= reloadRequest.previousVersion) return;
    setBaseText(file.text);
    setSaveError("");
    setReloadNotice(reloadRequest.isConflict
      ? "Disk version reloaded. Review it beside your draft and merge or explicitly overwrite."
      : "File reloaded. Your draft is still here; review it before saving.");
    setRecoveredDraft(true);
    writeLocalDraft(dir, file.path, draft, file.text);
    setReloadDiskText(reloadRequest.isConflict ? file.text : null);
    setConflictResolution(null);
    setReloadRequest(null);
  }, [reloadRequest, file, fileVersion, dir, draft, editing, editSessionId, editingTarget]);

  useEffect(() => {
    if (notice?.startsWith("error —") && saving) {
      setSaving(false);
      setSaveError(notice.replace(/^error —\s*/, ""));
    }
  }, [notice, saving]);

  useEffect(() => {
    if (!editing || !file || !editingTarget || editingTarget.dir !== dir || editingTarget.path !== file.path) return;
    if (draft === baseText) clearLocalDraft(editingTarget.dir, editingTarget.path);
  }, [editing, draft, baseText, dir, file, editingTarget]);

  const beginEdit = () => {
    if (!file) return;
    const saved = readLocalDraft(dir, file.path);
    if (saved && saved.draft !== file.text) {
      setDraft(saved.draft);
      setBaseText(saved.baseText);
      setRecoveredDraft(true);
    } else {
      setDraft(file.text);
      setBaseText(file.text);
      setRecoveredDraft(false);
      if (saved) clearLocalDraft(dir, file.path);
    }
    setSaveError("");
    setNavigationNotice("");
    setReloadNotice("");
    setReloadRequest(null);
    setReloadDiskText(null);
    setConflictResolution(null);
    setEditSessionId((current) => current + 1);
    setEditingTarget({ dir, path: file.path });
    setEditing(true);
  };
  const save = () => {
    if (!file || !editing || saving || (reloadDiskText !== null && !conflictResolution)) return;
    const serializedDraft = baseText.includes("\r\n") ? draft.replace(/\r?\n/g, "\r\n") : draft.replace(/\r\n/g, "\n");
    const request = { dir, path: file.path, text: serializedDraft };
    setSaveRequest(request);
    setSaving(true);
    repoWrite(dir, file.path, serializedDraft, baseText);
  };
  const discardAndContinue = () => {
    const pending = pendingNavigation;
    if (!pending) return;
    if (editingTarget) clearLocalDraft(editingTarget.dir, editingTarget.path);
    setDraft(file?.text ?? draft);
    setRecoveredDraft(false);
    setPendingNavigation(null);
    setReloadRequest(null);
    setReloadDiskText(null);
    setConflictResolution(null);
    continueWithoutSaving(pending);
  };
  const saveAndContinue = () => {
    const pending = pendingNavigation;
    if (!pending || !file || !editing || saving || (reloadDiskText !== null && !conflictResolution)) return;
    const serializedDraft = baseText.includes("\r\n") ? draft.replace(/\r?\n/g, "\r\n") : draft.replace(/\r\n/g, "\n");
    const request = { dir, path: file.path, text: serializedDraft };
    setSaveRequest(request);
    setSaving(true);
    repoWrite(dir, file.path, serializedDraft, baseText);
  };
  const selectFile = (path: string) => {
    if (saving) return;
    if (hasUnsavedDraft) {
      setPendingNavigation({ kind: "select", path });
      setNavigationNotice("");
      return;
    }
    setEditing(false);
    setReloadRequest(null);
    setReloadDiskText(null);
    setConflictResolution(null);
    setSaveError("");
    setNavigationNotice("");
    setOpenFiles((current) => current.includes(path) ? current : [...current, path]);
    setSel(path);
    setEditingTarget(null);
    repoRead(dir, path);
  };
  const closeFile = (path: string) => {
    if (saving) return;
    if (sel === path && hasUnsavedDraft) {
      setPendingNavigation({ kind: "close", path });
      setNavigationNotice("");
      return;
    }
    const remaining = openFiles.filter((openPath) => openPath !== path);
    setOpenFiles(remaining);
    if (sel !== path) return;
    const next = remaining[Math.max(0, openFiles.indexOf(path) - 1)] ?? remaining[0] ?? null;
    setSel(next);
    setEditing(false);
    setEditingTarget(null);
    setSaveError("");
    setNavigationNotice("");
    setReloadRequest(null);
    setReloadDiskText(null);
    setConflictResolution(null);
    if (next && !cachedFiles[`${dir}\u0000${next}`]) repoRead(dir, next);
  };

  useEffect(() => {
    if (!dir && repos.length) setDir(repos[0]);
  }, [repos, dir]);

  useEffect(() => {
    if (dir) {
      setSel(null);
      setOpenFiles([]);
      setEditing(false);
      setEditingTarget(null);
      setRecoveredDraft(false);
      setReloadRequest(null);
      setReloadDiskText(null);
      setConflictResolution(null);
      repoTree(dir);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dir]);

  if (!repos.length) {
    return (
      <div style={{ ...panelRoot, padding: 16, fontSize: "var(--cv-text-xs)", color: "var(--cv-ink-dim)" }}>
        No workspaces yet — create one to browse its repository.
      </div>
    );
  }

  const depth = (p: string) => p.split("/").length - 1;
  const base = (p: string) => p.split("/").pop() ?? p;
  const visibleEntries = entries.filter((p) => p.toLowerCase().includes(filter.trim().toLowerCase()));

  return (
    <div style={{ ...panelRoot, flexDirection: "row", minHeight: 0 }}>
      <div style={{ flex: "0 0 42%", borderRight: "1px solid var(--cv-glass-edge)", display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>
        <select
          value={dir}
          onChange={(e) => {
            if (hasUnsavedDraft) {
              setNavigationNotice("Save or discard this draft before changing workspaces.");
              return;
            }
            setNavigationNotice("");
            setDir(e.target.value);
          }}
          style={{ margin: "6px 6px 8px", fontSize: "var(--cv-text-xxs)", background: "transparent", color: "var(--cv-ink)", border: "1px solid var(--cv-glass-edge)", borderRadius: 7, padding: "4px 8px", boxSizing: "border-box", width: "calc(100% - 12px)" }}
        >
          {repos.map((r) => (
            <option key={r} value={r}>{r}</option>
          ))}
        </select>
        <div style={{ position: "relative", margin: "0 6px 8px" }}>
          <input
            type="search"
            aria-label="Filter repository files"
            placeholder="Filter files…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            style={{
              width: "100%", boxSizing: "border-box", height: 28, padding: "0 9px",
              background: "var(--cv-glass-hi)", color: "var(--cv-ink)",
              border: "1px solid var(--cv-glass-edge)", borderRadius: 7,
              fontSize: "var(--cv-text-xxs)", fontFamily: "inherit", outline: "none",
            }}
          />
        </div>
        <div style={{ flex: 1, overflowY: "auto", padding: "0 4px 8px" }}>
          {entries.length === 0 && (
            <div style={{ padding: 10, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
              {notice?.includes("access denied") ? notice : "loading…"}
            </div>
          )}
          {entries.length > 0 && visibleEntries.length === 0 && (
            <div style={{ padding: 10, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>No files match “{filter}”.</div>
          )}
          {visibleEntries.map((p) => (
            <button
              key={p}
              onClick={() => selectFile(p)}
              style={{
                display: "block",
                width: "100%",
                textAlign: "left",
                border: "none",
                background: sel === p ? "var(--cv-glass-edge)" : "transparent",
                color: "var(--cv-ink)",
                fontSize: "var(--cv-text-xxs)",
                fontFamily: "monospace",
                padding: "3px 6px",
                paddingLeft: 6 + depth(p) * 10,
                cursor: "pointer",
                borderRadius: 6,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
              title={p}
            >
              {base(p)}
            </button>
          ))}
        </div>
      </div>
      <div style={{ flex: "1 1 0", width: 0, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0, minHeight: 0, background: "color-mix(in srgb, var(--cv-base) 42%, transparent)" }}>
        {openFiles.length > 0 && (
          <div role="tablist" aria-label="Open code files" data-testid="code-editor-tabs" style={{ display: "flex", alignItems: "stretch", flex: "0 0 32px", minWidth: 0, overflowX: "auto", borderBottom: "1px solid var(--cv-glass-edge)", background: "color-mix(in srgb, var(--cv-base) 72%, transparent)" }}>
            {openFiles.map((path) => {
              const active = sel === path;
              const tabDirty = active && hasUnsavedDraft;
              return (
                <div key={path} role="presentation" style={{ display: "flex", alignItems: "center", flex: "0 0 auto", maxWidth: 190, borderRight: "1px solid var(--cv-glass-edge)", borderBottom: active ? "2px solid var(--cv-accent)" : "2px solid transparent", background: active ? "var(--cv-glass-hi)" : "transparent" }}>
                  <button role="tab" aria-selected={active} title={path} onClick={() => selectFile(path)} style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, maxWidth: 155, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", border: 0, background: "transparent", color: active ? "var(--cv-ink)" : "var(--cv-ink-faint)", padding: "0 9px", height: 30, cursor: "pointer", fontSize: "var(--cv-text-xxs)" }}>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{base(path)}</span>
                    {tabDirty && <span aria-label="Unsaved changes" title="Unsaved changes" style={{ width: 6, height: 6, flex: "none", borderRadius: 99, background: "var(--cv-waiting)" }} />}
                  </button>
                  <button type="button" aria-label={`Close ${base(path)}`} title={`Close ${path}`} onClick={() => closeFile(path)} style={{ display: "grid", placeItems: "center", width: 24, height: 24, marginRight: 3, border: 0, borderRadius: 5, background: "transparent", color: "var(--cv-ink-faint)", cursor: "pointer", fontSize: 14, lineHeight: 1 }}>×</button>
                </div>
              );
            })}
          </div>
        )}
        {file ? (
          <>
            <div style={{
              position: "sticky", top: 0, zIndex: 1, width: "100%", boxSizing: "border-box", minWidth: 0,
              padding: "9px 12px 8px", borderBottom: "1px solid var(--cv-glass-edge)",
              background: "color-mix(in srgb, var(--cv-base) 94%, transparent)",
              backdropFilter: "blur(12px)",
            }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600, color: "var(--cv-ink)" }}>{base(file.path)}</div>
                  <div title={file.path} style={{ marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", fontSize: "var(--cv-text-xxs)", fontFamily: "monospace", color: "var(--cv-ink-faint)", whiteSpace: "nowrap" }}>{file.path}</div>
                </div>
                {!editing ? (
                  <button className="nodrag" onClick={beginEdit} aria-label={`Edit ${base(file.path)}`} style={editorButton}>Edit</button>
                ) : (
                  <>
                    <span role="status" style={{ color: saveError ? "var(--cv-blocked)" : saving ? "var(--cv-waiting)" : "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)" }}>
                      {saveError ? (saveError.includes("changed on disk") ? "CONFLICT" : "ERROR") : saving ? "SAVING" : recoveredDraft && draft !== baseText ? "RECOVERED" : draft === baseText ? "SAVED" : "UNSAVED"}
                    </span>
                    {navigationNotice && <span role="status" style={{ color: "var(--cv-waiting)", fontSize: "var(--cv-text-xxs)", maxWidth: 180, whiteSpace: "normal" }}>{navigationNotice}</span>}
                    {saveError && <span style={{ color: "var(--cv-blocked)", fontSize: "var(--cv-text-xxs)", maxWidth: 220, whiteSpace: "normal" }}>{saveError.includes("changed on disk") ? "This file changed on disk. Reload it, then review your draft before saving." : saveError}</span>}
                    {reloadNotice && <span role="status" style={{ color: "var(--cv-waiting)", fontSize: "var(--cv-text-xxs)", maxWidth: 220, whiteSpace: "normal" }}>{reloadNotice}</span>}
                    {saveError && <button className="nodrag" onClick={() => { if (!editingTarget) return; setReloadRequest({ ...editingTarget, previousVersion: fileVersion, sessionId: editSessionId, isConflict: saveError.includes("changed on disk") }); setReloadNotice(""); repoRead(editingTarget.dir, editingTarget.path); }} style={editorButton}>Reload</button>}
                    <button className="nodrag" onClick={save} disabled={saving || draft === baseText || !!saveError || (reloadDiskText !== null && !conflictResolution)} style={editorButton}>
                      {conflictResolution === "overwrite" ? "Overwrite disk" : conflictResolution === "merged" && reloadDiskText !== null ? "Save merged draft" : "Save"}
                    </button>
                    <button className="nodrag" onClick={() => { if (editingTarget) clearLocalDraft(editingTarget.dir, editingTarget.path); setDraft(file.text); setRecoveredDraft(false); setEditing(false); setEditingTarget(null); setReloadRequest(null); setReloadDiskText(null); setConflictResolution(null); setSaveError(""); setReloadNotice(""); }} style={editorButton}>Cancel</button>
                  </>
                )}
              </div>
              {editing && reloadDiskText !== null && (
                <div style={{ marginTop: 8, padding: 8, border: "1px solid var(--cv-waiting)", borderRadius: 8, background: "var(--cv-glass-hi)" }}>
                  <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink)", marginBottom: 6 }}>Review the current disk version before saving your draft.</div>
                  <details>
                    <summary style={{ cursor: "pointer", fontSize: "var(--cv-text-xxs)", color: "var(--cv-waiting)" }}>Current disk version</summary>
                    <pre aria-label="Disk version after reload" style={{ maxHeight: 120, overflow: "auto", whiteSpace: "pre-wrap", fontSize: "var(--cv-text-xxs)", fontFamily: "var(--cv-font-mono, monospace)" }}>{reloadDiskText}</pre>
                  </details>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 7 }}>
                    <button className="nodrag" onClick={() => { setDraft(reloadDiskText); setConflictResolution("merged"); setRecoveredDraft(false); writeLocalDraft(dir, file.path, reloadDiskText, baseText); }} style={editorButton}>Use disk version</button>
                    <button className="nodrag" onClick={() => setConflictResolution("merged")} style={editorButton}>Mark draft merged</button>
                    <button className="nodrag" onClick={() => setConflictResolution("overwrite")} style={editorButton}>Allow overwrite</button>
                  </div>
                </div>
              )}
            </div>
            {editing ? (
            <Suspense fallback={<div role="status" style={{ flex: 1, padding: 12, color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)" }}>Loading editor…</div>}>
                <CodeEditorSurface
                  path={file.path}
                  language={languageForPath(file.path)}
                  value={draft}
                  onChange={(value) => {
                    setDraft(value);
                    if (editingTarget) writeLocalDraft(editingTarget.dir, editingTarget.path, value, baseText);
                  }}
                  onSave={save}
                />
              </Suspense>
            ) : (
              <div aria-label={`Contents of ${file.path}`} style={{ flex: 1, width: "100%", boxSizing: "border-box", overflow: "auto", minWidth: 0, padding: "9px 0 14px", fontFamily: "var(--cv-font-mono, monospace)", fontSize: "var(--cv-text-xxs)", lineHeight: 1.65, color: "var(--cv-ink)" }}>
                {file.text.split("\n").map((line, i) => (
                  <div key={i} style={{ display: "grid", gridTemplateColumns: "42px max-content", minHeight: "1.65em" }}>
                    <span aria-hidden="true" style={{ paddingRight: 10, textAlign: "right", color: "var(--cv-ink-faint)", userSelect: "none", borderRight: "1px solid var(--cv-glass-edge)", marginRight: 12 }}>{i + 1}</span>
                    <code style={{ font: "inherit", whiteSpace: "pre", paddingRight: 16 }}>{line || " "}</code>
                  </div>
                ))}
              </div>
            )}
            {pendingNavigation && hasUnsavedDraft && (
              <div role="alertdialog" aria-labelledby="pending-draft-title" aria-describedby="pending-draft-description" style={{ position: "absolute", inset: 0, zIndex: 8, display: "grid", placeItems: "center", padding: 18, background: "color-mix(in srgb, var(--cv-base) 70%, transparent)", backdropFilter: "blur(5px)" }}>
                <div style={{ width: "min(360px, 100%)", padding: 18, border: "1px solid var(--cv-glass-edge)", borderRadius: 14, background: "var(--cv-panel, #17191d)", boxShadow: "var(--cv-card-shadow)", color: "var(--cv-ink)" }}>
                  <div id="pending-draft-title" style={{ fontSize: "var(--cv-text-sm)", fontWeight: 650 }}>{pendingNavigation.kind === "close" ? "Close with unsaved changes?" : "Switch files with unsaved changes?"}</div>
                  <div id="pending-draft-description" style={{ marginTop: 7, color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xs)", lineHeight: 1.5 }}>Your edits to <strong style={{ color: "var(--cv-ink)" }}>{base(file?.path ?? "this file")}</strong> are not saved.</div>
                  {saveError && <div role="status" style={{ marginTop: 10, color: "var(--cv-blocked)", fontSize: "var(--cv-text-xxs)" }}>{saveError.includes("changed on disk") ? "This file changed on disk. Reload it before saving your draft." : saveError}</div>}
                  <div style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: 7, marginTop: 16 }}>
                    <button className="nodrag" onClick={() => setPendingNavigation(null)} style={editorButton}>Keep editing</button>
                    <button className="nodrag" onClick={discardAndContinue} style={editorButton}>Discard</button>
                    <button className="nodrag" onClick={saveAndContinue} disabled={saving || !!saveError || (reloadDiskText !== null && !conflictResolution)} style={{ ...editorButton, borderColor: "color-mix(in srgb, var(--cv-accent) 45%, var(--cv-glass-edge))" }}>{saving ? "Saving…" : "Save and continue"}</button>
                  </div>
                </div>
              </div>
            )}
          </>
        ) : (
          <div style={{ height: "100%", minHeight: 180, display: "grid", placeItems: "center", padding: 14, color: "var(--cv-ink-faint)", textAlign: "center" }}>
            <div>
              <div style={{ fontSize: "var(--cv-text-xs)", color: "var(--cv-ink-dim)", marginBottom: 5 }}>Choose a file to preview</div>
              <div style={{ fontSize: "var(--cv-text-xxs)" }}>Select a repository file from the list.</div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const editorButton: React.CSSProperties = {
  border: "1px solid var(--cv-glass-edge)", borderRadius: 6, padding: "4px 8px",
  background: "var(--cv-glass-hi)", color: "var(--cv-ink)", fontSize: "var(--cv-text-xxs)",
  cursor: "pointer", whiteSpace: "nowrap",
};
