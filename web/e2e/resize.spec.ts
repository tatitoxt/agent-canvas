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

async function openPanelCard(page: import("@playwright/test").Page) {
  await page.locator("button[title='Files — open your Obsidian vault']").click();
  const card = page.locator(".react-flow__node-panel").first();
  await expect(card).toBeVisible({ timeout: 8_000 });
  // Select the card — resize affordances only mount while selected. Click
  // the header area, never a hit zone.
  await card.click({ position: { x: 90, y: 18 }, force: true });
  await expect(card.locator(".react-flow__resize-control.handle.bottom.right")).toBeAttached();
  // Entrance/settling animations move the box — wait until the rect stops
  // changing across samples, then one more beat for the store round-trip.
  await expect
    .poll(
      async () => {
        const a = await card.boundingBox();
        await page.waitForTimeout(120);
        const b = await card.boundingBox();
        return a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
      },
      { timeout: 6_000 },
    )
    .toBe(true);
  await page.waitForTimeout(400);
  return card;
}

const panelGeom = (page: import("@playwright/test").Page, id: string) =>
  page.evaluate(
    (pid) => JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}").main?.[pid],
    id,
  ) as Promise<{ x: number; y: number; w: number; h: number }>;

async function viewportTransform(page: import("@playwright/test").Page) {
  return page.locator(".react-flow__viewport").evaluate((el) => (el as HTMLElement).style.transform);
}

async function dragZoneCenter(
  page: import("@playwright/test").Page,
  zone: import("@playwright/test").Locator,
  dx: number,
  dy: number,
) {
  const box = await zone.boundingBox();
  expect(box, "resize hit zone must have a box").not.toBeNull();
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + box!.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + dx, cy + dy, { steps: 8 });
  await page.mouse.up();
}

// Outward drags grow the card; each zone names the geometric expectation.
// x/y are flow coordinates from the store (zoom-independent).
const ZONES: Array<{
  sel: string;
  dx: number;
  dy: number;
  wGrows: boolean;
  hGrows: boolean;
  xMoves: -1 | 0 | 1;
  yMoves: -1 | 0 | 1;
}> = [
  { sel: ".line.right", dx: 50, dy: 0, wGrows: true, hGrows: false, xMoves: 0, yMoves: 0 },
  { sel: ".line.left", dx: -50, dy: 0, wGrows: true, hGrows: false, xMoves: -1, yMoves: 0 },
  { sel: ".line.bottom", dx: 0, dy: 40, wGrows: false, hGrows: true, xMoves: 0, yMoves: 0 },
  { sel: ".line.top", dx: 0, dy: -40, wGrows: false, hGrows: true, xMoves: 0, yMoves: -1 },
  { sel: ".handle.bottom.right", dx: 50, dy: 40, wGrows: true, hGrows: true, xMoves: 0, yMoves: 0 },
  { sel: ".handle.bottom.left", dx: -50, dy: 40, wGrows: true, hGrows: true, xMoves: -1, yMoves: 0 },
  { sel: ".handle.top.right", dx: 50, dy: -40, wGrows: true, hGrows: true, xMoves: 0, yMoves: -1 },
  { sel: ".handle.top.left", dx: -50, dy: -40, wGrows: true, hGrows: true, xMoves: -1, yMoves: -1 },
];

test("perimeter resize works from all four edges and corners without panning the canvas", async ({ page }) => {
  test.setTimeout(90_000);
  await boot(page);
  const card = await openPanelCard(page);
  const panelId = (await card.getAttribute("data-id"))!;

  for (const zone of ZONES) {
    const before = await panelGeom(page, panelId);
    expect(before, `panel ${panelId} in store`).toBeTruthy();
    const vpBefore = await viewportTransform(page);
    const grip = card.locator(`.react-flow__resize-control${zone.sel}`);
    await expect(grip).toBeAttached();
    await dragZoneCenter(page, grip, zone.dx, zone.dy);

    await expect
      .poll(
        async () => {
          const g = await panelGeom(page, panelId);
          return g && (g.w !== before.w || g.h !== before.h);
        },
        { timeout: 5_000 },
      )
      .toBe(true);
    const after = await panelGeom(page, panelId);

    const label = zone.sel;
    if (zone.wGrows) expect(after.w, `${label}: width grows`).toBeGreaterThan(before.w + 10);
    else expect(Math.abs(after.w - before.w), `${label}: width unchanged`).toBeLessThanOrEqual(3);
    if (zone.hGrows) expect(after.h, `${label}: height grows`).toBeGreaterThan(before.h + 10);
    else expect(Math.abs(after.h - before.h), `${label}: height unchanged`).toBeLessThanOrEqual(3);
    if (zone.xMoves === -1) expect(after.x, `${label}: x follows the left edge`).toBeLessThan(before.x - 10);
    if (zone.xMoves === 0) expect(Math.abs(after.x - before.x), `${label}: x unchanged`).toBeLessThanOrEqual(3);
    if (zone.yMoves === -1) expect(after.y, `${label}: y follows the top edge`).toBeLessThan(before.y - 10);
    if (zone.yMoves === 0) expect(Math.abs(after.y - before.y), `${label}: y unchanged`).toBeLessThanOrEqual(3);

    // The resize gesture must never pan the canvas.
    expect(await viewportTransform(page), `${label}: viewport did not pan`).toBe(vpBefore);
  }
});

test("resize affordance is invisible — no visible dots, fat perimeter hit zones", async ({ page }) => {
  await boot(page);
  const card = await openPanelCard(page);
  for (const sel of [".handle.bottom.right", ".handle.top.left", ".line.right", ".line.bottom"]) {
    const zone = card.locator(`.react-flow__resize-control${sel}`).first();
    await expect(zone).toBeAttached();
    const style = await zone.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { opacity: cs.opacity, background: cs.backgroundColor, border: cs.borderColor };
    });
    expect(style.opacity, `${sel} invisible`).toBe("0");
  }
  const corner = await card.locator(".react-flow__resize-control.handle.bottom.right").boundingBox();
  const edge = await card.locator(".react-flow__resize-control.line.right").boundingBox();
  expect(corner!.width, "corner hit zone is fat").toBeGreaterThanOrEqual(14);
  expect(corner!.height, "corner hit zone is fat").toBeGreaterThanOrEqual(14);
  expect(edge!.width, "edge strip is fat").toBeGreaterThanOrEqual(8);
});

test("interior drag still moves the card — resize zones do not eat the node drag", async ({ page }) => {
  await boot(page);
  const card = await openPanelCard(page);
  const panelId = (await card.getAttribute("data-id"))!;
  const before = await panelGeom(page, panelId);
  const box = await card.boundingBox();
  // Drag by the panel chrome just below the top edge strip — node drags
  // start from the header area, while panel body content is interactive.
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + 12;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 90, cy + 60, { steps: 8 });
  await page.mouse.up();
  await expect
    .poll(async () => (await panelGeom(page, panelId))?.x ?? 0, { timeout: 5_000 })
    .toBeGreaterThan(before.x + 20);
  const after = await panelGeom(page, panelId);
  expect(after.y).toBeGreaterThan(before.y + 15);
  // A pure drag does not resize.
  expect(Math.abs(after.w - before.w)).toBeLessThanOrEqual(2);
  expect(Math.abs(after.h - before.h)).toBeLessThanOrEqual(2);
});

test("empty-pane drag still pans the canvas", async ({ page }) => {
  await boot(page);
  const card = await openPanelCard(page);
  const panelId = (await card.getAttribute("data-id"))!;
  const before = await panelGeom(page, panelId);
  const vpBefore = await viewportTransform(page);
  // Far bottom-left corner of the viewport — no card lives there.
  const probe = await page.evaluate(() => {
    const el = document.elementFromPoint(80, window.innerHeight - 160);
    return { cls: el?.className?.toString().slice(0, 80) ?? "", pane: !!el?.closest(".react-flow__pane") };
  });
  expect(probe.pane, `drag origin must be bare pane, hit: ${probe.cls}`).toBe(true);
  // panOnDrag is [1, 2] — selection owns the left button, so panning is
  // the middle (or right) button by design.
  await page.mouse.move(80, (await page.evaluate(() => window.innerHeight)) - 160);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(180, (await page.evaluate(() => window.innerHeight)) - 100, { steps: 8 });
  await page.mouse.up({ button: "middle" });
  expect(await viewportTransform(page), "pane drag pans the viewport").not.toBe(vpBefore);
  // Panning never moves the card in flow coordinates.
  const after = await panelGeom(page, panelId);
  expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(after.w - before.w)).toBeLessThanOrEqual(2);
});
