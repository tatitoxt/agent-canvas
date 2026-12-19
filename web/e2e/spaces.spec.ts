import { test, expect } from "./fixtures.mjs";
import WebSocket from "ws";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page, query = "") {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?token=${token}${query}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
}

function boardEvents(names: string[], cmd: "create_board" | "delete_board", ids: string[] = []): Promise<string[]> {
  const { port, token } = stack();
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const eventType = cmd === "create_board" ? "board_created" : "board_deleted";
    const key = cmd === "create_board" ? "board_id" : "board_id";
    const seen: string[] = [];
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* already closed */ }
      reject(new Error(`timed out waiting for ${eventType}: ${seen.length}/${names.length}`));
    }, 8_000);
    ws.onopen = () => {
      if (cmd === "create_board") {
        for (const name of names) ws.send(JSON.stringify({ cmd, name }));
      } else {
        for (const boardId of ids) ws.send(JSON.stringify({ cmd, board_id: boardId }));
      }
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type !== eventType) return;
        const id = msg[key];
        if (cmd === "create_board" && !names.includes(msg.name)) return;
        if (cmd === "delete_board" && !ids.includes(id)) return;
        seen.push(id);
        if (seen.length === names.length || (cmd === "delete_board" && seen.length === ids.length)) {
          clearTimeout(timer);
          ws.close();
          resolvePromise(seen);
        }
      } catch { /* ignore non-JSON frames */ }
    };
    ws.onerror = (error) => {
      clearTimeout(timer);
      reject(error);
    };
  });
}

const createBoards = (names: string[]) => boardEvents(names, "create_board");
const deleteBoards = (ids: string[]) => boardEvents(ids, "delete_board", ids);

test("invalid board deep links fall back to main and correct the URL", async ({ page }) => {
  await boot(page, "&board=doesnotexist");
  await expect.poll(() => new URL(page.url()).searchParams.get("board")).toBe("main");
  const spaces = page.locator("nav").filter({ hasText: "Spaces" });
  await expect(spaces.locator("[data-board-tab='main']")).toBeVisible();
});

test("many Spaces scroll internally without pushing board chrome offscreen", async ({ page }) => {
  const prefix = `overflow-${Date.now().toString(36)}`;
  const names = Array.from({ length: 16 }, (_, i) => `${prefix}-${i}`);
  const ids = await createBoards(names);
  try {
    await page.setViewportSize({ width: 1000, height: 560 });
    await boot(page);
    const spaces = page.locator("nav").filter({ hasText: "Spaces" });
    await expect(spaces).toBeVisible();
    const scroller = spaces.locator("div.cv-menu-scroll").first();
    const scroll = await scroller.evaluate((el) => ({
      overflowY: getComputedStyle(el).overflowY,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(scroll.overflowY).toBe("auto");
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);

    const viewport = page.viewportSize()!;
    const spacesBox = await spaces.boundingBox();
    expect(spacesBox).toBeTruthy();
    expect(spacesBox!.y + spacesBox!.height).toBeLessThanOrEqual(viewport.height);
    const newBoard = spaces.getByRole("button", { name: "+", exact: true });
    await expect(newBoard).toBeVisible();
    const newBox = await newBoard.boundingBox();
    expect(newBox!.y + newBox!.height).toBeLessThanOrEqual(viewport.height);
    const zoomBox = await page.locator("button[title='Zoom out']").boundingBox();
    expect(zoomBox).toBeTruthy();
    expect(zoomBox!.y + zoomBox!.height).toBeLessThanOrEqual(viewport.height);
    const documentFits = await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 1);
    expect(documentFits).toBe(true);
  } finally {
    await deleteBoards(ids).catch(() => undefined);
  }
});

test("creating a Space from the rail activates it", async ({ page }) => {
  const name = `activate-${Date.now().toString(36)}`;
  let createdId: string | null = null;
  try {
    await boot(page);
    const spaces = page.locator("nav").filter({ hasText: "Spaces" });
    await spaces.getByRole("button", { name: "+", exact: true }).click();
    const input = spaces.locator('input[placeholder="+"]');
    await input.fill(name);
    await input.press("Enter");
    await expect.poll(() => {
      const board = new URL(page.url()).searchParams.get("board");
      return board && board !== "main" ? board : null;
    }, { timeout: 8_000 }).not.toBeNull();
    createdId = new URL(page.url()).searchParams.get("board");
    expect(createdId).toBeTruthy();
    await expect(spaces.locator(`[data-board-tab='${createdId}']`)).toContainText(name);
  } finally {
    if (createdId) await deleteBoards([createdId]).catch(() => undefined);
  }
});

test("Spaces support keyboard rename and keyboard deletion of empty boards", async ({ page }) => {
  const original = `keyboard-${Date.now().toString(36)}`;
  const renamed = `${original}-renamed-with-a-very-long-space-name`;
  const renameFrames: string[] = [];
  const botRunListFrames: string[] = [];
  page.on("websocket", ws => ws.on("framesent", ({ payload }) => {
    if (typeof payload !== "string") return;
    try {
      const msg = JSON.parse(payload);
      if (msg.cmd === "rename_board") renameFrames.push(msg.name);
      if (msg.cmd === "bots" && (msg.action?.kind === "list" || msg.action?.kind === "list_runs")) {
        botRunListFrames.push(msg.action.kind);
      }
    } catch { /* PTY and non-JSON frames share the socket. */ }
  }));
  const noiseNames = Array.from({ length: 16 }, (_, index) => `noise-${Date.now().toString(36)}-${index}`);
  const createdIds = await createBoards([...noiseNames, original]);
  const noiseIds = createdIds.slice(0, -1);
  const id = createdIds[createdIds.length - 1];
  let noiseDeleted = false;
  try {
    await boot(page);
    await expect.poll(() => botRunListFrames.length, { timeout: 3_000 }).toBeGreaterThan(0);
    const initialBotRunReads = botRunListFrames.length;
    // Deleting many Spaces while this client is open used to fan out enough
    // bot-run refreshes to exhaust the shared control-input budget. Interactive
    // board edits must still reach the daemon after that burst.
    await deleteBoards(noiseIds);
    noiseDeleted = true;
    const spaces = page.locator("nav").filter({ hasText: "Spaces" });
    const tab = spaces.locator(`[data-board-tab='${id}']`);
    await expect(tab).toBeVisible();
    await tab.click();
    await expect.poll(() => new URL(page.url()).searchParams.get("board")).toBe(id);

    await tab.focus();
    await page.keyboard.press("F2");
    const input = spaces.locator('input[placeholder="+"]');
    await expect(input).toBeVisible();
    await input.fill(renamed);
    await input.press("Enter");
    await expect(spaces.locator(`[data-board-tab='${id}']`)).toHaveAttribute("title", new RegExp(`^${renamed}`));
    expect(renameFrames).toEqual([renamed]);
    await expect.poll(() => botRunListFrames.length, { timeout: 3_000 }).toBeGreaterThan(initialBotRunReads);
    expect(botRunListFrames.length).toBeLessThanOrEqual(4);
    expect(botRunListFrames).not.toContain("list");

    const activeTab = spaces.locator(`[data-board-tab='${id}']`);
    const size = await activeTab.evaluate((el) => ({ clientWidth: el.clientWidth, scrollWidth: el.scrollWidth }));
    expect(size.scrollWidth).toBeLessThanOrEqual(size.clientWidth + 1);

    await activeTab.focus();
    await page.keyboard.press("Backspace");
    await expect(spaces.locator(`[data-board-tab='${id}']`)).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).searchParams.get("board")).toBe("main");
  } finally {
    if (!noiseDeleted) await deleteBoards(noiseIds).catch(() => undefined);
    await deleteBoards([id]).catch(() => undefined);
  }
});

test("a Space with local cards is not deleted from the rail", async ({ page }) => {
  const name = `draft-${Date.now().toString(36)}`;
  const [id] = await createBoards([name]);
  try {
    await boot(page);
    const spaces = page.locator("nav").filter({ hasText: "Spaces" });
    const tab = spaces.locator(`[data-board-tab='${id}']`);
    await tab.click();
    await expect.poll(() => new URL(page.url()).searchParams.get("board")).toBe(id);
    await page.locator("button[title^='Tasks']").click();
    await page.getByText("＋ new task", { exact: true }).click();
    await expect(page.locator(".react-flow__node").filter({ hasText: /new task|task/i }).first()).toBeVisible({ timeout: 8_000 });
    await page.getByRole("button", { name: "delete board", exact: true }).click();
    await expect(tab).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get("board")).toBe(id);
    await expect(page.getByText(/local cards or drafts/i)).toBeVisible();
  } finally {
    await deleteBoards([id]).catch(() => undefined);
  }
});
