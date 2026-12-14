import { expect, it } from "vitest";
import { blankTask, taskError } from "./canvasTask";
import { besideTask } from "./spawnLayout";
import { useBoard } from "./board";

it("limits task input to supported agents and active workspaces", () => {
  for (const cli of ["bash", "custom", "codex --flag"]) expect(taskError({ ...blankTask, cli }, [])).toBeTruthy();
  expect(taskError({ ...blankTask, workspace: "other" }, ["a"])).toBeTruthy();
  expect(taskError({ ...blankTask, cli: "amp", workspace: "a", text: "review" }, ["a"])).toBe("");
});
it("blocks control characters, oversized input and repeated starts", () => {
  for (const text of ["a\nb", "á".repeat(1801)]) expect(taskError({ ...blankTask, text }, [])).toBeTruthy();
  expect(taskError({ ...blankTask, run: "Task 1" }, [])).toBeTruthy();
});
it("persists separate task panels and keeps other panels singletons", () => {
  useBoard.setState({ activeBoard: "main", canvasId: "task-test", panelNodes: {} });
  const s = useBoard.getState();
  for (const kind of ["task", "task", "inbox", "inbox"]) s.openPanelNode(kind);
  const ids = Object.keys(useBoard.getState().panelNodes.main);
  expect(ids).toHaveLength(3);
  expect(s.updateCanvasTask(ids[0], { ...blankTask, text: "first" })).toBe(true);
  expect(s.updateCanvasTask(ids[2], blankTask)).toBe(false);
  const stored = JSON.parse(localStorage.getItem("cv-panelnodes:task-test")!).main;
  expect(stored[ids[0]].task.text).toBe("first");
  expect(stored[ids[1]].task).toBeUndefined();
});
it("places a terminal next to its task, falling back when both sides are taken", () => {
  const task = { x: 0, y: 100, w: 520, h: 374 };
  const right = { ...task, x: 548 };
  expect(besideTask(task, [task])).toEqual({ x: 548, y: 100 });
  expect(besideTask(task, [task, right])).toEqual({ x: -548, y: 100 });
  expect(besideTask(task, [task, right, { ...task, x: -548 }])).toBeUndefined();
});
