import { test, expect } from "./fixtures.mjs";
import WebSocket from "ws";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
    const requestId = `mobile-plan-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}`;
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

async function snapshotOf(port: number, token: string): Promise<any> {
  return controlSocket<any>(port, token, (ws, snapshot, done) => {
    ws.close();
    done(snapshot);
  });
}

test("mobile triage is read-only for watch tokens and approves held commands for control tokens", async ({ page }) => {
  const { port, token } = stack();
  const uniq = Date.now().toString(36);
  await page.goto(`http://127.0.0.1:${port}/#token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  const card = page.locator(".react-flow__node-agent").first();
  await expect(card).toBeVisible({ timeout: 10_000 });
  const agentId = await card.getAttribute("data-id");
  expect(agentId).toBeTruthy();

  const command = `sudo -n true; echo mobile-approval-${uniq}`;
  const input = card.locator("[data-testid='agent-steering-input']");
  await expect(async () => {
    await input.fill(command);
    await input.press("Enter");
    await expect(input).toHaveValue("");
  }, { timeout: 10_000 }).toPass();
  await expect.poll(async () => (await snapshotOf(port, token))?.approvals?.[agentId!] ?? "", { timeout: 8_000 }).toContain("sudo");

  const mintResponse = await fetch(`http://127.0.0.1:${port}/api/tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ scope: "observer", ttl_secs: 3600 }),
  });
  expect(mintResponse.status).toBe(200);
  const observerToken = (await mintResponse.json()).token;

  const watch = await page.context().newPage();
  await watch.setViewportSize({ width: 390, height: 844 });
  await watch.goto(`http://127.0.0.1:${port}/?triage=1#token=${observerToken}`);
  await expect(watch.getByTestId("mobile-triage")).toBeVisible({ timeout: 15_000 });
  await expect(watch.locator("body")).toContainText("Watch access is live but read-only");
  await expect(watch.locator("body")).toContainText(command);
  await expect(watch.locator("body")).toContainText("Approval requires Control access");
  await expect(watch.getByRole("button", { name: "allow", exact: true })).toHaveCount(0);
  await watch.close();

  const mobile = await page.context().newPage();
  await mobile.setViewportSize({ width: 390, height: 844 });
  await mobile.goto(`http://127.0.0.1:${port}/?triage=1#token=${token}`);
  await expect(mobile.getByTestId("mobile-triage")).toBeVisible({ timeout: 15_000 });
  await expect(mobile.locator("body")).toContainText(command);
  await mobile.getByRole("button", { name: "allow", exact: true }).click();
  await expect(mobile.locator("body")).toContainText("Nothing needs you", { timeout: 8_000 });
  await expect.poll(async () => (await snapshotOf(port, token))?.approvals?.[agentId!], { timeout: 5_000 }).toBeUndefined();
  await mobile.close();
});

test("mobile pairing mints a QR link, opens triage, and revokes the token", async ({ page }) => {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/#token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(settings).toBeVisible();
  await settings.getByRole("tab", { name: "Mobile" }).click();
  await expect(settings.getByTestId("mobile-pairing-panel")).toBeVisible();
  await expect(settings).toContainText("bound to loopback");

  await settings.getByLabel("Custom mobile host").fill(`127.0.0.1:${port}`);
  await settings.getByRole("button", { name: "create QR" }).click();
  await expect(settings.getByRole("img", { name: "QR code for the mobile pairing link" })).toBeVisible({ timeout: 10_000 });
  const pairingUrl = await settings.getByLabel("Mobile pairing link").inputValue();
  expect(pairingUrl).toContain(`http://127.0.0.1:${port}/?triage=1#token=`);
  const minted = new URL(pairingUrl).hash.match(/token=([^&]+)/)?.[1];
  expect(minted).toBeTruthy();

  const inventoryResponse = await fetch(`http://127.0.0.1:${port}/api/tokens`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(inventoryResponse.status).toBe(200);
  const inventory = await inventoryResponse.json();
  expect(inventory.tokens.some((row: any) => row.token === minted && row.scope === "operator" && row.active === true)).toBe(true);

  const mobile = await page.context().newPage();
  await mobile.setViewportSize({ width: 390, height: 844 });
  await mobile.goto(pairingUrl);
  await expect(mobile.getByTestId("mobile-triage")).toBeVisible({ timeout: 15_000 });
  await expect(mobile.locator(".react-flow")).toHaveCount(0);
  await expect(mobile.locator("body")).toContainText("Nothing needs you");
  await mobile.close();

  await settings.getByRole("button", { name: "revoke now" }).click();
  await expect.poll(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/export`, {
      headers: { Authorization: `Bearer ${minted}` },
    });
    return response.status;
  }, { timeout: 5_000 }).toBe(401);
});

test("compact Settings keeps mobile pairing copy and controls readable", async ({ page }) => {
  const { port, token } = stack();
  await page.setViewportSize({ width: 542, height: 700 });
  await page.goto(`http://127.0.0.1:${port}/#token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "Mobile" }).click();
  const pairing = settings.getByTestId("mobile-pairing-panel");
  await expect(pairing).toBeVisible();

  const rowText = pairing.locator(".settings-row-text").first();
  await expect.poll(async () => (await rowText.boundingBox())?.width ?? 0).toBeGreaterThan(180);
  await expect(settings.getByRole("button", { name: "create QR" })).toBeVisible();
  const overflow = await pairing.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test("mobile triage answers a real Plan question through the control protocol", async ({ page }) => {
  const { port, token } = stack();
  const suffix = Date.now().toString().slice(-6);
  const title = `Mobile triage decision ${suffix}`;
  const question = `Use bearer tokens for mobile ${suffix}?`;
  const answer = `Use bearer tokens for ${suffix}.`;

  const created = await planAction(port, token, {
    op: "propose",
    board_id: "main",
    title,
    brief: "A doing task that needs a mobile operator decision.",
    task_key: `E2E-MOBILE-${suffix}`,
  });
  const taskId = created.detail.task.id;
  await planAction(port, token, { op: "set_state", task_id: taskId, state: "todo", reason: "approved for mobile e2e" });
  await planAction(port, token, { op: "start", task_id: taskId });
  await planAction(port, token, { op: "ask", task_id: taskId, question });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`http://127.0.0.1:${port}/?triage=1#token=${token}`);
  await expect(page.getByTestId("mobile-triage")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("body")).toContainText("1 decision waiting");
  await expect(page.locator("body")).toContainText(title);
  await expect(page.locator("body")).toContainText(question);
  await expect(page.locator(".react-flow")).toHaveCount(0);

  await page.getByLabel(`Answer ${title}`).fill(answer);
  await page.getByRole("button", { name: "send answer" }).click();
  await expect(page.locator("body")).toContainText("Nothing needs you", { timeout: 8_000 });

  const shown = await planAction(port, token, { op: "show", task_id: taskId });
  expect(shown.detail.task.pending_question).toBeNull();
  expect(shown.detail.events.some((event: any) => event.kind === "answer" && event.body === answer)).toBe(true);
});
