import { test, expect } from "./fixtures.mjs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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

async function snapshotOf(port: number, token: string): Promise<any> {
  return controlSocket<any>(port, token, (ws, snapshot, done) => {
    ws.close();
    done(snapshot);
  });
}

async function cleanupWorkspace(port: number, token: string, workspaceName: string, agentId?: string) {
  const initial = await snapshotOf(port, token);
  const workspaceId = (initial.workspaces ?? []).find((workspace: { name?: string; workspace_id?: string }) => workspace.name === workspaceName)?.workspace_id;
  if (!workspaceId) return;
  const resolvedAgentIds = agentId
    ? [agentId]
    : (initial.agents ?? []).filter((agent: { workspace_id?: string }) => agent.workspace_id === workspaceId).map((agent: { agent_id?: string }) => agent.agent_id).filter(Boolean) as string[];
  for (const resolvedAgentId of resolvedAgentIds) {
    await controlSocket<void>(port, token, (ws, _snapshot, done, fail) => {
      ws.send(JSON.stringify({ cmd: "confirm_destructive", agent_id: resolvedAgentId, action: "forget" }));
      const onMessage = (data: WebSocket.RawData) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === "status" && msg.agent_id === resolvedAgentId) {
            ws.off("message", onMessage);
            done();
          } else if (msg.type === "error") {
            ws.off("message", onMessage);
            fail(new Error(msg.message ?? "forget failed"));
          }
        } catch { /* ignore binary frames */ }
      };
      ws.on("message", onMessage);
    });
    const deadline = Date.now() + 5_000;
    for (;;) {
      const snapshot = await snapshotOf(port, token);
      if (!(snapshot.agents ?? []).some((agent: { agent_id?: string }) => agent.agent_id === resolvedAgentId)) break;
      if (Date.now() > deadline) throw new Error(`agent still present after forget: ${resolvedAgentId}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  await controlSocket<void>(port, token, (ws, _snapshot, done, fail) => {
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
      } catch { /* ignore binary frames */ }
    };
    ws.on("message", onMessage);
  });
}

test("Review renders a workspace worktree diff by file and opens from Source Control", async ({ page }) => {
  const { port, token, vault, repo, home } = stack();
  const workspaceName = `Review E2E ${Date.now()}`;
  const ampPath = resolve(home, "bin", "amp");
  const originalAmp = readFileSync(ampPath, "utf8");
  writeFileSync(ampPath, "#!/bin/sh\nprintf 'fake Amp session\\n'\nprintf 'process write\\n' > process-startup.txt\nsleep 30\n");
  try {
    await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
    await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
    await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

    await page.locator("button[title^='Tools —']").click();
    const tools = page.getByRole("dialog", { name: "Tools panel" });
    await tools.getByRole("button", { name: "New workspace" }).click();
    await page.getByPlaceholder("workspace name").fill(workspaceName);
    const repoInput = page.getByPlaceholder("repo path (~/repos/my-app)");
    await repoInput.fill(repo);
    await repoInput.press("Enter");
    await expect(tools).toBeHidden();

    await page.locator("button[title*='New task']").first().click();
    await page.getByRole("button", { name: "Advanced spawn" }).click();
    await page.locator("button[title='Amp']").click();
    await page.locator("select[title='spawn inside this workspace — own git worktree']").selectOption({ label: workspaceName });
    await page.locator("button", { hasText: "+ spawn" }).last().click();
    await expect(page.locator(".agent-card").first()).toBeVisible({ timeout: 10_000 });

    await page.locator("button[title^='Tools —']").click();
    const dock = page.getByRole("dialog", { name: "Tools panel" });
    await dock.getByRole("button", { name: "Add Source Control to canvas" }).click();
    await expect(dock).toBeHidden();
    const sourceControl = page.locator(".react-flow__node[data-id='panel-sc']");
    await expect(sourceControl).toBeVisible();
    const worktree = await sourceControl.locator("div[title]").first().getAttribute("title");
    expect(worktree).toBeTruthy();
    await expect.poll(() => existsSync(resolve(worktree!, "process-startup.txt")), { timeout: 5_000 }).toBe(true);

    writeFileSync(resolve(worktree!, "e2e-review.txt"), "hello review\nsecond line\n");
    await expect(sourceControl).toContainText("e2e-review.txt", { timeout: 8_000 });
    await sourceControl.locator("button[title^='review ']").click();

    const review = page.locator(".react-flow__node[data-id='panel-review']");
    await expect(review).toBeVisible();
    await expect.poll(async () => {
      const reviewZ = await review.evaluate((el) => Number(getComputedStyle(el).zIndex));
      const sourceZ = await sourceControl.evaluate((el) => Number(getComputedStyle(el).zIndex));
      return reviewZ > sourceZ;
    }, { timeout: 5_000 }).toBe(true);
    await expect(review).toContainText("1 worktree", { timeout: 8_000 });
    await expect(review).toContainText("e2e-review.txt", { timeout: 8_000 });
    await expect(review).toContainText("hello review", { timeout: 8_000 });
    await expect(review).toContainText("second line");
    await expect(review.locator("button[title^='reload diff']")).toBeVisible();
    await expect(review.locator("button[title='copy the visible unified diff']")).toBeVisible();
    const addFile = review.locator("button[title='send e2e-review.txt as review context']");
    await expect(addFile).toBeVisible();
    const addHunk = review.locator("button[title='send this hunk of e2e-review.txt as review context']");
    await expect(addHunk).toBeVisible();
    await addHunk.click();
    const hunkDelivery = page.getByRole("dialog", { name: "Confirm delivery" });
    await expect(hunkDelivery).toContainText("scope: hunk");
    await expect(hunkDelivery).toContainText("hunk: @@");
    await hunkDelivery.getByRole("button", { name: "Cancel" }).click();
    await expect(hunkDelivery).toHaveCount(0);

    await review.locator("button[title='comment on line 1 of e2e-review.txt']").click();
    await review.getByPlaceholder("comment on e2e-review.txt:1").fill("make this first line more explicit about git push -f");
    await review.getByRole("button", { name: "queue comment" }).click();
    const tray = review.getByTestId("review-comment-tray");
    await expect(tray).toBeVisible();
    await expect(tray).toContainText("Review diff → amp");
    await expect(tray).toContainText("1 comment");
    await expect(tray).toContainText("make this first line more explicit about git push -f");
    await expect(tray.getByRole("button", { name: "send comments" })).toBeEnabled();

    writeFileSync(resolve(worktree!, "e2e-review.txt"), "hello review updated\nsecond line\n");
    await review.locator("button[title^='reload diff']").click();
    await expect(review).toContainText("hello review updated", { timeout: 8_000 });
    await expect(tray).toContainText("stale", { timeout: 8_000 });
    await expect(tray.getByRole("button", { name: "send comments" })).toBeEnabled();

    const openStaleOverride = async () => {
      await tray.getByRole("button", { name: "send comments" }).click();
      const commentDelivery = page.getByRole("dialog", { name: "Confirm delivery" });
      await expect(commentDelivery).toBeVisible();
      await expect(commentDelivery).toContainText("diff comments");
      await expect(commentDelivery).toContainText("1 comment across 1 file");
      await expect(commentDelivery).toContainText("e2e-review.txt");
      await expect(commentDelivery).toContainText("diff freshness");
      await expect(commentDelivery).toContainText("will be rechecked before sending");
      await commentDelivery.getByRole("button", { name: "Send comments" }).click();
      const staleDelivery = page.getByRole("dialog", { name: "Confirm delivery" });
      await expect(staleDelivery).toBeVisible();
      await expect(staleDelivery).toContainText("stale diff comments");
      await expect(staleDelivery).toContainText("no longer matches the refreshed diff");
      await expect(staleDelivery).toContainText("original quoted line as reference data");
      await expect(staleDelivery).toContainText("anchors only as historical reference data");
      await expect(staleDelivery).toContainText("\"stale\":true");
      return staleDelivery;
    };

    const cancelledStaleDelivery = await openStaleOverride();
    await cancelledStaleDelivery.getByRole("button", { name: "Cancel" }).click();
    await expect(cancelledStaleDelivery).toHaveCount(0);
    await expect(page.getByTestId("global-approval-bar")).toHaveCount(0);

    const staleDelivery = await openStaleOverride();
    await staleDelivery.getByRole("button", { name: "Send anyway" }).click();
    await expect(staleDelivery).toHaveCount(0);
    await expect(page.locator(".glass-pill").filter({ hasText: "held for approval" })).toBeVisible({ timeout: 4_000 });

    await review.locator("button[title='comment on line 2 of e2e-review.txt']").click();
    await review.getByPlaceholder("comment on e2e-review.txt:2").fill("second line can stay separate");
    await review.getByRole("button", { name: "queue comment" }).click();
    const approvalSnapshot = await snapshotOf(port, token);
    const approvalAgent = (approvalSnapshot.agents ?? []).find((agent: { workspace_id?: string; agent_id?: string }) => {
      const workspaceId = (approvalSnapshot.workspaces ?? []).find((workspace: { name?: string; workspace_id?: string }) => workspace.name === workspaceName)?.workspace_id;
      return agent.workspace_id === workspaceId;
    });
    expect(approvalAgent?.agent_id).toBeTruthy();
    const approvalBar = page.getByTestId("global-approval-bar");
    await expect(approvalBar).toBeVisible();
    await expect(approvalBar).toContainText("1 approval");
    await expect(approvalBar).toContainText("amp");
    await expect(approvalBar.getByRole("button", { name: "allow" })).toBeVisible();
    await expect(approvalBar.getByRole("button", { name: "always" })).toBeVisible();
    await expect(approvalBar.getByRole("button", { name: "deny" })).toBeVisible();
    const approvalBarBox = await approvalBar.boundingBox();
    const spawnBarBox = await page.getByTestId("spawn-bar").boundingBox();
    const bottomDockBox = await page.locator(".cv-bottom-dock-frame").boundingBox();
    expect(approvalBarBox).toBeTruthy();
    expect(spawnBarBox).toBeTruthy();
    expect(bottomDockBox).toBeTruthy();
    expect(approvalBarBox!.y + approvalBarBox!.height).toBeLessThanOrEqual(spawnBarBox!.y + 1);
    expect(spawnBarBox!.y + spawnBarBox!.height).toBeLessThanOrEqual(bottomDockBox!.y + 1);

    const commandPreview = approvalBar.locator(".cv-approval-command");
    await commandPreview.click();
    await expect(commandPreview).toHaveAttribute("aria-expanded", "true");
    await commandPreview.click();
    await expect(commandPreview).toHaveAttribute("aria-expanded", "false");

    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Pencil markups" }).click();
    const pencilOverlay = page.getByTestId("pencil-overlay");
    await expect(pencilOverlay).toBeVisible();
    await expect(approvalBar).toBeHidden();
    await page.mouse.move(approvalBarBox!.x + approvalBarBox!.width / 2, approvalBarBox!.y + 8);
    await page.mouse.down();
    await page.mouse.move(approvalBarBox!.x + approvalBarBox!.width / 2 + 28, approvalBarBox!.y + 8);
    await page.mouse.up();
    await expect(pencilOverlay.locator("polyline")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(pencilOverlay).toHaveCount(0);
    await expect(approvalBar).toBeVisible();

    await approvalBar.getByRole("button", { name: "allow" }).click();
    await expect(approvalBar).toHaveCount(0, { timeout: 4_000 });
    await expect(page.locator(".glass-pill").filter({ hasText: "1 review comment queued" })).toBeVisible({ timeout: 4_000 });
    const heldTray = review.getByTestId("review-comment-tray");
    await expect(heldTray).toContainText("second line can stay separate");
    await expect(heldTray).not.toContainText("make this first line more explicit about git push -f");
    await heldTray.getByRole("button", { name: "remove" }).click();
    await expect(heldTray).toHaveCount(0);
    await page.waitForTimeout(500);

    await addFile.click();
    const contextDelivery = page.getByRole("dialog", { name: "Confirm delivery" });
    await expect(contextDelivery).toBeVisible();
    await expect(contextDelivery).toContainText("diff context");
    await expect(contextDelivery).toContainText("scope: file");
    await expect(contextDelivery).toContainText("uncommitted diff · e2e-review.txt");
    await expect(contextDelivery).toContainText("diff snapshot");
    await contextDelivery.getByRole("button", { name: "Send file" }).click();
    await expect(contextDelivery).toHaveCount(0);
    await expect(page.locator(".glass-pill").filter({ hasText: "review context queued" })).toBeVisible({ timeout: 3_000 });

    await review.getByRole("button", { name: "fork output" }).click();
    await expect(page.locator(".glass-pill").filter({ hasText: "forked" })).toBeVisible({ timeout: 8_000 });
    const forkChipText = await review.locator("button[title='review amp fork']").textContent();
    expect(forkChipText).toContain("2 changed");
    await expect(review).toContainText("2 worktrees", { timeout: 8_000 });
    await expect(review.getByTestId("conflict-radar")).toBeVisible({ timeout: 8_000 });
    await expect(review.getByTestId("conflict-radar")).toContainText("2 uncommitted files touched by multiple worktrees");
    await expect(review.getByTestId("conflict-radar")).toContainText("e2e-review.txt");
    await expect(review.locator("button", { hasText: "overlap" })).toHaveCount(2);
    await review.locator("button[title='comment on line 1 of e2e-review.txt']").click();
    const crossWorktreeComposer = review.getByPlaceholder("comment on e2e-review.txt:1");
    await expect(crossWorktreeComposer).toBeVisible();
    await review.locator("button[title='review amp']").click();
    await expect(crossWorktreeComposer).toHaveCount(0);
    const snapshot = await snapshotOf(port, token);
    const workspaceId = (snapshot.workspaces ?? []).find((workspace: { name?: string; workspace_id?: string }) => workspace.name === workspaceName)?.workspace_id;
    const forked = (snapshot.agents ?? []).find((agent: { workspace_id?: string; name?: string }) => agent.workspace_id === workspaceId && agent.name?.endsWith(" fork"));
    expect(forked?.agent_id).toBeTruthy();
    expect(forked?.repo).toBe(repo);
    const source = (snapshot.agents ?? []).find((agent: { workspace_id?: string; name?: string }) => agent.workspace_id === workspaceId && !agent.name?.endsWith(" fork"));
    expect(source?.agent_id).toBeTruthy();
    expect(source?.repo).toBe(repo);
    const sourceBox = await page.locator(`.react-flow__node[data-id='${source.agent_id}']`).boundingBox();
    const forkBox = await page.locator(`.react-flow__node[data-id='${forked.agent_id}']`).boundingBox();
    expect(sourceBox).toBeTruthy();
    expect(forkBox).toBeTruthy();
    const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
    expect(forkBox!.x < viewport.width && forkBox!.x + forkBox!.width > 0 && forkBox!.y < viewport.height && forkBox!.y + forkBox!.height > 0).toBe(true);
    const overlapX = Math.max(0, Math.min(sourceBox!.x + sourceBox!.width, forkBox!.x + forkBox!.width) - Math.max(sourceBox!.x, forkBox!.x));
    const overlapY = Math.max(0, Math.min(sourceBox!.y + sourceBox!.height, forkBox!.y + forkBox!.height) - Math.max(sourceBox!.y, forkBox!.y));
    expect(overlapX * overlapY).toBe(0);
    expect(readFileSync(resolve(repo, ".canvas-worktrees", forked.agent_id, "e2e-review.txt"), "utf8")).toBe("hello review updated\nsecond line\n");
    expect(readFileSync(resolve(repo, ".canvas-worktrees", forked.agent_id, "process-startup.txt"), "utf8")).toBe("process write\n");
  } finally {
    writeFileSync(ampPath, originalAmp);
    await cleanupWorkspace(port, token, workspaceName);
  }
});
