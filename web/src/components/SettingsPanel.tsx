import { useEffect, useState } from "react";
import { panelRoot } from "./panelChrome";
import { useBoard } from "../store/board";
import { isTauri } from "../daemon/tauriClient";
import { useUpdater } from "../lib/updater";
import { diagnosticEvents } from "../lib/diagnostics";
import { currentDiagnosticsReport, exportDiagnosticsReport } from "../lib/diagnosticsReport";
import "./SettingsPanel.css";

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


const rowBtn: React.CSSProperties = {
  flex: 1,
  padding: "7px 6px",
  border: "none",
  cursor: "pointer",
  fontSize: "var(--cv-text-xxs)",
  color: "var(--cv-ink)",
};

type SettingsSectionKey = "appearance" | "canvas" | "notifications" | "system" | "data" | "keyboard";

const SETTINGS_SECTIONS: { key: SettingsSectionKey; label: string }[] = [
  { key: "appearance", label: "Appearance" },
  { key: "canvas", label: "Canvas" },
  { key: "notifications", label: "Notifications" },
  { key: "system", label: "System" },
  { key: "data", label: "Data" },
  { key: "keyboard", label: "Keyboard" },
];

function SettingsSection({ title, copy, children }: { title: string; copy?: string; children: React.ReactNode }) {
  return (
    <section className="settings-section">
      <div className="settings-section-head">
        <div className="settings-section-title">{title}</div>
        {copy && <div className="settings-section-copy">{copy}</div>}
      </div>
      {children}
    </section>
  );
}

function SettingsRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="settings-row">
      <div className="settings-row-label">{label}</div>
      {children}
    </div>
  );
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
  const [activeSection, setActiveSection] = useState<SettingsSectionKey>("appearance");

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

  const downloadDiagnostics = async () => {
    const count = diagnosticEvents().length;
    const suffix = `${count} captured error${count === 1 ? "" : "s"}`;
    try {
      const result = await exportDiagnosticsReport(currentDiagnosticsReport());
      setDiagnosticsFeedback(result.status === "cancelled"
        ? "Diagnostics export canceled."
        : `${result.status === "saved" ? "Saved" : "Downloaded"} diagnostics with ${suffix}.`);
    } catch {
      setDiagnosticsFeedback("Could not save the diagnostics report.");
    }
  };
  return (
    <div className="settings-root" style={{ ...panelRoot, overflow: "hidden" }}>
      <div className="settings-measure">
        <div className="settings-layout">
          <nav className="settings-nav" role="tablist" aria-label="Settings sections">
            <div className="settings-nav-group">Workspace</div>
            {SETTINGS_SECTIONS.slice(0, 3).map((section) => (
              <button
                key={section.key}
                type="button"
                role="tab"
                id={`settings-tab-${section.key}`}
                aria-selected={activeSection === section.key}
                aria-controls={`settings-panel-${section.key}`}
                className={`settings-tab${activeSection === section.key ? " active" : ""}`}
                onClick={() => setActiveSection(section.key)}
              >
                {section.label}
              </button>
            ))}
            <div className="settings-nav-group">Support</div>
            {SETTINGS_SECTIONS.slice(3).map((section) => (
              <button
                key={section.key}
                type="button"
                role="tab"
                id={`settings-tab-${section.key}`}
                aria-selected={activeSection === section.key}
                aria-controls={`settings-panel-${section.key}`}
                className={`settings-tab${activeSection === section.key ? " active" : ""}`}
                onClick={() => setActiveSection(section.key)}
              >
                {section.label}
              </button>
            ))}
          </nav>

          <div
            className="settings-content"
            role="tabpanel"
            id={`settings-panel-${activeSection}`}
            aria-labelledby={`settings-tab-${activeSection}`}
          >
            {activeSection === "appearance" && (
              <>
                <SettingsSection title="Theme" copy="Choose the canvas shell. The miniature board and the canvas itself both change immediately.">
                  <div className="settings-appearance-layout">
                    <div className="settings-choice-grid">
                      {THEMES.map((t) => (
                        <button
                          key={t.key}
                          aria-pressed={theme === t.key}
                          aria-label={`Use ${t.label} theme`}
                          title={`Use ${t.label} theme`}
                          onClick={() => setTheme(t.key)}
                          className="glass settings-theme-choice"
                        >
                          <span className="settings-swatch" style={{ background: t.sw }} />
                          <span>{t.label}</span>
                        </button>
                      ))}
                    </div>
                    <div className="settings-preview" aria-hidden="true">
                      <div className="settings-preview-topbar" />
                      <div className="settings-preview-card">
                        <span />
                        <strong />
                        <em />
                      </div>
                      <div className="settings-preview-mini" />
                    </div>
                  </div>
                </SettingsSection>
                <SettingsSection title="Terminal font" copy="Scale terminal text without changing the rest of the interface.">
                  <div className="settings-stepper">
                    <button aria-label="Decrease terminal font" className="glass" onClick={() => bumpFont(-1)} disabled={termFont <= 9}>−</button>
                    <span role="status" aria-label={`Terminal font ${termFont} pixels`} className="settings-stepper-value">{termFont}px</span>
                    <button aria-label="Increase terminal font" className="glass" onClick={() => bumpFont(1)} disabled={termFont >= 22}>+</button>
                  </div>
                </SettingsSection>
              </>
            )}

            {activeSection === "canvas" && (
              <>
                <SettingsSection title="Canvas behavior" copy="Small aids that change how cards read and land while you arrange work.">
                  <SettingsRow label="Card summaries under titles">
                    <button
                      aria-label={`Card summaries ${panelSummaries ? "on" : "off"}`}
                      aria-pressed={panelSummaries}
                      className="glass settings-toggle"
                      onClick={() => togglePanelSummaries()}
                    >
                      {panelSummaries ? "on" : "off"}
                    </button>
                  </SettingsRow>
                  <SettingsRow label="Alignment snap when dropping cards">
                    <button
                      aria-label={`Alignment snap ${snapAlign ? "on" : "off"}`}
                      aria-pressed={snapAlign}
                      className="glass settings-toggle"
                      onClick={() => toggleSnapAlign()}
                    >
                      {snapAlign ? "on" : "off"}
                    </button>
                  </SettingsRow>
                </SettingsSection>
                <SettingsSection title="Vault" copy="The mounted Obsidian vault available to panels and agents.">
                  <div className="settings-path" title={vaultDir || "no vault mounted"}>
                    {vaultDir || "No vault mounted — use the vault panel."}
                  </div>
                </SettingsSection>
                <SettingsSection title="Board actions" copy="Housekeeping for this board only.">
                  <div className="settings-actions">
                    <button
                      aria-label="Clear exited agents on this board"
                      className="glass settings-small-button"
                      disabled={!connected}
                      title={connected ? "Forget exited agents on this board" : "Reconnect to the daemon before clearing exited agents"}
                      onClick={() => setCleared(clearDone())}
                    >
                      {cleared == null ? "clear exited agents" : cleared > 0 ? `cleared ${cleared} exited` : "no exited agents"}
                    </button>
                    <button
                      className="glass settings-small-button"
                      disabled={!moveHistory.length}
                      onClick={() => undoMove()}
                    >
                      undo move{moveHistory.length ? ` (${moveHistory.length})` : ""}
                    </button>
                  </div>
                </SettingsSection>
              </>
            )}

            {activeSection === "notifications" && (
              <SettingsSection title="System notifications" copy="Siurana pings you when an agent needs approval or a delegation returns while this tab is in the background.">
                <button
                  disabled={!supported || perm === "denied"}
                  onClick={async () => {
                    const p = await Notification.requestPermission();
                    setPerm(p);
                  }}
                  className="glass settings-small-button"
                >
                  {!supported
                    ? "not supported here"
                    : perm === "granted"
                      ? "on — approvals & returns alert you"
                      : perm === "denied"
                        ? "blocked in browser"
                        : "enable alerts"}
                </button>
                {!supported && <div className="settings-note">Browser notifications are not available in this environment.</div>}
                {perm === "denied" && supported && <div className="settings-note">Notifications are blocked by the browser. Enable them in the browser site settings.</div>}
              </SettingsSection>
            )}

            {activeSection === "system" && (
              <>
                <SettingsSection title="Daemon" copy="The local canvasd process drives agents, terminals and board state.">
                  <div className="settings-status">
                    <span className="settings-status-dot" style={{ background: connected ? "var(--cv-working)" : "var(--cv-blocked)" }} />
                    <span className="settings-row-label">
                      {connected ? "Connected — canvasd is driving agents." : "Offline — agents can't spawn."}
                    </span>
                    {!connected && (
                      <button className="glass settings-small-button" onClick={() => connect("")}>
                        retry
                      </button>
                    )}
                  </div>
                </SettingsSection>
                <SettingsSection title="Diagnostics" copy="Local-only counts, environment and up to 40 recent captured errors. URLs never include query strings or fragments; token-shaped text is redacted. Nothing is uploaded.">
                  <div className="settings-actions">
                    <button aria-label="Copy diagnostics report" className="glass settings-small-button" onClick={() => void copyDiagnostics()}>
                      copy report
                    </button>
                    <button aria-label="Download diagnostics report" className="glass settings-small-button" onClick={() => void downloadDiagnostics()}>
                      download report
                    </button>
                  </div>
                  {diagnosticsFeedback && <div role="status" className="settings-feedback">{diagnosticsFeedback}</div>}
                </SettingsSection>
                {inDesktopApp && (
                  <SettingsSection title="App updates" copy="Signed desktop builds are checked on demand.">
                    <UpdateControls />
                  </SettingsSection>
                )}
              </>
            )}

            {activeSection === "data" && (
              <>
                {recoveryBackupFile && (
                  <SettingsSection title="Recovered database" copy="A damaged database was preserved instead of overwritten.">
                    <div className="settings-note">Kept at <code>.canvas/{recoveryBackupFile}</code> inside the board folder.</div>
                  </SettingsSection>
                )}
                {inDesktopApp && (
                  <>
                    <SettingsSection title="Backup package" copy="Save or restore board records and terminal transcripts as a portable package.">
                      <BackupPackageControls queue={backupQueue} setQueue={setBackupQueue} />
                    </SettingsSection>
                    <SettingsSection title="Database snapshot" copy="Inspect, export or restore local board records. Terminal transcripts, repositories, worktrees, vault files, CLI credentials and visual settings live separately.">
                      <div className="settings-actions">
                        <button
                          aria-label="Export database snapshot"
                          className="glass settings-small-button"
                          disabled={databaseSnapshotBusy}
                          onClick={() => void exportDatabaseSnapshot()}
                        >
                          {databaseSnapshotBusy ? "working…" : "export snapshot"}
                        </button>
                        <button
                          aria-label="Inspect database snapshot"
                          className="glass settings-small-button"
                          disabled={databaseSnapshotBusy}
                          onClick={() => void inspectDatabaseSnapshot()}
                        >
                          inspect snapshot
                        </button>
                      </div>
                      <div className="settings-note">
                        Live data: <code>{localDataPath || "loading local data location…"}</code>. Uninstalling the app does not remove this folder.
                      </div>
                      {restorePending && (
                        <div className="settings-note">
                          <div role="status">Database restore scheduled. Quit Siurana and stop any canvasd process using this board, then reopen Siurana to apply the snapshot.</div>
                          <button className="glass settings-small-button" disabled={databaseSnapshotBusy} onClick={() => void cancelDatabaseRestore()}>
                            Cancel scheduled restore
                          </button>
                        </div>
                      )}
                      {databaseSnapshotPreview && (
                        <div className="settings-snapshot">
                          <div role="status" aria-label="Database snapshot preview">
                            <div>Integrity: {databaseSnapshotPreview.integrityOk ? "passed" : "failed"} · schema {databaseSnapshotPreview.schemaVersion} · {(databaseSnapshotPreview.fileSizeBytes / (1024 * 1024)).toFixed(1)} MB</div>
                            <div>Boards {databaseSnapshotPreview.tableCounts.boards ?? "—"} · agents {databaseSnapshotPreview.tableCounts.agents ?? "—"} · tasks {databaseSnapshotPreview.tableCounts.delegations ?? "—"} · notes {databaseSnapshotPreview.tableCounts.notes ?? "—"}</div>
                            <div>Canvas ID {databaseSnapshotPreview.canvasId}</div>
                          </div>
                          <div className="settings-note">Recovery copies task notes and {snapshotArtifactCount} text artifacts into new boards named after their source boards. Linked files are excluded.</div>
                          {recoverableItems > 0 && recoverableItems <= 500 && (
                            <button className="glass settings-small-button" disabled={databaseSnapshotBusy} onClick={() => void recoverSnapshotContent()}>
                              Recover board content
                            </button>
                          )}
                          {recoverableItems > 500 && <div className="settings-note">This snapshot exceeds the 500 item recovery limit.</div>}
                          {recoverableItems === 0 && <div className="settings-note">This snapshot has no task notes or inline text artifacts to recover.</div>}
                          {databaseSnapshotPreview.integrityOk && restorePending === false && (
                            <button
                              aria-expanded={confirmRestore}
                              className="glass settings-small-button"
                              disabled={databaseSnapshotBusy}
                              onClick={() => setConfirmRestore((shown) => !shown)}
                            >
                              Restore database…
                            </button>
                          )}
                          {confirmRestore && (
                            <div role="group" aria-label="Confirm database restore" className="settings-note">
                              <div>On the next launch, Siurana will save a rollback copy and replace the current board records with this snapshot. Restored jobs will stay paused. Files and transcripts live outside the database.</div>
                              <div>Use a snapshot you created for a trusted workspace. Save your work before quitting Siurana.</div>
                              <div className="settings-actions">
                                <button className="glass settings-small-button" disabled={databaseSnapshotBusy} onClick={() => setConfirmRestore(false)}>
                                  Keep current database
                                </button>
                                <button className="glass settings-small-button" disabled={databaseSnapshotBusy} onClick={() => void scheduleDatabaseRestore()}>
                                  Schedule restore
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                      {databaseSnapshotFeedback && <div role="status" className="settings-feedback">{databaseSnapshotFeedback}</div>}
                    </SettingsSection>
                  </>
                )}
                <SettingsSection title="Settings transfer" copy="Carries your presets, shapes, notes, thread and theme between machines. Canvas layouts live in the daemon's .canvas/board.db.">
                  <div className="settings-actions">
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
                      className="glass settings-small-button"
                    >
                      export json
                    </button>
                    <label className="glass settings-small-button settings-import-label">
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
                  {importFeedback && <div role="status" className="settings-feedback">{importFeedback}</div>}
                </SettingsSection>
              </>
            )}

            {activeSection === "keyboard" && (
              <SettingsSection title="Keyboard shortcuts" copy="Global board shortcuts available while the canvas has focus.">
                <div className="settings-shortcut-list">
                  {SHORTCUTS.map(([k, what]) => (
                    <div key={k} className="settings-shortcut">
                      <span className="settings-key">{k}</span>
                      <span>{what}</span>
                    </div>
                  ))}
                </div>
              </SettingsSection>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
