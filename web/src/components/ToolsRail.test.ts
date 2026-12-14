import { expect, it } from "vitest";
import { toolTargets } from "./ToolsRail";

const inbox = { panel: "inbox", x: 0, y: 0, w: 320, h: 440 };

it("finds a surviving split even after closing the original window", () => {
  expect(toolTargets({ "panel-inbox-2": inbox }, {}).get("inbox"))
    .toEqual({ id: "panel-inbox-2", collapsed: false });
  expect(toolTargets(undefined, {}).size).toBe(0);
});

it("prefers the frontmost visible window and restores only when all are minimized", () => {
  const minimized = { ...inbox, collapsed: true };
  const order = { a: 2, b: 5, c: 9 };
  expect(toolTargets({ a: inbox, b: inbox, c: minimized }, order).get("inbox"))
    .toEqual({ id: "b", collapsed: false });
  expect(toolTargets({ a: minimized, b: minimized }, order).get("inbox"))
    .toEqual({ id: "b", collapsed: true });
});
