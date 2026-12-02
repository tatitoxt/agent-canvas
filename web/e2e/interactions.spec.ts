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

async function waitForViewportToSettle(page: import("@playwright/test").Page) {
  await expect.poll(async () => {
    const viewport = page.locator(".react-flow__viewport");
    const before = await viewport.getAttribute("style");
    await page.waitForTimeout(80);
    return before === await viewport.getAttribute("style");
  }, { timeout: 5_000 }).toBe(true);
}

test("dragging a card gives tactile pickup feedback and respects reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await boot(page);
  await spawnTerm(page);
  const node = page.locator(".react-flow__node-agent").first();
  const surface = node.locator(":scope > .glass-panel");
  await expect(surface).toBeVisible({ timeout: 8_000 });

  const dragAndReadAnimation = async () => {
    const box = await surface.boundingBox();
    if (!box) throw new Error("agent card has no box");
    const x = box.x + 42;
    const y = box.y + 13;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 34, y + 20, { steps: 3 });
    await expect(node).toHaveClass(/dragging/);
    return surface.evaluate((el) => {
      const style = getComputedStyle(el);
      return { animationName: style.animationName, scale: style.scale, opacity: Number(style.opacity) };
    });
  };

  const pickup = await dragAndReadAnimation();
  expect(pickup.animationName).toBe("cv-node-pickup");
  expect(pickup.opacity).toBeGreaterThan(0.8);
  await expect.poll(async () =>
    Number.parseFloat(await surface.evaluate((el) => getComputedStyle(el).scale)),
  ).toBeGreaterThan(1);
  await page.mouse.up();

  await page.emulateMedia({ reducedMotion: "reduce" });
  const reduced = await dragAndReadAnimation();
  expect(reduced.animationName).toBe("none");
  expect(reduced.scale).toBe("none");
  await page.mouse.up();
});

test("click on an agent card selects it — no drawer duplicate appears", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const node = page.locator(".react-flow__node-agent").first();
  await expect(node).toBeVisible({ timeout: 8_000 });
  // Never click at pre-measured coordinates: the viewport re-fits when
  // the first node spawns (scale 1 → 1.1) and under suite load the box
  // measured at a fixed timeout can predate that animation — the click
  // lands on empty pane and nothing selects. locator.click re-measures
  // at action time and waits for element stability.
  await node.click({ position: { x: 30, y: 30 } });
  await page.waitForTimeout(700);
  await expect(page.locator(".react-flow__node.selected").first()).toBeVisible({ timeout: 4_000 });
  // the bottom-right drawer must NOT open on plain click
  expect(await page.locator(".xterm").count()).toBe(0);
});

test("terminal window can be dragged on canvas and persists after reload", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  const agent = page.locator(".react-flow__node-agent").first();
  await expect(agent).toBeVisible({ timeout: 8_000 });
  const agentId = await agent.getAttribute("data-id");
  await agent.dblclick({ position: { x: 30, y: 12 } });
  const term = page.locator(`.react-flow__node-term[data-id='term-${agentId}']`);
  await expect(term).toBeVisible({ timeout: 8_000 });
  // Double-click also animates fitView around the source agent for 300ms.
  // Don't measure canvas-space geometry while that camera animation is moving.
  await waitForViewportToSettle(page);

  // The pop-out terminal overlaps its source agent. Move that card with a
  // normal pointer drag so the terminal header is genuinely exposed before
  // testing its own drag affordance.
  const agentBox = await agent.boundingBox();
  expect(agentBox).toBeTruthy();
  // Perimeter resize grips cover the card's top edge — grab the name pill
  // deeper inside the header instead of raw edge coordinates.
  const agentStart = { x: agentBox!.x + 150, y: agentBox!.y + 17 };
  await expect.poll(() => page.evaluate(({ x, y }) =>
    !!document.elementFromPoint(x, y)?.closest(".react-flow__node-agent"), agentStart,
  )).toBe(true);
  await page.mouse.move(agentStart.x, agentStart.y);
  await page.mouse.down();
  await page.mouse.move(agentStart.x - 360, agentStart.y + 180, { steps: 8 });
  await expect(agent).toHaveClass(/dragging/);
  await page.mouse.up();
  await waitForViewportToSettle(page);

  const header = page.locator(".cv-term-drag-handle");
  await expect(header).toBeVisible();
  const termBox = await term.boundingBox();
  expect(termBox).toBeTruthy();
  const readStoredPosition = () => page.evaluate((id) => {
    const all = JSON.parse(localStorage.getItem("cv-termnodes") ?? "{}");
    return all.main?.[`term-${id}`] as { x: number; y: number } | undefined;
  }, agentId!);
  const beforeStored = await readStoredPosition();
  expect(beforeStored).toBeDefined();
  // Read the handle's current box and hit-test it in one browser frame. The
  // node can still be settling after the source-agent drag; a box captured in
  // Playwright and hit-tested in a later round trip can point at the previous
  // transformed header, making an otherwise valid drag start on empty canvas.
  const exposed = await page.evaluate((id) => {
    const handle = document.querySelector<HTMLElement>(
      `.react-flow__node-term[data-id="term-${CSS.escape(id)}"] .cv-term-drag-handle`,
    );
    if (!handle) return null;
    const node = handle.closest<HTMLElement>(".react-flow__node-term");
    if (!node) return null;
    const beforeX = node.getBoundingClientRect().x;
    const box = handle.getBoundingClientRect();
    for (let y = box.y + 1; y < box.y + box.height - 1; y += 2) {
      for (let x = box.x + 1; x < box.x + box.width - 1; x += 4) {
        const target = document.elementFromPoint(x, y);
        if (
          target?.closest(".cv-term-drag-handle") === handle &&
          !target.closest("button, input, select, .nodrag")
        ) return { x, y, beforeX };
      }
    }
    return null;
  }, agentId!);
  expect(exposed, "terminal header should have an exposed, draggable point").not.toBeNull();
  const startX = exposed!.x;
  const startY = exposed!.y;
  const before = exposed!.beforeX;
  const deltaX = before + 80 < 1440 ? 80 : -80;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + deltaX, startY + 60, { steps: 5 });
  await page.mouse.up();
  const currentX = () => term.boundingBox().then((box) => box?.x ?? before);
  if (deltaX > 0) await expect.poll(currentX).toBeGreaterThan(before + 30);
  else await expect.poll(currentX).toBeLessThan(before - 30);
  await expect.poll(async () => {
    const stored = await readStoredPosition();
    return stored && Math.hypot(stored.x - beforeStored!.x, stored.y - beforeStored!.y);
  }).toBeGreaterThan(20);
  const stored = await readStoredPosition();
  expect(stored).toBeDefined();
  const movedTransform = await term.evaluate((node) => getComputedStyle(node).transform);
  await page.reload();
  const restored = page.locator(`.react-flow__node-term[data-id='term-${agentId}']`);
  await expect(restored).toBeVisible({ timeout: 8_000 });
  await expect.poll(() => restored.evaluate((node) => getComputedStyle(node).transform)).toBe(movedTransform);
  await expect.poll(readStoredPosition).toEqual(stored);
});

test("double-click pops the terminal out in-place as a canvas card", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const node = page.locator(".react-flow__node-agent").first();
  await expect(node).toBeVisible({ timeout: 8_000 });
  await node.dblclick({ position: { x: 30, y: 12 } });
  await page.waitForTimeout(1200);
  await expect(page.locator(".react-flow__node-term").first()).toBeVisible({ timeout: 5_000 });
});

test("pin to the screen docks a panel at the right edge, visible and persisted", async ({ page }) => {
  await boot(page);
  // Settings is the cheapest reliable panel — no vault or repo needed.
  await page.locator("button[title='Settings']").first().click();
  const panel = page.locator(".react-flow__node-panel").first();
  await expect(panel).toBeVisible({ timeout: 6_000 });
  // cv-panelnodes is keyed per-board: { [board]: { [panelId]: {x,y,w,h} } }.
  const readPersisted = () =>
    page.evaluate(() => {
      const all = JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}");
      return Object.values(all)[0] ?? {};
    });
  const before = await readPersisted();
  const ids = Object.keys(before);
  expect(ids.length).toBeGreaterThan(0);
  const id = ids[0];

  // Deska-style window menu: right-click the card → "Pin to the screen".
  const b = await panel.boundingBox();
  if (!b) throw new Error("panel has no box");
  await page.mouse.click(b.x + b.width / 2, b.y + 12, { button: "right" });
  const pinRow = page.locator("button", { hasText: "Pin to the screen" }).first();
  await expect(pinRow).toBeVisible({ timeout: 4_000 });
  await pinRow.click();
  await page.waitForTimeout(800);

  // 1) Persisted: the docked position is committed to cv-panelnodes and
  //    differs from where the card spawned.
  const after = await readPersisted();
  expect(after[id]).toBeDefined();
  expect({ x: after[id].x, y: after[id].y }).not.toEqual({ x: before[id].x, y: before[id].y });

  // 2) Visible and flush against the right edge of the viewport: at the
  //    boot viewport the dock math targets screen x = innerWidth - w - 20,
  //    y = 20 — allow slack for zoom drift, but it must sit in the
  //    top-right quadrant hugging the edge.
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  const vw = await page.evaluate(() => window.innerWidth);
  expect(box!.x + box!.width).toBeGreaterThan(vw - 120);
  expect(box!.y).toBeLessThan(160);
  await expect(panel).toBeVisible();

  // 3) Survives a reload: same persisted position, card mounted again.
  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  const reloaded = await readPersisted();
  expect(reloaded[id]).toBeDefined();
  expect(reloaded[id].x).toBeCloseTo(after[id].x, 0);
  expect(reloaded[id].y).toBeCloseTo(after[id].y, 0);
  await expect(page.locator(".react-flow__node-panel").first()).toBeVisible({ timeout: 6_000 });
});

