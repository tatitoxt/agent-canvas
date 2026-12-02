import { useState } from "react";
import { useBoard } from "../store/board";

// Board tabs — Deska "Spaces": separate canvases, each with its own
// agents/workspaces/edges. Switching filters the whole canvas.
// Double-click a tab to rename; right-click to rename or delete
// (delete only lands if the board is empty — the daemon refuses otherwise).
export function BoardTabs() {
  const boards = useBoard((s) => s.boards);
  const activeBoard = useBoard((s) => s.activeBoard);
  const setActiveBoard = useBoard((s) => s.setActiveBoard);
  const createBoard = useBoard((s) => s.createBoard);
  const renameBoard = useBoard((s) => s.renameBoard);
  const deleteBoard = useBoard((s) => s.deleteBoard);
  const agents = useBoard((s) => s.agents);
  const countByBoard = (id: string) =>
    Object.values(agents).filter((a) => (a.board_id ?? "main") === id).length;
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const submit = () => {
    const n = name.trim();
    if (n) createBoard(n);
    setName("");
    setAdding(false);
  };

  const submitRename = () => {
    const n = renameValue.trim();
    if (n && renamingId) renameBoard(renamingId, n);
    setRenamingId(null);
  };

  const inputStyle: React.CSSProperties = {
    border: "none",
    background: "transparent",
    color: "var(--cv-ink)",
    fontSize: "var(--cv-text-xxs)",
    width: 90,
    outline: "none",
    padding: "4px 8px",
  };

  return (
    <div
      className="glass-pill"
      style={{
        position: "absolute",
        top: 52,
        left: 50,
        zIndex: 14,
        display: "flex",
        alignItems: "center",
        gap: 2,
        padding: "3px 4px",
      }}
    >
      {Object.entries(boards).map(([id, n]) =>
        renamingId === id ? (
          <input
            key={id}
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitRename();
              if (e.key === "Escape") setRenamingId(null);
            }}
            onBlur={submitRename}
            style={inputStyle}
          />
        ) : (
          <button
            key={id}
            data-board-tab={id}
            onClick={() => setActiveBoard(id)}
            onDoubleClick={() => {
              setRenamingId(id);
              setRenameValue(n);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setRenamingId(id);
              setRenameValue(n);
            }}
            title={
              id === "main"
                ? `${n} — double-click to rename`
                : `${n} — double-click to rename, ⌫ deletes when empty`
            }
            style={{
              border: "none",
              background:
                id === activeBoard
                  ? "color-mix(in srgb, var(--cv-accent) 18%, transparent)"
                  : "transparent",
              color:
                id === activeBoard ? "var(--cv-accent)" : "var(--cv-ink-dim)",
              fontSize: "var(--cv-text-xxs)",
              fontWeight: 500,
              padding: "4px 10px",
              borderRadius: 999,
              cursor: "pointer",
            }}
          >
            {n}
            {countByBoard(id) > 0 && (
              <span
                style={{
                  marginLeft: 5,
                  fontSize: "var(--cv-text-xxs)",
                  color: "var(--cv-ink-faint)",
                  fontWeight: 400,
                }}
              >
                {countByBoard(id)}
              </span>
            )}
            {id !== "main" && id === activeBoard && (
              <span
                role="button"
                aria-label="delete board"
                onClick={(e) => {
                  e.stopPropagation();
                  deleteBoard(id);
                }}
                style={{
                  marginLeft: 6,
                  color: "var(--cv-ink-faint)",
                  fontSize: "var(--cv-text-xxs)",
                }}
                title="delete board (only when empty)"
              >
                ×
              </span>
            )}
          </button>
        ),
      )}
      {adding ? (
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
            if (e.key === "Escape") setAdding(false);
          }}
          onBlur={submit}
          placeholder="board name"
          style={inputStyle}
        />
      ) : (
        <button
          onClick={() => setAdding(true)}
          title="new board"
          style={{
            border: "none",
            background: "transparent",
            color: "var(--cv-ink-faint)",
            fontSize: "var(--cv-text-xs)",
            padding: "3px 8px",
            borderRadius: 999,
            cursor: "pointer",
          }}
        >
          +
        </button>
      )}
      <button
        onClick={async () => {
          const st = useBoard.getState();
          if (!st.vaultDir) { st.notify("mount a vault first — File Explorer panel"); return; }
          const name = boards[activeBoard] ?? activeBoard;
          const rows = Object.values(st.agents)
            .filter((a) => (a.board_id ?? "main") === activeBoard)
            .map((a) => `- **${a.name}** (${a.command ?? "?"}) — ${a.status}${(st.activityLines[a.id] ?? a.lastLine) ? `: ${st.activityLines[a.id] ?? a.lastLine}` : ""}`);
          const dels = Object.values(st.edges).map(
            (e) => `- ${st.agents[e.from]?.name ?? e.from} → ${st.agents[e.to]?.name ?? e.to}: ${e.task} — *${e.state}*${e.result ? `\n  > ${e.result}` : ""}`,
          );
          const md = `# Board snapshot — ${name}\n_${new Date().toLocaleString()}_\n\n## Agents\n${rows.join("\n") || "- none"}\n\n## Delegations\n${dels.join("\n") || "- none"}\n`;
          const path = `Canvas/Snapshot - ${name}.md`;
          const baseText = st.mdContents[path];
          if (st.vaultEntries.includes(path) && baseText === undefined) {
            void st.vaultOpenNote(path).then((opened) => {
              if (opened) st.notify("Existing snapshot loaded; save again to update it.");
            });
            return;
          }
          const hasBase = baseText !== undefined;
          void st.vaultWrite(path, md, baseText, !hasBase, st.vaultDir, hasBase).then((confirmed) => {
            if (confirmed) st.notify(`snapshot saved → ${path}`);
          }).catch(() => {});
        }}
        title="save this board's state as a note in the vault (Canvas/Snapshot - <board>.md)"
        style={{
          border: "none",
          background: "transparent",
          color: "var(--cv-ink-faint)",
          fontSize: "var(--cv-text-xxs)",
          padding: "3px 8px",
          borderRadius: 999,
          cursor: "pointer",
        }}
      >
        ⤓
      </button>
    </div>
  );
}
