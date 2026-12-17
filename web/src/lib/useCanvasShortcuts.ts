import { useEffect } from "react";
import { useReactFlow } from "@xyflow/react";
import { useBoard } from "../store/board";
import { editableFieldOwnsShortcut, matchesShortcut, type EditableShortcutId } from "./keybindings";

interface CanvasShortcutActions {
  pencil: boolean;
  shotMode: boolean;
  setPalette: React.Dispatch<React.SetStateAction<boolean>>;
  setSearch: React.Dispatch<React.SetStateAction<boolean>>;
  setShotMode: React.Dispatch<React.SetStateAction<boolean>>;
  setPencil: React.Dispatch<React.SetStateAction<boolean>>;
  setDrawing: React.Dispatch<React.SetStateAction<Array<{ x: number; y: number }> | null>>;
  shotCanvas: () => void;
  selRef: React.RefObject<Array<{ id: string; x: number; y: number; w: number; h: number }>>;
  openTerm: (t: { id: string; name: string }) => void;
}

/** Global keyboard shortcuts: palette/search, screenshots, pencil, terminal
 * pop-out, duplicate agent, undo, board switching, fit/zoom/gather, Delete. */
export function useCanvasShortcuts({
  pencil,
  shotMode,
  setPalette,
  setSearch,
  setShotMode,
  setPencil,
  setDrawing,
  shotCanvas,
  selRef,
  openTerm,
}: CanvasShortcutActions) {
  const { fitView, zoomTo } = useReactFlow();
  const shortcutBindings = useBoard((s) => s.shortcutBindings);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.(".cv-onboarding")) return;
      if (editableFieldOwnsShortcut(e, target)) return;
      const matches = (id: EditableShortcutId) => matchesShortcut(e, shortcutBindings[id]);
      const inCodeEditor = !!target?.closest?.(".cm-editor");
      if (inCodeEditor && (matches("searchCanvas") || matches("commandPalette"))) return;
      if (matches("commandPalette")) {
        e.preventDefault();
        setPalette((p) => !p);
      } else if (matches("searchCanvas")) {
        e.preventDefault();
        setSearch((s) => !s);
      } else if (matches("saveScreenshot")) {
        e.preventDefault();
        void shotCanvas();
      } else if (matches("captureRegion")) {
        e.preventDefault();
        setShotMode((m) => !m);
      } else if (matches("togglePencil")) {
        e.preventDefault();
        setPencil((m) => !m);
      } else if (e.key === "Escape" && pencil) {
        setDrawing(null);
        setPencil(false);
      } else if (e.key === "Escape" && shotMode) {
        setShotMode(false);
      } else if (matches("popTerminal")) {
        // Pop the selected agent's terminal out as a canvas card, or put an
        // existing card back into the drawer — one keystroke both ways.
        e.preventDefault();
        const st = useBoard.getState();
        const boardId = st.activeBoard ?? "main";
        const selIds = selRef.current.map((s) => s.id);
        const agentId =
          selIds.find((id) => st.agents[id]) ??
          selIds.find((id) => id.startsWith("term-"))?.slice(5);
        if (agentId) {
          const termId = `term-${agentId}`;
          if (st.termNodes[boardId]?.[termId]) {
            st.closeTermNode(termId);
            const a = st.agents[agentId];
            openTerm({ id: agentId, name: a?.name ?? "terminal" });
          } else {
            st.openTermNode(agentId);
          }
        }
      } else if (matches("duplicateAgent")) {
        // Duplicate the selected agent — same CLI, offset +60/+60.
        e.preventDefault();
        const st = useBoard.getState();
        const agentId = selRef.current.map((s) => s.id).find((id) => st.agents[id]);
        if (agentId) {
          const a = st.agents[agentId];
          const p = st.positions[agentId];
          if (p) st.setPendingSpawnPos({ x: p.x + 60, y: p.y + 60 });
          st.spawn(a.name, a.command ?? "bash", a.workspace_id ?? undefined, a.permission);
        }
      } else if (matches("redoMove")) {
        const t = e.target as HTMLElement;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
        e.preventDefault();
        useBoard.getState().redoMove();
      } else if (matches("undoMove")) {
        const t = e.target as HTMLElement;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
        e.preventDefault();
        useBoard.getState().undoMove();
      } else if ((e.metaKey || e.ctrlKey) && /^[1-9]$/.test(e.key)) {
        e.preventDefault();
        const st = useBoard.getState();
        const id = Object.keys(st.boards)[Number(e.key) - 1];
        if (id) st.setActiveBoard(id);
      } else if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        const t = e.target as HTMLElement;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
        if (e.key === "f") {
          e.preventDefault();
          fitView({ padding: 0.2, duration: 300 });
        } else if (e.key === "?") {
          e.preventDefault();
          setPalette(true);
        } else if (e.key === "1") {
          e.preventDefault();
          zoomTo(1, { duration: 300 });
        } else if (e.key === "t") {
          e.preventDefault();
          useBoard.getState().gatherLoose();
        } else if (e.key === "Backspace" || e.key === "Delete") {
          // Close selected tool/terminal cards. Agents are excluded — they
          // need the explicit kill confirm, never a bare Delete.
          const b = useBoard.getState();
          for (const s of selRef.current) {
            if (s.id.startsWith("panel-")) {
              if (b.panelNodes[b.activeBoard]?.[s.id]?.panel === "vault") continue;
              b.closePanelNode(s.id);
            }
            else if (s.id.startsWith("term-")) b.closeTermNode(s.id);
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pencil, shotMode, shortcutBindings]);
}
