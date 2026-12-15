import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildDiagnosticsReport,
  clearDiagnosticEventsForTests,
  diagnosticEvents,
  recordDiagnosticError,
  redactDiagnosticText,
} from "./diagnostics";

describe("diagnostics", () => {
  beforeEach(() => clearDiagnosticEventsForTests());

  it("redacts token-shaped text before it can be exported", () => {
    const text = redactDiagnosticText(
      "failed https://canvas.local/ws?token=abc123#token=secret Bearer bearer-token xoxb-123-456 ya29.oauth-token ghp_12345678901234567890 github_pat_12345678901234567890 sk-proj-12345678901234567890 AIza12345678901234567890123456789012345",
    );
    expect(text).not.toContain("abc123");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("bearer-token");
    expect(text).not.toContain("xoxb-123-456");
    expect(text).not.toContain("oauth-token");
    expect(text).not.toContain("ghp_12345678901234567890");
    expect(text).not.toContain("github_pat_12345678901234567890");
    expect(text).not.toContain("sk-proj-12345678901234567890");
    expect(text).not.toContain("AIza12345678901234567890123456789012345");
    expect(text).toContain("[redacted]");
  });

  it("keeps a bounded local error buffer with component stacks", () => {
    for (let i = 0; i < 45; i++) recordDiagnosticError("test", new Error(`error ${i}`), "at Panel");
    const events = diagnosticEvents();
    expect(events).toHaveLength(40);
    expect(events[0].message).toBe("error 5");
    expect(events.at(-1)?.message).toBe("error 44");
    expect(events.at(-1)?.componentStack).toBe("at Panel");
  });

  it("builds a user-initiated report without URL query strings or fragments", () => {
    history.pushState(null, "", "/board?token=secret#token=secret");
    recordDiagnosticError("panel:settings", new Error("failed with Bearer secret-token"));
    const report = JSON.parse(buildDiagnosticsReport({
      appMode: "web",
      connected: true,
      canvasId: "canvas-1",
      activeBoard: "main",
      boardCount: 2,
      agentCount: 3,
      panelCount: 4,
      notificationCount: 5,
    }));
    expect(report.format).toBe("siurana-diagnostics");
    expect(report.environment.appVersion).toBeTruthy();
    expect(report.environment.location).not.toContain("token=secret");
    expect(report.environment.location).not.toContain("#");
    expect(report.environment.summary).toMatchObject({ appMode: "web", connected: true, agentCount: 3, panelCount: 4 });
    expect(report.events).toHaveLength(1);
    expect(report.events[0].message).not.toContain("secret-token");
    expect(report.events[0].message).toContain("Bearer [redacted]");
  });

  it("persists the bounded buffer across a reload in the same tab", async () => {
    recordDiagnosticError("panel:settings", new Error("before reload"));
    expect(sessionStorage.getItem("siurana-diagnostics-v1")).toContain("before reload");

    vi.resetModules();
    const fresh = await import("./diagnostics");
    expect(fresh.diagnosticEvents().map((event) => event.message)).toContain("before reload");
    fresh.recordDiagnosticError("app", new Error("after reload"));
    expect(fresh.diagnosticEvents().map((event) => event.message)).toEqual(["before reload", "after reload"]);
  });

});
