import { useEffect, useMemo, useState } from "react";
import { useBoard } from "../store/board";
import { panelRoot } from "./panelChrome";

/** Workspace file browser. Code editing stays in Repo Explorer; Obsidian stays
 * in its own vault panel. This panel is deliberately a browse/preview surface. */
export function FilesPanel() {
  const workspaces = useBoard((s) => s.workspaces);
  const entriesByDir = useBoard((s) => s.repoEntriesByDir);
  const cachedFiles = useBoard((s) => s.repoFiles);
  const repoTree = useBoard((s) => s.repoTree);
  const repoRead = useBoard((s) => s.repoRead);
  // Files is an independent workspace browser. Agent shortcuts may retarget
  // Code editor through explorerDir but must not steal this panel's selection.
  const repos = useMemo(() => [...new Set(Object.values(workspaces).map((w) => w.repo))], [workspaces]);
  const [dir, setDir] = useState(repos[0] ?? "");
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const entries = Object.prototype.hasOwnProperty.call(entriesByDir, dir) ? entriesByDir[dir] : [];
  const file = selected ? cachedFiles[`${dir}\u0000${selected}`] : undefined;

  useEffect(() => {
    if (repos.includes(dir)) return;
    setSelected(null);
    setDir(repos[0] ?? "");
  }, [repos, dir]);
  useEffect(() => {
    if (!dir) return;
    setSelected(null);
    repoTree(dir);
  }, [dir, repoTree]);

  if (!repos.length) {
    return <div style={{ ...panelRoot, padding: 18, color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xs)" }}>
      No workspace yet. Create one to browse its files.
    </div>;
  }

  const visible = entries.filter((path) => path.toLowerCase().includes(filter.trim().toLowerCase()));
  return <div style={{ ...panelRoot, flexDirection: "row", minHeight: 0 }}>
    <aside style={{ width: "42%", minWidth: 130, display: "flex", flexDirection: "column", borderRight: "1px solid var(--cv-glass-edge)" }}>
      <select aria-label="Workspace files location" value={dir} onChange={(e) => setDir(e.target.value)} style={control}>
        {repos.map((repo) => <option key={repo} value={repo}>{repo}</option>)}
      </select>
      <input aria-label="Filter files" placeholder="Filter files…" value={filter} onChange={(e) => setFilter(e.target.value)} style={control} />
      <div style={{ flex: 1, overflow: "auto", padding: "0 6px 8px" }}>
        {visible.map((path) => <button key={path} title={path} onClick={() => { setSelected(path); repoRead(dir, path); }} style={{
          display: "block", width: "100%", padding: "5px 7px", border: 0, borderRadius: 6,
          background: selected === path ? "var(--cv-glass-hi)" : "transparent", color: "var(--cv-ink-dim)",
          textAlign: "left", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
          cursor: "pointer", font: "var(--cv-text-xxs) var(--cv-font-mono, monospace)",
        }}>{path}</button>)}
        {visible.length === 0 && <p style={{ padding: 8, color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)" }}>{entries.length ? "No matching files." : "Loading workspace files…"}</p>}
      </div>
    </aside>
    <section aria-label="File preview" style={{ flex: 1, minWidth: 0, overflow: "auto", padding: 12 }}>
      {file ? <>
        <div title={file.path} style={{ marginBottom: 10, color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xxs)", overflowWrap: "anywhere" }}>{file.path}</div>
        <pre style={{ margin: 0, color: "var(--cv-ink)", font: "var(--cv-text-xxs)/1.65 var(--cv-font-mono, monospace)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{file.text}</pre>
      </> : <div style={{ height: "100%", display: "grid", placeItems: "center", textAlign: "center", color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)" }}>Choose a workspace file to preview it here.</div>}
    </section>
  </div>;
}

const control: React.CSSProperties = {
  margin: 6, padding: "6px 8px", minWidth: 0, borderRadius: 7,
  border: "1px solid var(--cv-glass-edge)", background: "var(--cv-glass-hi)",
  color: "var(--cv-ink)", fontSize: "var(--cv-text-xxs)", outline: "none",
};
