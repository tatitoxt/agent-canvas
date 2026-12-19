import { useEffect, useMemo, useRef, useId, useState } from "react";
import { panelRoot } from "./panelChrome";
import { NOTIFICATION_HISTORY_LIMITS, useBoard, type Guardrails, type NotificationHistoryLimit } from "../store/board";
import { isTauri } from "../daemon/tauriClient";
import { GUARDRAIL_ROWS } from "./guardrailRows";
import { ConnectorSettings } from "./ConnectorSettings";
import { AgentCliSettings } from "./AgentCliSettings";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useUpdater } from "../lib/updater";
import { diagnosticEvents } from "../lib/diagnostics";
import { Icon } from "./icons";
import { currentDiagnosticsReport, exportDiagnosticsReport } from "../lib/diagnosticsReport";
import { KeybindingSettings } from "./KeybindingSettings";
import { MobilePairingPanel } from "./MobilePairingPanel";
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
    <div className="settings-update">
      {status.kind === "available" && (
        <SettingsRow label={`Version ${status.version} is ready`} copy={status.notes ? status.notes.slice(0, 280) : "Download the signed update before restarting."}>
          <button className="glass settings-small-button" onClick={() => void install()}>
            Install update
          </button>
        </SettingsRow>
      )}
      {status.kind === "downloading" && (
        <div className="settings-progress-card" role="status" aria-label="Update download progress">
          <div className="settings-progress-meta">
            <span>downloading v{status.version}…</span>
            <span>
              {formatBytes(status.received)}
              {status.total ? ` / ${formatBytes(status.total)}` : ""}
            </span>
          </div>
          <div className="settings-progress-track">
            <div
              className="settings-progress-fill"
              style={{ width: status.total ? `${Math.min(100, Math.round((status.received / status.total) * 100))}%` : "35%" }}
            />
          </div>
        </div>
      )}
      {status.kind === "ready" && (
        <SettingsRow label={`Version ${status.version} is installed`} copy="Restart Siurana to apply it. Agents and terminals stop; board state is kept.">
          <button className="glass settings-small-button" onClick={() => void restart()}>
            Restart to apply
          </button>
        </SettingsRow>
      )}
      {(status.kind === "idle" || status.kind === "up-to-date" || status.kind === "error") && (
        <SettingsRow
          label="Desktop updates"
          copy={status.kind === "up-to-date"
            ? "Siurana is up to date."
            : status.kind === "error"
              ? `Update check failed — ${status.message}`
              : "Check GitHub releases for a newer signed build."}
        >
          <button className="glass settings-small-button" onClick={() => void check()}>
            check now
          </button>
        </SettingsRow>
      )}
      {status.kind === "checking" && (
        <div role="status" className="settings-note">checking for updates…</div>
      )}
      {notice && (
        <div role="alert" className="settings-error">{notice}</div>
      )}
    </div>
  );
}

const THEMES = [
  { key: "obsidian", label: "Obsidian", tone: "Dark", bg: "#0a0b0e", panel: "#17191f", ink: "#eef1f5" },
  { key: "sepia", label: "Sepia", tone: "Warm dark", bg: "#14110d", panel: "#211c16", ink: "#efe6d8" },
  { key: "paper", label: "Paper", tone: "Light", bg: "#ece8e1", panel: "#f7f3eb", ink: "#23211d" },
] as const;

type Shortcut = { action: string; keys: string[] };
const SHORTCUT_GROUPS: { title: string; shortcuts: Shortcut[] }[] = [
  {
    title: "Navigation",
    shortcuts: [
      { action: "Open the command palette without modifiers", keys: ["?"] },
      { action: "Fit the board to view", keys: ["F"] },
      { action: "Zoom to 100%", keys: ["1"] },
      { action: "Switch to board 1–9", keys: ["⌘", "1–9"] },
    ],
  },
  {
    title: "Capture and markup",
    shortcuts: [
      { action: "Leave pencil or region capture", keys: ["Esc"] },
    ],
  },
  {
    title: "Cards",
    shortcuts: [
      { action: "Gather loose windows into a group", keys: ["T"] },
      { action: "Close the selected cards", keys: ["Del"] },
      { action: "Open the card context menu", keys: ["Right click"] },
    ],
  },
  {
    title: "Focused minimap",
    shortcuts: [
      { action: "Pan the canvas", keys: ["←", "↑", "↓", "→"] },
      { action: "Pan farther", keys: ["Shift", "Arrows"] },
      { action: "Zoom in or out", keys: ["+", "−"] },
      { action: "Fit the canvas", keys: ["0"] },
    ],
  },
];




type SettingsSectionKey = "appearance" | "canvas" | "agents" | "automations" | "integrations" | "mobile" | "notifications" | "system" | "data" | "keyboard";
type SettingsGroup = "Workspace" | "Support";

const SETTINGS_SECTIONS: { key: SettingsSectionKey; label: string; group: SettingsGroup; icon: string; keywords: string; description: string }[] = [
  { key: "appearance", label: "Appearance", group: "Workspace", icon: "eye", keywords: "theme color dark light paper sepia obsidian terminal font size preview use obsidian theme use sepia theme use paper theme terminal font size", description: "Theme, preview and terminal typography." },
  { key: "canvas", label: "Canvas", group: "Workspace", icon: "canvas", keywords: "canvas cards card summaries under titles alignment snap when dropping cards clear exited agents undo card movement vault board actions undo agents command center dock right rail canvas minimap minimap visibility map navigation overview mouse wheel zoom scroll pan left mouse drag select cards pan canvas board inventory open agent terminals exited agents open panels terminal cards workspace frames", description: "How the canvas reads, lands and remembers work." },
  { key: "agents", label: "Agents", group: "Workspace", icon: "accounts", keywords: "agents cli claude codex gemini account model sign-in detected setup fallback chain workspace launch active exited usage quota named accounts automatic detection", description: "CLI diagnostics, account usage and launch fallbacks." },
  { key: "automations", label: "Automations", group: "Workspace", icon: "automations", keywords: "automations guardrails loops schedules hang unresponsive approval permission policy if a command is not allowed if it stops responding new automation defaults saved automations active loops", description: "Inventory and defaults for new automated runs." },
  { key: "integrations", label: "Integrations", group: "Workspace", icon: "link", keywords: "integrations obsidian vault canvas bridge follow active note capabilities connected apps slack connector posting grants bot token", description: "Local app connections and Obsidian bridge state." },
  { key: "mobile", label: "Mobile", group: "Workspace", icon: "phone", keywords: "mobile phone pairing qr tailscale lan remote access triage approvals tokens revoke control watch", description: "Pair a phone for authenticated remote triage." },
  { key: "notifications", label: "Notifications", group: "Workspace", icon: "bell", keywords: "notifications alerts permission approvals returned work delegation bubbles history size browser alerts enable notifications system notifications notification center history clear granular", description: "When Siurana can interrupt you outside the canvas." },
  { key: "system", label: "System", group: "Support", icon: "monitor", keywords: "system daemon diagnostics updates app version restart connection copy report download report client mode desktop updates", description: "Daemon health, diagnostics and desktop updates." },
  { key: "data", label: "Data", group: "Support", icon: "memory", keywords: "data backup database snapshot export import restore settings json transfer portable backup portable settings file workspace folder board records large local artifacts interface preferences", description: "Portable backups, database recovery and settings transfer." },
  { key: "keyboard", label: "Keyboard", group: "Support", icon: "keyboard", keywords: "keyboard shortcuts keys command palette zoom undo terminal delete fit board gather loose windows close selected cards pop terminal edit customize reassign reset conflict", description: "Global board shortcuts available while the canvas has focus." },
];

type DatabaseSnapshotPreview = {
  format: string;
  schemaVersion: number;
  canvasId: string;
  fileSizeBytes: number;
  recoverableArtifactCount: number;
  integrityOk: boolean;
  tableCounts: Record<string, number | null>;
};



type BackupRestore = { source: string; destination: string } | { workspace: string; transcripts: number };

type BackupQueue = { destination: string | null; error?: string };
type WorkspaceLaunchOutcome = "ready" | "starting";

function BackupPackageControls({
  queue,
  setQueue,
  restore,
  setRestore,
}: {
  queue: BackupQueue | undefined;
  setQueue: (queue: BackupQueue) => void;
  restore: BackupRestore | null;
  setRestore: React.Dispatch<React.SetStateAction<BackupRestore | null>>;
}) {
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
    <div className="settings-backup">
      <div className="settings-row-group">
        <SettingsRow label="Portable backup" copy="Board records and terminal transcripts. Repositories, worktrees, linked files and vaults stay in place.">
          <div className="settings-inline-actions">
            <button className="glass settings-small-button" disabled={busy || pending !== null} onClick={() => void scheduleBackup()}>
              Schedule backup…
            </button>
            <button className="glass settings-small-button" disabled={busy} onClick={() => void chooseRestore()}>
              Restore backup…
            </button>
          </div>
        </SettingsRow>
        <SettingsRow label="Workspace folder" copy="Open an existing portable workspace in a separate window.">
          <button className="glass settings-small-button" disabled={busy} onClick={() => void openWorkspace()}>
            Open workspace folder…
          </button>
        </SettingsRow>
      </div>
      {pending && (
        <div className="settings-confirmation">
          <div role="status">Backup scheduled for <code>{pending}</code>. Quit Siurana and stop any canvasd process using this board, then reopen Siurana.</div>
          <button className="glass settings-small-button" disabled={busy} onClick={() => void cancelBackup()}>
            Cancel scheduled backup
          </button>
        </div>
      )}
      {restore && "source" in restore && (
        <div role="group" aria-label="Confirm backup restore" className="settings-confirmation">
          <div>Restore <code>{restore.source}</code> into <code>{restore.destination}</code>. Choose a separate folder without Siurana data to keep your current workspace intact. Use a backup you created for a trusted workspace.</div>
          <div className="settings-inline-actions">
            <button className="glass settings-small-button" disabled={busy} onClick={() => setRestore(null)}>
              Cancel backup restore
            </button>
            <button className="glass settings-small-button" disabled={busy} onClick={() => void confirmRestore()}>
              Restore to this folder
            </button>
          </div>
        </div>
      )}
      {restore && "workspace" in restore && (
        <div className="settings-confirmation">
          <div role="status">
            Board restored to <code>{restore.workspace}</code> with {restore.transcripts} terminal {restore.transcripts === 1 ? "transcript" : "transcripts"}.
          </div>
          <button className="glass settings-small-button" disabled={busy} onClick={() => void openWorkspace(restore.workspace)}>
            Open restored workspace
          </button>
        </div>
      )}
      {busy && !feedback && <div role="status" className="settings-note">Working…</div>}
      {(feedback ?? queue?.error) && (
        <div role="status" className="settings-feedback">{feedback ?? queue?.error}</div>
      )}
    </div>
  );
}

const SETTINGS_LAYOUT_REFERENCE_WIDTH = 680;
const SETTINGS_MIN_SCALE = 0.54;

function proportionalSettingsScale(width: number) {
  if (!width) return 1;
  return Math.max(SETTINGS_MIN_SCALE, Math.min(1, width / SETTINGS_LAYOUT_REFERENCE_WIDTH));
}

/** App settings — theme, terminal font, OS notifications, canvas
 * housekeeping, daemon link and editable keyboard shortcuts. */
export function SettingsPanel() {
  const theme = useBoard((s) => s.theme);
  const setTheme = useBoard((s) => s.setTheme);
  const termFont = useBoard((s) => s.termFont);
  const bumpFont = useBoard((s) => s.bumpFont);
  const activeBoard = useBoard((s) => s.activeBoard);
  const connected = useBoard((s) => s.connected);
  const connect = useBoard((s) => s.connect);
  const clearDone = useBoard((s) => s.clearDone);
  const undoMove = useBoard((s) => s.undoMove);
  const redoMove = useBoard((s) => s.redoMove);
  const moveHistory = useBoard((s) => s.moveHistory);
  const redoHistory = useBoard((s) => s.redoHistory);
  const panelSummaries = useBoard((s) => s.panelSummaries);
  const togglePanelSummaries = useBoard((s) => s.togglePanelSummaries);
  const snapAlign = useBoard((s) => s.snapAlign);
  const toggleSnapAlign = useBoard((s) => s.toggleSnapAlign);
  const minimapVisible = useBoard((s) => s.minimapVisible);
  const setMinimapVisible = useBoard((s) => s.setMinimapVisible);
  const zoomOnScroll = useBoard((s) => s.zoomOnScroll);
  const setZoomOnScroll = useBoard((s) => s.setZoomOnScroll);
  const leftDragAction = useBoard((s) => s.leftDragAction);
  const setLeftDragAction = useBoard((s) => s.setLeftDragAction);
  const agents = useBoard((s) => s.agents);
  const workspaces = useBoard((s) => s.workspaces);
  const panelNodes = useBoard((s) => s.panelNodes);
  const termNodes = useBoard((s) => s.termNodes);
  const vaultDir = useBoard((s) => s.vaultDir);
  const commandDockOpen = useBoard((s) => s.commandDockOpen);
  const setCommandDockOpen = useBoard((s) => s.setCommandDockOpen);
  const guardrails = useBoard((s) => s.guardrails);
  const setGuardrails = useBoard((s) => s.setGuardrails);
  const automations = useBoard((s) => s.automations);
  const loops = useBoard((s) => s.loops);
  const obsidianBridge = useBoard((s) => s.obsidianBridge);
  const obsidianFollow = useBoard((s) => s.obsidianFollow);
  const setObsidianFollow = useBoard((s) => s.setObsidianFollow);
  const notificationLog = useBoard((s) => s.notificationLog);
  const clearNotificationLog = useBoard((s) => s.clearNotificationLog);
  const notificationSystemApprovals = useBoard((s) => s.notificationSystemApprovals);
  const notificationSystemReturns = useBoard((s) => s.notificationSystemReturns);
  const notificationBubbles = useBoard((s) => s.notificationBubbles);
  const notificationHistoryLimit = useBoard((s) => s.notificationHistoryLimit);
  const setNotificationSystemApprovals = useBoard((s) => s.setNotificationSystemApprovals);
  const setNotificationSystemReturns = useBoard((s) => s.setNotificationSystemReturns);
  const setNotificationBubbles = useBoard((s) => s.setNotificationBubbles);
  const setNotificationHistoryLimit = useBoard((s) => s.setNotificationHistoryLimit);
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
  const [backupRestore, setBackupRestore] = useState<BackupRestore | null>(null);
  const settingsMeasureRef = useRef<HTMLDivElement>(null);
  const [settingsViewport, setSettingsViewport] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const element = settingsMeasureRef.current;
    if (!element) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      // `getBoundingClientRect` includes the canvas zoom transform; the
      // inverse-scaled layout needs untransformed CSS dimensions instead.
      const width = element.clientWidth;
      const height = element.clientHeight;
      setSettingsViewport((current) => (
        Math.abs(current.width - width) < 0.5 && Math.abs(current.height - height) < 0.5
          ? current
          : { width, height }
      ));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    schedule();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", schedule);
      return () => {
        if (frame) cancelAnimationFrame(frame);
        window.removeEventListener("resize", schedule);
      };
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);

  const settingsScale = proportionalSettingsScale(settingsViewport.width);
  const scaledSettingsLayoutStyle = settingsViewport.width && settingsViewport.height
    ? {
        flex: "0 0 auto",
        width: settingsViewport.width / settingsScale,
        height: settingsViewport.height / settingsScale,
        transform: `scale(${settingsScale})`,
      }
    : undefined;
  const databaseSnapshotPreview = inspectedSnapshot?.preview;
  const snapshotNoteCount = databaseSnapshotPreview?.tableCounts.notes ?? 0;
  const snapshotArtifactCount = databaseSnapshotPreview?.recoverableArtifactCount ?? 0;
  const recoverableItems = snapshotNoteCount + snapshotArtifactCount;
  const automationCount = Object.keys(automations).length;
  const activeLoopCount = Object.values(loops).filter((loop) => loop.enabled).length;
  const boardInventory = useMemo(() => {
    const boardAgents = Object.values(agents).filter((agent) => (agent.board_id ?? "main") === activeBoard);
    return {
      openAgents: boardAgents.filter((agent) => agent.status !== "exited").length,
      exitedAgents: boardAgents.filter((agent) => agent.status === "exited").length,
      panels: Object.keys(panelNodes[activeBoard] ?? {}).length,
      terminals: Object.keys(termNodes[activeBoard] ?? {}).length,
      workspaces: Object.values(workspaces).filter((workspace) => (workspace.board_id ?? "main") === activeBoard).length,
    };
  }, [activeBoard, agents, panelNodes, termNodes, workspaces]);
  const bridgeState = obsidianBridge?.state;
  const [localDataPath, setLocalDataPath] = useState<string | null>(null);
  const inDesktopApp = isTauri();
  const [activeSection, setActiveSection] = useState<SettingsSectionKey>("appearance");
  const requestedSettingsSection = useBoard((s) => s.settingsSectionRequest);
  const [settingsQuery, setSettingsQuery] = useState("");
  const normalizedSettingsQuery = settingsQuery.trim().toLowerCase();
  const visibleSettingsSections = useMemo(() => {
    if (!normalizedSettingsQuery) return SETTINGS_SECTIONS;
    return SETTINGS_SECTIONS.filter((section) => `${section.label} ${section.keywords}`.toLowerCase().includes(normalizedSettingsQuery));
  }, [normalizedSettingsQuery]);
  const activeSettingsSection = SETTINGS_SECTIONS.find((section) => section.key === activeSection) ?? SETTINGS_SECTIONS[0];
  const hasVisibleSettingsSections = visibleSettingsSections.length > 0;
  const settingsInstanceId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const settingsContentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!requestedSettingsSection) return;
    if (!SETTINGS_SECTIONS.some((section) => section.key === requestedSettingsSection.section)) return;
    setSettingsQuery("");
    setActiveSection(requestedSettingsSection.section as SettingsSectionKey);
  }, [requestedSettingsSection]);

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

  useEffect(() => {
    if (!normalizedSettingsQuery || visibleSettingsSections.length === 0) return;
    if (!visibleSettingsSections.some((section) => section.key === activeSection)) setActiveSection(visibleSettingsSections[0].key);
  }, [activeSection, normalizedSettingsQuery, visibleSettingsSections]);

  useEffect(() => {
    const content = settingsContentRef.current;
    if (content && typeof content.scrollTo === "function") content.scrollTo({ top: 0 });
    else if (content) content.scrollTop = 0;
  }, [activeSection]);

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
      <div className="settings-measure" ref={settingsMeasureRef}>
        <div className="settings-layout" style={scaledSettingsLayoutStyle}>
          <nav className="settings-nav" role="tablist" aria-label="Settings sections">
            {(["Workspace", "Support"] as SettingsGroup[]).map((group) => {
              const sections = visibleSettingsSections.filter((section) => section.group === group);
              if (!sections.length) return null;
              return (
                <div key={group} className="settings-nav-section">
                  <div className="settings-nav-group">{group}</div>
                  {sections.map((section) => (
                    <button
                      key={section.key}
                      type="button"
                      role="tab"
                      id={`${settingsInstanceId}-tab-${section.key}`}
                      aria-selected={hasVisibleSettingsSections && activeSection === section.key}
                      aria-controls={`${settingsInstanceId}-panel-${section.key}`}
                      className={`settings-tab${hasVisibleSettingsSections && activeSection === section.key ? " active" : ""}`}
                      onClick={() => setActiveSection(section.key)}
                    >
                      <Icon name={section.icon} size={14} />
                      <span>{section.label}</span>
                    </button>
                  ))}
                </div>
              );
            })}
            {visibleSettingsSections.length === 0 && <div className="settings-nav-empty">No matching settings</div>}
          </nav>

          <div className="settings-main">
            <div className="settings-search">
              <Icon name="search" size={14} />
              <input
                type="search"
                value={settingsQuery}
                aria-label="Search settings"
                placeholder="Search settings"
                onChange={(event) => setSettingsQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setSettingsQuery("");
                }}
              />
              {settingsQuery && (
                <button type="button" aria-label="Clear settings search" onClick={() => setSettingsQuery("")}>
                  <Icon name="x" size={12} />
                </button>
              )}
            </div>
            <div
              ref={settingsContentRef}
              className="settings-content"
              role={hasVisibleSettingsSections ? "tabpanel" : undefined}
              id={`${settingsInstanceId}-panel-${activeSection}`}
              aria-labelledby={hasVisibleSettingsSections ? `${settingsInstanceId}-tab-${activeSection}` : undefined}
            >
              <div className="settings-page">
                {hasVisibleSettingsSections && (
                  <header className="settings-page-head">
                    <h1>{activeSettingsSection.label}</h1>
                    <p>{activeSettingsSection.description}</p>
                  </header>
                )}
            {hasVisibleSettingsSections && activeSection === "appearance" && (
              <>
                <SettingsSection title="Theme" copy="Choose the canvas shell. The miniature board and the canvas itself both change immediately.">
                  <div className="settings-appearance-layout">
                    <div>
                      <div className="settings-subhead">Theme and colours</div>
                      <div className="settings-choice-grid">
                        {THEMES.map((t) => (
                          <button
                            key={t.key}
                            aria-pressed={theme === t.key}
                            aria-label={`Use ${t.label} theme`}
                            title={`Use ${t.label} theme`}
                            onClick={() => setTheme(t.key)}
                            className="glass settings-theme-choice"
                            style={{
                              "--settings-theme-bg": t.bg,
                              "--settings-theme-panel": t.panel,
                              "--settings-theme-ink": t.ink,
                            } as React.CSSProperties}
                          >
                            <span className="settings-theme-thumb" aria-hidden="true">
                              <span className="settings-theme-thumb-top" />
                              <span className="settings-theme-thumb-card"><i /><i /><i /></span>
                              <span className="settings-theme-thumb-chip" />
                            </span>
                            <span className="settings-theme-meta">
                              <span>{t.label}</span>
                              <small>{t.tone}</small>
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="settings-live-preview-wrap">
                      <div className="settings-subhead">Live preview</div>
                      <div className="settings-preview" aria-hidden="true">
                        <div className="settings-preview-topbar" />
                        <div className="settings-preview-rail"><span /><span /><span /></div>
                        <div className="settings-preview-card">
                          <span />
                          <strong />
                          <em />
                        </div>
                        <div className="settings-preview-secondary" />
                        <div className="settings-preview-mini" />
                      </div>
                    </div>
                  </div>
                </SettingsSection>
                <SettingsSection title="Terminal font" copy="Scale terminal text without changing the rest of the interface.">
                  <SettingsRow label="Terminal font size" copy="Applies to live terminals and terminal cards.">
                    <div className="settings-stepper">
                      <button aria-label="Decrease terminal font" className="glass" onClick={() => bumpFont(-1)} disabled={termFont <= 9}>−</button>
                      <span role="status" aria-label={`Terminal font ${termFont} pixels`} className="settings-stepper-value">{termFont}px</span>
                      <button aria-label="Increase terminal font" className="glass" onClick={() => bumpFont(1)} disabled={termFont >= 22}>+</button>
                    </div>
                  </SettingsRow>
                </SettingsSection>
              </>
            )}

            {hasVisibleSettingsSections && activeSection === "canvas" && (
              <>
                <SettingsSection title="Canvas behavior" copy="Small aids that change how cards read and land while you arrange work.">
                  <div className="settings-row-group">
                  <SettingsRow label="Card summaries under titles" copy="Show the current task preview beneath each agent title.">
                    <button
                      aria-label={`Card summaries ${panelSummaries ? "on" : "off"}`}
                      aria-pressed={panelSummaries}
                      className="glass settings-toggle"
                      onClick={() => togglePanelSummaries()}
                    >
                      {panelSummaries ? "on" : "off"}
                    </button>
                  </SettingsRow>
                  <SettingsRow label="Alignment snap when dropping cards" copy="Align nearby card edges while arranging the board.">
                    <button
                      aria-label={`Alignment snap ${snapAlign ? "on" : "off"}`}
                      aria-pressed={snapAlign}
                      className="glass settings-toggle"
                      onClick={() => toggleSnapAlign()}
                    >
                      {snapAlign ? "on" : "off"}
                    </button>
                  </SettingsRow>
                  <SettingsRow label="Command Center dock" copy="Reserve the right edge for live agents instead of opening Command Center as a floating panel.">
                    <button
                      aria-label={`Command Center dock ${commandDockOpen ? "on" : "off"}`}
                      aria-pressed={commandDockOpen}
                      className="glass settings-toggle"
                      onClick={() => setCommandDockOpen(!commandDockOpen)}
                    >
                      {commandDockOpen ? "on" : "off"}
                    </button>
                  </SettingsRow>
                  <SettingsRow label="Canvas minimap" copy="Show the bottom-right navigation map. Hiding it also frees that space for automatic panel placement.">
                    <button
                      aria-label={`Canvas minimap ${minimapVisible ? "on" : "off"}`}
                      aria-pressed={minimapVisible}
                      className="glass settings-toggle"
                      onClick={() => setMinimapVisible(!minimapVisible)}
                    >
                      {minimapVisible ? "on" : "off"}
                    </button>
                  </SettingsRow>
                  <SettingsRow label="Mouse wheel zoom" copy="Use the mouse wheel or trackpad scroll gesture to zoom the canvas instead of panning it.">
                    <button
                      aria-label={`Mouse wheel zoom ${zoomOnScroll ? "on" : "off"}`}
                      aria-pressed={zoomOnScroll}
                      className="glass settings-toggle"
                      onClick={() => setZoomOnScroll(!zoomOnScroll)}
                    >
                      {zoomOnScroll ? "on" : "off"}
                    </button>
                  </SettingsRow>
                  <SettingsRow label="Left mouse drag" copy="Choose whether dragging empty canvas selects cards or pans the board. Middle and right mouse drag pan empty canvas.">
                    <select
                      className="settings-select"
                      aria-label="Left mouse drag action"
                      value={leftDragAction}
                      onChange={(event) => setLeftDragAction(event.target.value as "select" | "pan")}
                    >
                      <option value="select">select cards</option>
                      <option value="pan">pan canvas</option>
                    </select>
                  </SettingsRow>
                  </div>
                </SettingsSection>
                <SettingsSection title="Board inventory" copy="Live counts for the board currently open in the canvas.">
                  <div className="settings-row-group">
                    <SettingsRow label="Open agent terminals" copy="Agents on this board whose terminal session has not exited.">
                      <span className="settings-value">{boardInventory.openAgents}</span>
                    </SettingsRow>
                    <SettingsRow label="Exited agents" copy="Finished agents still visible or recoverable on this board.">
                      <span className="settings-value">{boardInventory.exitedAgents}</span>
                    </SettingsRow>
                    <SettingsRow label="Open panels" copy="Floating panels currently open on this board.">
                      <span className="settings-value">{boardInventory.panels}</span>
                    </SettingsRow>
                    <SettingsRow label="Terminal cards" copy="Standalone terminal cards placed on this board.">
                      <span className="settings-value">{boardInventory.terminals}</span>
                    </SettingsRow>
                    <SettingsRow label="Workspace frames" copy="Project workspaces assigned to this board.">
                      <span className="settings-value">{boardInventory.workspaces}</span>
                    </SettingsRow>
                  </div>
                </SettingsSection>
                <SettingsSection title="Vault" copy="The mounted Obsidian vault available to panels and agents.">
                  <div className="settings-path" title={vaultDir || "no vault mounted"}>
                    {vaultDir || "No vault mounted — use the vault panel."}
                  </div>
                </SettingsSection>
                <SettingsSection title="Board actions" copy="Housekeeping for this board only.">
                  <div className="settings-row-group">
                  <SettingsRow label="Exited agents" copy="Forget agents that already finished on this board.">
                    <button
                      aria-label="Clear exited agents on this board"
                      className="glass settings-small-button"
                      disabled={!connected}
                      title={connected ? "Forget exited agents on this board" : "Reconnect to the daemon before clearing exited agents"}
                      onClick={() => setCleared(clearDone())}
                    >
                      {cleared == null ? "clear exited agents" : cleared > 0 ? `cleared ${cleared} exited` : "no exited agents"}
                    </button>
                  </SettingsRow>
                  <SettingsRow label="Undo/redo layout changes" copy="Step back or reapply card moves, resizes, and gathers without overwriting concurrent changes.">
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        className="glass settings-small-button"
                        disabled={!moveHistory.length}
                        onClick={() => undoMove()}
                      >
                        undo layout{moveHistory.length ? ` (${moveHistory.length})` : ""}
                      </button>
                      <button
                        className="glass settings-small-button"
                        disabled={!redoHistory.length}
                        onClick={() => redoMove()}
                      >
                        redo layout{redoHistory.length ? ` (${redoHistory.length})` : ""}
                      </button>
                    </div>
                  </SettingsRow>
                  </div>
                </SettingsSection>
              </>
            )}

            {hasVisibleSettingsSections && activeSection === "agents" && <AgentCliSettings />}

            {hasVisibleSettingsSections && activeSection === "automations" && (
              <>
                <SettingsSection title="Run inventory" copy="What is already configured on this canvas.">
                  <div className="settings-row-group">
                    <SettingsRow label="Saved automations" copy="Reusable agent runs created from the Automations panel.">
                      <span className="settings-value">{automationCount}</span>
                    </SettingsRow>
                    <SettingsRow label="Active loops" copy="Enabled autopilot loops currently able to fire.">
                      <span className="settings-value">{activeLoopCount}</span>
                    </SettingsRow>
                  </div>
                </SettingsSection>
                <SettingsSection title="New automation defaults" copy="Used to seed newly created automations. Saved runs keep the concrete policy they were created with.">
                  <div className="settings-row-group">
                    {GUARDRAIL_ROWS.map((row) => (
                      <SettingsRow key={row.key} label={row.label} copy={row.copy}>
                        <select
                          aria-label={row.label}
                          className="settings-select"
                          value={guardrails[row.key]}
                          onChange={(event) => setGuardrails({ [row.key]: event.target.value } as Partial<Guardrails>)}
                        >
                          {row.options.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                        </select>
                      </SettingsRow>
                    ))}
                  </div>
                </SettingsSection>
                <SettingsSection title="Automation behavior" copy="How these defaults are enforced.">
                  <div className="settings-row-group">
                    <SettingsRow label="Existing schedules" copy="Changing these defaults does not rewrite automations that were already saved.">
                      <span className="settings-value">explicit policy</span>
                    </SettingsRow>
                    <SettingsRow label="Operator approvals" copy="Guardrails can pause risky commands instead of letting agents continue unattended.">
                      <span className="settings-value">local policy</span>
                    </SettingsRow>
                  </div>
                </SettingsSection>
              </>
            )}

            {hasVisibleSettingsSections && activeSection === "integrations" && (
              <>
                <SettingsSection title="Obsidian" copy="The local vault and official-app bridge available to this canvas.">
                  <div className="settings-row-group">
                    <SettingsRow label="Obsidian vault" copy="Mounted vault used by notes, artifacts, memory and pinned markdown cards.">
                      <span className="settings-value">{vaultDir ? "mounted" : "not mounted"}</span>
                    </SettingsRow>
                    <SettingsRow label="Canvas Bridge" copy={bridgeState?.activeFile ? `Active note: ${bridgeState.activeFile}` : "Reports plugin health, capabilities and the active note from the official Obsidian app."}>
                      <span className="settings-value">
                        {!vaultDir
                          ? "no vault"
                          : obsidianBridge?.installed
                            ? bridgeState
                              ? `connected${bridgeState.version ? ` v${bridgeState.version}` : ""}`
                              : "waiting for app"
                            : "not installed"}
                      </span>
                    </SettingsRow>
                    <SettingsRow label="Follow Obsidian note changes" copy="When enabled, switching notes in the official Obsidian app updates the vault reader here.">
                      <button
                        aria-label={`Follow Obsidian note changes ${obsidianFollow ? "on" : "off"}`}
                        aria-pressed={obsidianFollow}
                        className="glass settings-toggle"
                        onClick={() => setObsidianFollow(!obsidianFollow)}
                      >
                        {obsidianFollow ? "on" : "off"}
                      </button>
                    </SettingsRow>
                  </div>
                  <div className="settings-path" title={vaultDir || "no vault mounted"}>
                    {vaultDir || "No vault mounted — open or register one from the Vault panel."}
                  </div>
                </SettingsSection>
                <SettingsSection title="Connected apps" copy="External services that agents can use only through daemon-side grants.">
                  <ConnectorSettings key={activeBoard} />
                </SettingsSection>
                <SettingsSection title="Bridge capabilities" copy="What the official Obsidian plugin reported most recently.">
                  <div className="settings-row-group">
                    <SettingsRow label="Vault events" copy="File changes can flow from Obsidian into the canvas.">
                      <span className="settings-value">{bridgeState?.capabilities?.includes("events") ? "available" : "unknown"}</span>
                    </SettingsRow>
                    <SettingsRow label="Graph sync" copy="Backlinks and graph data can be mirrored into the vault panel.">
                      <span className="settings-value">{obsidianBridge?.graph ? `${obsidianBridge.graph.nodes.length} notes` : "not synced"}</span>
                    </SettingsRow>
                    <SettingsRow label="Command outbox" copy="Queued note commands waiting for the official app to acknowledge.">
                      <span className="settings-value">{obsidianBridge?.outbox.length ?? 0}</span>
                    </SettingsRow>
                  </div>
                </SettingsSection>
              </>
            )}

            {hasVisibleSettingsSections && activeSection === "mobile" && (
              <SettingsSection title="Phone triage" copy="QR pairing uses scoped, expiring, revocable canvasd tokens. The URL fragment keeps the credential out of the document request and referrer chain.">
                <MobilePairingPanel />
              </SettingsSection>
            )}

            {hasVisibleSettingsSections && activeSection === "notifications" && (
              <>
              <SettingsSection title="System notifications" copy="Siurana pings you when an agent needs approval or a delegation returns while this tab is in the background.">
                <SettingsRow label="Browser alerts" copy="Approvals and returned delegations can notify you while this tab is in the background.">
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
                        ? "enabled"
                        : perm === "denied"
                          ? "blocked"
                          : "enable alerts"}
                  </button>
                </SettingsRow>
                <div className="settings-row-group">
                  <SettingsRow label="Approval alerts" copy="System notification when an agent holds a command for your approval.">
                    <button
                      aria-label={`Approval alerts ${notificationSystemApprovals ? "on" : "off"}`}
                      aria-pressed={notificationSystemApprovals}
                      className="glass settings-toggle"
                      onClick={() => setNotificationSystemApprovals(!notificationSystemApprovals)}
                    >
                      {notificationSystemApprovals ? "on" : "off"}
                    </button>
                  </SettingsRow>
                  <SettingsRow label="Returned work alerts" copy="System notification when delegated work returns for review.">
                    <button
                      aria-label={`Returned work alerts ${notificationSystemReturns ? "on" : "off"}`}
                      aria-pressed={notificationSystemReturns}
                      className="glass settings-toggle"
                      onClick={() => setNotificationSystemReturns(!notificationSystemReturns)}
                    >
                      {notificationSystemReturns ? "on" : "off"}
                    </button>
                  </SettingsRow>
                </div>
                {!supported && <div className="settings-note">Browser notifications are not available in this environment.</div>}
                {perm === "denied" && supported && <div className="settings-note">Notifications are blocked by the browser. Enable them in the browser site settings.</div>}
              </SettingsSection>
              <SettingsSection title="Notification center" copy="Recent events stay reviewable in Inbox even after their bubbles disappear.">
                <div className="settings-row-group">
                  <SettingsRow label="Notification bubbles" copy="Show transient bubbles on the canvas. Inbox history keeps recording events while bubbles are off.">
                    <button
                      aria-label={`Notification bubbles ${notificationBubbles ? "on" : "off"}`}
                      aria-pressed={notificationBubbles}
                      className="glass settings-toggle"
                      onClick={() => setNotificationBubbles(!notificationBubbles)}
                    >
                      {notificationBubbles ? "on" : "off"}
                    </button>
                  </SettingsRow>
                  <SettingsRow label="History size" copy="How many recent notification events remain available in each canvas's Inbox.">
                    <select
                      className="settings-select"
                      aria-label="Notification history size"
                      value={notificationHistoryLimit}
                      onChange={(event) => setNotificationHistoryLimit(Number(event.target.value) as NotificationHistoryLimit)}
                    >
                      {NOTIFICATION_HISTORY_LIMITS.map((limit) => <option key={limit} value={limit}>{limit} events</option>)}
                    </select>
                  </SettingsRow>
                  <SettingsRow label="Recent notifications" copy={`Stored for this canvas in browser storage, newest last, capped at ${notificationHistoryLimit} entries.`}>
                    <span className="settings-value">{notificationLog.length} saved</span>
                  </SettingsRow>
                  <SettingsRow label="Clear notification history" copy="Removes the saved Inbox feed for this canvas. Pending approvals and returned work are not affected.">
                    <button
                      className="glass settings-small-button"
                      disabled={notificationLog.length === 0}
                      onClick={() => clearNotificationLog()}
                    >
                      clear history
                    </button>
                  </SettingsRow>
                </div>
              </SettingsSection>
              </>
            )}

            {hasVisibleSettingsSections && activeSection === "system" && (
              <>
                <SettingsSection title="Daemon" copy="The local canvasd process drives agents, terminals and board state.">
                  <div className="settings-status">
                    <span className="settings-status-dot" style={{ background: connected ? "var(--cv-edge-active)" : "var(--cv-blocked)" }} />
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
                <SettingsSection title="Runtime" copy="The client environment currently showing this board.">
                  <SettingsRow label="Client mode" copy="Desktop builds can use native backup, restore and updater actions.">
                    <span className="settings-value">{inDesktopApp ? "desktop app" : "browser client"}</span>
                  </SettingsRow>
                </SettingsSection>
                <SettingsSection title="Diagnostics" copy="Local-only counts, environment and up to 40 recent captured errors. URLs never include query strings or fragments; token-shaped text is redacted. Nothing is uploaded.">
                  <SettingsRow label="Diagnostics report" copy="Copy it into an issue or save it as a local JSON file.">
                    <div className="settings-inline-actions">
                      <button aria-label="Copy diagnostics report" className="glass settings-small-button" onClick={() => void copyDiagnostics()}>
                        copy report
                      </button>
                      <button aria-label="Download diagnostics report" className="glass settings-small-button" onClick={() => void downloadDiagnostics()}>
                        download report
                      </button>
                    </div>
                  </SettingsRow>
                  {diagnosticsFeedback && <div role="status" className="settings-feedback">{diagnosticsFeedback}</div>}
                </SettingsSection>
                {inDesktopApp && (
                  <SettingsSection title="App updates" copy="Signed desktop builds are checked on demand.">
                    <UpdateControls />
                  </SettingsSection>
                )}
              </>
            )}

            {hasVisibleSettingsSections && activeSection === "data" && (
              <>
                <SettingsSection title="Storage model" copy="What Siurana stores locally, and where each kind of state lives.">
                  <div className="settings-row-group">
                    <SettingsRow label="Board records" copy="Boards, agents, tasks, notes and connector metadata.">
                      <span className="settings-value">.canvas/board.db</span>
                    </SettingsRow>
                    <SettingsRow label="Large local artifacts" copy="Terminal transcripts, repositories, worktrees and vault files.">
                      <span className="settings-value">outside the database</span>
                    </SettingsRow>
                    <SettingsRow label="Interface preferences" copy="Theme, panel preferences and other portable cv-* settings.">
                      <span className="settings-value">browser storage</span>
                    </SettingsRow>
                  </div>
                </SettingsSection>
                {recoveryBackupFile && (
                  <SettingsSection title="Recovered database" copy="A damaged database was preserved instead of overwritten.">
                    <div className="settings-note">Kept at <code>.canvas/{recoveryBackupFile}</code> inside the board folder.</div>
                  </SettingsSection>
                )}
                {inDesktopApp && (
                  <>
                    <SettingsSection title="Backup package" copy="Save or restore board records and terminal transcripts as a portable package.">
                      <BackupPackageControls queue={backupQueue} setQueue={setBackupQueue} restore={backupRestore} setRestore={setBackupRestore} />
                    </SettingsSection>
                    <SettingsSection title="Database snapshot" copy="Inspect, export or restore local board records. Terminal transcripts, repositories, worktrees, vault files, CLI credentials and visual settings live separately.">
                      <div className="settings-row-group">
                        <SettingsRow label="Snapshot file" copy="Export a point-in-time SQLite copy or inspect one before recovering content.">
                          <div className="settings-inline-actions">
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
                        </SettingsRow>
                        <SettingsRow label="Live database" copy="Uninstalling the app does not remove this folder.">
                          <span className="settings-value">{localDataPath ? "located" : "loading…"}</span>
                        </SettingsRow>
                      </div>
                      <div className="settings-path" title={localDataPath || "loading local data location"}>
                        {localDataPath || "Loading local data location…"}
                      </div>
                      {restorePending && (
                        <div className="settings-confirmation">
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
                            <div role="group" aria-label="Confirm database restore" className="settings-confirmation">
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
                  <SettingsRow label="Portable settings file" copy="Export or import the cv-* preferences stored in this browser or desktop app.">
                    <div className="settings-inline-actions">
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
                  </SettingsRow>
                  {importFeedback && <div role="status" className="settings-feedback">{importFeedback}</div>}
                </SettingsSection>
              </>
            )}

            {hasVisibleSettingsSections && activeSection === "keyboard" && (
              <>
                <KeybindingSettings />
                <SettingsSection title="Fixed shortcuts" copy="These low-level canvas keys remain fixed in this version.">
                  <div className="settings-shortcut-groups">
                    {SHORTCUT_GROUPS.map((group) => (
                      <section key={group.title} className="settings-shortcut-group" aria-label={group.title}>
                        <h3>{group.title}</h3>
                        <div className="settings-shortcut-list">
                          {group.shortcuts.map((shortcut) => (
                            <div key={shortcut.action} className="settings-shortcut">
                              <span className="settings-shortcut-action">{shortcut.action}</span>
                              <span className="settings-shortcut-keys">
                                {shortcut.keys.map((key) => <kbd key={key} className="settings-key">{key}</kbd>)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </section>
                    ))}
                  </div>
                </SettingsSection>
              </>
            )}
            {!hasVisibleSettingsSections && (
              <div className="settings-empty-results" role="status">
                No settings match “{settingsQuery}”.
              </div>
            )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
