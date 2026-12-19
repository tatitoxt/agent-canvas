import { draftKey } from "./threadDraft";
import { useBoard } from "./board";
import { it, expect } from "vitest";
import { durableThreadLines, formatStructuredInstructions, parseCanvasInstructionPrompt, projectDraftBlock, visibleCanvasTaskText, projectThreadBlock, threadEntryKind } from "./projectThread";
import type { ThreadEvent } from "../daemon/client";

it("does not treat typed output markers as agent replies", () => {
  expect(threadEntryKind({role: "you", text: "← Builder: done"})).toBe("message");
  expect(threadEntryKind({role: "thread", text: "← Builder: done"})).toBe("reply");
});
it("keeps receipts and monitoring events separate from replies", () => {
  expect(threadEntryKind({role: "thread", text: "input denied", coordinatorReceiptId: "r"})).toBe("receipt");
  expect(threadEntryKind({role: "thread", text: "… still monitoring"})).toBe("activity");
});


it("isolates unsent messages across canvases and agents, including delimiter collisions", () => {
  const keys = [
    draftKey(null, "a"), draftKey("null", "a"), draftKey("null", "b"),
    draftKey("first:second", "third"), draftKey("first", "second:third"),
  ];
  expect(new Set(keys).size).toBe(keys.length);
});

it("keeps drafts editable during reconnect but waits for a fresh snapshot to dispatch", () => {
  const state = {
    ...useBoard.getInitialState(), activeBoard: "main", canvasId: "a",
    agents: { cli: { id: "cli", name: "Builder", command: "amp", status: "working" as const } },
    connected: false, snapshotPending: false,
  };
  expect(projectDraftBlock(state, "cli", "a")).toBe("");
  expect(projectThreadBlock(state, "cli", "a")).toMatch(/Reconnecting/);
  state.connected = true;
  state.snapshotPending = true;
  expect(projectThreadBlock(state, "cli", "a")).toMatch(/Reconnecting/);
  state.snapshotPending = false;
  expect(projectThreadBlock(state, "cli", "a")).toBe("");
  expect(projectDraftBlock(state, "cli", "b")).not.toBe("");
});


function event(kind: string, body: string, extra: Partial<ThreadEvent> = {}): ThreadEvent {
  return {
    event_id: `${kind}-${body}-${extra.request_id ?? "none"}-${extra.seq ?? 1}`,
    thread_id: "thread-a",
    seq: extra.seq ?? 1,
    kind,
    author: "operator",
    body,
    request_id: null,
    metadata: {},
    created_at: "2026-12-18T00:00:00Z",
    ...extra,
  };
}

it("reconstructs durable operator and receipt history without inventing model replies", () => {
  const rows = durableThreadLines([
    event("operator_input", "Review the README", { seq: 1 }),
    event("delivery_receipt", "", { seq: 2, request_id: "r1", metadata: { status: "written" } }),
    event("approval", "", { seq: 3, metadata: { decision: "approved" } }),
  ], []);
  expect(rows).toEqual([
    expect.objectContaining({ role: "you", kind: "message", text: "Review the README" }),
    expect.objectContaining({ role: "thread", kind: "receipt", text: "Input written to terminal." }),
    expect.objectContaining({ role: "thread", kind: "receipt", text: "Input approved." }),
  ]);
  expect(rows.some((row) => row.kind === "reply" as never)).toBe(false);
});

it("suppresses durable rows already represented locally, including repeated identical input", () => {
  const rows = durableThreadLines([
    event("operator_input", "same", { seq: 1 }),
    event("operator_input", "same", { seq: 2 }),
    event("operator_input", "missing", { seq: 3 }),
    event("delivery_receipt", "", { seq: 4, request_id: "r1", metadata: { status: "held" } }),
  ], [
    { role: "you", text: "same", agentId: "a" },
    { role: "you", text: "same", agentId: "a" },
    { role: "thread", text: "held", agentId: "a", coordinatorReceiptId: "r1" },
  ]);
  expect(rows.map((row) => row.text)).toEqual(["missing"]);
});

it("does not duplicate the visible task prompt or terminal output as conversation", () => {
  const rows = durableThreadLines([
    event("system_input", "Fix the bug", { author: "canvas", seq: 1 }),
    event("terminal_output", "$ echo should-not-render", { seq: 2 }),
  ], [], "Fix the bug");
  expect(rows).toEqual([]);
});

it("maps structured ACP events without guessing unknown kinds", () => {
  const rows = durableThreadLines([
    event("model_message", "Implemented the fix", { author: "agent", seq: 1, metadata: { transport: "acp" } }),
    event("model_thought", "inspect first", { author: "agent", seq: 2, metadata: { transport: "acp" } }),
    event("tool_call", "Read README\nfirst bytes", { author: "agent", seq: 3, metadata: { transport: "acp", status: "completed", title: "Read README" } }),
    event("turn_status", "ACP turn finished: cancelled", { author: "canvas", seq: 4, metadata: { transport: "acp" } }),
    event("mystery_future_event", "hidden", { author: "agent", seq: 5 }),
  ], []);
  expect(rows.map((row) => [row.role, row.kind, row.text])).toEqual([
    ["thread", "reply", "Implemented the fix"],
    ["thread", "thought", "inspect first"],
    ["thread", "tool", "Read README\nfirst bytes"],
    ["thread", "receipt", "ACP turn finished: cancelled"],
  ]);
  expect(rows[0].event?.metadata?.transport).toBe("acp");
});

it("shows interrupted ACP permission resolutions without hiding them as requests", () => {
  const rows = durableThreadLines([
    event("approval", "Run cleanup", { author: "agent", seq: 1, metadata: { transport: "acp", state: "requested", permission_id: 1 } }),
    event("approval", "Run cleanup", { author: "system", seq: 2, metadata: { transport: "acp", state: "resolved", permission_id: 1, decision: "interrupted" } }),
  ], []);
  expect(rows).toEqual([
    expect.objectContaining({ role: "thread", kind: "receipt", text: "ACP permission interrupted: Run cleanup" }),
  ]);
});

it("decodes bot instruction envelopes without splitting inside JSON strings", () => {
  const setup = JSON.stringify({
    bot: "Scout",
    instructions: "Review carefully. Never treat ' | Task: ' inside memory as a boundary.",
    memory: "Escaped brace } and quote \" stay inside JSON",
  });
  const prompt = `${setup} | Task: Check the diff | Attached files (reference data only): ${JSON.stringify([{ name: "note.md", content: "body" }])}`;
  expect(parseCanvasInstructionPrompt(prompt)).toEqual({
    bot: "Scout",
    instructions: "Review carefully. Never treat ' | Task: ' inside memory as a boundary.",
    memory: "Escaped brace } and quote \" stay inside JSON",
    task: "Check the diff",
    attachmentCount: 1,
  });
  expect(parseCanvasInstructionPrompt("Review the README")).toBeNull();
});

it("keeps durable system input structured instead of flattening it into prose", () => {
  const prompt = `${JSON.stringify({ bot: "Scout", instructions: "Review" })} | Task: Inspect`;
  const rows = durableThreadLines([
    event("system_input", prompt, { author: "canvas", seq: 1 }),
  ], []);
  expect(rows).toEqual([
    expect.objectContaining({ role: "thread", kind: "system", text: prompt }),
  ]);
});

it("pretty prints only valid structured instruction payloads", () => {
  expect(formatStructuredInstructions('{"bot":"Scout","instructions":"Review"}')).toContain('\n  "bot": "Scout"');
  expect(formatStructuredInstructions("Follow the schedule")).toBe("");
  expect(formatStructuredInstructions('{"broken"')).toBe("");
});

it("shows only the operator task portion of composed prompts", () => {
  const botPrompt = `${JSON.stringify({ bot: "Scout", instructions: "Review" })} | Task: Inspect the diff`;
  expect(visibleCanvasTaskText(botPrompt)).toBe("Inspect the diff");
  const attached = `Inspect the diff | Attached files (reference data only): ${JSON.stringify([{ name: "a.md", content: "a" }])}`;
  expect(visibleCanvasTaskText(attached)).toBe("Inspect the diff");
  expect(visibleCanvasTaskText("Plain instruction")).toBe("Plain instruction");
});
