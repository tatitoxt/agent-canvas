import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsPanel } from "./SettingsPanel";
import { useBoard } from "../store/board";

const desktop = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
  open: vi.fn(),
  save: vi.fn(),
}));
vi.mock("../daemon/tauriClient", async (importActual) => ({
  ...await importActual<typeof import("../daemon/tauriClient")>(),
  isTauri: desktop.isTauri,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: desktop.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: desktop.open, save: desktop.save }));

const snapshot = "/backups/board.db";
const backup = "/backups/board.tar";
const workspace = "/workspaces/restored";
let host: HTMLDivElement;
let root: Root;
let pending: boolean;
let pendingBackup: string | null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  pending = false;
  pendingBackup = null;
  desktop.isTauri.mockReset().mockReturnValue(true);
  desktop.open.mockReset().mockResolvedValue(snapshot);
  desktop.save.mockReset().mockResolvedValue(backup);
  desktop.invoke.mockReset().mockImplementation(async (command: string, args?: { destination: string }) => {
    switch (command) {
      case "local_data_location":
        return "/workspace/.canvas/board.db";
      case "database_restore_pending":
        return pending;
      case "inspect_database_snapshot":
        return {
          format: "agent-canvas-sqlite-snapshot",
          schemaVersion: 18,
          canvasId: "snapshot-canvas",
          fileSizeBytes: 1024,
          recoverableArtifactCount: 1,
          integrityOk: true,
          tableCounts: { boards: 1, notes: 1 },
        };
      case "schedule_database_restore":
        pending = true;
        return;
      case "cancel_database_restore":
        pending = false;
        return;
      case "backup_export_pending":
        return pendingBackup;
      case "schedule_backup_export":
        pendingBackup = args?.destination ?? null;
        return;
      case "cancel_backup_export":
        pendingBackup = null;
        return;
      case "restore_backup_package":
        return 2;
      case "open_backup_workspace":
        return;
      case "write_diagnostics_report":
        return;
      default:
        throw new Error(`Unexpected command ${command}`);
    }
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  useBoard.setState({ settingsSectionRequest: null });
  host.remove();
  vi.unstubAllGlobals();
});

function button(text: string) {
  return [...host.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.trim() === text || candidate.getAttribute("aria-label") === text,
  );
}

async function click(text: string) {
  const target = button(text);
  expect(target).toBeDefined();
  await act(async () => {
    target!.click();
    await vi.dynamicImportSettled();
  });
}

async function renderSettings() {
  await act(async () => root.render(<SettingsPanel />));
  await act(async () => vi.dynamicImportSettled());
}

async function fillSearch(value: string) {
  const input = host.querySelector<HTMLInputElement>("input[aria-label='Search settings']");
  expect(input).toBeDefined();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.dynamicImportSettled();
  });
}

it("requires confirmation before scheduling, then reloads and cancels the pending restore", async () => {
  await renderSettings();
  await click("Data");
  await click("Inspect database snapshot");
  expect(button("Recover board content")).toBeDefined();
  expect(button("Schedule restore")).toBeUndefined();

  await click("Restore database…");
  expect(host.textContent).toContain("save a rollback copy");
  await click("Keep current database");
  expect(desktop.invoke.mock.calls.some(([command]) => command === "schedule_database_restore")).toBe(false);

  await click("Restore database…");
  await click("Schedule restore");
  expect(desktop.invoke).toHaveBeenCalledWith("schedule_database_restore", { path: snapshot, canvasId: "snapshot-canvas" });
  expect(host.textContent).toContain("Database restore scheduled");

  act(() => root.render(null));
  await renderSettings();
  await click("Data");
  expect(button("Restore database…")).toBeUndefined();
  await click("Cancel scheduled restore");
  expect(desktop.invoke).toHaveBeenCalledWith("cancel_database_restore");
  expect(host.textContent).toContain("Scheduled restore canceled");
  expect(button("Cancel scheduled restore")).toBeUndefined();
});

it("queues an archive export and allows cancellation after reopening Settings", async () => {
  await renderSettings();
  await click("Data");
  await click("Schedule backup…");
  expect(desktop.save).toHaveBeenCalledWith(expect.objectContaining({
    defaultPath: expect.stringMatching(/\.tar$/),
    filters: [{ name: "Canvas backup package", extensions: ["tar"] }],
  }));
  expect(desktop.invoke).toHaveBeenCalledWith("schedule_backup_export", { destination: backup });
  expect(host.textContent).toContain(`Backup scheduled for ${backup}`);
  expect(host.textContent).toContain("then reopen Siurana");
  expect(button("Schedule backup…")?.disabled).toBe(true);

  act(() => root.render(null));
  await renderSettings();
  await click("Data");
  expect(host.textContent).toContain(`Backup scheduled for ${backup}`);
  await click("Cancel scheduled backup");
  expect(desktop.invoke).toHaveBeenCalledWith("cancel_backup_export");
  expect(host.textContent).toContain("Scheduled backup canceled.");
  expect(button("Schedule backup…")?.disabled).toBe(false);
});

it("confirms both paths before restoring an archive and opens only on request", async () => {
  await renderSettings();
  await click("Data");
  desktop.open
    .mockResolvedValueOnce(backup).mockResolvedValueOnce(workspace)
    .mockResolvedValueOnce(backup).mockResolvedValueOnce(workspace);
  await click("Restore backup…");
  expect(desktop.open.mock.calls[1][0]).toMatchObject({ directory: true });
  expect(host.textContent).toContain(`Restore ${backup} into ${workspace}`);
  expect(desktop.invoke).not.toHaveBeenCalledWith("restore_backup_package", expect.anything());
  await click("Cancel backup restore");
  expect(button("Restore to this folder")).toBeUndefined();
  expect(desktop.invoke).not.toHaveBeenCalledWith("restore_backup_package", expect.anything());

  await click("Restore backup…");
  await click("Restore to this folder");
  expect(desktop.invoke).toHaveBeenCalledWith("restore_backup_package", { source: backup, destination: workspace });
  expect(host.textContent).toContain(`Board restored to ${workspace} with 2 terminal transcripts.`);
  expect(desktop.invoke).not.toHaveBeenCalledWith("open_backup_workspace", expect.anything());
  await click("Canvas");
  await click("Data");
  expect(host.textContent).toContain(`Board restored to ${workspace} with 2 terminal transcripts.`);
  await click("Open restored workspace");
  expect(desktop.invoke).toHaveBeenCalledWith("open_backup_workspace", { workspace });

  desktop.invoke.mockClear();
  act(() => root.render(null));
  await renderSettings();
  await click("Data");
  desktop.open.mockResolvedValueOnce(workspace);
  await click("Open workspace folder…");
  expect(desktop.invoke).toHaveBeenCalledWith("open_backup_workspace", { workspace });
  expect(host.textContent).toContain("The workspace is still starting.");
});

it("waits for the new window to load before confirming the workspace opened", async () => {
  await renderSettings();
  await click("Data");
  desktop.open.mockResolvedValueOnce(workspace);
  let finishLaunch!: (outcome: "ready") => void;
  desktop.invoke.mockImplementationOnce(() => new Promise<"ready">((resolve) => {
    finishLaunch = resolve;
  }));

  await click("Open workspace folder…");
  expect(host.textContent).toContain("Opening the workspace…");
  expect(host.textContent).not.toContain("Workspace opened in a new window.");
  expect(button("Open workspace folder…")?.disabled).toBe(true);
  await click("Open workspace folder…");
  expect(desktop.invoke.mock.calls.filter(([command]) => command === "open_backup_workspace")).toEqual([
    ["open_backup_workspace", { workspace }],
  ]);

  await act(async () => finishLaunch("ready"));
  expect(host.textContent).toContain("Workspace opened in a new window.");
  expect(button("Open workspace folder…")?.disabled).toBe(false);
});

it("keeps native backup and restore controls out of the browser", async () => {
  desktop.isTauri.mockReturnValue(false);
  await renderSettings();
  await click("Data");
  expect(button("Inspect database snapshot")).toBeUndefined();
  expect(button("Schedule backup…")).toBeUndefined();
  expect(button("Restore backup…")).toBeUndefined();
  expect(button("Open workspace folder…")).toBeUndefined();
  expect(desktop.invoke).not.toHaveBeenCalled();
});

it("copies a redacted local diagnostics report from Settings", async () => {
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  history.pushState(null, "", "/settings?token=secret#token=secret");
  await renderSettings();
  await click("System");
  await click("Copy diagnostics report");
  expect(writeText).toHaveBeenCalledOnce();
  const report = JSON.parse(writeText.mock.calls[0][0]);
  expect(report.format).toBe("siurana-diagnostics");
  expect(report.environment.location).not.toContain("token=secret");
  expect(report.environment.location).not.toContain("#");
  expect(host.textContent).toContain("Copied diagnostics");
});

it("saves diagnostics through the native desktop save flow", async () => {
  const destination = "/tmp/siurana-diagnostics-native.json";
  desktop.save.mockResolvedValueOnce(destination);
  await renderSettings();
  await click("System");
  await click("Download diagnostics report");
  expect(desktop.save).toHaveBeenCalledWith(expect.objectContaining({
    defaultPath: expect.stringMatching(/^siurana-diagnostics-.*\.json$/),
    filters: [{ name: "Diagnostics report", extensions: ["json"] }],
  }));
  expect(desktop.invoke).toHaveBeenCalledWith("write_diagnostics_report", expect.objectContaining({ destination }));
  expect(host.textContent).toContain("Saved diagnostics");
});

it("does not claim a desktop diagnostics save when the dialog is canceled", async () => {
  desktop.save.mockResolvedValueOnce(null);
  await renderSettings();
  await click("System");
  await click("Download diagnostics report");
  expect(desktop.invoke).not.toHaveBeenCalledWith("write_diagnostics_report", expect.anything());
  expect(host.textContent).toContain("Diagnostics export canceled.");
  expect(host.textContent).not.toContain("Downloaded diagnostics");
});

it("opens a requested settings section directly and clears stale search filtering", async () => {
  await renderSettings();
  await fillSearch("theme");
  expect(button("Appearance")?.getAttribute("aria-selected")).toBe("true");
  await act(async () => {
    useBoard.getState().requestSettingsSection("mobile");
    await vi.dynamicImportSettled();
  });
  expect(button("Mobile")?.getAttribute("aria-selected")).toBe("true");
  expect(host.querySelector<HTMLInputElement>("input[aria-label='Search settings']")?.value).toBe("");
  expect(host.textContent).toContain("Phone triage");
});

it("finds sections by exact control names and clears stale controls for unmatched searches", async () => {
  await renderSettings();
  await fillSearch("card summaries");
  expect(button("Canvas")?.getAttribute("aria-selected")).toBe("true");
  expect(host.textContent).toContain("Card summaries under titles");

  await fillSearch("clear exited agents");
  expect(host.textContent).toContain("clear exited agents");

  await fillSearch("no such setting");
  expect(host.textContent).toContain("No settings match");
  expect(host.textContent).not.toContain("clear exited agents");
  expect(host.querySelectorAll("[role='tab']").length).toBe(0);
});

it("scopes settings tab ids when two cards are split open", async () => {
  await act(async () => root.render(<><SettingsPanel /><SettingsPanel /></>));
  await act(async () => vi.dynamicImportSettled());
  const ids = [...host.querySelectorAll("[role='tab']")].map((tab) => tab.id);
  expect(ids.length).toBeGreaterThan(1);
  expect(new Set(ids).size).toBe(ids.length);
  for (const tab of host.querySelectorAll("[role='tab']")) {
    const controls = tab.getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    expect(controls).toContain(tab.id.replace(/-tab-.*$/, ""));
  }
});
