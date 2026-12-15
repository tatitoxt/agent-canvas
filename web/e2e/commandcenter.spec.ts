import { test, expect } from "./fixtures.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return; // binary PTY frames share the socket
      }
      try {
        if (msg.type === "error") {
          fail(new Error(msg.message ?? "canvasd control error"));
          return;
        }
        if (msg.type === "snapshot") run(ws, msg, done, fail);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

async function cleanupWorkspace(port: number, token: string, workspaceName: string, agentId: string) {
  const initial = await controlSocket<any>(port, token, (ws, snapshot, done) => {
    ws.close();
    done(snapshot);
  });
  const workspaceId = (initial.workspaces ?? []).find((workspace: { name?: string; workspace_id?: string }) => workspace.name === workspaceName)?.workspace_id;
  if (!workspaceId) throw new Error(`workspace not found in snapshot: ${workspaceName}`);

  await controlSocket<void>(port, token, (ws, snapshot, done, fail) => {
    ws.send(JSON.stringify({ cmd: "confirm_destructive", agent_id: agentId, action: "forget" }));
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === "status" && msg.agent_id === agentId) {
          ws.off("message", onMessage);
          done();
        } else if (msg.type === "error") {
          ws.off("message", onMessage);
          fail(new Error(msg.message ?? "forget failed"));
        }
      } catch { /* ignore partial frames */ }
    };
    ws.on("message", onMessage);
  });

  const deadline = Date.now() + 5_000;
  for (;;) {
    const snapshot = await controlSocket<any>(port, token, (ws, snap, done) => {
      ws.close();
      done(snap);
    });
    if (!(snapshot.agents ?? []).some((agent: { agent_id?: string }) => agent.agent_id === agentId)) break;
    if (Date.now() > deadline) throw new Error(`agent still present after forget: ${agentId}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  await controlSocket<void>(port, token, (ws, snapshot, done, fail) => {
    ws.send(JSON.stringify({ cmd: "delete_workspace", workspace_id: workspaceId }));
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === "workspace_deleted" && msg.workspace_id === workspaceId) {
          ws.off("message", onMessage);
          done();
        } else if (msg.type === "error") {
          ws.off("message", onMessage);
          fail(new Error(msg.message ?? "workspace delete failed"));
        }
      } catch { /* ignore partial frames */ }
    };
    ws.on("message", onMessage);
  });
}

test("Command Center dock reserves a persistent project lane", async ({ page },info) => {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  await page.getByRole("button", { name: "Toggle Command Center dock" }).click();
  const dock = page.getByTestId("command-dock");
  await expect(dock).toBeVisible();
  await expect(dock).toContainText("Command Center");
  await expect(dock.getByLabel("Filter projects and agents")).toBeVisible();

  const viewportWidth = page.viewportSize()?.width ?? 1280;
  const dockedBox = await page.locator(".react-flow").boundingBox();
  expect(dockedBox).toBeTruthy();
  expect(dockedBox!.width).toBeLessThan(viewportWidth - 300);
  expect(dockedBox!.width).toBeGreaterThan(viewportWidth - 470);
  const dockBox = await dock.boundingBox();
  const spacesBox = await page.getByTestId("spaces-rail").boundingBox();
  expect(dockBox).toBeTruthy();
  expect(spacesBox).toBeTruthy();
  expect(spacesBox!.x).toBeGreaterThanOrEqual(dockBox!.x + dockBox!.width - 1);

  await page.reload();
  await expect(dock).toBeVisible({ timeout: 8_000 });
  await page.setViewportSize({width:500,height:800});
  const shortcuts=page.locator(".cv-bottom-dock-actions");
  const dex=page.locator(".cv-bottom-dock-dex");
  await expect(shortcuts).toBeVisible();
  await expect(dex).toBeVisible();
  const compactDockBox=await dock.boundingBox();
  const compactDexBox=await dex.boundingBox();
  expect(compactDockBox).toBeTruthy();
  expect(compactDexBox).toBeTruthy();
  expect(compactDockBox!.y).toBeGreaterThanOrEqual(compactDexBox!.y + compactDexBox!.height - 1);
  await page.screenshot({path:info.outputPath("compact.png")});

  await page.setViewportSize({width:640,height:360});
  const shortDockBox=await dock.boundingBox();
  const shortDexBox=await dex.boundingBox();
  expect(shortDockBox).toBeTruthy();
  expect(shortDexBox).toBeTruthy();
  expect(shortDockBox!.y).toBeGreaterThanOrEqual(shortDexBox!.y + shortDexBox!.height - 1);
  expect(shortDockBox!.height).toBeGreaterThanOrEqual(170);
  const zoomBox = await page.locator("button[title='Zoom out']").evaluate((el) => el.closest("nav")?.getBoundingClientRect());
  expect(zoomBox).toBeTruthy();
  const zoomOverlap = Math.max(0, Math.min(shortDockBox!.x + shortDockBox!.width, zoomBox!.right) - Math.max(shortDockBox!.x, zoomBox!.left))
    * Math.max(0, Math.min(shortDockBox!.y + shortDockBox!.height, zoomBox!.bottom) - Math.max(shortDockBox!.y, zoomBox!.top));
  expect(zoomOverlap).toBe(0);
  await expect(dock.getByLabel("Filter projects and agents")).toBeVisible();
  await page.screenshot({path:info.outputPath("compact-short.png")});

  await page.setViewportSize({width:400,height:360});
  await expect(shortcuts).toBeHidden();
  await expect(dex).toBeVisible();
  const narrowShortDockBox=await dock.boundingBox();
  const narrowShortDexBox=await dex.boundingBox();
  expect(narrowShortDockBox).toBeTruthy();
  expect(narrowShortDexBox).toBeTruthy();
  expect(narrowShortDockBox!.y).toBeGreaterThanOrEqual(narrowShortDexBox!.y + narrowShortDexBox!.height - 1);
  expect(narrowShortDockBox!.height).toBeGreaterThanOrEqual(170);
  await expect(dock.getByLabel("Filter projects and agents")).toBeVisible();

  await page.setViewportSize({width:400,height:520});
  await expect(shortcuts).toBeVisible();
  await expect.poll(async () => {
    const dockBox=await dock.boundingBox();
    const dexBox=await dex.boundingBox();
    return dockBox && dexBox ? dockBox.y - (dexBox.y + dexBox.height - 1) : -1;
  }).toBeGreaterThanOrEqual(0);
  const grownDockBox=await dock.boundingBox();
  const grownDexBox=await dex.boundingBox();
  expect(grownDockBox).toBeTruthy();
  expect(grownDexBox).toBeTruthy();

  await dock.getByRole("button", { name: "Close Command Center dock" }).click();
  await expect(dock).toBeHidden();
  await expect(shortcuts).toBeVisible();
  await page.setViewportSize({width:viewportWidth,height:900});
  await expect.poll(async () => (await page.locator(".react-flow").boundingBox())?.width ?? 0).toBeGreaterThan(viewportWidth - 8);
});

test("Command Center groups workspace agents and opens their terminal", async ({ page }, info) => {
  const { port, token, vault, repo } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  const workspaceName = `Command Center E2E ${Date.now()}`;
  await page.locator("button[title^='Tools —']").click();
  let tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "New workspace" }).click();
  await page.getByPlaceholder("workspace name").fill(workspaceName);
  const repoInput = page.getByPlaceholder("repo path (~/repos/my-app)");
  await repoInput.fill(repo);
  await repoInput.press("Enter");
  await expect(tools).toBeHidden();

  await page.locator("button[title*='New task']").first().click();
  await page.getByRole("button", { name: "Advanced spawn" }).click();
  await page.locator("button[title='Terminal']").click();
  await page.locator("select[title='spawn inside this workspace — own git worktree']").selectOption({ label: workspaceName });
  await page.locator("button", { hasText: "+ spawn" }).last().click();
  await expect(page.locator(".agent-card").first()).toBeVisible({ timeout: 10_000 });

  const id = await page.locator(".react-flow__node-agent").first().getAttribute("data-id");
  expect(id).toBeTruthy();
  try {
    await page.locator("button[title^='Tools —']").click();
    tools = page.getByRole("dialog", { name: "Tools panel" });
    await tools.getByRole("button", { name: "Add Command Center to canvas" }).click();
    await expect(tools).toBeHidden();

    const panel = page.locator(".react-flow__node[data-id='panel-command']");
    await expect(panel).toBeVisible({ timeout: 8_000 });
    await expect(panel).toContainText("1 project · 1 agent ·");
    await expect(panel).toContainText(workspaceName);
    await expect(panel.locator("[data-testid^='command-agent-']").first()).toBeVisible({ timeout: 8_000 });
    await expect(panel).toContainText(/canvas\/bash-/);
    const git = panel.getByRole("button", { name: "Git actions for bash" });
    const push = panel.getByRole("button", { name: "Push", exact: true });
    await expect(push).toHaveCount(0);
    await git.click();
    await expect(git).toHaveAttribute("aria-expanded", "true");
    await expect(panel.getByRole("group", { name: "Git for bash" })).toContainText(/canvas\/bash-/);
    await expect(push).toBeVisible();
    await git.click();
    await expect(push).toHaveCount(0);
    await expect(panel.locator("button[title$='terminal']").first()).toBeVisible();

    const detailsToggle = panel.getByRole("button", { name: "Details for bash" });
    await expect(detailsToggle).toBeVisible();
    await detailsToggle.click();
    const details = panel.getByTestId(`command-agent-detail-${id}`);
    await expect(details).toBeVisible();
    await expect(details).toContainText("Provider");
    await expect(details).toContainText(workspaceName);
    await expect(details).toContainText("Permission");
    await expect(details).toContainText(/canvas\/bash-/);
    await expect(details.getByRole("button", { name: "Terminal" })).toBeVisible();
    await expect(details.getByRole("button", { name: "Focus" })).toBeVisible();
    await panel.screenshot({ path: info.outputPath("agent-detail.png") });
    await detailsToggle.click();
    await expect(details).toHaveCount(0);

    await panel.getByLabel("Filter projects and agents").fill("no-such-agent");
    await expect(panel).toContainText("No matching projects");
    await panel.getByLabel("Filter projects and agents").fill(workspaceName);
    await expect(panel.locator("[data-testid^='command-agent-']").first()).toBeVisible();

    const agentTestId = await panel.locator("[data-testid^='command-agent-']").first().getAttribute("data-testid");
    expect(agentTestId).toBe(`command-agent-${id}`);
    await panel.locator("button[title^='focus ']").first().click();
    await expect.poll(async () => {
      const agentZ = await page.locator(".react-flow__node-agent").first().evaluate((el) => Number(getComputedStyle(el).zIndex));
      const panelZ = await panel.evaluate((el) => Number(getComputedStyle(el).zIndex));
      return agentZ > panelZ;
    }, { timeout: 5_000 }).toBe(true);
    await panel.locator("button[title$='terminal']").first().click();
    await expect(page.locator(".terminal-drawer .xterm")).toBeVisible({ timeout: 8_000 });
  } finally {
    // A leftover workspace changes the layout and empty states in later specs.
    await cleanupWorkspace(port, token, workspaceName, id!);
  }
  await expect(page.locator(".react-flow__node-workspace").filter({ hasText: workspaceName })).toHaveCount(0);
});
