/* Nav rail / dock panel wiring — clicking a rail or topbar icon opens or
 * focuses its canvas card; re-clicking closes it. Extracted from App.tsx;
 * behavior identical. */
import { useCallback } from "react";
import { useReactFlow } from "@xyflow/react";
import { PANEL_DEFS } from "../components/panelRegistry";
import { useBoard } from "../store/board";

export function useNavPanels(nav: string, setNav: (key: string) => void) {
  const { screenToFlowPosition } = useReactFlow();

  // The zustand writes must NOT live inside a setNav updater: React runs
  // state updaters during Board's render (and twice in StrictMode), so a
  // store write there notifies subscribers — BottomDock among them — in
  // the middle of the render pass ("Cannot update a component while
  // rendering a different component"). navToggle is memoized for render
  // cost but keyed on `nav`, so event handlers still see the current value.
  const navToggle = useCallback((k: string) => {
    if (nav === k) {
      useBoard.getState().closePanelNode(`panel-${k}`);
      setNav("canvas");
      return;
    }
    if (PANEL_DEFS[k]) {
      // openPanelNode focuses the card only when it already exists — a new
      // card keeps the placement we give it (inbox docks right, Deska-style).
      const b = useBoard.getState();
      if (!b.panelNodes[b.activeBoard]?.[`panel-${k}`]) {
        const def = PANEL_DEFS[k];
        const sx = k === "inbox" ? window.innerWidth - def.w - 24 : window.innerWidth * 0.42;
        const p = screenToFlowPosition({ x: sx, y: window.innerHeight * 0.1 });
        b.openPanelNode(k, p, { w: def.w, h: def.h });
      } else {
        b.requestFocus(`panel-${k}`);
      }
    }
    setNav(k);
  }, [nav, screenToFlowPosition, setNav]);

  const openFiles = useCallback(() => {
    const board = useBoard.getState();
    const id = "panel-files";
    if (board.panelNodes[board.activeBoard]?.[id]) {
      board.requestFocus(id);
    } else {
      const def = PANEL_DEFS.files;
      const x = Math.max(16, (window.innerWidth - def.w) / 2);
      const y = Math.max(96, Math.min(160, window.innerHeight * 0.18));
      board.openPanelNode("files", screenToFlowPosition({ x, y }), { w: def.w, h: def.h });
    }
    // Files is an open/focus action, never the rail's close-on-second-click toggle.
  }, [screenToFlowPosition]);

  const addPanelToBoard = useCallback((key: string) => {
    if (!PANEL_DEFS[key]) return;
    const def = PANEL_DEFS[key];
    const p = screenToFlowPosition({ x: Math.max(24, window.innerWidth * 0.38), y: Math.max(72, window.innerHeight * 0.22) });
    useBoard.getState().openPanelNode(key, p, { w: def.w, h: def.h });
    setNav("canvas");
  }, [screenToFlowPosition, setNav]);

  return { navToggle, openFiles, addPanelToBoard };
}
