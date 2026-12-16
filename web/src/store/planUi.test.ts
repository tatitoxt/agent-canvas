import { beforeEach, expect, test } from "vitest";
import {
  migratePendingPlanUiCanvas,
  movePlanUiSnapshotForCard,
  planUiCacheKey,
  usePlanUiStore,
} from "./planUi";

beforeEach(() => {
  usePlanUiStore.setState({ snapshots: {} });
});

test("moving a Plan card carries its ephemeral draft to the destination board", () => {
  const source = planUiCacheKey("canvas-1", "main", "panel-plan");
  const target = planUiCacheKey("canvas-1", "ops", "panel-plan");
  usePlanUiStore.getState().updateSnapshot(source, (current) => ({ ...current, title: "draft proposal" }));

  movePlanUiSnapshotForCard("canvas-1", "panel-plan", "main", "ops");

  expect(usePlanUiStore.getState().snapshots[source]).toBeUndefined();
  expect(usePlanUiStore.getState().snapshots[target]?.title).toBe("draft proposal");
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
