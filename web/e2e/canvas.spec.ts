import { test, expect } from "./fixtures.mjs";
import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault };
}

test("offline demo does not loop while React Flow reports selection", async ({ page }) => {
  const updateDepthErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && message.text().includes("Maximum update depth exceeded")) {
      updateDepthErrors.push(message.text());
    }
  });
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(1200);
  expect(updateDepthErrors, "selection updates must settle without a React render loop").toEqual([]);
});

test("agent card task reads as a distinct, legible row", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  const task = page.locator(".agent-card").first().getByTestId("agent-card-task");
  await expect(task).toBeVisible({ timeout: 10_000 });
  await expect(task.getByText("Task", { exact: true })).toBeVisible();
  await expect(task).toContainText("Scaffold checkout API");
  await expect(task.locator("span").last()).toHaveCSS("font-size", "14px");
});

test("agent cards resize when nested inside a workspace", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  const card = page.locator(".agent-card").first();
  await expect(card).toBeVisible({ timeout: 10_000 });
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true })));
  await page.waitForTimeout(350);
  const before = await card.boundingBox();
  await card.locator("[data-testid='agent-card-header']").click();
  const handle = card.locator(".react-flow__resize-control.handle.bottom.right");
  await expect(handle).toBeVisible({ timeout: 5_000 });
  const grip = await handle.boundingBox();
  expect(before).not.toBeNull();
  expect(grip).not.toBeNull();
  await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + grip!.width / 2 + 55, grip!.y + grip!.height / 2 + 45, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await card.boundingBox())?.width ?? 0).toBeGreaterThan(before!.width + 20);
  await expect.poll(async () => (await card.boundingBox())?.height ?? 0).toBeGreaterThan(before!.height + 20);
});

test("resized agent card keeps its body scrollable", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  const card = page.locator(".agent-card").first();
  await expect(card).toBeVisible({ timeout: 10_000 });
  await card.locator("[data-testid='agent-card-header']").click();
  const handle = card.locator(".react-flow__resize-control.handle.bottom.right");
  const grip = await handle.boundingBox();
  expect(grip).not.toBeNull();
  await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + grip!.width / 2 - 90, grip!.y + grip!.height / 2 - 90, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await card.boundingBox())?.height ?? 0).toBeLessThan(220);
  const body = card.locator("[data-testid='agent-card-body']");
  await expect(body).toBeVisible();
  expect(await body.evaluate((element) => getComputedStyle(element).overflowY)).toBe("auto");
  await body.evaluate((element) => {
    const filler = document.createElement("div");
    filler.style.height = "600px";
    element.appendChild(filler);
  });
  expect(await body.evaluate((element) => element.scrollHeight)).toBeGreaterThan(await body.evaluate((element) => element.clientHeight));
});

test("app boots connected against a live daemon", async ({ page }) => {
  await boot(page);
  // Connected boards render the rail chrome and the bottom dock.
  await expect(page.locator("button[title*='New task']").first()).toBeVisible();
});

test("spawn chooser opens and a Terminal agent lands on the canvas", async ({ page }) => {
  await boot(page);
  await page.locator("button[title*='New task']").first().click();
  // CLI grid appears with the official choices (exact title — the rail has
  // its own 'Terminal — spawn a plain shell' quick button).
  await expect(page.locator("text=Spawn an agent")).toBeVisible();
  await page.locator("button[title='Terminal']").click();
  await page.locator("button", { hasText: "+ spawn" }).last().click();
  // The agent card appears on the board.
  await expect(page.locator(".react-flow__node").first()).toBeVisible({ timeout: 10_000 });
});

test("vault panel opens and a new note lands on disk", async ({ page }) => {
  const { vault } = await boot(page);
  await page.locator("button[title*='your real vault']").first().click();
  await expect(page.locator("button", { hasText: "+ note" }).first()).toBeVisible({ timeout: 8_000 });
  await page.locator("button", { hasText: "+ note" }).first().click();
  const input = page.locator("input[placeholder='folder/note name']").first();
  await input.fill("e2e-check");
  await input.press("Enter");
  // The daemon wrote the file inside the vault directory.
  await expect.poll(() => existsSync(join(vault, "e2e-check.md")), { timeout: 8_000 }).toBe(true);
});

test("Add to Board pins the active Obsidian note as a live canvas window", async ({ page }) => {
  const { vault } = await boot(page);
  await page.locator("button[title*='your real vault']").first().click();
  await page.locator("button", { hasText: "+ note" }).first().click();
  const name = `e2e-board-${Date.now()}`;
  const input = page.locator("input[placeholder='folder/note name']").first();
  await input.fill(name);
  await input.press("Enter");
  await expect.poll(() => existsSync(join(vault, `${name}.md`)), { timeout: 10_000 }).toBe(true);
  await page.getByRole("button", { name: "Source" }).click();
  const source = page.locator(".react-flow__node-panel [data-panel='vault'] textarea").last();
  await expect(source).toBeVisible();
  await expect(source).toHaveValue(new RegExp(`^# ${name}`));
  const edited = `# ${name}\n\n**Live formatted note** with [[Missing target]].`;
  await source.fill(edited);
  // Note creation and the vault listing/read are asynchronous. Confirm the
  // editor retained the user's draft before looking for its dirty-only Save.
  await expect(source).toHaveValue(edited);
  const vaultPanel = page.locator(".react-flow__node-panel [data-panel='vault']");
  await expect(vaultPanel.getByText("unsaved changes")).toBeVisible();
  const save = vaultPanel.getByRole("button", { name: /save to vault/ });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(vaultPanel.getByRole("button", { name: "saved" })).toBeVisible();
  const add = page.locator("button", { hasText: "Add to Board" }).first();
  await expect(add).toBeVisible({ timeout: 8_000 });
  await add.click();
  await expect(page.locator(".react-flow__node-panel [data-panel='vault']")).toHaveCount(0, { timeout: 8_000 });
  await expect(page.locator(".react-flow__node-md").filter({ hasText: name })).toBeVisible({ timeout: 8_000 });
  const noteWindow = page.locator(".react-flow__node-md").filter({ hasText: name });
  await expect(noteWindow.locator("strong", { hasText: "Live formatted note" })).toBeVisible();
  await expect(noteWindow.locator('a[title="Missing target (not created yet)"]')).toBeVisible();

  // Pinning the same note again focuses its existing canvas window instead
  // of creating duplicate live views of one vault file. The pin requests a
  // fitView; reopening the vault mid-animation would plant the panel at
  // coordinates computed against a moving viewport (and virtualized nodes
  // unmount while offscreen), so wait for the camera to settle first.
  let stableSamples = 0;
  let previousRect = "";
  await expect.poll(async () => {
    const rect = await page.locator(".react-flow__node-md").filter({ hasText: name }).boundingBox();
    const current = rect ? `${rect.x.toFixed(1)}:${rect.y.toFixed(1)}` : "";
    stableSamples = current && current === previousRect ? stableSamples + 1 : 0;
    previousRect = current;
    return stableSamples;
  }, { intervals: [100, 100, 100, 100, 100, 100], timeout: 4_000 }).toBeGreaterThanOrEqual(4);
  await page.locator("button[title*='your real vault']").first().click();
  const reopen = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  await expect(reopen).toBeVisible({ timeout: 8_000 });
  const repin = page.locator("button", { hasText: "Add to Board" }).first();
  await expect(repin).toBeVisible({ timeout: 8_000 });
  await repin.click();
  await expect(page.locator(".react-flow__node-md").filter({ hasText: name })).toHaveCount(1);
});

test("panels mount as canvas nodes and close again", async ({ page }) => {
  await boot(page);
  const nodes = page.locator(".react-flow__node");
  const before = await nodes.count();
  await page.locator("button[title*='your real vault']").first().click();
  // The vault panel mounts as a canvas node of type panel.
  await expect(page.locator(".react-flow__node-panel").first()).toBeVisible({ timeout: 8_000 });
  expect(await nodes.count()).toBeGreaterThan(before);
  // Its close button unmounts the node again. Panel chrome appears only
  // once the card is selected — click the panel first, then close it.
  await page.locator(".react-flow__node-panel").first().click();
  await page.locator(".react-flow__node-panel button[title*='close' i]").first().click();
  await expect(page.locator(".react-flow__node-panel")).toHaveCount(0, { timeout: 8_000 });
});

test("dragging a panel onto a Spaces tab moves it there and persists", async ({ page }) => {
  await boot(page);
  const spaces = page.locator("nav.glass").filter({ has: page.locator("[data-spaces-board-tab]") }).first();
  const boardName = `e2e-drop-${Date.now()}`;
  await spaces.locator("button[title='New board']").click();
  const rename = spaces.locator("input[placeholder='+']");
  await rename.fill(boardName);
  await rename.press("Enter");

  const destination = spaces.locator(`button[data-spaces-board-tab][title^='${boardName}']`);
  await expect(destination).toBeVisible({ timeout: 8_000 });
  const destinationId = await destination.getAttribute("data-spaces-board-tab");
  expect(destinationId).toBeTruthy();
  await spaces.locator("button[data-board-tab='main']").click();

  await page.locator("button[title='Settings']").first().click();
  const panel = page.locator(".react-flow__node-panel").first();
  await expect(panel).toBeVisible({ timeout: 8_000 });
  const panelId = await panel.getAttribute("data-id");
  expect(panelId).toBeTruthy();
  const header = panel.locator("[data-panel-drag-handle]");
  const headerBox = await header.boundingBox();
  const targetBox = await destination.boundingBox();
  expect(headerBox).not.toBeNull();
  expect(targetBox).not.toBeNull();

  await page.mouse.move(headerBox!.x + headerBox!.width / 2, headerBox!.y + headerBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox!.x + targetBox!.width / 2, targetBox!.y + targetBox!.height / 2, { steps: 14 });
  await page.mouse.up();

  await expect.poll(() => new URL(page.url()).searchParams.get("board")).toBe(destinationId);
  const movedPanel = page.locator(`.react-flow__node-panel[data-id='${panelId}']`);
  await expect(movedPanel).toBeVisible({ timeout: 8_000 });
  await expect.poll(() => page.evaluate(({ boardId, id }) => {
    const all = JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}");
    return Boolean(all[boardId]?.[id]);
  }, { boardId: destinationId!, id: panelId! })).toBe(true);

  await spaces.locator("button[data-board-tab='main']").click();
  await expect(movedPanel).toHaveCount(0, { timeout: 8_000 });
  await destination.click();
  await expect(movedPanel).toBeVisible({ timeout: 8_000 });
  await page.reload();
  await expect(page.locator(`.react-flow__node-panel[data-id='${panelId}']`)).toBeVisible({ timeout: 8_000 });
});

test("inbox panel opens from the rail", async ({ page }) => {
  await boot(page);
  // Since #54 the topbar bell is the only inbox entry — the rail bubble is gone.
  await page.locator("button[title^='Notifications']").first().click();
  // Empty-state or approval rows — the panel itself must render.
  await expect(page.locator("text=/inbox|approval|nothing|quiet/i").first()).toBeVisible({ timeout: 8_000 });
});
