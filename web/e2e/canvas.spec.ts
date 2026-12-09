import { test, expect } from "./fixtures.mjs";
import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/#token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault };
}

test("minimap shows relationships and a positioned resize control", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow__minimap")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".react-flow__minimap line")).toHaveCount(4);

  const minimap = page.locator(".react-flow__minimap");
  const grip = page.getByRole("button", { name: "Resize minimap" });
  await expect(grip).toBeVisible();
  const mapBox = await minimap.boundingBox();
  const gripBox = await grip.boundingBox();
  expect(mapBox).not.toBeNull();
  expect(gripBox).not.toBeNull();
  expect(Math.abs((gripBox!.x + gripBox!.width / 2) - mapBox!.x)).toBeLessThanOrEqual(2);
  expect(Math.abs((gripBox!.y + gripBox!.height / 2) - mapBox!.y)).toBeLessThanOrEqual(2);

  const gripCenter = { x: gripBox!.x + gripBox!.width / 2, y: gripBox!.y + gripBox!.height / 2 };
  await page.mouse.move(gripCenter.x, gripCenter.y);
  await page.mouse.down();
  await page.mouse.move(gripCenter.x - 20, gripCenter.y - 12, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => {
    const next = await minimap.boundingBox();
    return next ? { w: next.width, h: next.height } : null;
  }).toEqual({ w: mapBox!.width + 20, h: mapBox!.height + 12 });
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("cv-minimap-size") ?? "null"))).toEqual({
    w: mapBox!.width + 20,
    h: mapBox!.height + 12,
  });

  await grip.press("ArrowLeft");
  await grip.press("ArrowUp");
  await expect.poll(async () => {
    const next = await minimap.boundingBox();
    return next ? { w: next.width, h: next.height } : null;
  }).toEqual({ w: mapBox!.width + 28, h: mapBox!.height + 20 });
  await expect(page.locator(".cv-minimap-node-agent").first()).toBeVisible();
  await expect(page.locator(".cv-minimap-node-workspace").first()).toBeVisible();

  await page.setViewportSize({ width: 892, height: 459 });
  await expect.poll(async () => {
    const map = await minimap.boundingBox();
    const handle = await grip.boundingBox();
    if (!map || !handle) return null;
    return {
      dx: Math.abs((handle.x + handle.width / 2) - map.x),
      dy: Math.abs((handle.y + handle.height / 2) - map.y),
    };
  }).toEqual({ dx: 0, dy: 0 });
});

test("empty boards explain the blank minimap state", async ({ page }) => {
  await boot(page);
  const minimap = page.locator(".react-flow__minimap");
  const empty = page.locator(".cv-minimap-empty");
  await expect(empty).toBeVisible();
  await expect(empty).toContainText("empty space");
  const mapBox = await minimap.boundingBox();
  const emptyBox = await empty.boundingBox();
  expect(mapBox).not.toBeNull();
  expect(emptyBox).not.toBeNull();
  expect(Math.abs(emptyBox!.x - mapBox!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(emptyBox!.y - mapBox!.y)).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 892, height: 459 });
  await expect.poll(async () => {
    const map = await minimap.boundingBox();
    const overlay = await empty.boundingBox();
    if (!map || !overlay) return null;
    return { dx: Math.abs(overlay.x - map.x), dy: Math.abs(overlay.y - map.y) };
  }).toEqual({ dx: 0, dy: 0 });
});

test("first-run empty state stays clear of compact chrome", async ({ page }) => {
  await boot(page);
  const card = page.locator("[data-testid='canvas-empty-state'] > div");
  await expect(card).toBeVisible();

  for (const viewport of [{ width: 892, height: 463 }, { width: 640, height: 463 }]) {
    await page.setViewportSize(viewport);
    await expect.poll(async () => page.evaluate(() => {
      const rectOf = (sel) => document.querySelector(sel)?.getBoundingClientRect();
      const overlap = (a, b) => a && b
        ? Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
          * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
        : 0;
      const cardRect = rectOf("[data-testid='canvas-empty-state'] > div");
      return {
        minimap: overlap(cardRect, rectOf(".react-flow__minimap")),
        dock: overlap(cardRect, rectOf(".cv-bottom-dock-shortcuts-wrap")),
        ask: overlap(cardRect, rectOf(".cv-bottom-dock-dex-wrap")),
        zoom: overlap(cardRect, rectOf(".react-flow__controls")),
      };
    })).toEqual({ minimap: 0, dock: 0, ask: 0, zoom: 0 });

    const minimap = page.locator(".react-flow__minimap");
    if (viewport.width <= 700) await expect(minimap).toBeHidden();
    else await expect(minimap).toBeVisible();
  }
});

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

test("orchestrator roster does not re-render during unrelated card drags", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __cvRenderCounts: Record<string, number> }).__cvRenderCounts = {};
  });
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator('.react-flow__node[data-id="orch"]')).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(900);
  await page.evaluate(() => {
    (window as unknown as { __cvRenderCounts: Record<string, number> }).__cvRenderCounts = {};
  });

  const card = page.locator('.react-flow__node[data-id="a2"]');
  const box = await card.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + 80, box!.y + 35);
  await page.mouse.down();
  await page.mouse.move(box!.x + 180, box!.y + 80, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(400);

  const counts = await page.evaluate(() => ({
    ...(window as unknown as { __cvRenderCounts: Record<string, number> }).__cvRenderCounts,
  }));
  expect(counts["AgentNode@a2"] ?? 0, "the drag itself should re-render the dragged card").toBeGreaterThan(0);
  expect(counts["OrchestratorNode@orch"] ?? 0, "fixture roster metadata must not subscribe to every node position").toBe(0);
});

test("delegation edges do not re-render for selection-only changes", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __cvRenderCounts: Record<string, number> }).__cvRenderCounts = {};
  });
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator('.react-flow__node[data-id="a2"]')).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(900);
  await page.evaluate(() => {
    (window as unknown as { __cvRenderCounts: Record<string, number> }).__cvRenderCounts = {};
  });

  const card = page.locator('.react-flow__node[data-id="a2"]');
  const box = await card.boundingBox();
  expect(box).not.toBeNull();
  // Shift-select isolates selection bookkeeping: an ordinary click now also
  // raises the card in the persistent window order, which is a real z-order
  // update rather than selection-only metadata.
  await page.keyboard.down("Shift");
  await page.mouse.click(box!.x + 80, box!.y + 35);
  await page.keyboard.up("Shift");
  await page.waitForTimeout(400);

  const counts = await page.evaluate(() => ({
    ...(window as unknown as { __cvRenderCounts: Record<string, number> }).__cvRenderCounts,
  }));
  expect(counts["AgentNode@a2"] ?? 0, "the click itself should re-render the selected card").toBeGreaterThan(0);
  expect(counts.DelegationEdge ?? 0, "selection metadata must not rerun edge routing").toBe(0);
});

test("overlapping canvas windows keep a persistent click order", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  const a1 = page.locator('.react-flow__node[data-id="a1"]');
  const a2 = page.locator('.react-flow__node[data-id="a2"]');
  await expect(a1).toBeVisible({ timeout: 15_000 });
  await expect(a2).toBeVisible({ timeout: 15_000 });

  const a1Start = await a1.boundingBox();
  const a2Box = await a2.boundingBox();
  expect(a1Start).not.toBeNull();
  expect(a2Box).not.toBeNull();
  // Drag relative to the live layout rather than by a fixed delta: fitView can
  // shift the offline fixture by a few dozen pixels with viewport/browser chrome,
  // and fixed deltas sometimes miss the overlap entirely.
  const startX = a2Box!.x + 80;
  const startY = a2Box!.y + 35;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(a1Start!.x + 72, a1Start!.y + 28, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const firstBox = await a1.boundingBox();
  const secondBox = await a2.boundingBox();
  expect(firstBox).not.toBeNull();
  expect(secondBox).not.toBeNull();
  const overlapX = Math.min(firstBox!.x + firstBox!.width, secondBox!.x + secondBox!.width) - Math.max(firstBox!.x, secondBox!.x);
  const overlapY = Math.min(firstBox!.y + firstBox!.height, secondBox!.y + secondBox!.height) - Math.max(firstBox!.y, secondBox!.y);
  expect(overlapX, "the drag should make the two cards overlap horizontally").toBeGreaterThan(0);
  expect(overlapY, "the drag should make the two cards overlap vertically").toBeGreaterThan(0);

  const zIndexes = () => page.evaluate(() => Object.fromEntries(["a1", "a2"].map((id) => [
    id,
    Number((document.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement | null)?.style.zIndex ?? 0),
  ])));
  const clickNode = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`).evaluate((element) => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

  await clickNode("a2");
  await expect.poll(async () => {
    const z = await zIndexes();
    return z.a2 > z.a1;
  }, { timeout: 5_000 }).toBe(true);

  await clickNode("a1");
  await expect.poll(async () => {
    const z = await zIndexes();
    return z.a1 > z.a2;
  }, { timeout: 5_000 }).toBe(true);
});

test("offline demo cards keep their dragged positions", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  const card = page.locator('.react-flow__node[data-id="a2"]');
  await expect(card).toBeVisible({ timeout: 15_000 });
  const before = await card.boundingBox();
  expect(before).not.toBeNull();
  await page.mouse.move(before!.x + 80, before!.y + 35);
  await page.mouse.down();
  await page.mouse.move(before!.x + 150, before!.y + 95, { steps: 10 });
  await page.mouse.up();

  await expect.poll(async () => (await card.boundingBox())?.x ?? 0, { timeout: 5_000 }).not.toBe(before!.x);
  const settled = await card.boundingBox();
  await page.waitForTimeout(500);
  const later = await card.boundingBox();
  expect(later?.x, "the fixture card must not snap back horizontally after React syncs again").toBe(settled?.x);
  expect(later?.y, "the fixture card must not snap back vertically after React syncs again").toBe(settled?.y);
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
  // The card and its contents must track the pointer before release; the old
  // controlled-node sync rebuilt the node at its pre-drag size during the gesture.
  await expect.poll(async () => (await card.boundingBox())?.width ?? 0).toBeGreaterThan(before!.width + 20);
  await expect.poll(async () => (await card.boundingBox())?.height ?? 0).toBeGreaterThan(before!.height + 20);
  await expect.poll(async () => (await card.locator("[data-testid='agent-card-body']").boundingBox())?.width ?? 0).toBeGreaterThan(before!.width + 15);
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
  await expect(page.getByTestId("spawn-bar").getByText("Spawn an agent", { exact: true })).toBeVisible();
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
  await boot(page);
  await page.locator("button[title*='your real vault']").first().click();
  await page.locator("button", { hasText: "+ note" }).first().click();
  const name = `e2e-board-${Date.now()}`;
  const input = page.locator("input[placeholder='folder/note name']").first();
  await input.fill(name);
  await input.press("Enter");
  await page.getByRole("button", { name: "Source" }).click();
  const source = page.locator("textarea").last();
  const saveBtn = page.getByRole("button", { name: /save to vault/ });
  // The editor is controlled and loads the fresh note asynchronously: a fill
  // that lands before (or during) that load can be overwritten, leaving the
  // draft clean — the button stays labelled "saved" and the click hangs.
  // Retry the fill until the dirty state (and thus the button) engages.
  await expect(async () => {
    await source.fill(`# ${name}\n\n**Live formatted note** with [[Missing target]].`);
    await expect(saveBtn).toBeEnabled({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await saveBtn.click();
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

test("inbox panel opens from the rail", async ({ page }) => {
  await boot(page);
  // Since #54 the topbar bell is the only inbox entry — the rail bubble is gone.
  await page.locator(".cv-topbar-fuse").getByRole("button", { name: "Inbox", exact: true }).click();
  // Empty-state or approval rows — the panel itself must render.
  await expect(page.locator("text=/inbox|approval|nothing|quiet/i").first()).toBeVisible({ timeout: 8_000 });
});
