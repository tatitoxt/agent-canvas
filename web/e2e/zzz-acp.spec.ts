import { expect, test } from "./fixtures.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import WebSocket from "ws";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault, repo, home } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault, repo, home };
}

type ControlMessage = { type?: string; name?: string; agent_id?: string; canvas_id?: string };

function nextJsonMessage(ws: WebSocket, predicate: (msg: ControlMessage) => boolean, timeoutMs = 5_000): Promise<ControlMessage> {
  return new Promise((resolveMessage, reject) => {
    const timer = setTimeout(() => finish(new Error("timed out waiting for canvasd message")), timeoutMs);
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(data.toString()) as ControlMessage;
        if (predicate(msg)) finish(null, msg);
      } catch { /* binary PTY frames are not control JSON */ }
    };
    const finish = (error: Error | null, msg?: ControlMessage) => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      if (error) reject(error);
      else resolveMessage(msg!);
    };
    ws.on("message", onMessage);
  });
}

async function killAgent(port: number, token: string, agentId: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise<void>((resolveOpen, reject) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ cmd: "authenticate", token }));
  await nextJsonMessage(ws, (msg) => msg.type === "snapshot");
  ws.send(JSON.stringify({ cmd: "confirm_destructive", agent_id: agentId, action: "kill" }));
  await nextJsonMessage(ws, (msg) => msg.type === "status" && msg.agent_id === agentId && (msg as { status?: string }).status === "exited", 8_000);
  ws.close();
}

async function spawnAcpAgent(port: number, token: string, name: string, command: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise<void>((resolveOpen, reject) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ cmd: "authenticate", token }));
  await nextJsonMessage(ws, (msg) => msg.type === "snapshot");
  ws.send(JSON.stringify({
    cmd: "spawn_agent",
    name,
    command,
    cwd: ".",
    workspace_id: null,
    permission: "auto",
    board_id: "main",
    account_id: null,
    initial_input: null,
  }));
  const spawned = await nextJsonMessage(ws, (msg) => msg.type === "spawned" && msg.name === name, 8_000);
  ws.close();
  return spawned.agent_id!;
}

async function expectCardInViewport(
  page: import("@playwright/test").Page,
  card: import("@playwright/test").Locator,
) {
  await expect.poll(async () => {
    const box = await card.boundingBox();
    if (!box) return false;
    const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
    return box.x < viewport.width
      && box.x + box.width > 0
      && box.y < viewport.height
      && box.y + box.height > 0;
  }, { timeout: 2_000 }).toBe(true);
}

test("structured ACP agents round-trip prompt text into the durable thread", async ({ page }, info) => {
  const { port, token } = await boot(page);
  const name = `acp-e2e-${Date.now()}`;
  // Bare-name resolution must use the propagated agent PATH rather than the
  // daemon process environment, so this also covers ACP env forwarding.
  const command = "acp:acp-fixture";
  const agentId = await spawnAcpAgent(port, token, name, command);
  const card = page.locator(`.react-flow__node[data-id="${agentId}"] .agent-card`);
  await expect(card).toBeVisible({ timeout: 10_000 });

  await expect(card.getByTestId("agent-card-task")).toContainText("structured ACP · use Chat");
  await card.getByRole("button", { name: "Chat", exact: true }).click();
  const log = card.getByRole("log");
  await expect(card.getByRole("status")).toContainText("Via ACP");
  await card.getByLabel(`Message ${name}`).fill("hello structured fixture");
  await card.getByRole("button", { name: "Send message" }).click();
  await expect(log).toContainText("hello structured fixture", { timeout: 8_000 });
  await expect(log).toContainText("prompt accepted by Canvas;", { timeout: 8_000 });
  await expect(log).toContainText("structured fixture answer", { timeout: 8_000 });
  await expect(log.locator(".cv-thread-author").first()).toContainText("ACP");
  await expect(log).not.toContainText("collecting reply");
  const overflow = await log.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  // Reload through the authoritative SQLite thread rather than the optimistic
  // local mirror: operator input, receipt metadata, and the structured model
  // reply must all survive. Clearing only the local mirror proves the durable
  // rows are authoritative rather than a persisted browser echo.
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage).filter((key) => key.startsWith("cv-thread-log"))) {
      localStorage.removeItem(key);
    }
  });
  await page.reload();
  const reloadedCard = page.locator(`.react-flow__node[data-id="${agentId}"] .agent-card`);
  await expect(reloadedCard).toBeVisible({ timeout: 10_000 });
  await reloadedCard.getByRole("button", { name: "Chat", exact: true }).click();
  const durableLog = reloadedCard.getByRole("log");
  await expect(durableLog).toContainText("hello structured fixture", { timeout: 8_000 });
  await expect(durableLog).toContainText("Prompt accepted by Canvas.", { timeout: 8_000 });
  await expect(durableLog).toContainText("structured fixture answer", { timeout: 8_000 });

  await reloadedCard.locator("[title='Open terminal']").evaluate((element: HTMLButtonElement) => element.click());
  await expect(page.getByTestId("structured-acp-notice")).toBeVisible();
  await expect(page.locator(".terminal-drawer .xterm")).toHaveCount(0);
  await expect(page.getByTestId("structured-acp-notice")).toContainText("no terminal scrollback");
  await reloadedCard.screenshot({ path: info.outputPath("acp-roundtrip.png") });
});

test("conversation fork seeds durable context into a copied ACP worktree", async ({ page }, info) => {
  const { port, token, repo } = await boot(page);
  const name = `acp-fork-${Date.now()}`;
  const agentId = await spawnAcpAgent(port, token, name, "acp:acp-fixture");
  const sourceWorktree = resolve(repo, ".canvas-worktrees", agentId);
  writeFileSync(resolve(sourceWorktree, "fork-context.txt"), "copy me into the fork\n");

  const sourceCard = page.locator(`.react-flow__node[data-id="${agentId}"] .agent-card`);
  await expect(sourceCard).toBeVisible({ timeout: 10_000 });
  await sourceCard.getByRole("button", { name: "Chat", exact: true }).click();
  await sourceCard.getByLabel(`Message ${name}`).fill("seeded source question");
  await sourceCard.getByRole("button", { name: "Send message" }).click();
  await expect(sourceCard.getByRole("log")).toContainText("structured fixture answer", { timeout: 8_000 });
  await sourceCard.getByLabel(`Message ${name}`).fill("later source question");
  await sourceCard.getByRole("button", { name: "Send message" }).click();
  await expect(sourceCard.getByRole("log").locator("div[data-kind='reply']")).toHaveCount(2, { timeout: 8_000 });

  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Source Control to canvas" }).click();
  const sourceControl = page.locator(".react-flow__node[data-id='panel-sc']");
  await expect(sourceControl).toBeVisible();
  await expect(sourceControl).toContainText("fork-context.txt", { timeout: 8_000 });
  await sourceControl.getByRole("button", { name: "review diff" }).click();

  const review = page.locator(".react-flow__node[data-id='panel-review']");
  await expect(review).toBeVisible();
  await review.getByRole("button", { name: "fork conversation" }).click();
  const dialog = page.getByRole("dialog", { name: "Fork conversation" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("visible seed otherwise");
  await expect(dialog).toContainText("excludes memory and setup envelopes");
  const checkpoint = dialog.getByLabel(/context checkpoint/i);
  await expect(checkpoint.locator("option")).toHaveCount(2, { timeout: 8_000 });
  await checkpoint.selectOption({ index: 1 });
  await expect(dialog).toContainText("through durable checkpoint #");
  await dialog.getByLabel(/what should the fork do/i).fill("continue alternate safely");
  await dialog.screenshot({ path: info.outputPath("conversation-fork-dialog.png") });
  await dialog.getByRole("button", { name: "fork conversation" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".glass-pill").filter({ hasText: "conversation with a context seed" })).toBeVisible({ timeout: 10_000 });

  let forkedId: string | undefined;
  await expect.poll(async () => {
    const agentIds = await page.locator(".react-flow__node[data-id]").evaluateAll((nodes) =>
      nodes
        .filter((node) => node.querySelector(".agent-card"))
        .map((node) => node.getAttribute("data-id"))
        .filter((id): id is string => Boolean(id))
    );
    forkedId = agentIds.find((id) => id !== agentId && !id.startsWith("panel-"));
    return forkedId;
  }, { timeout: 8_000 }).not.toBeUndefined();
  expect(forkedId).toBeTruthy();
  const forkCard = page.locator(`.react-flow__node[data-id="${forkedId}"] .agent-card`);
  await expect(forkCard).toBeVisible({ timeout: 10_000 });
  await expectCardInViewport(page, forkCard);
  await forkCard.getByRole("button", { name: "Chat", exact: true }).click();
  const forkLog = forkCard.getByRole("log");
  await expect(forkLog).toContainText("Operator goal: continue alternate safely.", { timeout: 10_000 });
  await expect(forkLog).toContainText("Operator: seeded source question");
  await expect(forkLog).toContainText("Agent: structured fixture answer");
  await expect(forkLog).not.toContainText("Operator: later source question");
  await expect(forkLog).toContainText("structured fixture answer", { timeout: 10_000 });
  const forkOverflow = await forkLog.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(forkOverflow).toBeLessThanOrEqual(1);

  await expect(sourceCard.getByRole("log")).not.toContainText("Operator goal: continue alternate safely.");
  expect(readFileSync(resolve(repo, ".canvas-worktrees", forkedId!, "fork-context.txt"), "utf8")).toBe("copy me into the fork\n");
  expect(readFileSync(resolve(sourceWorktree, "fork-context.txt"), "utf8")).toBe("copy me into the fork\n");
  await forkCard.screenshot({ path: info.outputPath("conversation-fork-thread.png") });
});

test("conversation fork uses exact provider history when the capability is advertised", async ({ page }, info) => {
  const { port, token, repo } = await boot(page);
  const name = `acp-exact-fork-${Date.now()}`;
  const agentId = await spawnAcpAgent(port, token, name, "acp:acp-exact-fixture");
  const sourceWorktree = resolve(repo, ".canvas-worktrees", agentId);
  writeFileSync(resolve(sourceWorktree, "exact-fork-context.txt"), "copy exact context file\n");

  const sourceCard = page.locator(`.react-flow__node[data-id="${agentId}"] .agent-card`);
  await expect(sourceCard).toBeVisible({ timeout: 10_000 });
  await sourceCard.getByRole("button", { name: "Chat", exact: true }).click();
  await sourceCard.getByLabel(`Message ${name}`).fill("exact browser seed question");
  await sourceCard.getByRole("button", { name: "Send message" }).click();
  await expect(sourceCard.getByRole("log")).toContainText("fixture reply: exact browser seed question", { timeout: 8_000 });

  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Source Control to canvas" }).click();
  const sourceControl = page.locator(".react-flow__node[data-id='panel-sc']");
  await expect(sourceControl).toBeVisible();
  await expect(sourceControl).toContainText("exact-fork-context.txt", { timeout: 8_000 });
  await sourceControl.getByRole("button", { name: "review diff" }).click();

  const review = page.locator(".react-flow__node[data-id='panel-review']");
  await expect(review).toBeVisible();
  await review.getByRole("button", { name: "fork conversation" }).click();
  const dialog = page.getByRole("dialog", { name: "Fork conversation" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Exact copy when the provider supports it");
  await expect(dialog).toContainText("not replayed as old Canvas messages");
  await dialog.getByLabel(/what should the fork do/i).fill("continue with exact history");
  await dialog.getByRole("button", { name: "fork conversation" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".glass-pill").filter({ hasText: "conversation with exact provider history" })).toBeVisible({ timeout: 15_000 });

  let forkedId: string | undefined;
  await expect.poll(async () => {
    const agentIds = await page.locator(".react-flow__node[data-id]").evaluateAll((nodes) =>
      nodes
        .filter((node) => node.querySelector(".agent-card"))
        .map((node) => node.getAttribute("data-id"))
        .filter((id): id is string => Boolean(id))
    );
    forkedId = agentIds.find((id) => id !== agentId && !id.startsWith("panel-"));
    return forkedId;
  }, { timeout: 8_000 }).not.toBeUndefined();
  expect(forkedId).toBeTruthy();
  const forkCard = page.locator(`.react-flow__node[data-id="${forkedId}"] .agent-card`);
  await expect(forkCard).toBeVisible({ timeout: 10_000 });
  await expectCardInViewport(page, forkCard);
  await forkCard.getByRole("button", { name: "Chat", exact: true }).click();
  const forkLog = forkCard.getByRole("log");
  await expect(forkLog).toContainText("Canvas forked the prior provider session exactly", { timeout: 15_000 });
  await expect(forkLog).toContainText("exact history visible: exact browser seed question", { timeout: 15_000 });
  await expect(forkLog).not.toContainText("Durable conversation excerpt");
  await expect(sourceCard.getByRole("log")).not.toContainText("continue with exact history");
  expect(readFileSync(resolve(repo, ".canvas-worktrees", forkedId!, "exact-fork-context.txt"), "utf8")).toBe("copy exact context file\n");
  await forkCard.screenshot({ path: info.outputPath("conversation-fork-exact-thread.png") });
});

test("ACP fresh sessions stay available when the provider cannot restore", async ({ page }, info) => {
  const { port, token } = await boot(page);
  const name = `acp-fresh-${Date.now()}`;
  const agentId = await spawnAcpAgent(port, token, name, "acp:acp-fixture");
  const card = page.locator(`.react-flow__node[data-id="${agentId}"] .agent-card`);
  await expect(card).toBeVisible({ timeout: 10_000 });

  await killAgent(port, token, agentId);
  await card.locator("[title='Open terminal']").evaluate((element: HTMLButtonElement) => element.click());
  const drawer = page.locator(".terminal-drawer");
  await expect(drawer).toBeVisible({ timeout: 8_000 });
  await expect(drawer.getByRole("button", { name: "continue", exact: true })).toHaveCount(0);
  const freshButton = drawer.getByRole("button", { name: "new session", exact: true });
  await expect(freshButton).toBeVisible();
  await expect(freshButton).toHaveAttribute("title", /new provider conversation/);
  await drawer.hover();
  await expect(freshButton).toBeVisible();
  const drawerBox = await drawer.boundingBox();
  const freshBox = await freshButton.boundingBox();
  expect(drawerBox).not.toBeNull();
  expect(freshBox).not.toBeNull();
  expect(freshBox!.x).toBeGreaterThanOrEqual(drawerBox!.x - 1);
  expect(freshBox!.x + freshBox!.width).toBeLessThanOrEqual(drawerBox!.x + drawerBox!.width + 1);
  await drawer.screenshot({ path: info.outputPath("acp-fresh-without-restore.png") });

  await freshButton.click();
  await expect(drawer.getByRole("button", { name: "kill", exact: true })).toBeVisible({ timeout: 10_000 });
});

test("ACP permission requests use exact provider options and persist their decision", async ({ page }, info) => {
  const { port, token } = await boot(page);
  const name = `acp-permission-${Date.now()}`;
  const agentId = await spawnAcpAgent(port, token, name, "acp:acp-fixture");
  const card = page.locator(`.react-flow__node[data-id="${agentId}"] .agent-card`);
  await expect(card).toBeVisible({ timeout: 10_000 });
  await card.getByRole("button", { name: "Chat", exact: true }).click();
  const log = card.getByRole("log");
  await card.getByLabel(`Message ${name}`).fill("permission cleanup");
  await card.getByRole("button", { name: "Send message" }).click();
  await expect(log).toContainText("permission cleanup", { timeout: 8_000 });

  const approvalBar = page.getByTestId("global-approval-bar");
  await expect(approvalBar).toBeVisible({ timeout: 8_000 });
  await expect(approvalBar).toContainText("Run destructive cleanup");
  await expect(approvalBar.getByRole("button", { name: "Allow once", exact: true })).toBeVisible();
  await expect(approvalBar.getByRole("button", { name: "Always allow", exact: true })).toBeVisible();
  await expect(approvalBar.getByRole("button", { name: "Reject once", exact: true })).toBeVisible();
  await expect(approvalBar.getByRole("button", { name: "Always reject", exact: true })).toBeVisible();
  await expect(approvalBar).not.toContainText("rm -rf build-cache");
  await approvalBar.locator(".cv-approval-command").click();
  await expect(approvalBar).toContainText("rm -rf build-cache");
  await approvalBar.screenshot({ path: info.outputPath("acp-permission-bar.png") });

  // A reconnect must restore the live provider-held permission from the
  // snapshot, including exact options, before the operator answers it.
  await page.reload();
  const reconnectedBar = page.getByTestId("global-approval-bar");
  await expect(reconnectedBar).toBeVisible({ timeout: 10_000 });
  await expect(reconnectedBar).toContainText("Run destructive cleanup");
  await expect(reconnectedBar.getByRole("button", { name: "Reject once", exact: true })).toBeVisible();

  // Choosing Reject once proves the client sends the exact advertised option
  // identity/kind: the fixture answers differently for allow vs reject.
  await reconnectedBar.getByRole("button", { name: "Reject once", exact: true }).click();
  await expect(reconnectedBar).toBeHidden({ timeout: 8_000 });
  const reconnectedCard = page.locator(`.react-flow__node[data-id="${agentId}"] .agent-card`);
  await reconnectedCard.getByRole("button", { name: "Chat", exact: true }).click();
  const reconnectedLog = reconnectedCard.getByRole("log");
  await expect(reconnectedLog).toContainText("ACP permission rejected: Run destructive cleanup", { timeout: 8_000 });
  await expect(reconnectedLog).toContainText("permission rejected", { timeout: 8_000 });

  // When no advertised option matches the operator's intent, Canvas can cancel
  // the whole provider turn instead of inventing a rejection option.
  await reconnectedCard.getByLabel(`Message ${name}`).fill("permission cleanup again");
  await reconnectedCard.getByRole("button", { name: "Send message" }).click();
  await expect(reconnectedBar).toBeVisible({ timeout: 8_000 });
  await expect(reconnectedCard.getByRole("button", { name: "Allow once", exact: true })).toBeVisible();
  await expect(reconnectedCard.getByRole("button", { name: "Always reject", exact: true })).toBeVisible();
  await reconnectedBar.getByRole("button", { name: "cancel turn", exact: true }).click();
  await expect(reconnectedLog).toContainText("ACP permission cancelled: Run destructive cleanup", { timeout: 8_000 });
  await expect(reconnectedLog).toContainText("permission cancelled", { timeout: 8_000 });

  await page.evaluate(() => {
    for (const key of Object.keys(localStorage).filter((key) => key.startsWith("cv-thread-log"))) {
      localStorage.removeItem(key);
    }
  });
  await page.reload();
  const reloadedCard = page.locator(`.react-flow__node[data-id="${agentId}"] .agent-card`);
  await expect(reloadedCard).toBeVisible({ timeout: 10_000 });
  await reloadedCard.getByRole("button", { name: "Chat", exact: true }).click();
  const durableLog = reloadedCard.getByRole("log");
  await expect(durableLog).toContainText("permission cleanup", { timeout: 8_000 });
  await expect(durableLog).toContainText("ACP permission rejected: Run destructive cleanup", { timeout: 8_000 });
  await expect(durableLog).toContainText("permission rejected", { timeout: 8_000 });
});
