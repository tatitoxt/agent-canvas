import { expect, test } from "./fixtures.mjs";
import { readFileSync } from "node:fs";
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

  await reloadedCard.click();
  const openTerminal = reloadedCard.locator("[title='Open terminal']");
  await expect(openTerminal).toBeVisible();
  await openTerminal.click();
  await expect(page.getByTestId("structured-acp-notice")).toBeVisible();
  await expect(page.locator(".terminal-drawer .xterm")).toHaveCount(0);
  await expect(page.getByTestId("structured-acp-notice")).toContainText("no terminal scrollback");
  await reloadedCard.screenshot({ path: info.outputPath("acp-roundtrip.png") });
});
