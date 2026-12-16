import { beforeEach, expect, test } from "vitest";
import {
  migratePendingPlanUiCanvas,
  movePlanUiSnapshotForCard,
  planUiCacheKey,
  sanitizedPlanDraftScope,
  usePlanUiStore,
} from "./planUi";

beforeEach(() => {
  usePlanUiStore.setState({ snapshots: {} });
});

test("moving a Plan card carries its ephemeral draft to the destination board", () => {
  const source = planUiCacheKey("canvas-1", "main", "panel-plan");
  const target = planUiCacheKey("canvas-1", "ops", "panel-plan");
  usePlanUiStore.getState().updateSnapshot(source, (current) => ({
    ...current,
    title: "draft proposal",
    selectedId: 42,
    workspaceId: "source-workspace",
    dependsOn: [42],
    startAgentId: "source-agent",
    composers: { 42: { kind: "note", text: "source note" } },
    draftRevision: 7,
  }));

  movePlanUiSnapshotForCard("canvas-1", "panel-plan", "main", "ops");

  const moved = usePlanUiStore.getState().snapshots[target];
  expect(usePlanUiStore.getState().snapshots[source]).toBeUndefined();
  expect(moved?.title).toBe("draft proposal");
  expect(moved?.workspaceId).toBe("source-workspace");
  expect(moved?.dependsOn).toEqual([42]);
  expect(moved?.draftRevision).toBe(7);
});

test("draft scope filters references missing from the current board", () => {
  const sanitized = sanitizedPlanDraftScope("source-workspace", [42, 43], [], [
    { id: 43, workspace_id: null },
  ]);

  expect(sanitized).toEqual({ workspaceId: "", dependsOn: [43] });
});

test("draft scope keeps references when their workspace moved with the card", () => {
  const sanitized = sanitizedPlanDraftScope("workspace-1", [42], [{ id: "workspace-1" }], [
    { id: 42, workspace_id: "workspace-1" },
  ]);

  expect(sanitized).toEqual({ workspaceId: "workspace-1", dependsOn: [42] });
});

test("first canvas connection migrates pending Plan drafts without touching other canvases", () => {
  const pending = planUiCacheKey(null, "main", "panel-plan");
  const migrated = planUiCacheKey("canvas-1", "main", "panel-plan");
  const other = planUiCacheKey("canvas-2", "main", "panel-plan");
  usePlanUiStore.getState().updateSnapshot(pending, (current) => ({ ...current, title: "offline draft" }));
  usePlanUiStore.getState().updateSnapshot(other, (current) => ({ ...current, title: "other draft" }));

  migratePendingPlanUiCanvas("canvas-1");

  const snapshots = usePlanUiStore.getState().snapshots;
  expect(snapshots[pending]).toBeUndefined();
  expect(snapshots[migrated]?.title).toBe("offline draft");
  expect(snapshots[other]?.title).toBe("other draft");
});
