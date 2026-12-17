import { describe, expect, it } from "vitest";
import { buildPlanHtml, planExportFilename, type PlanExportTask } from "./planExport";
import type { SnapshotArtifact } from "../daemon/client";

const task: PlanExportTask = {
  id: 7,
  board_id: "main",
  workspace_id: "ws-1",
  task_key: "EVIDENCE-7",
  title: "Ship <script>alert(1)</script> export",
  brief: "Brief with **markdown** and <img src=x onerror=alert(1)>",
  state: "review",
  autonomy: "stop_before",
  priority: 3,
  agent_id: "agent-1",
  pending_question: "Approve <release>?",
  finish_summary: null,
  rejected_reason: null,
  created_by: "operator",
  created_at: "2026-12-17T10:00:00Z",
  updated_at: "2026-12-17T11:00:00Z",
  depends_on: [3],
  blocked_by: [3],
  ready: false,
  artifact_ids: ["artifact-image", "artifact-text"],
  events: [{ id: 1, task_id: 7, kind: "note", actor: "agent:worker", body: "done <b>bold</b>", created_at: "2026-12-17T11:01:00Z" }],
};

const upstream: PlanExportTask = {
  ...task,
  id: 3,
  task_key: "BASE-3",
  title: "Base work",
  state: "done",
  depends_on: [],
  blocked_by: [],
  artifact_ids: [],
  events: [],
};

const artifacts: Record<string, SnapshotArtifact> = {
  "artifact-image": {
    artifact_id: "artifact-image",
    board_id: "main",
    agent_id: "agent-1",
    agent_name: "Worker <One>",
    kind: "screenshot",
    title: "Capture <svg>",
    created_at: "2026-12-17T11:00:00Z",
    mime: "image/png",
    has_blob: true,
  },
  "artifact-text": {
    artifact_id: "artifact-text",
    board_id: "main",
    kind: "note",
    title: "Text evidence",
    text: "artifact text with <script>alert(2)</script>",
    created_at: "2026-12-17T11:00:00Z",
  },
};

function htmlFor(evidenceAssets: Record<string, string> = {}) {
  return buildPlanHtml({
    boardId: "main",
    boardName: "Main board",
    tasks: [task, upstream],
    artifacts,
    agents: { "agent-1": { name: "Worker <One>" } },
    workspaces: { "ws-1": { name: "Workspace <A>" } },
    evidenceAssets,
    generatedAt: new Date("2026-12-17T12:00:00Z"),
  });
}

describe("buildPlanHtml", () => {
  it("escapes user-controlled plan, evidence and audit content", () => {
    const html = htmlFor();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).not.toContain("<script>alert(2)</script>");
    expect(html).toContain("Ship &lt;script&gt;alert(1)&lt;/script&gt; export");
    expect(html).toContain("done &lt;b&gt;bold&lt;/b&gt;");
    expect(html).toContain("Workspace &lt;A&gt;");
    expect(html).toContain("Worker &lt;One&gt;");
  });

  it("embeds trusted image evidence and dependency context", () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const html = htmlFor({ "artifact-image": dataUrl });
    expect(html).toContain(`src="${dataUrl}"`);
    expect(html).toContain("BASE-3 — Base work");
    expect(html).toContain("Audit trail · 1");
    expect(html).toContain("Dependency graph");
    expect(html).toContain('href="#task-7"');
    expect(html).toContain('id="task-7"');
    expect(html).toContain('class="dependency-link" href="#task-3"');
    expect(html).toContain("no scripts");
  });

  it("does not embed malformed image data URLs", () => {
    const html = htmlFor({ "artifact-image": "data:text/html;base64,PHNjcmlwdD4=" });
    expect(html).not.toContain("data:text/html");
    expect(html).toContain("Image bytes are unavailable in this export.");
  });

  it("creates safe deterministic filenames", () => {
    expect(planExportFilename("main board/é", new Date("2026-12-17T12:34:56Z"))).toBe("agent-canvas-plan-main-board-2026-12-17-12-34-56.html");
  });
});
