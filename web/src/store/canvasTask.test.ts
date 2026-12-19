import { expect, it } from "vitest";
import { blankTask, taskError, taskPrompt, taskCommand, taskRunName, botTaskRunName, readTaskFile } from "./canvasTask";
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

it("only passes single model IDs to compatible coding agents", () => {
  const task = { ...blankTask, model: "gpt-6.2-astra" };
  expect(taskCommand(task)).toBe("codex --model gpt-6.2-astra");
  expect(taskError(task, [])).toBe("");
  for (const model of ["--help", "model;echo", "a b", "bad\ninput", "$HOME", "x".repeat(97)]) {
    expect(taskError({ ...task, model }, [])).toBeTruthy();
  }
  expect(taskError({ ...task, cli: "amp" }, [])).toBeTruthy();
  expect(taskCommand(blankTask)).toBe("codex");
});

it("sends text files as data on one line and enforces a shared UTF-8 budget", () => {
  const task = { ...blankTask, text: "Review", attachments: [{ name: "README.md", content: "first\nsecond" }] };
  expect(taskPrompt(task)).toContain("first\\nsecond");
  expect(taskPrompt(task)).not.toContain("\n");
  expect(taskError(task, [])).toBe("");
  expect(taskError({ ...task, text: "á".repeat(1799) }, [])).toContain("3,600");
  expect(taskError({ ...task, baseRef: "HEAD~1" }, [])).toContain("Git branch");
});

it("rejects oversized, binary and unsupported files before submitting", async () => {
  const file = (name: string, content: string) => ({
    name, size: content.length, arrayBuffer: async () => new TextEncoder().encode(content).buffer,
  } as File);
  await expect(readTaskFile(file("a.md", "ok"))).resolves.toEqual({ name: "a.md", content: "ok" });
  await expect(readTaskFile(file("a.md", "a".repeat(3601)))).rejects.toThrow("smaller");
  await expect(readTaskFile(file("a.txt", "ab\0cd"))).rejects.toThrow("UTF-8");
  await expect(readTaskFile(file("secret.env", "value"))).rejects.toThrow("Markdown");
});

it("derives compact unique task run names from the first prompt", () => {
  expect(taskRunName("Fix the login redirect loop", "ABC-def123")).toBe("fix-the-login-redirect-abcdef12");
  expect(taskRunName("¡Revisá el menú móvil!", "1234567890")).toBe("revisa-el-menu-movil-12345678");
  expect(taskRunName("!!!", "abcdef00")).toBe("task-abcdef00");
  expect(taskRunName("one two three four five six", "abcdef00")).toBe("one-two-three-four-abcdef00");
  expect(botTaskRunName("abc-def123456789")).toBe("Task abcdef123456");
  expect(botTaskRunName("---")).toBe("Task run");
});

it("uses the bot profile account and model when composing bot tasks", () => {
  const bot = {id:"bot-model",name:"Scout",cli:"codex",workspace:"",instructions:"Review",memory:"",account_id:"acct-1",model:"gpt-6.2-astra"};
  const task = {...blankTask,bot,text:"Check"};
  expect(taskCommand(task)).toBe("codex --model gpt-6.2-astra");
  expect(task.account_id).toBeUndefined();
  expect(taskError(task, [])).toBe("");
});

it("keeps bot tasks supervised and sends context only with that bot", () => {
  const bot = {id:"id",name:"Scout",instructions:"Review",memory:"private context",cli:"codex",workspace:""};
  const task = {...blankTask, bot, text:"Check"};
  expect(taskError(task, [])).toBe("");
  for (const patch of [{cli:"amp"}, {workspace:"x"}, {permission:"full"}])
    expect(taskError({...task,...patch}, ["x"])).toBeTruthy();
  expect(taskPrompt(task)).toContain("private context");
  expect(taskPrompt({...blankTask,text:"Check"})).toBe("Check");
});

it("keeps avatars and disabled bot memory out of agent input", () => {
  const bot = {id:"b",name:"Scout",cli:"codex",workspace:"",instructions:"Review",memory:"private context",memory_off:true,avatar:"data:image/jpeg;base64,abc"};
  const prompt=taskPrompt({...blankTask,bot,text:"Go"});
  expect(prompt).toContain("Review");
  expect(prompt).not.toMatch(/private context|data:image|memory/);
});
