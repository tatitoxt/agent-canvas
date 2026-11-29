import { test, expect } from "./fixtures.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

/** Regression for the PR #109 review finding: a drawer resize made while
 * the socket is down must reach the real PTY after the board reconnects —
 * the reconnect REPLACES the CanvasClient, so anything queued only inside
 * the old client is lost. Verified against the live shell's own `stty size`
 * after reconnect, not against UI or store state. */

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault };
}

test("offline drawer resize is applied to the real PTY after reconnect", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    const sockets: WebSocket[] = [];
    Object.defineProperty(window, "__canvasSockets", { value: sockets });
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args) {
        const socket = Reflect.construct(target, args) as WebSocket;
        sockets.push(socket);
        return socket;
      },
    });
  });
  await boot(page);
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  await page.waitForTimeout(1500);
  const card = page.locator(".agent-card").last();
  await expect(card).toBeVisible();
  await card.locator("[data-testid='agent-card-header']").click();
  await card.getByRole("button", { name: "Open terminal" }).click();
  const drawer = page.locator(".terminal-drawer").first();
  await expect(drawer).toBeVisible({ timeout: 5_000 });

  const rows = drawer.locator(".xterm-rows");
  const sendSizeQuery = async (tag: string) => {
    const terminal = drawer.locator(".xterm").first();
    await terminal.click();
    await page.keyboard.type(`echo "SZ${tag}$(stty size)END${tag}"`);
    await page.keyboard.press("Enter");
  };
  const readSizeFromScreen = async (tag: string) => {
    // The echoed command matches the markers before the output exists —
    // poll the parse until the substitution output is actually rendered.
    let out: { rows: number; cols: number } | null = null;
    await expect.poll(async () => {
      out = await rows.evaluate((el, t) => {
          const txt = el.textContent ?? "";
          const start = txt.lastIndexOf("SZ" + t);
          if (start < 0) return null;
          const end = txt.indexOf("END" + t, start);
          if (end < 0) return null;
          const mid = txt.slice(start + 2 + t.length, end).trim();
          const parts = mid.split(/\s+/).map(Number);
          if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return null;
          return { rows: parts[0], cols: parts[1] };
        }, tag);
      return out !== null;
    }, { timeout: 8_000 }).toBe(true);
    return out;
  };

  // Baseline geometry of the live shell.
  await sendSizeQuery("A");
  const before = await readSizeFromScreen("A");
  expect(before).not.toBeNull();
  const beforeTerminal = await drawer.locator(".xterm").first().evaluate((el) => ({
    cols: (el as HTMLElement & { __xterm?: { cols: number } }).__xterm?.cols,
    width: el.getBoundingClientRect().width,
  }));

  // Kill the socket, then enlarge the drawer while offline — the resize has
  // nowhere to go but the offline queue.
  await page.evaluate(() => (window as any).__canvasSockets[0].close());
  await expect(page.getByTestId("daemon-status")).not.toHaveAttribute("aria-label", "Canvas daemon connected", { timeout: 10_000 });
  const handle = page.getByTestId("terminal-resize-handle");
  const grip = await handle.boundingBox();
  expect(grip).not.toBeNull();
  await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + grip!.width / 2 + 200, grip!.y + grip!.height / 2, { steps: 8 });
  await page.mouse.up();
  const afterDragBox = await drawer.boundingBox();
  expect(afterDragBox).not.toBeNull();
  expect(afterDragBox!.width).toBeGreaterThan(200);

  // The board auto-reconnects on a fresh socket; the first snapshot of the
  // new client must flush the queued resize into the still-live PTY.
  await expect(page.getByTestId("daemon-status")).toHaveAttribute("aria-label", "Canvas daemon connected", { timeout: 15_000 });
  let after: { rows: number; cols: number } | null = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const tag = `B${attempt}`;
    await sendSizeQuery(tag);
    after = await readSizeFromScreen(tag);
    if (after && after.cols > before!.cols) break;
    await page.waitForTimeout(250);
  }
  expect(after).not.toBeNull();
  expect(after!.cols).toBeGreaterThan(before!.cols);
  expect(after).not.toBeNull();
});
