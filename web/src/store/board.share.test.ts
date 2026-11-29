import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ shareArtifactPdf: vi.fn() }));

vi.mock("../lib/share", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/share")>()),
  shareArtifactPdf: mocks.shareArtifactPdf,
}));

import { ShareCapacityError } from "../lib/share";
import { useBoard } from "./board";

describe("thread share commands", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    useBoard.setState({
      activeBoard: "main",
      artifacts: {
        report: {
          artifact_id: "report",
          board_id: "main",
          kind: "report",
          title: "Quarterly report",
          text: "# Results",
          created_at: "2026-11-29T00:00:00Z",
        },
      },
      threadLog: [],
    });
  });

  it("replies when publishing fails because share storage is full", async () => {
    mocks.shareArtifactPdf.mockRejectedValue(new ShareCapacityError());

    useBoard.getState().threadSend("share quarterly report");

    await vi.waitFor(() => {
      expect(useBoard.getState().threadLog.at(-1)).toEqual({
        role: "thread",
        text: "share storage is full — restart Canvas to clear temporary links",
      });
    });
  });

  it("still returns a published link when clipboard access is unavailable", async () => {
    mocks.shareArtifactPdf.mockResolvedValue("http://127.0.0.1:50123/share/test");

    useBoard.getState().threadSend("publish quarterly report");

    await vi.waitFor(() => {
      expect(useBoard.getState().threadLog.at(-1)).toEqual({
        role: "thread",
        text: "published \"Quarterly report\" → http://127.0.0.1:50123/share/test (live while the app runs)",
      });
    });
  });
});
