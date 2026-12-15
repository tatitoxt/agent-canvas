import { test, expect } from "./fixtures.mjs";
import { readFileSync } from "node:fs";
import WebSocket from "ws";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));



function deleteBoard(boardId: string): Promise<void> {
  const { port, token } = stack();
  return new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      rejectPromise(new Error("board delete timed out"));
    }, 6_000);
    ws.onopen = () => ws.send(JSON.stringify({ cmd: "delete_board", board_id: boardId }));
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      const msg = JSON.parse(ev.data);
      if (msg.type === "board_deleted" && msg.board_id === boardId) {
        clearTimeout(timer);
        ws.close();
        resolvePromise();
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      rejectPromise(new Error("board delete socket failed"));
    };
  });
}

function saveConnectorBot(): Promise<void> {
  const { port, token } = stack();
  return new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      rejectPromise(new Error("bot save timed out"));
    }, 6_000);
    const bots = [
      {
        id: "4b37c26e-83ac-4f1d-a53f-c8f9eb48b202",
        name: "Connector Scout",
      },
      { id: "aaaaaaaa-83ac-4f1d-a53f-c8f9eb48b202", name: "Duplicate Scout" },
      { id: "bbbbbbbb-83ac-4f1d-a53f-c8f9eb48b202", name: "Duplicate Scout" },
    ];
    let index = 0;
    const sendNext = () => {
      const bot = bots[index];
      ws.send(JSON.stringify({
        cmd: "bots",
        board: "main",
        request_id: `seed-connector-bot-${index}`,
        action: {
          kind: "save",
          bot: {
            workspace: "",
            cli: "claude",
            instructions: "Post concise connector updates.",
            memory: "",
            avatar: "",
            memory_off: false,
            paused: false,
            minutes: 0,
            ...bot,
          },
        },
      }));
    };
    ws.onopen = sendNext;
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      const msg = JSON.parse(ev.data);
      if (msg.type === "bots" && msg.request_id === `seed-connector-bot-${index}`) {
        if (msg.error) {
          clearTimeout(timer);
          ws.close();
          rejectPromise(new Error(msg.error));
          return;
        }
        index += 1;
        if (index === bots.length) {
          clearTimeout(timer);
          ws.close();
          resolvePromise();
        } else {
          sendNext();
        }
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      rejectPromise(new Error("bot save socket failed"));
    };
  });
}

test("Slack connector connects, creates a posting grant, and shows audited activity", async ({ page }) => {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await saveConnectorBot();

  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "Integrations" }).click();
  await expect(settings.getByText("Slack post-only", { exact: true })).toBeVisible();

  await settings.getByLabel("Connection name").fill("Team Slack");
  await settings.getByLabel("Bot token").fill("xoxb-e2e-token");
  await settings.getByRole("button", { name: "connect" }).click();
  await expect(settings.getByText("Canvas E2E (TE2E12345)")).toBeVisible({ timeout: 10_000 });
  await expect(settings.getByText("Canvas E2E (TE2E12345) · scopes: chat:write")).toBeVisible();

  await settings.locator("select[aria-label='Grant holder type']").selectOption("bot");
  const holderTarget = settings.locator("select[aria-label='Grant holder target']");
  await expect(holderTarget.locator("option", { hasText: "Duplicate Scout · aaaaaaaa" })).toHaveCount(1);
  await expect(holderTarget.locator("option", { hasText: "Duplicate Scout · bbbbbbbb" })).toHaveCount(1);
  await holderTarget.selectOption({ label: "Connector Scout" });

  const spaces = page.locator("nav").filter({ hasText: "Spaces" });
  const temporaryBoard = `grant-holder-${Date.now().toString(36)}`;
  await spaces.getByRole("button", { name: "+", exact: true }).click();
  const boardInput = spaces.locator('input[placeholder="+"]');
  await boardInput.fill(temporaryBoard);
  await boardInput.press("Enter");
  await expect.poll(() => {
    const board = new URL(page.url()).searchParams.get("board");
    return board && board !== "main" ? board : null;
  }, { timeout: 8_000 }).not.toBeNull();
  const temporaryBoardId = new URL(page.url()).searchParams.get("board");
  expect(temporaryBoardId).toBeTruthy();
  await spaces.locator("[data-board-tab='main']").click();
  await expect.poll(() => new URL(page.url()).searchParams.get("board"), { timeout: 8_000 }).toBe("main");
  await expect(settings).toBeVisible();
  await settings.getByRole("tab", { name: "Integrations" }).click();
  await expect(settings.getByText("Slack post-only", { exact: true })).toBeVisible();
  await expect(holderTarget).toBeVisible({ timeout: 10_000 });
  await expect(holderTarget).toHaveValue("");
  if (temporaryBoardId) await deleteBoard(temporaryBoardId);

  await settings.locator("select[aria-label='Grant holder type']").selectOption("bot");
  await expect(holderTarget.locator("option", { hasText: "Connector Scout" })).toHaveCount(1);
  await holderTarget.selectOption({ label: "Connector Scout" });
  await settings.getByLabel("Channel ID").fill("C0123456789");
  await settings.getByRole("button", { name: "allow posts" }).click();
  await expect(settings.locator(".connector-list-row").first()).toContainText("bot · Connector Scout", { timeout: 10_000 });
  await expect(holderTarget).toHaveValue("4b37c26e-83ac-4f1d-a53f-c8f9eb48b202");
  await expect(settings.locator(".connector-list-row").first()).toContainText("C0123456789 · always allow");
  await expect(settings.getByText("succeeded · slack.connect")).toBeVisible();
  await expect(settings.getByText("succeeded · slack.grant · C0123456789")).toBeVisible();

  const deleteButton = settings.getByRole("button", { name: "delete" });
  await deleteButton.click();
  await expect(settings.getByRole("button", { name: "confirm delete" })).toBeVisible();
  await settings.getByRole("button", { name: "confirm delete" }).click();
  await expect(settings.locator(".connector-list-row")).toHaveCount(0, { timeout: 10_000 });
  await expect(settings.getByText("Posting grant deleted.")).toBeVisible();
});
