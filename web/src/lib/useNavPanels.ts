/* Nav rail / dock panel wiring — clicking a rail or topbar icon opens or
 * focuses its canvas card; re-clicking closes it. */
import { useCallback } from "react";
import { PANEL_DEFS } from "../components/panelRegistry";
import { useBoard } from "../store/board";

export function useNavPanels(nav: string, setNav: (key: string) => void) {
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
      // New cards use the store's viewport-aware placement; existing cards
      // only come forward instead of jumping out from under the user.
      const b = useBoard.getState();
      if (!b.panelNodes[b.activeBoard]?.[`panel-${k}`]) {
        b.openPanelNode(k);
      } else {
        b.requestFocus(`panel-${k}`);
      }
    }
    setNav(k);
  }, [nav, setNav]);

  const openFiles = useCallback(() => {
    const board = useBoard.getState();
    const id = "panel-files";
    if (board.panelNodes[board.activeBoard]?.[id]) {
      board.requestFocus(id);
    } else {
      board.openPanelNode("files");
    }
    // Files is an open/focus action, never the rail's close-on-second-click toggle.
  }, []);

  const addPanelToBoard = useCallback((key: string) => {
    if (!PANEL_DEFS[key]) return;
    useBoard.getState().openPanelNode(key);
    setNav("canvas");
  }, [setNav]);

  return { navToggle, openFiles, addPanelToBoard };
}
