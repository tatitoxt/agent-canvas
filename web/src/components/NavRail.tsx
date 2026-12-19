import { ChromeCount } from "./ChromeCount";
import { memo, useEffect, useRef, useState } from "react";
import { useBoard } from "../store/board";
import { COLLAPSED_LIBRARY_WIDTH } from "../board/viewportChrome";
import { Icon } from "./icons";

const railCol: React.CSSProperties = {
  position: "absolute",
  left: 4,
  top: 226,
  bottom: 12,
  zIndex: 20,
  pointerEvents: "none",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  gap: 8,
};

const railColRight: React.CSSProperties = {
  ...railCol,
  left: undefined,
  right: 8,
  alignItems: "flex-end",
};

const bubble: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  gap: 3,
  padding: "6px 5px",
  borderRadius: 14,
};

const bubbleRow: React.CSSProperties = {
  ...bubble,
  flexDirection: "row",
  padding: "5px 6px",
};

const btn = (active: boolean): React.CSSProperties => ({
  width: 32,
  height: 32,
  display: "grid",
  placeItems: "center",
  borderRadius: 9,
  border: "none",
  cursor: "pointer",
  color: "var(--cv-ink)",
  background: active ? "var(--cv-glass-hi)" : "transparent",
  position: "relative",
  boxShadow: active ? "inset 0 1px 0 var(--cv-glass-shine)" : "none",
});

const miniBtn = (active: boolean): React.CSSProperties => ({
  ...btn(active),
  width: 26,
  height: 26,
  borderRadius: 7,
});

const tinyBtn = (active: boolean): React.CSSProperties => ({
  ...btn(active),
  width: 21,
  height: 21,
  borderRadius: 6,
});

const sectionLabel: React.CSSProperties = {
  padding: "1px 0 2px",
};

const menuRow: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 9,
  width: "100%",
  padding: "7px 10px",
  border: "none",
  background: "transparent",
  color: "var(--cv-ink)",
  fontSize: "var(--cv-text-xs)",
  fontWeight: 500,
  textAlign: "left",
  cursor: "pointer",
  borderRadius: 8,
};

const hoverRow = (e: React.MouseEvent<HTMLButtonElement>, on: boolean) => {
  e.currentTarget.style.background = on ? "var(--cv-glass-hi)" : "transparent";
};

/** Board tiles — Deska's Spaces list. `menuSide` is which edge the
 * (future) flyouts open toward; today only tiles render. */
function SpacesBubble({ navRef }: { navRef: React.RefObject<HTMLElement | null> }) {
  const boards = useBoard((s) => s.boards);
  const activeBoard = useBoard((s) => s.activeBoard);
  const setActiveBoard = useBoard((s) => s.setActiveBoard);
  const createBoard = useBoard((s) => s.createBoard);
  const renameBoard = useBoard((s) => s.renameBoard);
  const deleteBoard = useBoard((s) => s.deleteBoard);
  const agents = useBoard((s) => s.agents);

  const [editing, setEditing] = useState<"new" | string | null>(null);
  const [editName, setEditName] = useState("");
  // Enter is immediately followed by blur as the input unmounts; invalidate
  // the edit session synchronously so only the first DOM value is submitted.
  const editToken = useRef(0);
  const closedEditToken = useRef(-1);

  const agentCount = (boardId: string) =>
    Object.values(agents).filter(
      (a) => (a.board_id ?? "main") === boardId && a.status !== "exited",
    ).length;

  const beginEdit = (key: "new" | string, name: string) => {
    editToken.current += 1;
    setEditing(key);
    setEditName(name);
  };
  const closeEdit = (token: number) => {
    closedEditToken.current = token;
    setEditing(null);
    setEditName("");
  };
  const submitEdit = (token: number, rawValue: string) => {
    if (closedEditToken.current === token) return;
    closedEditToken.current = token;
    const n = rawValue.trim();
    if (n) {
      if (editing === "new") createBoard(n);
      else if (editing) renameBoard(editing, n);
    }
    setEditing(null);
    setEditName("");
  };

  const renameInput = (key: string) => {
    const token = editToken.current;
    return (
      <input
        key={key}
        autoFocus
        value={editName}
        onChange={(e) => setEditName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") submitEdit(token, e.currentTarget.value);
          if (e.key === "Escape") closeEdit(token);
        }}
        onBlur={(e) => submitEdit(token, e.currentTarget.value)}
        placeholder="+"
        style={{
          width: 72,
          height: 32,
          borderRadius: 9,
          border: "1px solid var(--cv-glass-edge)",
          background: "var(--cv-glass-hi)",
          color: "var(--cv-ink)",
          fontSize: "var(--cv-text-xxs)",
          textAlign: "center",
          outline: "none",
        }}
      />
    );
  };

  return (
    <nav
      ref={navRef}
      data-testid="spaces-rail"
      className="glass cv-menu-scroll"
      style={{
        ...bubble,
        pointerEvents: "auto",
        flex: "0 1 auto",
        minHeight: 0,
        overflow: "hidden",
        overscrollBehavior: "contain",
      }}
    >
      <div className="cv-section-label" style={{ ...sectionLabel, flex: "none" }}>Spaces</div>
      <div
        className="cv-menu-scroll"
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 3,
          flex: "1 1 auto",
          minHeight: 0,
          width: "100%",
          overflowY: "auto",
          overflowX: "hidden",
          overscrollBehavior: "contain",
          paddingBottom: 2,
        }}
      >
      {Object.entries(boards).map(([id, n]) => {
        const active = id === activeBoard;
        const count = agentCount(id);
        if (editing === id) return renameInput(id);
        return (
          <div key={id} style={{ position: "relative", display: "flex", justifyContent: "center", maxWidth: "100%" }}>
            <button
              data-board-tab={id}
              onClick={() => setActiveBoard(id)}
              onDoubleClick={() => beginEdit(id, n)}
              onContextMenu={(e) => { e.preventDefault(); beginEdit(id, n); }}
              onKeyDown={(e) => {
                if (e.key === "F2") {
                  e.preventDefault();
                  beginEdit(id, n);
                } else if ((e.key === "Backspace" || e.key === "Delete") && id !== "main") {
                  e.preventDefault();
                  deleteBoard(id);
                }
              }}
              title={`${n} — double-click or F2 to rename${id !== "main" ? ", ⌫ deletes when empty" : ""}`}
              style={{
                ...btn(active),
                width: active || count > 0 ? "auto" : 32,
                minWidth: 32,
                maxWidth: active ? 126 : count > 0 ? 64 : 32,
                padding: active ? `0 ${id !== "main" ? 22 : 10}px 0 9px` : "0 5px",
                gap: 5,
                fontSize: "var(--cv-text-xs)",
                fontWeight: 700,
                color: active ? "var(--cv-ink)" : "var(--cv-ink-dim)",
                overflow: "hidden",
                whiteSpace: "nowrap",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {active ? n : n.slice(0, 1).toUpperCase()}
              </span>
              {count > 0 && (
                <ChromeCount count={count} tone="live" inline label={`${count} agents in ${n}`} />
              )}
            </button>
            {id !== "main" && active && (
              <button
                aria-label="delete board"
                onClick={(e) => { e.stopPropagation(); deleteBoard(id); }}
                title="delete board (only when empty)"
                style={{
                  position: "absolute",
                  bottom: 1,
                  right: 1,
                  width: 16,
                  height: 16,
                  padding: 0,
                  border: "none",
                  borderRadius: 999,
                  background: "var(--cv-blocked)",
                  color: "var(--cv-base)",
                  fontSize: "var(--cv-text-xxs)",
                  display: "grid",
                  placeItems: "center",
                  cursor: "pointer",
                  zIndex: 1,
                }}
              >
                ×
              </button>
            )}
          </div>
        );
      })}
      </div>
      {editing === "new" ? (
        renameInput("new")
      ) : (
        <button
          onClick={() => beginEdit("new", "")}
          title="New board"
          style={{ ...btn(false), fontSize: "var(--cv-text-lg)", flex: "none" }}
        >
          +
        </button>
      )}
    </nav>
  );
}

/** Integrations hub — one button, dropdown opens toward `side`. */
function ExtrasBubble({ side, onSelect }: { side: "left" | "right"; onSelect: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  return (
    <nav ref={ref} className="glass" style={{ ...bubble, position: "relative", borderRadius: 999 }}>
      <button
        title="Extras — plug other apps into the canvas (VS Code, Obsidian, Discord)"
        onClick={() => setOpen((o) => !o)}
        style={btn(open)}
      >
        <Icon name="extras" />
      </button>
      {open && (
        <div
          className="cv-menu"
          style={{
            position: "absolute",
            [side]: 46,
            bottom: 0,
            width: 208,
            padding: 6,
            zIndex: 40,
          }}
        >
          <div className="cv-section-label" style={sectionLabel}>Extras</div>
          {[
            ["explorer", "Code Editor", "open this repo in the canvas explorer"],
            ["vault", "Obsidian vault", "open vault panel"],
            ["thread", "Discord bridge", "chat relay — soon"],
            ["workflow-run", "GitHub Actions", "recent workflow runs"],
          ].map(([icon, label, hint]) => (
            <button
              key={label}
              style={menuRow}
              title={hint}
              onClick={() => {
                if (label === "Code Editor") onSelect("explorer");
                else if (label === "Obsidian vault") onSelect("vault");
                else if (label === "GitHub Actions") onSelect("actions");
                else return;
                setOpen(false);
              }}
              onMouseEnter={(e) => hoverRow(e, true)}
              onMouseLeave={(e) => hoverRow(e, false)}
            >
              <Icon name={icon as string} size={14} color="var(--cv-ink-dim)" />
              <span style={{ flex: 1 }}>{label}</span>
              {hint.includes("soon") && (
                <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>soon</span>
              )}
            </button>
          ))}
        </div>
      )}
    </nav>
  );
}

/** Left rail — the code bubble up top (source control, explorer,
 * dev ticket, daemon status), Extras parked at the bottom. */
export const NavRail = memo(function NavRail({ active, onSelect }: { active: string; onSelect: (key: string) => void }) {
  const viewportWidth = useViewportWidth();
  const viewportHeight = useViewportHeight();
  const bottomChromeLift = viewportWidth < 960 ? Math.ceil(46 * compactChromeScale(viewportWidth) + 8) : 0;
  const repoUrl = useBoard((s) => s.repoUrl);
  const agents = useBoard((s) => s.agents);
  const activeBoard = useBoard((s) => s.activeBoard);
  const ghCounts = useBoard((s) => s.ghCounts);
  const noteCount = useBoard((s) => Object.keys(s.notes).length);
  const artifactCount = useBoard((s) => Object.keys(s.artifacts).length);
  const loopCount = useBoard((s) => Object.values(s.loops).filter((l) => l.enabled).length);
  const openAgents = Object.values(agents)
    .filter((a) => (a.board_id ?? "main") === activeBoard && a.status !== "exited");
  const gitAgents = openAgents.filter((a) => a.worktree);

  const [expanded, setExpanded] = useState(() => localStorage.getItem("cv-library-expanded") === "1");
  const toggleExpanded = () => setExpanded((e) => { localStorage.setItem("cv-library-expanded", e ? "0" : "1"); return !e; });
  useEffect(() => {
    const collapse = () => {
      localStorage.setItem("cv-library-expanded", "0");
      setExpanded(false);
    };
    window.addEventListener("cv:collapse-library", collapse);
    return () => window.removeEventListener("cv:collapse-library", collapse);
  }, []);
  const railRef = useRef<HTMLDivElement>(null);
  const tools: { icon?: string; img?: string; label: string; hint: string; onClick: () => void; key?: string; color?: string; fact?: string; badgeN?: number }[] = [
    { icon: "git", label: "Source Control", hint: `worktrees, push an agent's branch${gitAgents.length ? ` — ${gitAgents.length} live` : ""}`, onClick: () => onSelect("sc"), key: "sc", badgeN: gitAgents.length },
    { icon: "plan", label: "Plan", hint: "durable task graph, dependencies and review gates", onClick: () => onSelect("plan"), key: "plan" },
    { icon: "files", label: "Files", hint: "browse and preview workspace files", onClick: () => onSelect("files"), key: "files" },
    { img: "/obsidian.svg", label: "Obsidian", hint: "your real vault — 'obsidian <note>' in Clave writes to it", onClick: () => onSelect("vault"), key: "vault", color: "#8B5CF6" },
    ...(repoUrl ? [
      { icon: "pr-branch", label: "Pull requests", hint: "live list from the repo's GitHub", onClick: () => onSelect("prs"), key: "prs", fact: ghCounts.prs != null ? `${ghCounts.prs} open` : undefined },
      { icon: "issue-open", label: "Issues", hint: "live list from the repo's GitHub", onClick: () => onSelect("issues"), key: "issues", fact: ghCounts.issues != null ? `${ghCounts.issues} open` : undefined },
      { icon: "workflow-run", label: "GitHub Actions", hint: "recent workflow runs from the repo's GitHub", onClick: () => onSelect("actions"), key: "actions" },
    ] as const : []),
    { icon: "ticket", label: "Clave Tickets", hint: "delegations, status, results and changed files", onClick: () => onSelect("tickets"), key: "tickets" },
    { icon: "notes", label: "Notes", hint: "notes and tasks on the board", onClick: () => onSelect("notes"), key: "notes", fact: noteCount ? `${noteCount}` : undefined },
    { icon: "artifacts", label: "Artifacts", hint: "shots, docs and files the agents produced", onClick: () => onSelect("artifacts"), key: "artifacts", fact: artifactCount ? `${artifactCount}` : undefined },
    { icon: "bot", label: "Bots", hint: "project assistants and runs", onClick: () => onSelect("bots"), key: "bots" },
    { icon: "loops", label: "Loops", hint: "recurring instructions per agent", onClick: () => onSelect("loops"), key: "loops", fact: loopCount ? `${loopCount} active` : undefined },
  ];

  const renderTool = (t: (typeof tools)[number]) =>
    expanded ? (
      <button
        key={t.label}
        title={t.hint}
        onClick={t.onClick}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          width: "100%",
          padding: "10px 10px",
          border: "none",
          background: "transparent",
          color: t.key && active === t.key ? "var(--cv-ink)" : "color-mix(in srgb, var(--cv-ink) 78%, transparent)",
          fontSize: "var(--cv-text-sm)",
          fontWeight: 500,
          letterSpacing: 0.1,
          textAlign: "left",
          cursor: "pointer",
          borderRadius: 9,
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = "var(--cv-glass-hi)";
          e.currentTarget.style.color = "var(--cv-ink)";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = "transparent";
          e.currentTarget.style.color = t.key && active === t.key ? "var(--cv-ink)" : "color-mix(in srgb, var(--cv-ink) 78%, transparent)";
        }}
      >
        {/* brand marks (github fill, obsidian img) are full-bleed artwork, so
            they render a touch smaller than the thin line icons — same optical
            weight, correct brand. Line icons stay phosphor-thin at 16. */}
        <span style={{ width: 16, height: 16, display: "grid", placeItems: "center", flex: "none" }}>
          {t.img ? (
            <img src={t.img} alt="" width={14} height={14} style={{ display: "block" }} />
          ) : (
            <Icon
              name={t.icon!}
              size={t.icon === "github" ? 14 : 16}
              color={t.color ?? (t.key && active === t.key ? "var(--cv-accent)" : "var(--cv-ink-dim)")}
            />
          )}
        </span>
        <span style={{ flex: 1 }}>{t.label}</span>
        {t.fact && <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", fontWeight: 500 }}>{t.fact}</span>}
        {!t.fact && !!t.badgeN && (
          <span
            style={{
              fontSize: "var(--cv-text-xxs)",
              fontWeight: 600,
              color: "var(--cv-ink-dim)",
              background: "var(--cv-glass-hi)",
              borderRadius: 999,
              padding: "1px 6px",
              minWidth: 16,
              textAlign: "center",
            }}
          >
            {t.badgeN}
          </span>
        )}
      </button>
    ) : (
      <button key={t.label} title={t.hint} onClick={t.onClick} style={btn(!!t.key && active === t.key)}>
        {t.img ? (
          <img src={t.img} alt="" width={15} height={15} />
        ) : (
          <Icon name={t.icon!} color={t.color} />
        )}
        {!!t.badgeN && <ChromeCount count={t.badgeN} tone="attention" label={`${t.badgeN} agents with worktrees`} />}
      </button>
    );

  return (
    <div ref={railRef} className="cv-left-rail" style={{ ...railCol, top: 112, alignItems: expanded ? "stretch" : "flex-start", width: expanded ? 196 : undefined }}>
      <nav
        className={expanded ? "glass cv-left-rail-library-expanded" : "glass"}
        style={{
          ...bubble,
          pointerEvents: "auto",
          alignItems: expanded ? "stretch" : "center",
          padding: expanded ? 0 : bubble.padding,
          gap: expanded ? 0 : bubble.gap,
          flex: "0 1 auto",
          width: expanded ? undefined : COLLAPSED_LIBRARY_WIDTH,
          minWidth: 0,
          minHeight: 0,
          overflow: "hidden",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: expanded ? "space-between" : "center", padding: expanded ? "11px 8px 9px 14px" : "2px 0", width: expanded ? "100%" : undefined }}>
          {expanded && <span style={{ fontSize: "var(--cv-text-sm)", fontWeight: 600, color: "var(--cv-ink)", letterSpacing: 0.2 }}>Library</span>}
          <button
            title={expanded ? "Collapse tools — icons only" : "Library — expand for panel names"}
            aria-label={expanded ? "Collapse Library" : "Expand Library"}
            aria-expanded={expanded}
            onClick={toggleExpanded}
            style={expanded ? { ...tinyBtn(false), width: 24, height: 24 } : { ...tinyBtn(false), borderRadius: 999 }}
          >
            {/* affordance = the action: expanded shows Deska's sidebar-toggle
                glyph, collapsed shows the chevron that opens the panel */}
            <Icon name={expanded ? "sidebar" : "expand"} size={expanded ? 13 : 12} />
          </button>
        </div>
        {expanded && <div style={{ height: 1, background: "var(--cv-glass-edge)", flex: "none" }} />}

        {expanded ? (
          <div
            className="cv-menu-scroll"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 2,
              padding: "8px 8px 10px",
              maxHeight: "70vh",
              overflowY: "auto",
              flex: "1 1 auto",
              minHeight: 0,
            }}
          >
            {tools.map(renderTool)}
          </div>
        ) : (
          <div
            className="cv-menu-scroll"
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 3,
              flex: "1 1 auto",
              minHeight: 0,
              overflowY: "auto",
              overscrollBehavior: "contain",
            }}
          >
            {tools.map(renderTool)}
          </div>
        )}
      </nav>
      <div style={{ flex: 1 }} />

      <div className="cv-left-rail-corner" style={{ display: "flex", flexDirection: viewportHeight < 480 ? "row" : "column", alignItems: "center", gap: 6, pointerEvents: "auto", marginBottom: bottomChromeLift }}>
        <ExtrasBubble side="left" onSelect={onSelect} />
        <OrchestratorsBubble />
      </div>
    </div>
  );
});

function OrchestratorsBubble() {
  const orchestrators = useBoard((s) => s.orchestrators);
  const activeBoard = useBoard((s) => s.activeBoard);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const list = Object.entries(orchestrators).filter(([, o]) => o.board === activeBoard);

  return (
    <nav ref={ref} className="glass" style={{ ...bubble, position: "relative", borderRadius: 999 }}>
      <button
        title="Orchestrators — commanders on this board; click one to focus it, or spawn a new one"
        onClick={() => setOpen((o) => !o)}
        style={btn(open)}
      >
        <Icon name="orchestrator" />
        {list.length > 0 && (
          <ChromeCount count={list.length} tone="attention" label={`${list.length} orchestrators`} />
        )}
      </button>
      {open && (
        <div
          className="cv-menu"
          style={{
            position: "absolute",
            left: 46,
            bottom: 0,
            width: 208,
            padding: 6,
            zIndex: 40,
          }}
        >
          <div className="cv-section-label" style={sectionLabel}>Orchestrators</div>
          {list.length === 0 && (
            <div style={{ ...menuRow, color: "var(--cv-ink-faint)", cursor: "default" }}>
              none on this board
            </div>
          )}
          {list.map(([id, o]) => (
            <button
              key={id}
              style={menuRow}
              title={`${o.name} — ${o.wired.length} wired; click to focus`}
              onClick={() => { useBoard.getState().requestFocus(id); setOpen(false); }}
              onMouseEnter={(e) => hoverRow(e, true)}
              onMouseLeave={(e) => hoverRow(e, false)}
            >
              <Icon name="orchestrator" size={13} color="var(--cv-accent)" />
              <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {o.name}
              </span>
              <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>{o.wired.length} wired</span>
            </button>
          ))}
          <button
            style={menuRow}
            title="Spawn a new orchestrator on this board"
            onClick={() => { useBoard.getState().spawnOrchestrator(); setOpen(false); }}
            onMouseEnter={(e) => hoverRow(e, true)}
            onMouseLeave={(e) => hoverRow(e, false)}
          >
            <Icon name="plus" size={13} color="var(--cv-accent)" />
            <span style={{ flex: 1 }}>New orchestrator</span>
          </button>
        </div>
      )}
    </nav>
  );
}

function useViewportWidth() {
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return viewportWidth;
}

function useViewportHeight() {
  const [viewportHeight, setViewportHeight] = useState(() => window.innerHeight);
  useEffect(() => {
    const onResize = () => setViewportHeight(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return viewportHeight;
}

// The bottom reference layout is the shortcut tray, gap and composer mirrored
// around the center. Scaling that whole reference preserves spatial positions
// instead of letting narrow grids compress one side into the zoom bubble.
const COMPACT_CHROME_REFERENCE_WIDTH = 764;
const COMPACT_CHROME_SCREEN_PADDING = 24;
const COMPACT_CHROME_MIN_SCALE = 0.34;

function compactChromeScale(viewportWidth: number) {
  return Math.min(1, Math.max(COMPACT_CHROME_MIN_SCALE, (viewportWidth - COMPACT_CHROME_SCREEN_PADDING) / COMPACT_CHROME_REFERENCE_WIDTH));
}

/** Right rail — Spaces up top; the mini controls bubble (zoom,
 * gather, hide, summaries) anchors the bottom-right edge below the minimap. */

export const RightRail = memo(function RightRail() {
  const viewportWidth = useViewportWidth();
  const controlsScale = compactChromeScale(viewportWidth);
  const summaries = useBoard((s) => s.panelSummaries);
  const zoomPct = useBoard((s) => s.zoomPct);
  const spacesRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = spacesRef.current;
    if (!el) return;
    const publish = () => {
      // The rail is anchored 8px from the screen edge; include that inset in
      // the lane a docked canvas must reserve. Spaces tiles intentionally
      // expand with the active board name, so this width is variable.
      useBoard.getState().setRightRailLane(Math.ceil(el.getBoundingClientRect().width) + 8);
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="cv-right-rail" style={railColRight}>
      <SpacesBubble navRef={spacesRef} />

      <div style={{ flex: 1 }} />

      {/* Command Center lives with the rest of navigation in the unified
          topbar; the bottom-right lane stays only for canvas view controls. */}
      <nav className="glass" style={{ ...bubbleRow, padding: "3px 4px", gap: 1, borderRadius: 999, pointerEvents: "auto", transform: `scale(${controlsScale})`, transformOrigin: "bottom right" }}>
        <button title="Zoom out" onClick={() => useBoard.getState().requestZoom(-1)} style={tinyBtn(false)}>
          <Icon name="minus" size={11} />
        </button>
        <button title="Zoom in" onClick={() => useBoard.getState().requestZoom(1)} style={tinyBtn(false)}>
          <Icon name="plus" size={11} />
        </button>
        <span
          title="Zoom level"
          style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", fontWeight: 600, minWidth: 30, textAlign: "center" }}
        >
          {zoomPct}%
        </span>
        <button title="Zoom to fit — frame the whole board" onClick={() => useBoard.getState().requestView()} style={tinyBtn(false)}>
          <Icon name="zoom" size={11} />
        </button>
        <button
          title="Hide panels and menus — chrome away, canvas only"
          onClick={() => useBoard.getState().toggleChrome()}
          style={tinyBtn(false)}
        >
          <Icon name="hide" size={11} />
        </button>
        <button
          title="Show panel summaries — last line + mini preview per card"
          onClick={() => useBoard.getState().togglePanelSummaries()}
          style={tinyBtn(!summaries)}
        >
          <Icon name="eye" size={11} color={summaries ? "var(--cv-ink)" : "var(--cv-ink-faint)"} />
        </button>
      </nav>
    </div>
  );
});

const DEX_HISTORY_KEY = "cv-dex-command-history";

function readDexHistory(key: string): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(saved)
      ? saved.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).slice(-20)
      : [];
  } catch {
    return [];
  }
}

const BOTTOM_DOCK_LAYOUT_WIDTH = COMPACT_CHROME_REFERENCE_WIDTH;

/** Bottom dock — the wide Dex pill sits dead-center at the bottom of
 * the screen. A fixed-width 3-column grid keeps the cluster proportional:
 * create on its left and no competing bubble on its right. */
export const BottomDock = memo(function BottomDock({ active, onSelect, onOpenFiles }: { active: string; onSelect: (key: string) => void; onOpenFiles: () => void }) {
  const viewportWidth = useViewportWidth();
  const dockScale = compactChromeScale(viewportWidth);
  const canvasId = useBoard((s) => s.canvasId);
  const historyKey = canvasId
    ? `${DEX_HISTORY_KEY}:${encodeURIComponent(canvasId)}`
    : `${DEX_HISTORY_KEY}:unassigned`;
  const activeBoard = useBoard((s) => s.activeBoard);
  const agents = useBoard((s) => s.agents);
  const panelNodes = useBoard((s) => s.panelNodes);
  // Count every retained terminal on this board, including completed agents:
  // their transcript/card is still open until the user clears or closes it.
  const terminalCount = Object.values(agents).filter((a) => (a.board_id ?? "main") === activeBoard).length;
  const editorCount = Object.values(panelNodes[activeBoard] ?? {}).filter((n) => n.panel === "explorer").length;
  const [dexText, setDexText] = useState("");
  const [dexHist, setDexHist] = useState<string[]>(() => readDexHistory(historyKey));
  const [histIdx, setHistIdx] = useState(-1);
  // Command history follows the current canvas, like the Dex conversation,
  // so a command from another project is never suggested after a switch.
  useEffect(() => {
    setDexHist(readDexHistory(historyKey));
    setHistIdx(-1);
  }, [historyKey]);
  const dexInputRef = useRef<HTMLInputElement>(null);
  // Voice dictation — Web Speech API where it exists (Chrome/Edge; hidden
  // on WKWebView/Firefox). Interim results stream into the input.
  type Recog = {
    continuous: boolean; interimResults: boolean;
    onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
    onend: (() => void) | null; onerror: (() => void) | null;
    start: () => void; stop: () => void;
  };
  const SR: (new () => Recog) | undefined =
    (window as unknown as { SpeechRecognition?: new () => Recog; webkitSpeechRecognition?: new () => Recog }).SpeechRecognition
    ?? (window as unknown as { webkitSpeechRecognition?: new () => Recog }).webkitSpeechRecognition;
  const recog = useRef<Recog | null>(null);
  const [listening, setListening] = useState(false);
  const toggleListen = () => {
    if (!SR) return;
    if (listening) { recog.current?.stop(); return; }
    const r = new SR();
    recog.current = r;
    r.continuous = false;
    r.interimResults = true;
    r.onresult = (e) => {
      let t = "";
      for (let i = 0; i < e.results.length; i++) t += e.results[i][0].transcript;
      setDexText(t);
    };
    r.onend = () => setListening(false);
    r.onerror = () => setListening(false);
    r.start();
    setListening(true);
    dexInputRef.current?.focus();
  };

  return (
    <div
      className="cv-bottom-dock-frame"
      style={{
        position: "absolute",
        left: 0,
        right: "calc(2 * var(--cv-composer-shift, 0px))",
        bottom: 12,
        zIndex: 25,
        display: "flex",
        justifyContent: "center",
        alignItems: "flex-end",
        pointerEvents: "none",
      }}
    >
      <div
        className="cv-bottom-dock"
        style={{
          flex: "0 0 auto",
          width: BOTTOM_DOCK_LAYOUT_WIDTH,
          transform: `scale(${dockScale})`,
          display: "grid",
          gridTemplateColumns: "1fr auto 1fr",
          alignItems: "end",
          pointerEvents: "none",
        }}
      >
      {/* ── left of Dex · create ──────────────────────────── */}
      <div className="cv-bottom-dock-shortcuts-wrap" style={{ justifySelf: "end", display: "flex", alignItems: "flex-end", gap: 8, marginRight: 16, pointerEvents: "auto" }}>
        <nav className="glass cv-bottom-dock-actions" aria-label="Canvas shortcuts" style={{ ...bubbleRow, width: 206, justifyContent: "flex-end", padding: "4px 6px", gap: 4, borderRadius: 999 }}>
          <button
            className="cv-dock-shortcut"
            title="New task — draft on the canvas"
            aria-label="New task"
            onClick={() => useBoard.getState().openPanelNode("task")}
            style={{ ...btn(false), borderRadius: 999 }}
          >
            <Icon name="newtask" size={16} />
            <span className="cv-bottom-dock-label">New task</span>
            <span className="cv-dock-tooltip" aria-hidden="true">New task — draft on the canvas</span>
          </button>
          <button
            className="cv-dock-shortcut"
            title="Files — browse files in the current workspace"
            aria-label="Files"
            data-testid="dock-files"
            onClick={onOpenFiles}
            style={{ ...btn(false), borderRadius: 999 }}
          >
            <Icon name="files" size={16} />
            <span className="cv-bottom-dock-label">Files</span>
            <span className="cv-dock-tooltip" aria-hidden="true">Files — browse files in the current workspace</span>
          </button>
          <button
            className="cv-dock-shortcut"
            title="Terminal — spawn a plain shell"
            aria-label="Terminal"
            data-testid="dock-terminal"
            onClick={() => useBoard.getState().spawn("Terminal", "bash")}
            style={{ ...btn(false), borderRadius: 999 }}
          >
            <Icon name="terminal" size={16} />
            <ChromeCount count={terminalCount} label={`${terminalCount} open terminal${terminalCount === 1 ? "" : "s"}`} />
            <span className="cv-bottom-dock-label">Terminal</span>
            <span className="cv-dock-tooltip" aria-hidden="true">Terminal — spawn a plain shell</span>
          </button>
          <button
            className="cv-dock-shortcut"
            title="Code editor — open the workspace file tree and code viewer"
            aria-label="Code editor"
            data-testid="dock-code-editor"
            onClick={() => onSelect("explorer")}
            style={{ ...btn(active === "explorer"), borderRadius: 999 }}
          >
            <Icon name="code" size={16} />
            <ChromeCount count={editorCount} label={`${editorCount} open code editor${editorCount === 1 ? "" : "s"}`} />
            <span className="cv-bottom-dock-label">Code editor</span>
            <span className="cv-dock-tooltip" aria-hidden="true">Code editor — open the workspace file tree and code viewer</span>
          </button>
          <button
            className="cv-dock-shortcut"
            title="Pull requests — review the connected GitHub repository"
            aria-label="Pull requests"
            data-testid="dock-pull-requests"
            onClick={() => onSelect("prs")}
            style={{ ...btn(active === "prs"), borderRadius: 999 }}
          >
            <Icon name="github" size={15} />
            <span className="cv-bottom-dock-label">Pull requests</span>
            <span className="cv-dock-tooltip" aria-hidden="true">Pull requests — review the connected GitHub repository</span>
          </button>

        </nav>
      </div>

      {/* ── dead center · Dex (a real input — Enter sends) ── */}
      <div className="cv-bottom-dock-dex-wrap" style={{ justifySelf: "center", pointerEvents: "auto" }}>
        <div
          className="glass cv-bottom-dock-dex"
          title="Ask Clave — command the board in plain words"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            height: 40,
            width: 320,
            padding: "0 8px 0 16px",
            borderRadius: 999,
            cursor: "text",
          }}
          onClick={() => dexInputRef.current?.focus()}
        >
          <Icon name="clave" size={16} color={active === "thread" ? "var(--cv-accent)" : "var(--cv-ink-dim)"} />
          <input
            ref={dexInputRef}
            value={dexText}
            onChange={(e) => setDexText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && dexText.trim()) {
                const t = dexText;
                useBoard.getState().threadSend(t);
                setDexHist((h) => {
                  const next = [...h, t].slice(-20);
                  try { localStorage.setItem(historyKey, JSON.stringify(next)); } catch { /* history is best-effort */ }
                  return next;
                });
                setHistIdx(-1);
                setDexText("");
                onSelect("thread");
              } else if (e.key === "ArrowUp" && dexHist.length) {
                e.preventDefault();
                const i = histIdx < 0 ? dexHist.length - 1 : Math.max(0, histIdx - 1);
                setHistIdx(i);
                setDexText(dexHist[i]);
              } else if (e.key === "ArrowDown" && histIdx >= 0) {
                e.preventDefault();
                const i = histIdx + 1;
                if (i >= dexHist.length) { setHistIdx(-1); setDexText(""); }
                else { setHistIdx(i); setDexText(dexHist[i]); }
              }
            }}
            placeholder="Ask Clave…"
            style={{
              flex: 1,
              minWidth: 0,
              border: "none",
              background: "transparent",
              outline: "none",
              color: "var(--cv-ink)",
              fontSize: "var(--cv-text-sm)",
              fontWeight: 500,
            }}
          />
          {SR && (
            <button
              className="cv-bottom-dock-dictate"
              title={listening ? "Stop dictation" : "Dictate — speak a command"}
              onClick={(e) => { e.stopPropagation(); toggleListen(); }}
              style={{ ...miniBtn(listening), borderRadius: 999, color: listening ? "var(--cv-danger, #e06c75)" : undefined }}
            >
              <Icon name="mic" size={13} />
            </button>
          )}
          <button
            title="Open the Clave thread"
            onClick={(e) => { e.stopPropagation(); onSelect("thread"); }}
            style={{ ...miniBtn(false), borderRadius: 999 }}
          >
            <Icon name="thread" size={13} />
          </button>
        </div>
      </div>

      {/* inbox lives in ONE place: the topbar bell — no bottom bubble. */}
      </div>
    </div>
  );
});
