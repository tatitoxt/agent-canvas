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
  await panelNode.getByRole("button", { name: "close panel", exact: true }).click();
  await expect(panelNode).toHaveCount(0);
});

test("Settings downloads a local diagnostics report without URL secrets", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(settings).toContainText("connected — canvasd is driving agents", { timeout: 10_000 });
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
