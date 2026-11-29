import { test, expect } from "./fixtures.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
}

async function spawnTerm(page: import("@playwright/test").Page) {
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  await page.waitForTimeout(1500);
}

test("pause/resume all report success as info, never as an error toast", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await expect(dock).toBeVisible({ timeout: 5_000 });

  await dock.getByRole("button", { name: "Pause all" }).click();
  // The acknowledgement must be a plain info toast — before the fix the daemon
  // sent it over ServerMsg::Error, so a successful pause rendered a red
  // "error — paused N agents" toast and trained users to ignore real errors.
  const paused = page.locator(".cv-toast-in", { hasText: "paused" }).first();
  await expect(paused).toBeVisible({ timeout: 5_000 });
  await expect(paused).not.toContainText("error");
  const pausedBorder = await paused.evaluate((el) => getComputedStyle(el).borderLeftColor);
  // accent (info), not danger red — rgb(229, 72, 77) is var(--cv-danger).
  expect(pausedBorder).not.toBe("rgb(229, 72, 77)");

  await dock.getByRole("button", { name: "Resume all" }).click();
  const resumed = page.locator(".cv-toast-in", { hasText: "resumed" }).first();
  await expect(resumed).toBeVisible({ timeout: 5_000 });
  await expect(resumed).not.toContainText("error");
});
