import { test, expect } from "./fixtures.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

test("Slack connector connects, creates a posting grant, and shows audited activity", async ({ page }) => {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });

  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "Integrations" }).click();
  await expect(settings.getByText("Slack post-only", { exact: true })).toBeVisible();

  await settings.getByLabel("Connection name").fill("Team Slack");
  await settings.getByLabel("Bot token").fill("xoxb-e2e-token");
  await settings.getByRole("button", { name: "connect" }).click();
  await expect(settings.getByText("Canvas E2E (TE2E12345)")).toBeVisible({ timeout: 10_000 });
  await expect(settings.getByText("Canvas E2E (TE2E12345) · scopes: chat:write")).toBeVisible();

  await settings.getByLabel("Agent").selectOption("*");
  await settings.getByLabel("Channel ID").fill("C0123456789");
  await settings.getByRole("button", { name: "allow posts" }).click();
  await expect(settings.locator(".connector-list-row").first()).toContainText("any agent", { timeout: 10_000 });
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
