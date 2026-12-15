import { useEffect, useState } from "react";
import { panelRoot } from "./panelChrome";
import { useBoard } from "../store/board";
import { isTauri } from "../daemon/tauriClient";
import { useUpdater } from "../lib/updater";
import { buildDiagnosticsReport, diagnosticEvents, downloadDiagnosticsReport } from "../lib/diagnostics";

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** Desktop app updates — check on demand, download with progress, restart
 * to apply. Web client never renders this: the whole section is desktop-only. */
function UpdateControls() {
  const status = useUpdater((s) => s.status);
  const notice = useUpdater((s) => s.notice);
  const check = useUpdater((s) => s.check);
  const install = useUpdater((s) => s.install);
  const restart = useUpdater((s) => s.restart);

  return (
    <div style={{ padding: "0 12px 8px", display: "flex", flexDirection: "column", gap: 6 }}>
      {status.kind === "available" && (
        <>
          <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", lineHeight: 1.4 }}>
            Version {status.version} is ready to download.
            {status.notes ? <span style={{ display: "block", marginTop: 3, overflowWrap: "anywhere" }}>{status.notes.slice(0, 280)}</span> : null}
          </div>
          <button className="glass" style={rowBtn} onClick={() => void install()}>
            Install update — v{status.version}
          </button>
        </>
      )}
      {status.kind === "downloading" && (
        <div role="status" aria-label="Update download progress">
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", marginBottom: 4 }}>
            <span>downloading v{status.version}…</span>
            <span>
              {formatBytes(status.received)}
              {status.total ? ` / ${formatBytes(status.total)}` : ""}
            </span>
          </div>
          <div style={{ height: 6, borderRadius: 999, background: "var(--cv-glass-hi)", overflow: "hidden" }}>
            <div
              style={{
                height: "100%",
                borderRadius: 999,
                background: "var(--cv-accent)",
                width: status.total ? `${Math.min(100, Math.round((status.received / status.total) * 100))}%` : "35%",
                transition: "width 200ms ease",
              }}
            />
          </div>
        </div>
      )}
      {status.kind === "ready" && (
        <>
          <div role="status" style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", lineHeight: 1.4 }}>
            Version {status.version} is installed. Restart Canvas to apply it — agents and terminals stop, board state is kept.
          </div>
          <button className="glass" style={rowBtn} onClick={() => void restart()}>
            Restart to apply update
          </button>
        </>
      )}
      {(status.kind === "idle" || status.kind === "up-to-date" || status.kind === "error") && (
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ flex: 1, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", lineHeight: 1.4 }}>
            {status.kind === "up-to-date"
              ? "Canvas is up to date."
              : status.kind === "error"
                ? `update check failed — ${status.message}`
                : "check GitHub releases for a newer signed build"}
          </span>
          <button className="glass" style={{ ...rowBtn, flex: 0, padding: "7px 12px" }} onClick={() => void check()}>
            check now
          </button>
        </div>
      )}
      {status.kind === "checking" && (
        <div role="status" style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>checking for updates…</div>
      )}
      {notice && (
        <div role="alert" style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-danger, #e5484d)", lineHeight: 1.4 }}>{notice}</div>
      )}
    </div>
  );
}

const THEMES = [
  { key: "obsidian", label: "Obsidian", sw: "#0e0e10" },
  { key: "sepia", label: "Sepia", sw: "#14110d" },
  { key: "paper", label: "Paper", sw: "#ece8e1" },
] as const;

const SHORTCUTS: [string, string][] = [
  ["f", "fit the board to view"],
  ["1", "zoom to 100%"],
  ["t", "gather loose windows into a group"],
  ["Ctrl+Z", "undo the last card move"],
  ["Ctrl+`", "pop terminal out / put back"],
  ["?", "command palette"],
  ["Del", "close the selected cards"],
  ["right-click", "context menu — spawn, add panels"],
];

const label: React.CSSProperties = {
  fontSize: "var(--cv-text-xxs)",
  fontWeight: 400,
  color: "var(--cv-ink-dim)",
  padding: "8px 12px 6px",
  letterSpacing: "0.02em",
};

const rowBtn: React.CSSProperties = {
  flex: 1,
  padding: "7px 6px",
  border: "none",
  cursor: "pointer",
  fontSize: "var(--cv-text-xxs)",
  color: "var(--cv-ink)",
};

function currentDiagnosticsReport(): string {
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
}

type DatabaseSnapshotPreview = {
  format: string;
  schemaVersion: number;
  canvasId: string;
  fileSizeBytes: number;
  recoverableArtifactCount: number;
  integrityOk: boolean;
  tableCounts: Record<string, number | null>;
};

const backupText: React.CSSProperties = {
  fontSize: "var(--cv-text-xxs)",
  color: "var(--cv-ink-dim)",
  lineHeight: 1.4,
  overflowWrap: "anywhere",
};

type BackupRestore = { source: string; destination: string } | { workspace: string; transcripts: number };

type BackupQueue = { destination: string | null; error?: string };
type WorkspaceLaunchOutcome = "ready" | "starting";

function BackupPackageControls({
  queue,
  setQueue,
}: {
  queue: BackupQueue | undefined;
  setQueue: (queue: BackupQueue) => void;
}) {
  const [restore, setRestore] = useState<BackupRestore | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const pending = queue?.destination;

  const runBackupAction = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      await action();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const scheduleBackup = () => runBackupAction(async () => {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const destination = await save({
      title: "Choose where to save the backup package",
      defaultPath: `agent-canvas-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.tar`,
      filters: [{ name: "Canvas backup package", extensions: ["tar"] }],
    });
    if (!destination) return;
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("schedule_backup_export", { destination });
    setQueue({ destination });
  });

  const cancelBackup = () => runBackupAction(async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("cancel_backup_export");
    setQueue({ destination: null });
    setFeedback("Scheduled backup canceled.");
  });

  const chooseRestore = () => runBackupAction(async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const source = await open({
      title: "Choose a Canvas backup package",
      multiple: false,
      filters: [{ name: "Canvas backup package", extensions: ["tar"] }],
    });
    if (typeof source !== "string") return;
    const destination = await open({
      title: "Choose an existing folder without Canvas data",
      directory: true,
      multiple: false,
    });
    if (typeof destination !== "string") return;
    setRestore({ source, destination });
  });

  const confirmRestore = () => runBackupAction(async () => {
    if (!restore || !("source" in restore)) return;
    const { source, destination } = restore;
    const { invoke } = await import("@tauri-apps/api/core");
    const transcripts = await invoke<number>("restore_backup_package", { source, destination });
    setRestore({ workspace: destination, transcripts });
  });

  const openWorkspace = (workspace?: string) => runBackupAction(async () => {
    if (workspace === undefined) {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const folder = await open({
        title: "Choose an existing Canvas workspace",
        directory: true,
        multiple: false,
      });
      if (typeof folder !== "string") return;
      workspace = folder;
    }
    const { invoke } = await import("@tauri-apps/api/core");
    setFeedback("Opening the workspace…");
    const outcome = await invoke<WorkspaceLaunchOutcome>("open_backup_workspace", { workspace });
    setFeedback(outcome === "ready"
      ? "Workspace opened in a new window."
      : "The workspace is still starting. Check for the new Canvas window.");
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5, ...backupText }}>
      <div>A backup package saves board records and terminal transcripts. Repositories, worktrees, linked files, and vaults stay in their original locations.</div>
      <div style={{ display: "flex", gap: 6 }}>
        <button className="glass" style={rowBtn} disabled={busy || pending !== null} onClick={() => void scheduleBackup()}>
          Schedule backup…
        </button>
        <button className="glass" style={rowBtn} disabled={busy} onClick={() => void chooseRestore()}>
          Restore backup…
        </button>
      </div>
      <button className="glass" style={{ ...rowBtn, alignSelf: "flex-start" }} disabled={busy} onClick={() => void openWorkspace()}>
        Open workspace folder…
      </button>
      {pending && (
        <div>
          <div role="status">Backup scheduled for <code>{pending}</code>. Quit Canvas and stop any canvasd process using this board, then reopen Canvas.</div>
          <button className="glass" style={rowBtn} disabled={busy} onClick={() => void cancelBackup()}>
            Cancel scheduled backup
          </button>
        </div>
      )}
      {restore && "source" in restore && (
        <div role="group" aria-label="Confirm backup restore">
          <div>Restore <code>{restore.source}</code> into <code>{restore.destination}</code>. Choose a separate folder without Canvas data to keep your current workspace intact. Use a backup you created for a trusted workspace.</div>
          <div style={{ display: "flex", gap: 6, marginTop: 5 }}>
            <button className="glass" style={rowBtn} disabled={busy} onClick={() => setRestore(null)}>
              Cancel backup restore
            </button>
            <button className="glass" style={rowBtn} disabled={busy} onClick={() => void confirmRestore()}>
              Restore to this folder
            </button>
          </div>
        </div>
      )}
      {restore && "workspace" in restore && (
        <div>
          <div role="status">
            Board restored to <code>{restore.workspace}</code> with {restore.transcripts} terminal {restore.transcripts === 1 ? "transcript" : "transcripts"}.
          </div>
          <button className="glass" style={rowBtn} disabled={busy} onClick={() => void openWorkspace(restore.workspace)}>
            Open restored workspace
          </button>
        </div>
      )}
      {busy && !feedback && <div role="status">Working…</div>}
      {(feedback ?? queue?.error) && (
        <div role="status" style={{ color: "var(--cv-accent)" }}>{feedback ?? queue?.error}</div>
      )}
    </div>
  );
}

/** App settings — theme, terminal font, OS notifications, canvas
 * housekeeping, daemon link and a keyboard cheat-sheet. */
export function SettingsPanel() {
  const theme = useBoard((s) => s.theme);
  const setTheme = useBoard((s) => s.setTheme);
  const termFont = useBoard((s) => s.termFont);
  const bumpFont = useBoard((s) => s.bumpFont);
  const connected = useBoard((s) => s.connected);
  const connect = useBoard((s) => s.connect);
  const clearDone = useBoard((s) => s.clearDone);
  const undoMove = useBoard((s) => s.undoMove);
  const moveHistory = useBoard((s) => s.moveHistory);
  const panelSummaries = useBoard((s) => s.panelSummaries);
  const togglePanelSummaries = useBoard((s) => s.togglePanelSummaries);
  const snapAlign = useBoard((s) => s.snapAlign);
  const toggleSnapAlign = useBoard((s) => s.toggleSnapAlign);
  const vaultDir = useBoard((s) => s.vaultDir);
  const recoveryBackupFile = useBoard((s) => s.recoveryBackupFile);
  const supported = typeof Notification !== "undefined";
  const [perm, setPerm] = useState<NotificationPermission>(supported ? Notification.permission : "denied");
  const [cleared, setCleared] = useState<number | null>(null);
  const [importFeedback, setImportFeedback] = useState<string | null>(null);
  const [diagnosticsFeedback, setDiagnosticsFeedback] = useState<string | null>(null);
  const [databaseSnapshotBusy, setDatabaseSnapshotBusy] = useState(false);
  const [databaseSnapshotFeedback, setDatabaseSnapshotFeedback] = useState<string | null>(null);
  const [inspectedSnapshot, setInspectedSnapshot] = useState<{ path: string; preview: DatabaseSnapshotPreview } | null>(null);
  const [restorePending, setRestorePending] = useState<boolean | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [backupQueue, setBackupQueue] = useState<BackupQueue>();
  const databaseSnapshotPreview = inspectedSnapshot?.preview;
  const snapshotNoteCount = databaseSnapshotPreview?.tableCounts.notes ?? 0;
  const snapshotArtifactCount = databaseSnapshotPreview?.recoverableArtifactCount ?? 0;
  const recoverableItems = snapshotNoteCount + snapshotArtifactCount;
  const [localDataPath, setLocalDataPath] = useState<string | null>(null);
  const inDesktopApp = isTauri();

  useEffect(() => {
    if (!inDesktopApp) return;
    let mounted = true;
    const core = import("@tauri-apps/api/core");
    void core
      .then(({ invoke }) => invoke<string>("local_data_location"))
      .then((path) => { if (mounted) setLocalDataPath(path); })
      .catch(() => {});
    void core
      .then(({ invoke }) => invoke<boolean>("database_restore_pending"))
      .then((pending) => { if (mounted) setRestorePending(pending); })
      .catch((error) => {
        if (mounted) setDatabaseSnapshotFeedback(`Could not check for a scheduled restore. ${String(error)}`);
      });
    void core
      .then(({ invoke }) => invoke<string | null>("backup_export_pending"))
      .then((destination) => { if (mounted) setBackupQueue({ destination }); })
      .catch((error) => {
        if (mounted) setBackupQueue({ destination: null, error: `Could not check for a scheduled backup. ${String(error)}` });
      });
    return () => { mounted = false; };
  }, [inDesktopApp]);

  const exportDatabaseSnapshot = async () => {
    if (!inDesktopApp || databaseSnapshotBusy) return;
    setDatabaseSnapshotBusy(true);
    setDatabaseSnapshotFeedback(null);
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const destination = await save({
        title: "Export Agent Canvas database snapshot",
        defaultPath: `agent-canvas-board-${new Date().toISOString().replace(/[:.]/g, "-")}.db`,
        filters: [{ name: "SQLite database", extensions: ["db"] }],
      });
      if (!destination) return;
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("backup_database", { destination });
      setDatabaseSnapshotFeedback("SQLite snapshot saved. Use Inspect snapshot to see your recovery options.");
    } catch (error) {
      setDatabaseSnapshotFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setDatabaseSnapshotBusy(false);
    }
  };

  const inspectDatabaseSnapshot = async () => {
    if (!inDesktopApp || databaseSnapshotBusy) return;
    setDatabaseSnapshotBusy(true);
    setDatabaseSnapshotFeedback(null);
    setInspectedSnapshot(null);
    setConfirmRestore(false);
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const path = await open({
        title: "Inspect Agent Canvas database snapshot",
        multiple: false,
        directory: false,
        filters: [{ name: "SQLite database", extensions: ["db"] }],
      });
      if (typeof path !== "string") return;
      const { invoke } = await import("@tauri-apps/api/core");
      const preview = await invoke<DatabaseSnapshotPreview>("inspect_database_snapshot", { path });
      setInspectedSnapshot({ path, preview });
    } catch (error) {
      setDatabaseSnapshotFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setDatabaseSnapshotBusy(false);
    }
  };
  const recoverSnapshotContent = async () => {
    if (!inspectedSnapshot || databaseSnapshotBusy) return;
    setDatabaseSnapshotBusy(true);
    setDatabaseSnapshotFeedback(null);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const [boardCount, notes, artifacts] = await invoke<[number, number, number]>("recover_snapshot_content", {
        path: inspectedSnapshot.path,
        canvasId: inspectedSnapshot.preview.canvasId,
      });
      setInspectedSnapshot(null);
      setConfirmRestore(false);
      setDatabaseSnapshotFeedback(`Recovered ${notes} task notes and ${artifacts} text artifacts across ${boardCount} new boards. Find them in the board switcher.`);
    } catch (error) {
      setDatabaseSnapshotFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setDatabaseSnapshotBusy(false);
    }
  };

  const scheduleDatabaseRestore = async () => {
    if (!inspectedSnapshot?.preview.integrityOk || restorePending !== false || !confirmRestore || databaseSnapshotBusy) return;
    setDatabaseSnapshotBusy(true);
    setDatabaseSnapshotFeedback(null);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("schedule_database_restore", {
        path: inspectedSnapshot.path,
        canvasId: inspectedSnapshot.preview.canvasId,
      });
      setRestorePending(true);
      setConfirmRestore(false);
    } catch (error) {
      setDatabaseSnapshotFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setDatabaseSnapshotBusy(false);
    }
  };

  const cancelDatabaseRestore = async () => {
    if (restorePending !== true || databaseSnapshotBusy) return;
    setDatabaseSnapshotBusy(true);
    setDatabaseSnapshotFeedback(null);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("cancel_database_restore");
      setRestorePending(false);
      setDatabaseSnapshotFeedback("Scheduled restore canceled.");
    } catch (error) {
      setDatabaseSnapshotFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setDatabaseSnapshotBusy(false);
    }
  };

  const copyDiagnostics = async () => {
    const report = currentDiagnosticsReport();
    try {
      await navigator.clipboard.writeText(report);
      setDiagnosticsFeedback(`Copied diagnostics with ${diagnosticEvents().length} captured error${diagnosticEvents().length === 1 ? "" : "s"}.`);
    } catch {
      setDiagnosticsFeedback("Clipboard is unavailable here. Use download report instead.");
    }
  };

  const downloadDiagnostics = () => {
    downloadDiagnosticsReport(currentDiagnosticsReport());
    setDiagnosticsFeedback(`Downloaded diagnostics with ${diagnosticEvents().length} captured error${diagnosticEvents().length === 1 ? "" : "s"}.`);
  };
  return (
    <div
      style={{ ...panelRoot, padding: "12px 10px", overflow: "hidden" }}
    >
      <div style={{ flex: 1, overflowY: "auto", minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div style={{ fontSize: "var(--cv-text-xxs)", fontWeight: 400, color: "var(--cv-ink-dim)", padding: "0 12px 6px", letterSpacing: "0.02em" }}>
        Theme
      </div>
      <div style={{ display: "flex", gap: 8, padding: "0 12px 8px" }}>
        {THEMES.map((t) => (
          <button
            key={t.key}
            aria-pressed={theme === t.key}
            aria-label={`Use ${t.label} theme`}
            title={`Use ${t.label} theme`}
            onClick={() => setTheme(t.key)}
            className="glass"
            style={{
              flex: 1,
              padding: "8px 6px",
              border: "none",
              cursor: "pointer",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 6,
              outline: theme === t.key ? "1.5px solid var(--cv-accent)" : "none",
            }}
          >
            <span style={{ width: 26, height: 26, borderRadius: 8, background: t.sw, border: "1px solid var(--cv-glass-edge)" }} />
            <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink)" }}>{t.label}</span>
          </button>
        ))}
      </div>
      <div style={label}>Terminal font</div>
      <div style={{ padding: "0 12px 8px", display: "flex", alignItems: "center", gap: 8 }}>
        <button aria-label="Decrease terminal font" className="glass" style={{ ...rowBtn, flex: 0, padding: "7px 14px" }} onClick={() => bumpFont(-1)} disabled={termFont <= 9}>−</button>
        <span role="status" aria-label={`Terminal font ${termFont} pixels`} style={{ flex: 1, textAlign: "center", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink)" }}>{termFont}px</span>
        <button aria-label="Increase terminal font" className="glass" style={{ ...rowBtn, flex: 0, padding: "7px 14px" }} onClick={() => bumpFont(1)} disabled={termFont >= 22}>+</button>
      </div>
      <div style={label}>Canvas</div>
      <div style={{ padding: "0 12px 8px", display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ flex: 1, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>card summaries under titles</span>
        <button
          aria-label={`Card summaries ${panelSummaries ? "on" : "off"}`}
          aria-pressed={panelSummaries}
          className="glass"
          style={{ ...rowBtn, flex: 0, padding: "7px 12px", outline: panelSummaries ? "1.5px solid var(--cv-accent)" : "none" }}
          onClick={() => togglePanelSummaries()}
        >
          {panelSummaries ? "on" : "off"}
        </button>
      </div>
      <div style={{ padding: "0 12px 8px", display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ flex: 1, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>alignment snap when dropping cards</span>
        <button
          aria-label={`Alignment snap ${snapAlign ? "on" : "off"}`}
          aria-pressed={snapAlign}
          className="glass"
          style={{ ...rowBtn, flex: 0, padding: "7px 12px", outline: snapAlign ? "1.5px solid var(--cv-accent)" : "none" }}
          onClick={() => toggleSnapAlign()}
        >
          {snapAlign ? "on" : "off"}
        </button>
      </div>
      <div style={label}>Vault</div>
      <div style={{ padding: "0 12px 8px", display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ flex: 1, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={vaultDir || "no vault mounted"}>
          {vaultDir || "no vault mounted — use the vault panel"}
        </span>
      </div>
      <div style={label}>Daemon</div>
      <div style={{ padding: "0 12px 8px", display: "flex", alignItems: "center", gap: 8 }}>
        <span
          style={{
            width: 8,
            height: 8,
            borderRadius: 99,
            background: connected ? "var(--cv-working)" : "var(--cv-blocked)",
            flexShrink: 0,
          }}
        />
        <span style={{ flex: 1, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>
          {connected ? "connected — canvasd is driving agents" : "offline — agents can't spawn"}
        </span>
        {!connected && (
          <button className="glass" style={{ ...rowBtn, flex: 0, padding: "7px 12px" }} onClick={() => connect("")}>
            retry
          </button>
        )}
      </div>
      <div style={label}>Diagnostics</div>
      <div style={{ padding: "0 12px 8px", display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", gap: 6 }}>
          <button aria-label="Copy diagnostics report" className="glass" style={rowBtn} onClick={() => void copyDiagnostics()}>
            copy report
          </button>
          <button aria-label="Download diagnostics report" className="glass" style={rowBtn} onClick={downloadDiagnostics}>
            download report
          </button>
        </div>
        <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", lineHeight: 1.4 }}>
          Local only: counts, environment and up to 40 recent captured errors. URLs never include query strings or fragments; token-shaped text is redacted. Nothing is uploaded.
        </div>
        {diagnosticsFeedback && (
          <div role="status" style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-accent)", lineHeight: 1.4 }}>
            {diagnosticsFeedback}
          </div>
        )}
      </div>
      {inDesktopApp && (
        <>
          <div style={label}>App updates</div>
          <UpdateControls />
        </>
      )}
      <div style={label}>Canvas</div>
      <div style={{ padding: "0 12px 8px", display: "flex", gap: 8 }}>
        <button
          aria-label="Clear exited agents on this board"
          className="glass"
          style={{ ...rowBtn, opacity: connected ? 1 : 0.5, cursor: connected ? "pointer" : "not-allowed" }}
          disabled={!connected}
          title={connected ? "Forget exited agents on this board" : "Reconnect to the daemon before clearing exited agents"}
          onClick={() => setCleared(clearDone())}
        >
          {cleared == null ? "clear exited agents on this board" : cleared > 0 ? `cleared ${cleared} exited` : "no exited agents on this board"}
        </button>
        <button
          className="glass"
          style={{ ...rowBtn, opacity: moveHistory.length ? 1 : 0.45 }}
          disabled={!moveHistory.length}
          onClick={() => undoMove()}
        >
          undo move{moveHistory.length ? ` (${moveHistory.length})` : ""}
        </button>
      </div>
      <div style={label}>Keyboard</div>
      <div style={{ padding: "0 12px 8px", display: "flex", flexDirection: "column", gap: 3 }}>
        {SHORTCUTS.map(([k, what]) => (
          <div key={k} style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span
              style={{
                minWidth: 52,
                textAlign: "center",
                padding: "2px 6px",
                borderRadius: 5,
                background: "var(--cv-glass-hi)",
                border: "1px solid var(--cv-glass-edge)",
                fontSize: "var(--cv-text-xxs)",
                fontWeight: 600,
                color: "var(--cv-ink)",
                fontFamily: "var(--cv-mono, monospace)",
              }}
            >
              {k}
            </span>
            <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>{what}</span>
          </div>
        ))}
      </div>
      <div style={label}>Notifications
      </div>
      <div style={{ padding: "0 12px 8px", display: "flex", alignItems: "center", gap: 8 }}>
        <button
          disabled={!supported || perm === "denied"}
          onClick={async () => {
            const p = await Notification.requestPermission();
            setPerm(p);
          }}
          className="glass"
          style={{
            flex: 1,
            padding: "7px 6px",
            border: "none",
            cursor: supported && perm !== "denied" ? "pointer" : "default",
            fontSize: "var(--cv-text-xxs)",
            color: "var(--cv-ink)",
            opacity: !supported || perm === "denied" ? 0.5 : 1,
          }}
        >
          {!supported
            ? "not supported here"
            : perm === "granted"
              ? "on — approvals & returns alert you"
              : perm === "denied"
                ? "blocked in browser"
                : "enable alerts"}
        </button>
      </div>
      <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", padding: "0 12px 6px", lineHeight: 1.4 }}>
        Pings you when an agent needs approval or a delegation returns — only while this tab is in the background.
      </div>
      <div style={{ fontSize: "var(--cv-text-xxs)", fontWeight: 400, color: "var(--cv-ink-dim)", padding: "8px 12px 6px", letterSpacing: "0.02em" }}>
        Board data
      </div>
      {recoveryBackupFile && (
        <div style={{ ...backupText, padding: "0 12px 8px" }}>
          Damaged database kept at <code>.canvas/{recoveryBackupFile}</code> inside the board folder.
        </div>
      )}
      {inDesktopApp && (
        <div style={{ padding: "0 12px 8px", display: "flex", flexDirection: "column", gap: 5 }}>
          <BackupPackageControls queue={backupQueue} setQueue={setBackupQueue} />
          <div style={{ display: "flex", gap: 6 }}>
            <button
              aria-label="Export database snapshot"
              className="glass"
              disabled={databaseSnapshotBusy}
              onClick={() => void exportDatabaseSnapshot()}
              style={{ ...rowBtn, opacity: databaseSnapshotBusy ? 0.6 : 1 }}
            >
              {databaseSnapshotBusy ? "working…" : "export snapshot"}
            </button>
            <button
              aria-label="Inspect database snapshot"
              className="glass"
              disabled={databaseSnapshotBusy}
              onClick={() => void inspectDatabaseSnapshot()}
              style={{ ...rowBtn, opacity: databaseSnapshotBusy ? 0.6 : 1 }}
            >
              inspect snapshot
            </button>
          </div>
          <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", lineHeight: 1.4 }}>
            A snapshot contains local board records and task text. Terminal transcripts, repositories, worktrees, vault files, CLI credentials and visual settings live separately.
          </div>
          <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", lineHeight: 1.4 }}>
            Live data: <code>{localDataPath || "loading local data location…"}</code>. Uninstalling the app does not remove this folder; keep it and your worktrees/vaults when cleaning up.
          </div>
          {restorePending && (
            <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", lineHeight: 1.4 }}>
              <div role="status">Database restore scheduled. Quit Canvas and stop any canvasd process using this board, then reopen Canvas to apply the snapshot.</div>
              <button className="glass" style={rowBtn} disabled={databaseSnapshotBusy} onClick={() => void cancelDatabaseRestore()}>
                Cancel scheduled restore
              </button>
            </div>
          )}
          {databaseSnapshotPreview && (
            <div style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", lineHeight: 1.4, padding: "5px 7px", border: "1px solid var(--cv-hairline)", borderRadius: 7 }}>
              <div role="status" aria-label="Database snapshot preview">
                <div>Integrity: {databaseSnapshotPreview.integrityOk ? "passed" : "failed"} · schema {databaseSnapshotPreview.schemaVersion} · {(databaseSnapshotPreview.fileSizeBytes / (1024 * 1024)).toFixed(1)} MB</div>
                <div>Boards {databaseSnapshotPreview.tableCounts.boards ?? "—"} · agents {databaseSnapshotPreview.tableCounts.agents ?? "—"} · tasks {databaseSnapshotPreview.tableCounts.delegations ?? "—"} · notes {databaseSnapshotPreview.tableCounts.notes ?? "—"}</div>
                <div>Canvas ID {databaseSnapshotPreview.canvasId}</div>
              </div>
              <div>Recovery copies task notes and {snapshotArtifactCount} text artifacts into new boards named after their source boards. Linked files are excluded.</div>
              {recoverableItems > 0 && recoverableItems <= 500 && (
                <button className="glass" style={rowBtn} disabled={databaseSnapshotBusy} onClick={() => void recoverSnapshotContent()}>
                  Recover board content
                </button>
              )}
              {recoverableItems > 500 && <div>This snapshot exceeds the 500 item recovery limit.</div>}
              {recoverableItems === 0 && <div>This snapshot has no task notes or inline text artifacts to recover.</div>}
              {databaseSnapshotPreview.integrityOk && restorePending === false && (
                <button
                  aria-expanded={confirmRestore}
                  className="glass"
                  style={rowBtn}
                  disabled={databaseSnapshotBusy}
                  onClick={() => setConfirmRestore((shown) => !shown)}
                >
                  Restore database…
                </button>
              )}
              {confirmRestore && (
                <div role="group" aria-label="Confirm database restore">
                  <div>On the next launch, Canvas will save a rollback copy and replace the current board records with this snapshot. Restored jobs will stay paused. Files and transcripts live outside the database.</div>
                  <div>Use a snapshot you created for a trusted workspace. Save your work before quitting Canvas.</div>
                  <div style={{ display: "flex", gap: 6, marginTop: 5 }}>
                    <button className="glass" style={rowBtn} disabled={databaseSnapshotBusy} onClick={() => setConfirmRestore(false)}>
                      Keep current database
                    </button>
                    <button className="glass" style={rowBtn} disabled={databaseSnapshotBusy} onClick={() => void scheduleDatabaseRestore()}>
                      Schedule restore
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {databaseSnapshotFeedback && (
            <div role="status" style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-accent)" }}>
              {databaseSnapshotFeedback}
            </div>
          )}
        </div>
      )}
      <div style={{ padding: "0 12px 8px", display: "flex", gap: 8 }}>
        <button
          aria-label="Export board settings as JSON"
          onClick={() => {
            const data: Record<string, string> = {};
            for (let i = 0; i < localStorage.length; i++) {
              const k = localStorage.key(i);
              if (k?.startsWith("cv-")) data[k] = localStorage.getItem(k) ?? "";
            }
            const blob = new Blob([JSON.stringify({ app: "agent-canvas", v: 1, data }, null, 2)], { type: "application/json" });
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = "canvas-export.json";
            a.click();
            window.setTimeout(() => URL.revokeObjectURL(a.href), 0);
          }}
          className="glass"
          style={{ flex: 1, padding: "7px 6px", border: "none", cursor: "pointer", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink)" }}
        >
          export json
        </button>
        <label
          className="glass"
          style={{ flex: 1, padding: "7px 6px", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink)", textAlign: "center", cursor: "pointer" }}
        >
          import json
          <input
            aria-label="Import board settings JSON"
            type="file"
            accept="application/json"
            style={{ display: "none" }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              const input = e.currentTarget;
              void f.text().then((t) => {
                try {
                  const j: unknown = JSON.parse(t);
                  if (!j || typeof j !== "object" || (j as { app?: unknown }).app !== "agent-canvas" || ![1, 2].includes((j as { v?: number }).v ?? -1)) {
                    throw new Error("This file is not a supported Agent Canvas export.");
                  }
                  const data = (j as { data?: unknown }).data;
                  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("The export is missing its settings data.");
                  const entries = Object.entries(data as Record<string, unknown>);
                  if (entries.some(([k, v]) => !k.startsWith("cv-") || typeof v !== "string")) throw new Error("The export contains invalid settings.");
                  for (const [k, v] of entries) localStorage.setItem(k, v as string);
                  setImportFeedback(`Imported ${entries.length} settings. Reloading…`);
                  location.reload();
                } catch (error) {
                  setImportFeedback(error instanceof Error ? error.message : "Could not read this settings file.");
                  input.value = "";
                }
              }).catch(() => setImportFeedback("Could not read this settings file."));
            }}
          />
        </label>
      </div>
      {importFeedback && <div role="status" style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-accent)", padding: "0 12px 6px" }}>{importFeedback}</div>}
      <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", padding: "0 12px 6px", lineHeight: 1.4 }}>
        Carries your presets, shapes, notes, thread and theme between machines — canvas layouts live in the daemon's .canvas/board.db.
      </div>
      </div>
    </div>
  );
}
