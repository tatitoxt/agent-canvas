import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../daemon/tauriClient", () => ({ isTauri: () => true }));

const downloadAndInstall = vi.fn();
const checkMock = vi.fn();
vi.mock("@tauri-apps/plugin-updater", () => ({ check: () => checkMock() }));
const relaunchMock = vi.fn();
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: () => relaunchMock() }));

import { useUpdater } from "./updater";

describe("desktop updater store", () => {
  beforeEach(() => {
    useUpdater.setState({ status: { kind: "idle" } });
    checkMock.mockReset();
    downloadAndInstall.mockReset();
    relaunchMock.mockReset();
  });

  it("moves to up-to-date when no update is published", async () => {
    checkMock.mockResolvedValue(null);
    await useUpdater.getState().check();
    expect(useUpdater.getState().status).toEqual({ kind: "up-to-date" });
  });

  it("exposes version and notes when an update is available", async () => {
    checkMock.mockResolvedValue({ version: "1.2.3", body: "bug fixes", date: "2026-01-01", downloadAndInstall });
    await useUpdater.getState().check();
    const status = useUpdater.getState().status;
    expect(status.kind).toBe("available");
    if (status.kind === "available") {
      expect(status.version).toBe("1.2.3");
      expect(status.notes).toBe("bug fixes");
    }
  });

  it("accumulates download progress and ends ready to restart", async () => {
    downloadAndInstall.mockImplementation(async (onProgress) => {
      onProgress({ event: "Started", data: { contentLength: 100 } });
      onProgress({ event: "Progress", data: { chunkLength: 40 } });
      expect(useUpdater.getState().status).toEqual({ kind: "downloading", version: "1.2.3", received: 40, total: 100 });
      onProgress({ event: "Progress", data: { chunkLength: 60 } });
    });
    checkMock.mockResolvedValue({ version: "1.2.3", downloadAndInstall });
    await useUpdater.getState().check();
    await useUpdater.getState().install();
    expect(useUpdater.getState().status).toEqual({ kind: "ready", version: "1.2.3" });
  });

  it("does not install before an update check succeeds", async () => {
    await useUpdater.getState().install();
    expect(downloadAndInstall).not.toHaveBeenCalled();
    expect(useUpdater.getState().status.kind).toBe("idle");
  });

  it("surfaces check failures as errors", async () => {
    checkMock.mockRejectedValue(new Error("offline"));
    await useUpdater.getState().check();
    expect(useUpdater.getState().status).toEqual({ kind: "error", message: "offline" });
  });

  it("relaunch is invoked on restart once installed", async () => {
    await useUpdater.getState().restart();
    expect(relaunchMock).toHaveBeenCalledTimes(1);
  });
});
