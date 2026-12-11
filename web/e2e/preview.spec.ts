import { expect, test } from "./fixtures.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import WebSocket from "ws";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault, repo } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault, repo };
}

type ControlMessage = { type?: string; name?: string; agent_id?: string };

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

async function spawnPreviewAgent(port: number, token: string, name: string, url: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise<void>((resolveOpen, reject) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ cmd: "authenticate", token }));
  await nextJsonMessage(ws, (msg) => msg.type === "snapshot");
  const command = `sh -c 'printf "Local: ${url}\\n"; exec cat'`;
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
  const spawned = await nextJsonMessage(ws, (msg) => msg.type === "spawned" && msg.name === name);
  ws.close();
  return spawned.agent_id!;
}

test("agent localhost output opens a preview that can be sent back for review", async ({ page }) => {
  const { port, token } = await boot(page);
  const name = `preview-e2e-${Date.now()}`;
  const previewPort = 5700 + (Date.now() % 500);
  const url = `http://localhost:${previewPort}/`;
  await spawnPreviewAgent(port, token, name, url);

  const agent = page.locator(".agent-card").filter({ hasText: name });
  await expect(agent).toBeVisible({ timeout: 10_000 });
  const openPreview = agent.getByRole("button", { name: `Open preview — ${url}` });
  await expect(openPreview).toBeVisible({ timeout: 8_000 });
  await openPreview.evaluate((element: HTMLButtonElement) => element.click());

  const web = page.locator(".react-flow__node[data-id^='web-']").filter({ hasText: url }).last();
  await expect(web).toBeVisible({ timeout: 5_000 });
  await openPreview.evaluate((element: HTMLButtonElement) => element.click());
  await expect(page.locator(".react-flow__node[data-id^='web-']").filter({ hasText: url })).toHaveCount(1);

  await web.getByRole("button", { name: "send page to agent" }).evaluate((element: HTMLButtonElement) => element.click());
  const menu = page.getByRole("menu", { name: "Send page to agent" });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: new RegExp(name) }).evaluate((element: HTMLButtonElement) => element.click());
  await expect(page.locator(".glass-pill").filter({ hasText: `preview sent to ${name}` }).last()).toBeVisible({ timeout: 5_000 });

  await agent.locator("[title='Open terminal']").evaluate((element: HTMLButtonElement) => element.click());
  const terminalRows = page.locator(".terminal-drawer .xterm-rows").first();
  await expect(terminalRows).toContainText("Review this web preview opened in Canvas", { timeout: 8_000 });
  await expect(terminalRows).toContainText(`\"url\":\"${url}\"`, { timeout: 8_000 });
});
