import { test, expect } from "./fixtures.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/#token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
}

test("notification bubbles leave a clearable recent-notification feed in Inbox", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Gather — group loose windows']").click();
  const toast = page.locator(".glass-pill.cv-toast-in").filter({ hasText: "gather — no loose windows" });
  await expect(toast).toBeVisible();
  await expect(toast).toContainText("Notification");
  await expect(toast.locator("time")).toBeVisible();

  await page.locator(".cv-topbar-fuse").getByRole("button", { name: "Inbox", exact: true }).click();
  const inbox = page.locator(".react-flow__node-panel [data-panel='inbox']").first();
  await expect(inbox).toBeVisible();
  await expect(inbox).toContainText("Recent notifications");
  const row = inbox.locator(".inbox-row").filter({ hasText: "gather — no loose windows" }).first();
  await expect(row).toBeVisible();
  await expect(row.locator("time")).toBeVisible();

  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  const restoredInbox = page.locator(".react-flow__node-panel [data-panel='inbox']").first();
  await expect(restoredInbox).toBeVisible({ timeout: 15_000 });
  await expect(restoredInbox).toContainText("Recent notifications");
  await expect(restoredInbox.locator(".inbox-row").filter({ hasText: "gather — no loose windows" }).first()).toBeVisible();

  await restoredInbox.getByRole("button", { name: "dismiss all" }).click();
  await expect(restoredInbox).not.toContainText("Recent notifications");
  await expect(restoredInbox).toContainText("Nothing needs you");
  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".react-flow__node-panel [data-panel='inbox']").first()).toContainText("Nothing needs you", { timeout: 15_000 });
});
