import { test, expect } from "./fixtures.mjs";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

test("Source Control pushes a workspace agent branch to its remote", async ({ page }) => {
  const { port, token, vault } = stack();
  const workspaceName = `Source Control fixture ${Date.now()}`;
  const repo = mkdtempSync(join(tmpdir(), "canvas-e2e-source-control-repo-"));
  const remote = mkdtempSync(join(tmpdir(), "canvas-e2e-source-control-remote-"));
  execFileSync("git", ["init", "--bare", "-q"], { cwd: remote });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "e2e@test"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Canvas E2E"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", remote], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# Source Control E2E\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });

  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  await page.locator("button[title='Workspaces']").click();
  await page.getByPlaceholder("+ workspace name").fill(workspaceName);
  await page.getByPlaceholder("repo path (~/repos/my-app)").fill(repo);
  await page.getByPlaceholder("repo path (~/repos/my-app)").press("Enter");
  await expect(page.locator(".react-flow__node-workspace").filter({ hasText: workspaceName })).toBeVisible();

  await page.locator("button[title^='New task']").first().click();
  await page.locator("button[title='Terminal']").click();
  await page.locator("select[title^='spawn inside this workspace']").selectOption({ label: workspaceName });
  await page.locator("button", { hasText: "+ spawn" }).last().click();

  const agent = page.locator(".react-flow__node-agent").filter({ hasText: "bash" }).last();
  await expect(agent).toBeVisible({ timeout: 10_000 });
  await expect(agent.getByTestId("agent-card-status")).toContainText("waiting", { timeout: 10_000 });
  await agent.locator("[data-testid='agent-card-header']").click();
  await agent.getByRole("button", { name: "Open terminal" }).click();
  const terminal = page.locator(".terminal-drawer .xterm").first();
  await expect(terminal).toBeVisible({ timeout: 5_000 });
  await terminal.click();
  const marker = `source-control-e2e-${Date.now()}`;
  await page.keyboard.type(`printf '%s\\n' '${marker}' > ${marker}.txt && git add ${marker}.txt && git commit -m '${marker}'`);
  await page.keyboard.press("Enter");
  await expect(page.locator(".terminal-drawer .xterm-rows")).toContainText(marker, { timeout: 10_000 });

  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Source Control to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel").filter({ has: page.locator("[data-panel='sc']") }).last();
  await expect(panel).toBeVisible();
  await expect(panel.getByText("No worktrees in flight")).toBeHidden();
  const branch = (await panel.locator("span[title]").first().getAttribute("title"))!;
  expect(branch).toBeTruthy();
  await panel.locator(`button[title="push ${branch}"]`).click();
  await expect(page.getByText(/^pushed —/)).toBeVisible({ timeout: 10_000 });

  await expect.poll(() => {
    try {
      execFileSync("git", ["--git-dir", remote, "show-ref", "--verify", `refs/heads/${branch}`], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }, { timeout: 8_000 }).toBe(true);
});
