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
  await page.locator("button[title*='your real vault']").click();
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
    (pid) => window.__cvStore("cv-panelnodes")?.main?.[pid],
    id,
  ) as Promise<{ x: number; y: number; w: number; h: number; maximized?: boolean }>;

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

    // Return to the starting rect before probing the opposite side. The old
    // cumulative-outward sequence only stayed inside the window because the
    // initial camera fit happened to zoom it out; smart panel placement now
    // starts at the real viewport scale, where eight outward expansions would
    // deliberately run into the window chrome.
    await dragZoneCenter(page, grip, -zone.dx, -zone.dy);
    await expect
      .poll(
        async () => {
          const g = await panelGeom(page, panelId);
          return g
            && Math.abs(g.w - before.w) <= 3
            && Math.abs(g.h - before.h) <= 3
            && Math.abs(g.x - before.x) <= 3
            && Math.abs(g.y - before.y) <= 3;
        },
        { timeout: 5_000 },
      )
      .toBe(true);
  }
});


test("undo and redo restore a real panel resize gesture", async ({ page }) => {
  await boot(page);
  const card = await openPanelCard(page);
  const panelId = (await card.getAttribute("data-id"))!;
  const before = await panelGeom(page, panelId);

  const grip = card.locator(".react-flow__resize-control.handle.bottom.right");
  await dragZoneCenter(page, grip, 80, 60);
  await expect
    .poll(async () => {
      const g = await panelGeom(page, panelId);
      return g && g.w !== before.w && g.h !== before.h;
    }, { timeout: 5_000 })
    .toBe(true);
  const resized = await panelGeom(page, panelId);

  await page.keyboard.press("Control+Z");
  await expect.poll(() => panelGeom(page, panelId)).toMatchObject({
    x: before.x,
    y: before.y,
    w: before.w,
    h: before.h,
  });

  await page.keyboard.press("Control+Shift+Z");
  await expect.poll(() => panelGeom(page, panelId)).toMatchObject({
    x: resized.x,
    y: resized.y,
    w: resized.w,
    h: resized.h,
  });
});


test("undo and redo restore a real panel maximize action", async ({ page }) => {
  await boot(page);
  const card = await openPanelCard(page);
  const panelId = (await card.getAttribute("data-id"))!;
  const before = await panelGeom(page, panelId);

  await card.locator('button[title="Maximize — fill the view"]').click();
  await expect
    .poll(async () => {
      const g = await panelGeom(page, panelId);
      return g && (g.x !== before.x || g.y !== before.y || g.w !== before.w || g.h !== before.h) && g.maximized === true;
    }, { timeout: 5_000 })
    .toBe(true);
  const maximized = await panelGeom(page, panelId);

  await page.keyboard.press("Control+Z");
  await expect.poll(() => panelGeom(page, panelId)).toMatchObject({
    x: before.x,
    y: before.y,
    w: before.w,
    h: before.h,
  });
  await expect.poll(async () => (await panelGeom(page, panelId)).maximized ?? false).toBe(false);

  await page.keyboard.press("Control+Shift+Z");
  await expect.poll(() => panelGeom(page, panelId)).toMatchObject({
    x: maximized.x,
    y: maximized.y,
    w: maximized.w,
    h: maximized.h,
    maximized: true,
  });
});


test("resize stops before fixed chrome and the visible window edge", async ({ page }) => {
  await boot(page);
  const card = await openPanelCard(page);
  const before = await card.boundingBox();
  expect(before).toBeTruthy();

  const grip = card.locator(".react-flow__resize-control.handle.bottom.right");
  await dragZoneCenter(page, grip, 1200, 760);
  await expect
    .poll(
      async () => {
        const a = await card.boundingBox();
        await page.waitForTimeout(100);
        const b = await card.boundingBox();
        return a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
      },
      { timeout: 5_000 },
    )
    .toBe(true);

  const result = await page.evaluate(() => {
    const cardRect = document.querySelector(".react-flow__node-panel")?.getBoundingClientRect();
    if (!cardRect) return null;
    const overlap = (a: DOMRect, b: DOMRect) =>
      Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
      * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    const selectors = [
      ".react-flow__minimap",
      ".cv-minimap-empty",
      ".react-flow__controls",
      ".cv-bottom-dock-actions",
      ".cv-bottom-dock-dex-wrap",
      ".cv-right-rail > nav",
      ".cv-left-rail > nav",
      ".cv-topbar-fuse",
    ];
    const overlaps = Object.fromEntries(selectors.map((selector) => [
      selector,
      Array.from(document.querySelectorAll<HTMLElement>(selector)).reduce((sum, el) => sum + overlap(cardRect, el.getBoundingClientRect()), 0),
    ]));
    return {
      overlaps,
      right: cardRect.right,
      bottom: cardRect.bottom,
      width: cardRect.width,
      height: cardRect.height,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    };
  });
  expect(result).toBeTruthy();
  expect(result!.width).toBeGreaterThan(before!.width + 20);
  expect(result!.height).toBeGreaterThan(before!.height + 20);
  expect(result!.right).toBeLessThanOrEqual(result!.innerWidth + 1);
  expect(result!.bottom).toBeLessThanOrEqual(result!.innerHeight + 1);
  for (const [selector, area] of Object.entries(result!.overlaps)) {
    expect(area, `${selector} must stay clear of the resized card`).toBe(0);
  }
});


test("compact resize keeps bottom chrome at the bottom and avoids it", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 520 });
  await boot(page);
  const card = await openPanelCard(page);
  await expect(page.locator(".react-flow__minimap")).toBeHidden();
  const grip = card.locator(".react-flow__resize-control.handle.bottom.right");
  await dragZoneCenter(page, grip, 700, 420);
  await expect
    .poll(
      async () => {
        const a = await card.boundingBox();
        await page.waitForTimeout(100);
        const b = await card.boundingBox();
        return a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
      },
      { timeout: 5_000 },
    )
    .toBe(true);

  const compact = await page.evaluate(() => {
    const cardRect = document.querySelector(".react-flow__node-panel")?.getBoundingClientRect();
    if (!cardRect) return null;
    const overlap = (a: DOMRect, b: DOMRect) =>
      Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
      * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    const overlaps = Object.fromEntries([
      ".cv-bottom-dock-actions",
      ".cv-bottom-dock-dex-wrap",
      ".react-flow__minimap",
      ".react-flow__controls",
      ".cv-right-rail > nav",
      ".cv-left-rail > nav",
    ].map((selector) => [
      selector,
      Array.from(document.querySelectorAll<HTMLElement>(selector)).reduce((sum, el) => sum + overlap(cardRect, el.getBoundingClientRect()), 0),
    ]));
    const dock = document.querySelector<HTMLElement>(".cv-bottom-dock-dex-wrap")?.getBoundingClientRect();
    return { overlaps, dockTop: dock?.top ?? 0, viewportHeight: window.innerHeight };
  });
  expect(compact).toBeTruthy();
  expect(compact!.dockTop).toBeGreaterThan(compact!.viewportHeight * 0.65);
  for (const [selector, area] of Object.entries(compact!.overlaps)) {
    expect(area, `${selector} must stay clear in compact layout`).toBe(0);
  }
});

test("narrow bottom dock scales in place instead of relocating", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 });
  await boot(page);
  const readGeometry = () => page.evaluate(() => {
    const dock = document.querySelector<HTMLElement>(".cv-bottom-dock");
    const shortcuts = document.querySelector<HTMLElement>(".cv-bottom-dock-shortcuts-wrap")?.getBoundingClientRect();
    const dex = document.querySelector<HTMLElement>(".cv-bottom-dock-dex-wrap")?.getBoundingClientRect();
    const thread = document.querySelector<HTMLElement>("button[title='Open the Clave thread']")?.getBoundingClientRect();
    const zoomNav = Array.from(document.querySelectorAll<HTMLElement>(".cv-right-rail nav"))
      .find((nav) => nav.querySelector("button[title='Zoom out']"))
      ?.getBoundingClientRect();
    if (!dock || !shortcuts || !dex || !thread || !zoomNav) return null;
    const overlap = (a: DOMRect, b: DOMRect) =>
      Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
      * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return {
      scale: new DOMMatrixReadOnly(getComputedStyle(dock).transform).a,
      shortcutsTop: shortcuts.top,
      dexTop: dex.top,
      dockLeft: dock.getBoundingClientRect().left,
      dockRight: dock.getBoundingClientRect().right,
      threadRight: thread.right,
      zoomOverlap: overlap(dex, zoomNav),
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
      overflowX: getComputedStyle(document.documentElement).overflowX,
    };
  });
  await expect.poll(async () => (await readGeometry())?.scale).toBeGreaterThan(0.45);
  const narrow = await readGeometry();
  expect(narrow).toBeTruthy();
  expect(narrow!.scale).toBeCloseTo((390 - 24) / 764, 2);
  expect(narrow!.shortcutsTop).toBeGreaterThan(narrow!.viewportHeight * 0.65);
  expect(narrow!.dexTop).toBeGreaterThan(narrow!.viewportHeight * 0.65);
  expect(narrow!.dockLeft).toBeGreaterThanOrEqual(0);
  expect(narrow!.dockRight).toBeLessThanOrEqual(narrow!.viewportWidth + 1);
  expect(narrow!.threadRight).toBeLessThanOrEqual(narrow!.viewportWidth);
  expect(narrow!.zoomOverlap).toBe(0);
  expect(narrow!.overflowX).toBe("clip");

  await page.setViewportSize({ width: 600, height: 620 });
  await expect.poll(async () => (await readGeometry())?.scale).toBeGreaterThan(0.72);
  const medium = await readGeometry();
  expect(medium!.scale).toBeCloseTo((600 - 24) / 764, 2);
  expect(medium!.zoomOverlap).toBe(0);
});

test("compact bottom shortcut tray stays clear of corner Extras controls", async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 700 });
  await boot(page);
  const extras = page.locator("button[title^='Extras —']");
  const newTask = page.locator(".cv-bottom-dock-actions button[aria-label='New task']");
  await expect(extras).toBeVisible();
  await expect(newTask).toBeVisible();
  const overlap = await page.evaluate(() => {
    const extras = document.querySelector("button[title^='Extras —']")!.getBoundingClientRect();
    const task = document.querySelector(".cv-bottom-dock-actions button[aria-label='New task']")!.getBoundingClientRect();
    return Math.max(0, Math.min(extras.right, task.right) - Math.max(extras.left, task.left))
      * Math.max(0, Math.min(extras.bottom, task.bottom) - Math.max(extras.top, task.top));
  });
  expect(overlap).toBe(0);
  await extras.click();
  await expect(page.getByRole("button", { name: "Code Editor", exact: true })).toBeVisible();
  await expect(page.locator("[data-panel='task']")).toHaveCount(0);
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

test("orchestrator card resizes from edge and corner, persists across reload", async ({ page }) => {
  test.setTimeout(60_000);
  await boot(page);
  // NavRail orchestrators bubble → New orchestrator.
  await page.locator("button[title*='Orchestrators']").first().click();
  await page.locator("text=New orchestrator").first().click();
  const card = page.locator(".react-flow__node-orchestrator").first();
  await expect(card).toBeVisible({ timeout: 8_000 });
  const orchId = (await card.getAttribute("data-id"))!;
  const key = `main:${orchId}`;
  const sizes = () =>
    page.evaluate((k) => JSON.parse(localStorage.getItem("cv-orchsizes") ?? "{}")[k], key) as Promise<{ w: number; h: number } | undefined>;

  // Select the card — the invisible perimeter affordance only mounts then.
  await card.click({ position: { x: 60, y: 16 }, force: true });
  await expect(card.locator(".react-flow__resize-control.handle.bottom.right")).toBeAttached();
  await page.waitForTimeout(700);

  // Edge: right strip grows the width only.
  const edge = card.locator(".react-flow__resize-control.line.right");
  const eb = await edge.boundingBox();
  await page.mouse.move(eb!.x + eb!.width / 2, eb!.y + eb!.height / 2);
  await page.mouse.down();
  await page.mouse.move(eb!.x + eb!.width / 2 + 60, eb!.y + eb!.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await sizes())?.w ?? 0, { timeout: 5_000 }).toBeGreaterThan(292 + 20);
  const afterEdge = (await sizes())!;
  expect(afterEdge.h, "edge resize leaves height at the default").toBeLessThanOrEqual(200);

  // Corner: top-left grows both and moves the origin up-left.
  const posBefore = await page.evaluate((id) => {
    const el = document.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement;
    return { x: el.getBoundingClientRect().x, y: el.getBoundingClientRect().y };
  }, orchId);
  const corner = card.locator(".react-flow__resize-control.handle.top.left");
  const cb = await corner.boundingBox();
  await page.mouse.move(cb!.x + cb!.width / 2, cb!.y + cb!.height / 2);
  await page.mouse.down();
  await page.mouse.move(cb!.x + cb!.width / 2 - 50, cb!.y + cb!.height / 2 - 35, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await sizes())?.h ?? 0, { timeout: 5_000 }).toBeGreaterThan(afterEdge.h + 10);
  const afterCorner = (await sizes())!;
  expect(afterCorner.w).toBeGreaterThan(afterEdge.w + 10);
  const posAfter = await page.evaluate((id) => {
    const el = document.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement;
    return { x: el.getBoundingClientRect().x, y: el.getBoundingClientRect().y };
  }, orchId);
  expect(posAfter.x, "top-left corner resize pulls the origin left").toBeLessThan(posBefore.x - 10);
  expect(posAfter.y, "top-left corner resize pulls the origin up").toBeLessThan(posBefore.y - 5);

  // Persisted: reload remounts the deck at the resized dimensions.
  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  const card2 = page.locator(".react-flow__node-orchestrator").first();
  await expect(card2).toBeVisible({ timeout: 8_000 });
  await expect.poll(async () => (await sizes())?.w ?? 0).toBe(afterCorner.w);
  await expect.poll(async () => (await sizes())?.h ?? 0).toBe(afterCorner.h);
  const box = await card2.boundingBox();
  const scale = await page.locator(".react-flow__viewport").evaluate((el) => {
    const m = (el as HTMLElement).style.transform.match(/scale\(([\d.]+)\)/);
    return m ? parseFloat(m[1]) : 1;
  });
  expect(box!.width / scale, "remounted width matches the persisted size").toBeCloseTo(afterCorner.w, -1);
  expect(box!.height / scale, "remounted height matches the persisted size").toBeCloseTo(afterCorner.h, -1);
});

test("collapsed Library tools stay scrollable in short windows", async ({ page }) => {
  await page.setViewportSize({ width: 780, height: 320 });
  await boot(page);
  await expect(page.locator(".cv-left-rail button[title^='browse and preview']").first()).toBeVisible();
  const scroller = page.locator(".cv-left-rail > nav .cv-menu-scroll").first();
  const metrics = await scroller.evaluate((el) => ({ clientHeight: el.clientHeight, scrollHeight: el.scrollHeight }));
  expect(metrics.clientHeight).toBeGreaterThan(30);
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  expect(await scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  const notesVisible = await page.locator(".cv-left-rail button[title^='notes and tasks']").first().evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const clip = button.closest("nav")!.getBoundingClientRect();
    return rect.bottom > clip.top && rect.top < clip.bottom;
  });
  expect(notesVisible).toBe(true);

  // Short windows hide the nonessential minimap instead of letting it float
  // unanchored, while the zoom controls move up with the rail and stay usable.
  await expect(page.locator(".react-flow__minimap")).toBeHidden();
  const zoomOut = page.getByRole("button", { name: "Zoom out" });
  await expect(zoomOut).toBeVisible();
  const zoomBox = await zoomOut.boundingBox();
  expect(zoomBox).not.toBeNull();
  expect(zoomBox!.y).toBeGreaterThanOrEqual(0);
  expect(zoomBox!.y + zoomBox!.height).toBeLessThanOrEqual(320);
});
