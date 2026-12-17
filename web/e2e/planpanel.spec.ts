import { test, expect } from "./fixtures.mjs";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import WebSocket from "ws";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function controlSocket<T>(port: number, token: string, run: (ws: WebSocket, snapshot: any, done: (value: T) => void, fail: (error: Error) => void) => void): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const timer = setTimeout(() => fail(new Error("timed out waiting for canvasd control socket")), 8_000);
    const done = (value: T) => {
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      resolvePromise(value);
    };
    const fail = (error: Error) => {
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      rejectPromise(error);
    };
    ws.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
    ws.on("open", () => ws.send(JSON.stringify({ cmd: "authenticate", token })));
    ws.on("message", (data) => {
      let msg: any;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      try {
        if (msg.type === "error") fail(new Error(msg.message ?? "canvasd control error"));
        else if (msg.type === "snapshot") run(ws, msg, done, fail);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

async function planAction(port: number, token: string, action: Record<string, unknown>): Promise<any> {
  return controlSocket<any>(port, token, (ws, _snapshot, done, fail) => {
    const requestId = `plan-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === "plan_tasks" && msg.request_id === requestId) {
          ws.off("message", onMessage);
          if (msg.error) fail(new Error(msg.error));
          else done(msg.data);
        } else if (msg.type === "error") {
          ws.off("message", onMessage);
          fail(new Error(msg.message ?? "plan task command failed"));
        }
      } catch { /* ignore binary frames */ }
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ cmd: "plan_tasks", action, request_id: requestId }));
  });
}

async function controlEvent<T>(
  port: number,
  token: string,
  message: Record<string, unknown>,
  matches: (msg: any) => T | false,
): Promise<T> {
  return controlSocket<T>(port, token, (ws, _snapshot, done, fail) => {
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === "error") {
          ws.off("message", onMessage);
          fail(new Error(msg.message ?? "canvasd control error"));
          return;
        }
        const value = matches(msg);
        if (value !== false) {
          ws.off("message", onMessage);
          done(value);
        }
      } catch { /* ignore binary frames */ }
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify(message));
  });
}

async function snapshotOf(port: number, token: string): Promise<any> {
  return controlSocket<any>(port, token, (ws, _snapshot, done) => {
    ws.close();
    done(_snapshot);
  });
}

async function createBoard(port: number, token: string, name: string): Promise<string> {
  return controlSocket<string>(port, token, (ws, _snapshot, done, fail) => {
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === "board_created" && msg.name === name) {
          ws.off("message", onMessage);
          done(msg.board_id);
        } else if (msg.type === "error") {
          ws.off("message", onMessage);
          fail(new Error(msg.message ?? "board creation failed"));
        }
      } catch { /* ignore binary frames */ }
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ cmd: "create_board", name }));
  });
}

async function deleteBoard(port: number, token: string, boardId: string): Promise<void> {
  return controlSocket<void>(port, token, (ws, _snapshot, done, fail) => {
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === "board_deleted" && msg.board_id === boardId) {
          ws.off("message", onMessage);
          done();
        } else if (msg.type === "error") {
          ws.off("message", onMessage);
          fail(new Error(msg.message ?? "board deletion failed"));
        }
      } catch { /* ignore binary frames */ }
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ cmd: "delete_board", board_id: boardId }));
  });
}

function removePlanTasksForBoard(repo: string, boardId: string) {
  execFileSync("python3", ["-c", `
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    board=sys.argv[2]
    ids=[row[0] for row in db.execute("SELECT id FROM plan_tasks WHERE board_id=?", (board,))]
    for task_id in ids:
        db.execute("DELETE FROM plan_task_artifacts WHERE task_id=?", (task_id,))
        db.execute("DELETE FROM plan_task_events WHERE task_id=?", (task_id,))
        db.execute("DELETE FROM plan_task_deps WHERE task_id=? OR depends_on=?", (task_id, task_id))
        db.execute("DELETE FROM plan_tasks WHERE id=?", (task_id,))
`, resolve(repo, ".canvas", "board.db"), boardId]);
}

test("Plan panel renders the durable dependency graph and records human decisions", async ({ page }) => {
  const { port, token, vault } = stack();
  const suffix = Date.now().toString().slice(-6);
  const foundationKey = `E2E-FOUND-${suffix}`;
  const dependentKey = `E2E-CHILD-${suffix}`;
  await planAction(port, token, {
    op: "propose",
    board_id: "main",
    title: `Foundation schema ${suffix}`,
    brief: "Create the durable base before any dependent work.",
    task_key: foundationKey,
    priority: 5,
  });
  await planAction(port, token, {
    op: "propose",
    board_id: "main",
    title: `Build on foundation ${suffix}`,
    brief: "This card must stay behind its dependency until the foundation is done.",
    task_key: dependentKey,
    depends_on: [foundationKey],
    autonomy: "stop_before",
  });

  await page.addInitScript((v) => {
    localStorage.setItem("cv-vault-dir", v);
    localStorage.setItem("cv-keybindings-v1", JSON.stringify({
      commandPalette: { key: "Home", mod: true, shift: false, alt: false },
    }));
  }, vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Plan to canvas" }).click();
  const panel = page.locator(".react-flow__node[data-id='panel-plan']");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("plan-graph")).toBeVisible();
  await expect(panel).toContainText(`Foundation schema ${suffix}`);
  await expect(panel).toContainText(`Build on foundation ${suffix}`);
  await expect(panel).toContainText("stop before");

  await panel.getByTestId("plan-main").getByText(`Build on foundation ${suffix}`).click();
  const detail = panel.getByTestId("plan-detail");
  await expect(detail).toContainText("This card must stay behind its dependency");
  await expect(detail).toContainText("Depends on");
  await expect(detail).toContainText(`Foundation schema ${suffix}`);
  await expect(detail).toContainText("created");

  await detail.getByRole("button", { name: "Approve" }).click();
  await expect(detail).toContainText("Ready queue · blocked", { timeout: 8_000 });
  await detail.getByText(`Foundation schema ${suffix}`, { exact: false }).first().click();
  await expect(detail).toContainText("Create the durable base before any dependent work.");
  await expect(detail).toContainText("Ready queue · ready", { timeout: 8_000 });
  await expect(detail).toContainText("auto-approved by stop_before chain");
  await expect(detail).toContainText("Launch or assign");
  await detail.getByRole("button", { name: "Start", exact: true }).click();
  await expect(detail).toContainText("Doing", { timeout: 8_000 });
  await expect(detail).toContainText("started");

  await panel.getByRole("button", { name: "Board" }).click();
  await expect(panel.getByTestId("plan-kanban")).toBeVisible();
  await expect(panel.getByTestId("plan-column-doing")).toContainText(`Foundation schema ${suffix}`);
  await expect(panel.getByTestId("plan-column-todo")).toContainText(`Build on foundation ${suffix}`);
  await expect(panel.getByTestId("plan-column-todo")).not.toContainText(`Foundation schema ${suffix}`);
  await expect(panel.getByTestId("plan-column-todo")).toContainText("blocked 1");

  await detail.getByRole("button", { name: "Mark finished" }).click();
  await detail.locator("textarea").fill("Schema landed and verified.");
  await detail.getByRole("button", { name: "Save" }).click();
  await expect(detail).toContainText("Done", { timeout: 8_000 });
  await expect(detail).toContainText("Schema landed and verified.");
  await expect(panel.getByTestId("plan-column-done")).toContainText(`Foundation schema ${suffix}`);
  await expect(panel.getByTestId("plan-column-todo")).toContainText("ready");

  await panel.getByRole("button", { name: "New task" }).click();
  await panel.getByPlaceholder("What should an agent do?").fill(`Human decision task ${suffix}`);
  await panel.getByPlaceholder("Context, acceptance criteria, constraints").fill("Created through the integrated Plan UI.");
  await panel.getByTestId("draft-autonomy-control").click();
  await page.getByRole("option", { name: "stop before this" }).click();
  const dependsList = panel.getByRole("listbox", { name: "Depends on" });
  const dependencyOptions = dependsList.getByRole("option");
  const foundationOption = dependencyOptions.filter({ hasText: `${foundationKey} — Foundation schema ${suffix}` });
  await expect(foundationOption).toHaveCount(1);
  const panelBoxBeforeKeys = await panel.boundingBox();
  expect(panelBoxBeforeKeys).not.toBeNull();
  await dependencyOptions.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(dependencyOptions.nth(1)).toBeFocused();
  await page.keyboard.press("Shift+ArrowUp");
  await expect(dependencyOptions.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(dependencyOptions.nth(1)).toBeFocused();
  await page.keyboard.press("Home");
  await expect(dependencyOptions.first()).toBeFocused();
  await page.keyboard.press("Control+Home");
  await expect(page.getByPlaceholder("type a command or search…")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByPlaceholder("type a command or search…")).toHaveCount(0);
  const panelBoxAfterKeys = await panel.boundingBox();
  expect(panelBoxAfterKeys?.x).toBeCloseTo(panelBoxBeforeKeys!.x, 1);
  expect(panelBoxAfterKeys?.y).toBeCloseTo(panelBoxBeforeKeys!.y, 1);
  await foundationOption.click();
  await expect(foundationOption).toHaveAttribute("aria-selected", "true");
  await panel.getByRole("button", { name: "Add proposal" }).click();
  await expect(panel).toContainText(`Human decision task ${suffix}`, { timeout: 8_000 });
  await expect(detail).toContainText("Created through the integrated Plan UI.");
  await expect(detail).toContainText("created");

  await detail.getByRole("button", { name: "Reject" }).click();
  await panel.getByTestId("plan-detail").locator("textarea").fill("Not part of this rehearsal.");
  await detail.getByRole("button", { name: "Save" }).click();
  await expect(detail).toContainText("Rejected", { timeout: 8_000 });
  await expect(detail).toContainText("Not part of this rehearsal.");
  await expect(panel.getByTestId("plan-column-rejected")).toContainText(`Human decision task ${suffix}`);
});

test("Plan review decisions advance through the review queue", async ({ page }) => {
  const { port, token, vault, repo } = stack();
  const suffix = Date.now().toString().slice(-6);
  try {
    const titles = [
      `First review task ${suffix}`,
      `Second review task ${suffix}`,
      `Third review task ${suffix}`,
    ];
    const ids: number[] = [];
    for (const [index, title] of titles.entries()) {
      const created = await planAction(port, token, {
        op: "propose",
        board_id: "main",
        title,
        brief: `Review queue fixture ${index + 1}`,
        task_key: `E2E-REVIEW-${suffix}-${index + 1}`,
        priority: 10 - index,
      });
      const taskId = created.detail.task.id;
      ids.push(taskId);
      await planAction(port, token, { op: "set_state", task_id: taskId, state: "todo" });
      await planAction(port, token, { op: "start", task_id: taskId });
      await planAction(port, token, { op: "finish", task_id: taskId, summary: `Finished fixture ${index + 1}` });
    }

    await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
    await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
    await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Plan to canvas" }).click();
    const plan = page.locator(".react-flow__node[data-id='panel-plan']");
    await expect(plan).toBeVisible();

    await plan.locator(`[data-testid='plan-graph-task-${ids[0]}'],[data-testid='plan-task-${ids[0]}']`).click();
    const detail = plan.getByTestId("plan-detail");
    await expect(detail).toContainText(titles[0]);
    await detail.getByRole("button", { name: "Accept done" }).click();
    await expect(detail).toContainText(titles[1], { timeout: 8_000 });
    await expect(detail).toContainText("Finished fixture 2");

    await detail.getByRole("button", { name: "Send back" }).click();
    await detail.locator("textarea").fill("Tighten the validation evidence.");
    await detail.getByRole("button", { name: "Save" }).click();
    await expect(detail).toContainText(titles[2], { timeout: 8_000 });
    await expect(detail).toContainText("Finished fixture 3");
  } finally {
    removePlanTasksForBoard(repo, "main");
  }
});

test("Plan autonomy controls approve chains and restore stop gates", async ({ page }) => {
  const { port, token, vault, repo } = stack();
  const suffix = Date.now().toString().slice(-6);
  try {
    const rootTitle = `Autonomy root ${suffix}`;
    const targetTitle = `Autonomy target ${suffix}`;
    const rootCreated = await planAction(port, token, {
      op: "propose",
      board_id: "main",
      title: rootTitle,
      brief: "Root work for autonomy controls.",
      task_key: `E2E-AUTOROOT-${suffix}`,
    });
    const rootId = rootCreated.detail.task.id;
    const targetCreated = await planAction(port, token, {
      op: "propose",
      board_id: "main",
      title: targetTitle,
      brief: "Target for autonomy controls.",
      task_key: `E2E-AUTOTARGET-${suffix}`,
      depends_on: [rootId],
    });
    const targetId = targetCreated.detail.task.id;

    await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
    await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
    await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Plan to canvas" }).click();
    const plan = page.locator(".react-flow__node[data-id='panel-plan']");
    await expect(plan).toBeVisible();

    await plan.locator(`[data-testid='plan-graph-task-${targetId}']`).click();
    const detail = plan.getByTestId("plan-detail");
    const autonomy = detail.getByTestId("task-autonomy-control");
    await expect(autonomy).toContainText("default review policy");
    await autonomy.click();
    const reviewOption = page.getByRole("option", { name: "default review policy" });
    const yoloOption = page.getByRole("option", { name: "YOLO chain" });
    await expect(reviewOption).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(detail.getByRole("button", { name: "Approve" })).toBeFocused();
    await expect(reviewOption).toHaveCount(0);
    await autonomy.click();
    await expect(reviewOption).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(yoloOption).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(autonomy).toBeFocused();

    const rootNode = plan.locator(`[data-testid='plan-graph-task-${rootId}']`);
    const targetNode = plan.locator(`[data-testid='plan-graph-task-${targetId}']`);
    await expect(rootNode).toContainText("ready", { timeout: 8_000 });
    await expect(targetNode).toContainText("blocked");
    await expect(autonomy).toContainText("YOLO chain");

    await planAction(port, token, { op: "start", task_id: rootId });
    await planAction(port, token, { op: "finish", task_id: rootId, summary: "Root finished for autonomy e2e." });
    const showDone = plan.getByRole("button", { name: /Show done/ });
    await expect(showDone).toBeVisible({ timeout: 8_000 });
    await showDone.click();
    await expect(rootNode).toContainText("Done", { timeout: 8_000 });
    await expect(targetNode).toContainText("ready");

    await autonomy.click();
    await page.getByRole("option", { name: "stop before this" }).click();
    await expect(autonomy).toBeFocused();
    await expect(autonomy).toContainText("stop before this", { timeout: 8_000 });
    await expect(detail).toContainText("Proposed");
    await detail.getByRole("button", { name: "Approve" }).click();
    await expect(targetNode).toContainText("ready", { timeout: 8_000 });
  } finally {
    removePlanTasksForBoard(repo, "main");
  }
});

test("Plan suggests dependencies from real overlapping worktrees", async ({ page }) => {
  const { port, token, vault, repo } = stack();
  const suffix = Date.now().toString().slice(-6);
  const workspaceName = `Plan conflict E2E ${suffix}`;
  const upstreamKey = `E2E-DEPUP-${suffix}`;
  const downstreamKey = `E2E-DEPDOWN-${suffix}`;
  let workspaceId: string | undefined;
  const agentIds: string[] = [];

  const forgetAgent = async (agentId: string) => {
    try {
      await controlEvent<boolean>(port, token, {
        cmd: "confirm_destructive",
        agent_id: agentId,
        action: "forget",
      }, (msg) => msg.type === "status" && msg.agent_id === agentId ? true : false);
      await expect.poll(async () => {
        const snapshot = await snapshotOf(port, token);
        return (snapshot.agents ?? []).some((agent: { agent_id?: string }) => agent.agent_id === agentId);
      }, { timeout: 5_000 }).toBe(false);
    } catch {
      // The worker may already have exited or been removed with its workspace.
    }
  };

  try {
    workspaceId = await controlEvent<string>(port, token, {
      cmd: "create_workspace",
      name: workspaceName,
      repo,
    }, (msg) => msg.type === "workspace_created" && msg.name === workspaceName ? msg.workspace_id : false);

    const spawnAgent = async (name: string) => {
      const agentId = await controlEvent<string>(port, token, {
        cmd: "spawn_agent",
        name,
        command: "amp",
        cwd: ".",
        workspace_id: workspaceId,
        permission: "supervised",
        board_id: "main",
      }, (msg) => msg.type === "spawned" && msg.name === name ? msg.agent_id : false);
      agentIds.push(agentId);
      return agentId;
    };
    const upstreamAgent = await spawnAgent(`radar upstream ${suffix}`);
    const downstreamAgent = await spawnAgent(`radar downstream ${suffix}`);

    await expect.poll(async () => {
      const snapshot = await snapshotOf(port, token);
      return [upstreamAgent, downstreamAgent].every((agentId) => {
        const agent = (snapshot.agents ?? []).find((row: { agent_id?: string }) => row.agent_id === agentId);
        return Boolean(agent?.worktree);
      });
    }, { timeout: 10_000 }).toBe(true);
    const snapshot = await snapshotOf(port, token);
    for (const agentId of [upstreamAgent, downstreamAgent]) {
      const worktree = (snapshot.agents ?? []).find((row: { agent_id?: string }) => row.agent_id === agentId)?.worktree;
      expect(worktree).toBeTruthy();
      const worktreePath = isAbsolute(worktree) ? worktree : resolve(repo, worktree);
      writeFileSync(resolve(worktreePath, "process-startup.txt"), `overlap ${suffix}\n`);
      expect(existsSync(resolve(worktreePath, "process-startup.txt"))).toBe(true);
    }

    const proposeOwned = async (title: string, key: string, priority: number) => {
      const created = await planAction(port, token, {
        op: "propose",
        board_id: "main",
        workspace_id: workspaceId,
        title,
        brief: "Conflict radar dependency suggestion fixture.",
        task_key: key,
        priority,
      });
      const taskId = created.detail.task.id;
      await planAction(port, token, { op: "set_state", task_id: taskId, state: "todo" });
      return taskId;
    };
    const upstreamTask = await proposeOwned(`Conflict upstream ${suffix}`, upstreamKey, 10);
    const downstreamTask = await proposeOwned(`Conflict downstream ${suffix}`, downstreamKey, 1);
    await planAction(port, token, { op: "start", task_id: upstreamTask, agent_id: upstreamAgent });
    await planAction(port, token, { op: "start", task_id: downstreamTask, agent_id: downstreamAgent });

    await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
    await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
    await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Plan to canvas" }).click();
    const plan = page.locator(".react-flow__node[data-id='panel-plan']");
    await expect(plan).toBeVisible();

    const suggestions = plan.getByTestId("plan-dependency-suggestions");
    await expect(suggestions).toBeVisible({ timeout: 15_000 });
    await expect(suggestions).toContainText(`${downstreamKey} should wait for ${upstreamKey}`);
    await expect(suggestions).toContainText("process-startup.txt");
    await suggestions.getByRole("button", { name: "Add dependency" }).click();
    await expect(suggestions).toHaveCount(0, { timeout: 8_000 });

    const shown = await planAction(port, token, { op: "show", task_id: downstreamTask });
    expect(shown.detail.task.depends_on).toEqual([upstreamTask]);
    expect(shown.detail.events.some((event: { kind?: string }) => event.kind === "dependencies")).toBe(true);
    await plan.locator(`[data-testid='plan-graph-task-${downstreamTask}']`).click();
    const detail = plan.getByTestId("plan-detail");
    await expect(detail).toContainText("Depends on", { timeout: 8_000 });
    await expect(detail).toContainText(upstreamKey);
    await expect(detail.getByTestId("plan-completion-blocked")).toContainText("Completion waits for 1 upstream task");
    await expect(detail.getByRole("button", { name: "Mark finished" })).toBeDisabled();
  } finally {
    for (const agentId of agentIds) await forgetAgent(agentId);
    if (workspaceId) {
      try {
        await controlEvent<boolean>(port, token, {
          cmd: "delete_workspace",
          workspace_id: workspaceId,
        }, (msg) => msg.type === "workspace_deleted" && msg.workspace_id === workspaceId ? true : false);
      } catch {
        // Workspace cleanup is best-effort; task rows are removed below.
      }
    }
    removePlanTasksForBoard(repo, "main");
  }
});

test("Plan graph folds done work and edits dependency edges without cycles", async ({ page }) => {
  const { port, token, vault, repo } = stack();
  const suffix = Date.now().toString().slice(-6);
  const keys = {
    base: `E2E-EDGEA-${suffix}`,
    middle: `E2E-EDGEB-${suffix}`,
    downstream: `E2E-EDGEC-${suffix}`,
    independent: `E2E-EDGED-${suffix}`,
    done: `E2E-EDGEDONE-${suffix}`,
  };
  let workspaceId: string | undefined;
  try {
    workspaceId = await controlEvent<string>(port, token, {
      cmd: "create_workspace",
      name: `Graph scope ${suffix}`,
      repo,
    }, (msg) => msg.type === "workspace_created" ? msg.workspace_id : false);
    const baseCreated = await planAction(port, token, {
      op: "propose",
      board_id: "main",
      title: `Graph base ${suffix}`,
      brief: "Base card for graph edge editing.",
      task_key: keys.base,
    });
    const baseId = baseCreated.detail.task.id;
    const middleCreated = await planAction(port, token, {
      op: "propose",
      board_id: "main",
      title: `Graph middle ${suffix}`,
      brief: "Middle card for cycle prevention.",
      task_key: keys.middle,
      depends_on: [baseId],
    });
    const middleId = middleCreated.detail.task.id;
    const downstreamCreated = await planAction(port, token, {
      op: "propose",
      board_id: "main",
      title: `Graph downstream ${suffix}`,
      brief: "Downstream card that must not become an upstream dependency.",
      task_key: keys.downstream,
      depends_on: [middleId],
    });
    const downstreamId = downstreamCreated.detail.task.id;
    const independentCreated = await planAction(port, token, {
      op: "propose",
      board_id: "main",
      title: `Graph independent ${suffix}`,
      brief: "Independent card that can become a valid dependency.",
      task_key: keys.independent,
    });
    const independentId = independentCreated.detail.task.id;
    const crossScopeCreated = await planAction(port, token, {
      op: "propose",
      board_id: "main",
      workspace_id: workspaceId,
      title: `Graph workspace scoped ${suffix}`,
      brief: "Workspace-scoped card that cannot become a board-local dependency.",
      task_key: `E2E-EDGEX-${suffix}`,
    });
    const crossScopeId = crossScopeCreated.detail.task.id;
    const doneCreated = await planAction(port, token, {
      op: "propose",
      board_id: "main",
      title: `Graph completed ${suffix}`,
      brief: "Completed card used to verify graph folding.",
      task_key: keys.done,
    });
    const doneId = doneCreated.detail.task.id;
    await planAction(port, token, { op: "set_state", task_id: doneId, state: "todo" });
    await planAction(port, token, { op: "start", task_id: doneId });
    await planAction(port, token, { op: "finish", task_id: doneId, summary: "Completed for folding coverage." });
    await planAction(port, token, { op: "set_state", task_id: doneId, state: "done" });

    await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
    await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
    await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Plan to canvas" }).click();
    const plan = page.locator(".react-flow__node[data-id='panel-plan']");
    await expect(plan).toBeVisible();

    const doneNode = plan.locator(`[data-testid='plan-graph-task-${doneId}']`);
    await expect(doneNode).toHaveCount(0);
    const foldToggle = plan.getByRole("button", { name: /done · 1/ });
    await expect(foldToggle).toBeVisible();
    await foldToggle.click();
    await expect(doneNode).toBeVisible();
    await doneNode.click();
    await expect(plan.getByTestId("plan-detail")).toContainText(`Graph completed ${suffix}`);
    await plan.getByRole("button", { name: /done · 1/ }).click();
    await expect(doneNode).toHaveCount(0);
    await expect(plan.getByTestId("plan-detail")).toContainText(`Graph completed ${suffix}`);

    const baseNode = plan.locator(`[data-testid='plan-graph-task-${baseId}']`);
    const downstreamNode = plan.locator(`[data-testid='plan-graph-task-${downstreamId}']`);
    const independentNode = plan.locator(`[data-testid='plan-graph-task-${independentId}']`);
    const crossScopeNode = plan.locator(`[data-testid='plan-graph-task-${crossScopeId}']`);
    await expect(baseNode).toBeVisible();
    await baseNode.click();
    const detail = plan.getByTestId("plan-detail");
    await detail.getByRole("button", { name: "Edit edges" }).click();
    await expect(detail.getByTestId("plan-edge-editor")).toBeVisible();
    await expect(crossScopeNode).toBeDisabled();

    await downstreamNode.click();
    await expect(detail.getByTestId("plan-edge-cycle-error")).toContainText("dependency cycle");
    await expect(downstreamNode).toHaveAttribute("aria-pressed", "false");
    await expect(plan.locator(".plan-edge")).toHaveCount(2);

    await independentNode.click();
    await expect(independentNode).toHaveAttribute("aria-pressed", "true");
    await expect(detail.getByTestId("plan-edge-cycle-error")).toHaveCount(0);
    await expect(plan.locator(".plan-edge")).toHaveCount(3);

    await plan.getByRole("button", { name: "Minimize panel" }).evaluate((button) => (button as HTMLButtonElement).click());
    await expect(plan.getByTestId("plan-edge-editor")).toHaveCount(0);
    await plan.getByRole("button", { name: "Expand panel" }).evaluate((button) => (button as HTMLButtonElement).click());
    await expect(plan.getByTestId("plan-edge-editor")).toBeVisible();
    await expect(independentNode).toHaveAttribute("aria-pressed", "true");

    await detail.getByRole("button", { name: "Save edges" }).click();
    await expect(detail.getByTestId("plan-edge-editor")).toHaveCount(0);
    await expect(detail).toContainText(keys.independent, { timeout: 8_000 });
    let shown = await planAction(port, token, { op: "show", task_id: baseId });
    expect(shown.detail.task.depends_on).toEqual([independentId]);

    await detail.getByRole("button", { name: "Edit edges" }).click();
    await expect(independentNode).toHaveAttribute("aria-pressed", "true");
    await independentNode.click();
    await expect(independentNode).toHaveAttribute("aria-pressed", "false");
    await detail.getByRole("button", { name: "Save edges" }).click();
    shown = await planAction(port, token, { op: "show", task_id: baseId });
    expect(shown.detail.task.depends_on).toEqual([]);
  } finally {
    if (workspaceId) {
      try {
        await controlEvent<boolean>(port, token, {
          cmd: "delete_workspace",
          workspace_id: workspaceId,
        }, (msg) => msg.type === "workspace_deleted" && msg.workspace_id === workspaceId ? true : false);
      } catch {
        // Workspace cleanup is best-effort; task rows are removed below.
      }
    }
    removePlanTasksForBoard(repo, "main");
  }
});

test("Inbox surfaces Plan questions and opens the selected task", async ({ page }) => {
  const { port, token, vault } = stack();
  const suffix = Date.now().toString().slice(-6);
  const title = `Questioned migration ${suffix}`;
  const otherTitle = `Independent note target ${suffix}`;
  const draft = `unsaved split draft ${suffix}`;
  const question = `Which migration style should the agent use for ${suffix}?`;
  await planAction(port, token, {
    op: "propose",
    board_id: "main",
    title: otherTitle,
    brief: "A second card used to keep a split-panel draft anchored elsewhere.",
    task_key: `E2E-OTHER-${suffix}`,
  });
  const created = await planAction(port, token, {
    op: "propose",
    board_id: "main",
    title,
    brief: "A doing task that needs an operator decision.",
    task_key: `E2E-QUESTION-${suffix}`,
  });
  const taskId = created.detail.task.id;
  await planAction(port, token, { op: "set_state", task_id: taskId, state: "todo", reason: "approved for e2e" });
  await planAction(port, token, { op: "start", task_id: taskId });
  await planAction(port, token, { op: "ask", task_id: taskId, question });

  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Plan to canvas" }).click();
  const plan = page.locator(".react-flow__node[data-id='panel-plan']");
  await expect(plan).toBeVisible();
  await plan.click({ button: "right", position: { x: 40, y: 12 } });
  await page.getByRole("button", { name: "Split Right" }).click();
  const splitPlan = page.locator(".react-flow__node[data-id='panel-plan-2']");
  await expect(splitPlan).toBeVisible();
  await splitPlan.getByText(otherTitle).first().click();
  await splitPlan.getByTestId("plan-detail").getByRole("button", { name: "Add note" }).click();
  await splitPlan.locator(".plan-composer textarea").fill(draft);
  await plan.getByRole("button", { name: "Minimize panel" }).evaluate((button) => (button as HTMLButtonElement).click());
  await expect(plan.getByTestId("plan-detail")).toHaveCount(0);

  await page.locator(".cv-topbar-fuse").getByRole("button", { name: "Inbox", exact: true }).click();
  const inbox = page.locator(".react-flow__node-panel [data-panel='inbox']").first();
  await expect(inbox).toBeVisible();
  await expect(inbox).toContainText("Plan questions");
  await inbox.getByRole("button").filter({ hasText: question }).click();

  await expect(plan.getByTestId("plan-detail")).toContainText(title);
  await expect(plan.getByTestId("plan-detail")).toContainText(question);
  await expect(splitPlan.getByTestId("plan-detail")).toContainText(otherTitle);
  await expect(splitPlan.locator(".plan-composer textarea")).toHaveValue(draft);

  await splitPlan.getByRole("button", { name: "Close panel" }).evaluate((button) => (button as HTMLButtonElement).click());
  await expect(splitPlan).toHaveCount(0);
  await plan.click({ button: "right", position: { x: 40, y: 12 } });
  await page.getByRole("button", { name: "Split Right" }).click();
  const resplitPlan = page.locator(".react-flow__node[data-id='panel-plan-2']");
  await expect(resplitPlan).toBeVisible();
  await expect(resplitPlan.locator(".plan-composer")).toHaveCount(0);
});

test("Inbox Plan navigation preserves drafts in their original board", async ({ page }) => {
  const { port, token, vault, repo } = stack();
  const suffix = Date.now().toString().slice(-6);
  const boardName = `plan-nav-${suffix}`;
  const boardId = await createBoard(port, token, boardName);
  const moveBoardId = await createBoard(port, token, `plan-move-${suffix}`);
  try {
    const title = `Cross-board question ${suffix}`;
    const draftTitle = `Unsaved main-board proposal ${suffix}`;
    const mainTitle = `Main-board note target ${suffix}`;
    const destinationTitle = `Destination-board prerequisite ${suffix}`;
    const noteDraft = `Unsaved note draft ${suffix}`;
    const question = `Should the migration run in board ${suffix}?`;
    const created = await planAction(port, token, {
      op: "propose",
      board_id: boardId,
      title,
      brief: "A doing task in a second board that needs an operator decision.",
      task_key: `E2E-XBOARD-${suffix}`,
    });
    const taskId = created.detail.task.id;
    const mainCreated = await planAction(port, token, {
      op: "propose",
      board_id: "main",
      title: mainTitle,
      brief: "A main-board task used to preserve an unsaved note draft.",
      task_key: `E2E-XMAIN-${suffix}`,
    });
    const mainTaskId = mainCreated.detail.task.id;
    await planAction(port, token, {
      op: "propose",
      board_id: moveBoardId,
      title: destinationTitle,
      brief: "A destination-board task that must stay selectable after the move.",
      task_key: `E2E-XDEST-${suffix}`,
    });
    await planAction(port, token, { op: "set_state", task_id: taskId, state: "todo", reason: "approved for e2e" });
    await planAction(port, token, { op: "start", task_id: taskId });
    await planAction(port, token, { op: "ask", task_id: taskId, question });

    await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
    await page.goto(`http://127.0.0.1:${port}/?token=${token}&board=${encodeURIComponent(boardId)}`);
    await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Plan to canvas" }).click();
    const plan = page.locator(".react-flow__node[data-id='panel-plan']");
    await expect(plan).toBeVisible();

    const spaces = page.locator("nav").filter({ hasText: "Spaces" });
    await spaces.locator("[data-board-tab='main']").click();
    await expect.poll(() => new URL(page.url()).searchParams.get("board"), { timeout: 8_000 }).toBe("main");
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Plan to canvas" }).click();
    await expect(plan).toBeVisible();
    await plan.getByRole("button", { name: "New task" }).click();
    await plan.locator(".plan-form input").first().fill(draftTitle);
    await plan.locator(`[data-testid='plan-graph-task-${mainTaskId}'],[data-testid='plan-task-${mainTaskId}']`).click();
    await plan.getByTestId("plan-detail").getByRole("button", { name: "Add note" }).click();
    await plan.locator(".plan-composer textarea").fill(noteDraft);
    const mainDependency = plan.getByRole("option").filter({ hasText: mainTitle });
    await expect(mainDependency).toHaveCount(1);
    await mainDependency.click();
    await expect(mainDependency).toHaveAttribute("aria-selected", "true");

    await page.locator(".cv-topbar-fuse").getByRole("button", { name: "Inbox", exact: true }).click();
    const inbox = page.locator(".react-flow__node-panel [data-panel='inbox']").first();
    await expect(inbox).toBeVisible();
    await inbox.getByRole("button").filter({ hasText: question }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("board"), { timeout: 8_000 }).toBe(boardId);
    await expect(plan.getByTestId("plan-detail")).toContainText(question);
    await expect(plan.getByRole("button", { name: "New task" })).toBeVisible();
    await expect(plan.locator(".plan-form input")).toHaveCount(0);

    await spaces.locator("[data-board-tab='main']").click();
    await expect.poll(() => new URL(page.url()).searchParams.get("board"), { timeout: 8_000 }).toBe("main");
    await expect(plan.locator(".plan-form input").first()).toHaveValue(draftTitle);
    await expect(plan.locator(".plan-composer textarea")).toHaveValue(noteDraft);

    await plan.click({ button: "right", position: { x: 40, y: 12 } });
    await page.getByRole("button", { name: "Move to board ▸" }).click();
    await page.getByTestId(`move-card-board-${moveBoardId}`).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("board"), { timeout: 8_000 }).toBe(moveBoardId);
    await expect(plan.locator(".plan-form input").first()).toHaveValue(draftTitle);
    await plan.click({ button: "right", position: { x: 40, y: 12 } });
    await page.getByRole("button", { name: "Move to board ▸" }).click();
    await page.getByTestId("move-card-board-main").click();
    await expect.poll(() => new URL(page.url()).searchParams.get("board"), { timeout: 8_000 }).toBe("main");
    await expect(plan.locator(".plan-form input").first()).toHaveValue(draftTitle);
    await expect(mainDependency).toHaveAttribute("aria-selected", "true");

    await plan.click({ button: "right", position: { x: 40, y: 12 } });
    await page.getByRole("button", { name: "Move to board ▸" }).click();
    await page.getByTestId(`move-card-board-${moveBoardId}`).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("board"), { timeout: 8_000 }).toBe(moveBoardId);
    await expect(plan.getByRole("option").filter({ hasText: destinationTitle })).toHaveCount(1);
    await plan.getByRole("button", { name: "Add proposal" }).click();
    await expect(plan.getByRole("button", { name: "Add proposal" })).toBeVisible();
    await plan.getByRole("button", { name: "Add proposal" }).click();
    await expect(plan).toContainText(draftTitle, { timeout: 8_000 });
    await expect(plan.getByTestId("plan-detail")).toContainText(draftTitle);
    await expect(plan.getByTestId("plan-detail")).toContainText("No upstream dependencies");
    await expect(plan.getByTestId("plan-detail").getByRole("button", { name: new RegExp(mainTitle) })).toHaveCount(0);
  } finally {
    removePlanTasksForBoard(repo, boardId);
    removePlanTasksForBoard(repo, moveBoardId);
    removePlanTasksForBoard(repo, "main");
    await deleteBoard(port, token, boardId);
    await deleteBoard(port, token, moveBoardId);
  }
});

test("Plan invalidates an answer draft when the pending question changes", async ({ page }) => {
  const { port, token, vault, repo } = stack();
  const suffix = Date.now().toString().slice(-6);
  const title = `Answer invalidation task ${suffix}`;
  const firstQuestion = `Use the first migration path ${suffix}?`;
  const followUpQuestion = `Use the follow-up migration path ${suffix}?`;
  try {
    const created = await planAction(port, token, {
      op: "propose",
      board_id: "main",
      title,
      brief: "A task used to invalidate superseded answer drafts.",
      task_key: `E2E-ANSWER-${suffix}`,
    });
    const taskId = created.detail.task.id;
    await planAction(port, token, { op: "set_state", task_id: taskId, state: "todo" });
    await planAction(port, token, { op: "start", task_id: taskId });
    await planAction(port, token, { op: "ask", task_id: taskId, question: firstQuestion });

    await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
    await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
    await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Plan to canvas" }).click();
    const plan = page.locator(".react-flow__node[data-id='panel-plan']");
    await expect(plan).toBeVisible();
    await plan.locator(`[data-testid='plan-graph-task-${taskId}'],[data-testid='plan-task-${taskId}']`).click();
    await plan.getByTestId("plan-detail").getByRole("button", { name: "Answer" }).click();
    await plan.locator(".plan-composer textarea").fill(`stale answer ${suffix}`);

    await planAction(port, token, { op: "answer", task_id: taskId, answer: "Use the first path.", expected_question: firstQuestion });
    await planAction(port, token, { op: "ask", task_id: taskId, question: followUpQuestion });

    await expect(plan.locator(".plan-composer")).toHaveCount(0);
    await plan.getByTestId("plan-detail").getByRole("button", { name: "Answer" }).click();
    await expect(plan.locator(".plan-composer textarea")).toHaveValue("");
  } finally {
    removePlanTasksForBoard(repo, "main");
  }
});

test("Plan ready task launches a claimed worktree agent", async ({ page }) => {
  const { port, token, vault } = stack();
  const suffix = Date.now().toString().slice(-6);
  const created = await planAction(port, token, {
    op: "propose",
    board_id: "main",
    title: `Launch worktree task ${suffix}`,
    brief: "The launch button should create a worker that owns this durable task.",
    task_key: `E2E-LAUNCH-${suffix}`,
  });
  const taskId = created.detail.task.id;
  await planAction(port, token, { op: "set_state", task_id: taskId, state: "todo" });

  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Plan to canvas" }).click();
  const panel = page.locator(".react-flow__node[data-id='panel-plan']");
  await expect(panel).toBeVisible();

  await panel.getByTestId(`plan-graph-task-${taskId}`).click();
  const detail = panel.getByTestId("plan-detail");
  await expect(detail).toContainText("Launch or assign");
  await detail.getByRole("button", { name: "Launch worktree" }).click();

  const card = page.locator(".agent-card").filter({ hasText: `plan-${taskId}` }).first();
  await expect(card).toBeVisible({ timeout: 12_000 });
  await expect(detail).toContainText("Doing", { timeout: 10_000 });
  await expect(detail).toContainText(`plan-${taskId}`);

  const shown = await planAction(port, token, { op: "show", task_id: taskId });
  expect(shown.detail.task.state).toBe("doing");
  expect(shown.detail.task.agent_id).toBeTruthy();
});

test("Plan visual evidence survives source cleanup and renders in task detail", async ({ page }) => {
  const { port, token, vault, repo } = stack();
  const suffix = Date.now().toString().slice(-6);
  const title = `Visual evidence task ${suffix}`;
  const evidencePath = resolve(repo, `visual-evidence-${suffix}.png`);
  writeFileSync(
    evidencePath,
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
  );
  try {
    const created = await planAction(port, token, {
      op: "propose",
      board_id: "main",
      title,
      brief: "A task with durable visual evidence.",
      task_key: `E2E-VISUAL-${suffix}`,
    });
    const taskId = created.detail.task.id;
    const attached = await planAction(port, token, {
      op: "attach",
      task_id: taskId,
      kind: "screenshot",
      title: `capture-${suffix}`,
      path: evidencePath,
    });
    expect(attached.artifacts?.[0]?.has_blob).toBe(true);
    expect(attached.artifacts?.[0]?.mime).toBe("image/png");
    rmSync(evidencePath, { force: true });

    await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
    await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
    await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Plan to canvas" }).click();
    const plan = page.locator(".react-flow__node[data-id='panel-plan']");
    await expect(plan).toBeVisible();
    await plan.locator(`[data-testid='plan-graph-task-${taskId}'],[data-testid='plan-task-${taskId}']`).click();

    const evidence = plan.getByTestId("plan-attachment-visual");
    await expect(evidence).toBeVisible({ timeout: 8_000 });
    await expect(evidence).toContainText(`capture-${suffix}`);
    const image = evidence.locator("img");
    await expect(image).toBeVisible({ timeout: 8_000 });
    await expect.poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth), { timeout: 8_000 }).toBeGreaterThan(0);

    const pendingDownload = page.waitForEvent("download");
    await plan.getByRole("button", { name: "Export HTML" }).click();
    const download = await pendingDownload;
    expect(download.suggestedFilename()).toMatch(/^agent-canvas-plan-main-.*\.html$/);
    const downloadPath = await download.path();
    if (!downloadPath) throw new Error("plan HTML export did not produce a download");
    const exported = readFileSync(downloadPath, "utf8");
    expect(exported).toContain(title);
    expect(exported).toContain(`capture-${suffix}`);
    expect(exported).toContain("data:image/png;base64,");
    expect(exported).toContain("Audit trail");
    expect(exported).toContain("Dependency graph");
    expect(exported).toContain(`href="#task-${taskId}"`);
    expect(exported).toContain("static read-only HTML");
  } finally {
    rmSync(evidencePath, { force: true });
    removePlanTasksForBoard(repo, "main");
  }
});
