import { draftKey } from "./threadDraft";
import { useBoard } from "./board";
import { it, expect } from "vitest";
import { projectDraftBlock, projectThreadBlock, threadEntryKind } from "./projectThread";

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
