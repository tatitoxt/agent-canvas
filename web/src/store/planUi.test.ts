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
