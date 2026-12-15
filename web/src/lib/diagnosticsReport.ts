import { isTauri } from "../daemon/tauriClient";
import { useBoard } from "../store/board";
import { buildDiagnosticsReport } from "./diagnostics";

/** Snapshot-only report summary: counts and identifiers, never task text,
 * paths, transcripts, account names or connector data. */
export function currentDiagnosticsReport(): string {
  try {
    const state = useBoard.getState();
    const panels = Object.values(state.panelNodes).reduce((count, nodes) => count + Object.keys(nodes).length, 0);
    return buildDiagnosticsReport({
      appMode: isTauri() ? "desktop" : "web",
      connected: state.connected,
      canvasId: state.canvasId ?? undefined,
      activeBoard: state.activeBoard,
      boardCount: Object.keys(state.boards).length,
      agentCount: Object.keys(state.agents).length,
      panelCount: panels,
      notificationCount: state.notificationLog.length,
    });
  } catch {
    return buildDiagnosticsReport({
      appMode: isTauri() ? "desktop" : "web",
      connected: false,
      boardCount: 0,
      agentCount: 0,
      panelCount: 0,
      notificationCount: 0,
    });
  }
}
