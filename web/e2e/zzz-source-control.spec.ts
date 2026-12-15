import { test, expect } from "./fixtures.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync, execSync } from "node:child_process";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

test("Source Control lists a workspace shell worktree and opens its terminal", async ({ page }) => {
  const { port, token, vault, repo, home } = stack();
  const bareOrigin = resolve(home, "source-control-origin.git");
  execSync("git init --bare -q source-control-origin.git", { cwd: home });
  execFileSync("git", ["remote", "set-url", "origin", bareOrigin], { cwd: repo });
  const workspaceName = `Source Control E2E ${Date.now()}`;
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "New workspace" }).click();
  await page.getByPlaceholder("workspace name").fill(workspaceName);
  const repoInput = page.getByPlaceholder("repo path (~/repos/my-app)");
  await repoInput.fill(repo);
  await repoInput.press("Enter");
  await expect(tools).toBeHidden();

  await page.locator("button[title*='New task']").first().click();
  await page.getByRole("button", { name: "Advanced spawn" }).click();
  await page.locator("button[title='Terminal']").click();
  await page.locator("select[title='spawn inside this workspace — own git worktree']").selectOption({ label: workspaceName });
  await page.locator("button", { hasText: "+ spawn" }).last().click();
  const agent = page.locator(".agent-card").first();
  await expect(agent).toBeVisible({ timeout: 10_000 });

  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Source Control to canvas" }).click();
  await expect(dock).toBeHidden();

  const sourceControl = page.locator(".react-flow__node[data-id='panel-sc']");
  await expect(sourceControl).toBeVisible();
  await expect(sourceControl).toContainText("1 tree");
  await expect(sourceControl.locator("span[title]").first()).toHaveText(/canvas\/bash-[a-z0-9]+/);
  await expect(sourceControl).toContainText("clean tree");
  const worktree = await sourceControl.locator("div[title]").first().getAttribute("title");
  expect(worktree).toBeTruthy();
  writeFileSync(resolve(worktree!, "e2e-selected.txt"), "commit this change\n");
  writeFileSync(resolve(worktree!, "e2e-skipped.txt"), "leave this change\n");
  await expect(sourceControl).toContainText("2 changed", { timeout: 8_000 });
  await expect(sourceControl).toContainText("? e2e-selected.txt", { timeout: 8_000 });
  await expect(sourceControl).toContainText("? e2e-skipped.txt", { timeout: 8_000 });
  await expect(sourceControl).toContainText("2/2 selected");
  await sourceControl.getByRole("checkbox", { name: "select e2e-skipped.txt" }).uncheck();
  await expect(sourceControl).toContainText("1/2 selected");
  const branch = await sourceControl.locator("span[title]").first().textContent();
  const messageInput = sourceControl.getByPlaceholder("commit message");
  await expect(messageInput).toBeVisible();
  await messageInput.fill("e2e: commit selected file");
  await sourceControl.locator("button[title^='commit 1 selected file from']").click();
  await expect(sourceControl).toContainText("0/1 selected", { timeout: 8_000 });
  await expect(sourceControl).toContainText("e2e-skipped.txt", { timeout: 8_000 });
  await sourceControl.getByRole("checkbox", { name: "select e2e-skipped.txt" }).check();
  await expect(sourceControl).toContainText("1/1 selected");
  expect(execFileSync("git", ["-C", worktree!, "log", "-1", "--pretty=%s"], { encoding: "utf8" }).trim()).toBe("e2e: commit selected file");
  const committedFiles = execFileSync("git", ["-C", worktree!, "ls-tree", "-r", "--name-only", "HEAD"], { encoding: "utf8" });
  expect(committedFiles).toContain("e2e-selected.txt");
  expect(committedFiles).not.toContain("e2e-skipped.txt");

  writeFileSync(resolve(worktree!, "e2e-ship.txt"), "ship me\n");
  await expect(sourceControl).toContainText("? e2e-ship.txt", { timeout: 8_000 });
  // A file appearing after the operator made a selection starts unchecked.
  await expect(sourceControl).toContainText("1/2 selected", { timeout: 8_000 });
  await sourceControl.getByRole("checkbox", { name: "select e2e-ship.txt" }).check();
  await expect(sourceControl).toContainText("2/2 selected", { timeout: 8_000 });
  await sourceControl.getByPlaceholder("commit message").fill("e2e: ship dirty file");
  const push = sourceControl.locator("button[title^='commit if needed and push ']");
  await expect(push).toBeVisible();
  await expect(sourceControl.locator("button[title^='commit if needed, push and open a pull request ']")).toBeVisible();
  await push.click();
  await expect(sourceControl).toContainText("clean tree", { timeout: 8_000 });
  await expect.poll(
    () => execFileSync("git", ["--git-dir", bareOrigin, "branch", "--list"], { encoding: "utf8" }),
    { timeout: 8_000 },
  ).toContain(branch!.trim());
  expect(execFileSync("git", ["-C", worktree!, "log", "-1", "--pretty=%s"], { encoding: "utf8" }).trim()).toBe("e2e: ship dirty file");

  for (let index = 1; index <= 8; index += 1) {
    writeFileSync(resolve(worktree!, `aa-0${index}.txt`), `bulk ${index}\n`);
  }
  writeFileSync(resolve(worktree!, "zz-hidden.txt"), "hidden until expanded\n");
  await expect(sourceControl).toContainText("0/9 selected", { timeout: 8_000 });
  await expect(sourceControl).toContainText("+1 more hidden");
  await expect(sourceControl.getByRole("checkbox", { name: "select zz-hidden.txt" })).toHaveCount(0);
  await sourceControl.getByRole("button", { name: /show all files for/ }).click();
  await sourceControl.getByRole("checkbox", { name: "select zz-hidden.txt" }).check();
  await expect(sourceControl).toContainText("1/9 selected");

  await sourceControl.locator("button[title^='open ']").click();
  await expect(page.locator(".terminal-drawer .xterm")).toBeVisible({ timeout: 8_000 });
});
