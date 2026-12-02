import { test, expect } from "./fixtures.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

test.afterEach(async ({ page }) => {
  const workspace = page.locator(".react-flow__node-workspace").filter({ hasText: "E2E Repo" }).first();
  if (await workspace.count()) {
    await workspace.evaluate((node) => node.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: 300, clientY: 300, button: 2,
    })));
    await page.getByRole("button", { name: "delete workspace" }).click();
    await page.getByRole("button", { name: "confirm delete?" }).click();
    await expect(workspace).toHaveCount(0);
  }
});

test("Add Explorer to canvas mounts a live repository file browser", async ({ page }) => {
  const { port, token, vault, repo } = stack();
  // The scratch repo is shared for the whole suite run and this test edits its
  // files on purpose; reset them so a retry never inherits a poisoned tree.
  writeFileSync(resolve(repo, "README.md"), "# e2e scratch repo\n");
  writeFileSync(resolve(repo, "OTHER.md"), "# another file with different contents\n");
  writeFileSync(resolve(repo, "CRLF.txt"), "alpha\r\nbeta\r\n");
  writeFileSync(resolve(repo, "SYNTAX.ts"), `const answer: number = 42;\nconst veryLongVariableName = "${"x".repeat(400)}";\n`);
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  // Create a real workspace so the repository explorer uses the same
  // registered-repository path as production. afterEach removes it, keeping
  // this spec independent of the suite's execution order.
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "New workspace" }).click();
  await page.getByPlaceholder("workspace name").fill("E2E Repo");
  const repoInput = page.getByPlaceholder("repo path (~/repos/my-app)");
  await repoInput.fill(repo);
  await repoInput.press("Enter");
  await expect(tools).toBeHidden();
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Explorer to canvas" }).click();
  await expect(dock).toBeHidden();
  const explorerNode = page.locator(".react-flow__node[data-id='panel-explorer']");
  await expect(explorerNode).toBeVisible();
  await expect(explorerNode.getByText("Choose a file to preview")).toBeVisible();
  const initialNodeSize = await page.evaluate(() => {
    const nodes = JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}");
    return nodes.main?.["panel-explorer"] ?? { w: 480, h: 480 };
  });
  await explorerNode.click({ position: { x: 32, y: 16 } });
  const resizeHandle = explorerNode.locator(".react-flow__resize-control.handle.bottom.right");
  await expect(resizeHandle).toBeVisible();
  const grip = await resizeHandle.boundingBox();
  await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
  await page.mouse.down();
  // The default Explorer is intentionally wider than the older 480px default.
  // Shrink from its bottom-right corner so the test remains valid even when
  // the starting node already fills most of the viewport.
  await page.mouse.move(grip!.x + grip!.width / 2 - 120, grip!.y + grip!.height / 2 - 80, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => page.evaluate(() => {
    const nodes = JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}");
    return nodes.main?.["panel-explorer"]?.w ?? 0;
  })).toBeLessThan(initialNodeSize.w);
  const persistedHeight = await page.evaluate(() => {
    const nodes = JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}");
    return nodes.main?.["panel-explorer"]?.h ?? 0;
  });
  expect(persistedHeight).toBeLessThan(initialNodeSize.h);
  await explorerNode.locator("select").selectOption(repo);
  const filter = explorerNode.getByRole("searchbox", { name: "Filter repository files" });
  await filter.fill("does-not-exist");
  await expect(explorerNode.getByText("No files match “does-not-exist”.")).toBeVisible();
  await filter.fill("README");
  const readme = explorerNode.getByRole("button", { name: "README.md" });
  await expect(readme).toBeVisible({ timeout: 8_000 });
  await readme.click();
  const code = explorerNode.getByLabel("Contents of README.md");
  await expect(code).toContainText("# e2e scratch repo");
  await expect(code.getByText("1", { exact: true })).toBeVisible();
  await explorerNode.getByRole("button", { name: "Edit README.md" }).click();
  const editor = explorerNode.getByRole("textbox", { name: "Edit contents of README.md" });
  const modKey = process.platform === "darwin" ? "Meta" : "Control";
  await expect(explorerNode.getByRole("status", { name: "Line 1, column 1; Markdown" })).toBeVisible();
  await editor.press(`${modKey}+f`);
  await expect(explorerNode.locator(".cm-search")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(editor).toBeVisible();
  await editor.focus();
  await editor.press("Tab");
  await expect(explorerNode.getByRole("status", { name: "Line 1, column 3; Markdown" })).toBeVisible();
  await editor.press("Shift+Tab");
  await expect(explorerNode.getByRole("button", { name: "Cancel" })).toBeFocused();
  await editor.focus();
  const [screenshot] = await Promise.all([
    page.waitForEvent("download"),
    editor.press("Control+Shift+s"),
  ]);
  expect(screenshot.suggestedFilename()).toMatch(/^canvas-.*\.png$/);
  await expect.poll(() => readFileSync(resolve(repo, "README.md"), "utf8")).toBe("# e2e scratch repo\n");
  await editor.focus();
  await editor.fill("# Edited in Canvas\n\nSaved to the repository.\n");
  await expect(explorerNode.getByRole("status", { name: "Line 4, column 1; Markdown" })).toBeVisible();
  await explorerNode.getByRole("button", { name: "Save" }).click();
  await expect(explorerNode.getByLabel("Contents of README.md")).toContainText("Saved to the repository.");
  await expect.poll(() => readFileSync(resolve(repo, "README.md"), "utf8"), { timeout: 5_000 }).toContain("Saved to the repository.");

  // A dirty draft must never be retargeted to a newly selected file.
  await explorerNode.getByRole("button", { name: "Edit README.md" }).click();
  await editor.fill("# An unsaved draft that belongs only to README\n");
  await editor.press("Escape");
  await expect(editor).toBeVisible();
  await expect(editor).toHaveText("# An unsaved draft that belongs only to README\n");
  await filter.fill("");
  const other = explorerNode.getByRole("button", { name: "OTHER.md" });
  await other.click();
  await expect(explorerNode.getByRole("textbox", { name: "Edit contents of README.md" })).toBeVisible();
  const draftDialog = explorerNode.getByRole("alertdialog", { name: "Switch files with unsaved changes?" });
  await expect(draftDialog).toBeVisible();
  expect(readFileSync(resolve(repo, "OTHER.md"), "utf8")).toBe("# another file with different contents\n");
  await draftDialog.getByRole("button", { name: "Discard" }).click();
  await expect(explorerNode.getByLabel("Contents of OTHER.md")).toContainText("another file");
  await explorerNode.getByRole("tab", { name: "README.md" }).click();

  await explorerNode.getByRole("button", { name: "Edit README.md" }).click();
  await editor.fill("# A stale local draft\n");
  writeFileSync(resolve(repo, "README.md"), "# Edited outside Canvas\n");
  await explorerNode.getByRole("button", { name: "Save" }).click();
  await expect(explorerNode.getByText("CONFLICT", { exact: true })).toBeVisible();
  await expect(explorerNode.getByText("This file changed on disk. Reload it, then review your draft before saving.")).toBeVisible();
  await explorerNode.getByRole("button", { name: "Reload" }).click();
  await expect(explorerNode.getByText("Disk version reloaded. Review it beside your draft and merge or explicitly overwrite.")).toBeVisible();
  await explorerNode.getByText("Current disk version", { exact: true }).click();
  await expect(explorerNode.getByLabel("Disk version after reload")).toContainText("Edited outside Canvas");
  await expect(explorerNode.getByRole("textbox", { name: "Edit contents of README.md" })).toContainText("A stale local draft");
  await explorerNode.getByRole("button", { name: "Cancel" }).click();
  await expect(explorerNode.getByLabel("Contents of README.md")).toContainText("Edited outside Canvas");

  // CodeMirror normalizes CRLF internally; edits still save at the right
  // offset and preserve the file's original line-ending convention.
  await filter.fill("CRLF");
  await explorerNode.getByRole("button", { name: "CRLF.txt" }).click();
  await explorerNode.getByRole("button", { name: "Edit CRLF.txt" }).click();
  const crlfEditor = explorerNode.getByRole("textbox", { name: "Edit contents of CRLF.txt" });
  await crlfEditor.locator(".cm-line").nth(1).click({ position: { x: 1, y: 8 }, modifiers: [modKey] });
  await crlfEditor.press("Tab");
  await crlfEditor.press("Tab");
  await explorerNode.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => readFileSync(resolve(repo, "CRLF.txt"), "utf8")).toBe("    alpha\r\n    beta\r\n");

  // TypeScript syntax is parsed in the lazy-loaded editor chunk.
  await filter.fill("SYNTAX");
  await explorerNode.getByRole("button", { name: "SYNTAX.ts" }).click();
  const longPreview = explorerNode.getByLabel("Contents of SYNTAX.ts");
  await expect(longPreview).toBeVisible();
  const previewScroll = await longPreview.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
  expect(previewScroll.scrollWidth).toBeGreaterThan(previewScroll.clientWidth);
  const titlePath = explorerNode.locator("[title='SYNTAX.ts']");
  await expect(titlePath.nth(1)).toBeVisible();
  await explorerNode.getByRole("button", { name: "Edit SYNTAX.ts" }).click();
  const syntaxEditor = explorerNode.getByRole("textbox", { name: "Edit contents of SYNTAX.ts" });
  await expect(syntaxEditor.locator(".cm-line span").filter({ hasText: /^const$/ }).first()).toBeVisible();
  const codePane = explorerNode.locator(".cv-code-editor");
  const scrollWidth = await codePane.locator(".cm-scroller").evaluate((el) => el.scrollWidth);
  const clientWidth = await codePane.locator(".cm-scroller").evaluate((el) => el.clientWidth);
  expect(scrollWidth).toBeGreaterThan(clientWidth);
});
