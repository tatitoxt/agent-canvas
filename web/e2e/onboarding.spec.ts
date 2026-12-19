import { test, expect } from "./fixtures.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

test.afterEach(async ({ page }) => {
  await page.evaluate(() => localStorage.removeItem("cv-e2e-show-onboarding"));
});

async function bootFirstRun(page: import("@playwright/test").Page) {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?e2e-onboarding#token=${token}`);
  await page.evaluate(() => localStorage.removeItem("cv-onboarding-v1"));
  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("onboarding-overlay")).toBeVisible({ timeout: 8_000 });
}

test("welcome dismissal persists across reloads and reveals the empty-canvas action", async ({ page }) => {
  await bootFirstRun(page);
  await expect(page.getByText("spawn an agent", { exact: true })).toBeVisible();
  await expect(page.getByText("delegate between agents", { exact: true })).toBeVisible();
  await expect(page.getByTestId("onboarding-start")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("onboarding-dismiss")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("onboarding-cli-settings")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("onboarding-start")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByTestId("onboarding-cli-settings")).toBeFocused();
  await page.keyboard.press("Control+K");
  await expect(page.locator("input[placeholder='type a command or search…']")).toHaveCount(0);

  await page.evaluate(() => history.replaceState(null, "", location.pathname + location.hash));
  await page.getByTestId("onboarding-start").click();
  await expect(page.getByTestId("onboarding-overlay")).toHaveCount(0);
  await expect(page.getByTestId("canvas-empty-state")).toBeVisible();

  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("cv-onboarding-v1") ?? "null"));
  expect(saved?.welcomeDismissed).toBe(true);

  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("onboarding-overlay")).toHaveCount(0);
  await expect(page.getByTestId("canvas-empty-state")).toBeVisible({ timeout: 8_000 });

  await page.getByTestId("canvas-empty-spawn").click();
  await expect(page.getByTestId("spawn-bar").getByText("Spawn an agent", { exact: true })).toBeVisible({ timeout: 8_000 });
});

test("Escape dismisses welcome once and it never returns", async ({ page }) => {
  await bootFirstRun(page);
  await page.evaluate(() => history.replaceState(null, "", location.pathname + location.hash));
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("onboarding-overlay")).toHaveCount(0);
  await expect(page.getByTestId("canvas-empty-state")).toBeVisible();

  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("onboarding-overlay")).toHaveCount(0);
  await expect(page.getByTestId("canvas-empty-state")).toBeVisible({ timeout: 8_000 });
});

test("first run reports CLI readiness honestly and deep-links CLI settings", async ({ page }) => {
  await bootFirstRun(page);
  const readiness = page.getByTestId("onboarding-cli-readiness");
  await expect(readiness).toBeVisible();
  await expect(readiness).toContainText("4 supported CLIs detected");
  await expect(readiness).toContainText("Claude Code");
  await expect(readiness).toContainText("Codex");
  await expect(readiness).toContainText("sign-in unknown");
  await expect(readiness).not.toContainText("account detected");

  await page.getByTestId("onboarding-cli-settings").click();
  await expect(page.getByTestId("onboarding-overlay")).toHaveCount(0);
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(settings).toBeVisible({ timeout: 8_000 });
  await expect(settings.getByRole("tab", { name: "Agents", selected: true })).toBeVisible();
  await expect(settings).toContainText("CLI diagnostics");
});
