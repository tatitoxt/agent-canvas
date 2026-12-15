import { test, expect } from "./fixtures.mjs";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page) {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
}

test("a failed lazy panel load is contained inside the panel card", async ({ page }) => {
  await page.route("**/SettingsPanel-*.js", (route) => route.abort());
  await boot(page);
  await page.locator("button[title='Settings']").click();
  const panelNode = page.locator('.react-flow__node[data-id="panel-settings"]');
  await expect(panelNode.getByRole("alert")).toContainText("Panel crashed");
  await expect(panelNode.getByRole("button", { name: "try again" })).toBeVisible();
  await expect(panelNode.getByRole("button", { name: "reload app" })).toBeVisible();
  await expect(page.locator(".react-flow")).toBeVisible();

  await page.unroute("**/SettingsPanel-*.js");
  await panelNode.getByRole("button", { name: "try again" }).click();
  await expect(panelNode.getByRole("button", { name: "Use Obsidian theme" })).toBeVisible({ timeout: 10_000 });
  await expect(panelNode.getByRole("alert")).toHaveCount(0);
  await panelNode.locator("button[title='Close panel']").click();
  await expect(panelNode).toHaveCount(0);

  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "System" }).click();
  const pending = page.waitForEvent("download");
  await settings.getByRole("button", { name: "Download diagnostics report" }).click();
  const download = await pending;
  const dir = mkdtempSync(resolve(tmpdir(), "siurana-diagnostics-"));
  const file = resolve(dir, download.suggestedFilename());
  await download.saveAs(file);
  const report = JSON.parse(readFileSync(file, "utf8"));
  expect(report.events.some((event: { source: string }) => event.source === "panel:settings")).toBe(true);
});

test("a failed lazy stylesheet preload is refetched on panel retry", async ({ page }) => {
  await page.route("**/BotsPanel-*.css", (route) => route.abort());
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("button", { name: "Add Bots to canvas" }).click();
  const panelNode = page.locator('.react-flow__node[data-id="panel-bots"]');
  await expect(panelNode.getByRole("alert")).toContainText("Panel crashed");

  await page.unroute("**/BotsPanel-*.css");
  await panelNode.getByRole("button", { name: "try again" }).click();
  const bots = panelNode.locator(".bot-profiles");
  await expect(bots).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => bots.evaluate((el) => getComputedStyle(el).overflowY)).toBe("auto");
  await expect(panelNode.getByRole("button", { name: "New bot" })).toBeVisible();
});

test("closing a crashed context menu overlay lets the next right-click remount it", async ({ page }) => {
  await page.route("**/ContextMenu-*.js", (route) => route.abort());
  await boot(page);
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  const card = page.locator('.react-flow__node:has(.agent-card)').first();
  await expect(card).toBeVisible({ timeout: 8_000 });
  const openMenu = async () => {
    const box = await card.boundingBox();
    if (!box) throw new Error("agent card has no box");
    await page.mouse.click(box.x + 80, box.y + 24, { button: "right" });
  };

  await openMenu();
  const crashed = page.getByRole("alert").filter({ hasText: "Overlay crashed" });
  await expect(crashed).toBeVisible();
  await crashed.getByRole("button", { name: "close overlay" }).click();
  await expect(crashed).toHaveCount(0);

  await page.unroute("**/ContextMenu-*.js");
  await openMenu();
  await expect(page.getByRole("button", { name: "open terminal" })).toBeVisible({ timeout: 10_000 });
});

test("Settings downloads a local diagnostics report without URL secrets", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "System" }).click();
  await expect(settings).toContainText("Connected — canvasd is driving agents", { timeout: 10_000 });
  await expect(settings.getByRole("button", { name: "Download diagnostics report" })).toBeVisible();
  const pending = page.waitForEvent("download");
  await settings.getByRole("button", { name: "Download diagnostics report" }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toMatch(/^siurana-diagnostics-.*\.json$/);
  const dir = mkdtempSync(resolve(tmpdir(), "siurana-diagnostics-"));
  const file = resolve(dir, download.suggestedFilename());
  await download.saveAs(file);
  const report = JSON.parse(readFileSync(file, "utf8"));
  expect(report.format).toBe("siurana-diagnostics");
  expect(report.environment.location).not.toContain("token=");
  expect(report.environment.location).not.toContain("#");
  expect(report.environment.summary).toMatchObject({ appMode: "web", connected: true });
  expect(Array.isArray(report.events)).toBe(true);
  await expect(settings.getByRole("status").last()).toContainText("Downloaded diagnostics");
});
