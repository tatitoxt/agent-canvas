import { test, expect } from "./fixtures.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

test("Command Center groups workspace agents and opens their terminal", async ({ page }) => {
  const { port, token, vault, repo } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  const workspaceName = `Command Center E2E ${Date.now()}`;
  await page.locator("button[title^='Tools —']").click();
  let tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "New workspace" }).click();
  await page.getByPlaceholder("workspace name").fill(workspaceName);
  const repoInput = page.getByPlaceholder("repo path (~/repos/my-app)");
  await repoInput.fill(repo);
  await repoInput.press("Enter");
  await expect(tools).toBeHidden();

  await page.locator("button[title*='New task']").first().click();
  await page.locator("button[title='Terminal']").click();
  await page.locator("select[title='spawn inside this workspace — own git worktree']").selectOption({ label: workspaceName });
  await page.locator("button", { hasText: "+ spawn" }).last().click();
  await expect(page.locator(".agent-card").first()).toBeVisible({ timeout: 10_000 });

  await page.locator("button[title^='Tools —']").click();
  tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Command Center to canvas" }).click();
  await expect(tools).toBeHidden();

  const panel = page.locator(".react-flow__node[data-id='panel-command']");
  await expect(panel).toBeVisible({ timeout: 8_000 });
  await expect(panel).toContainText("projects");
  await expect(panel).toContainText(workspaceName);
  await expect(panel.locator("[data-testid^='command-agent-']").first()).toBeVisible({ timeout: 8_000 });
  await expect(panel).toContainText(/canvas\/bash-/);
  await expect(panel.locator("button[title$='terminal']").first()).toBeVisible();

  await panel.getByLabel("Filter projects and agents").fill("no-such-agent");
  await expect(panel).toContainText("No matching projects");
  await panel.getByLabel("Filter projects and agents").fill(workspaceName);
  await expect(panel.locator("[data-testid^='command-agent-']").first()).toBeVisible();

  await panel.locator("button[title$='terminal']").first().click();
  await expect(page.locator(".terminal-drawer .xterm")).toBeVisible({ timeout: 8_000 });
});
