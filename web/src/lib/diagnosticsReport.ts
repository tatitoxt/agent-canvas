import { isTauri } from "../daemon/tauriClient";
import { useBoard } from "../store/board";
import { buildDiagnosticsReport, diagnosticsFilename, downloadDiagnosticsReport } from "./diagnostics";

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

export type DiagnosticsExportResult =
  | { status: "downloaded" }
  | { status: "saved"; destination: string }
  | { status: "cancelled" };

/** Browser downloads are fire-and-forget blobs; the desktop shell has no
 * browser download manager, so ask for a destination and write through the
 * native shell. The Rust command validates the report filename. */
export async function exportDiagnosticsReport(report: string): Promise<DiagnosticsExportResult> {
  if (!isTauri()) {
    downloadDiagnosticsReport(report);
    return { status: "downloaded" };
  }
  const { save } = await import("@tauri-apps/plugin-dialog");
  const destination = await save({
    title: "Save diagnostics report",
    defaultPath: diagnosticsFilename(),
    filters: [{ name: "Diagnostics report", extensions: ["json"] }],
  });
  if (typeof destination !== "string") return { status: "cancelled" };
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("write_diagnostics_report", { destination, text: report });
  return { status: "saved", destination };
}
