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
  await expect(page.locator(".react-flow__node-agent").first()).toBeVisible({ timeout: 10_000 });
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
  await expect(page.locator(".react-flow__node.selected").first()).toBeVisible({ timeout: 4_000 });
  // the bottom-right drawer must NOT open on plain click
  expect(await page.locator(".xterm").count()).toBe(0);
});

test("double-click pops the terminal out in-place as a canvas card", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const node = page.locator(".react-flow__node-agent").first();
  await expect(node).toBeVisible({ timeout: 8_000 });
  await node.dblclick({ position: { x: 30, y: 12 } });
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

  // 1) Persisted: the docked position is committed to cv-panelnodes and
  //    differs from where the card spawned.
  await expect.poll(async () => {
    const positions = await readPersisted();
    return positions[id] && (positions[id].x !== before[id].x || positions[id].y !== before[id].y);
  }, { timeout: 5_000 }).toBe(true);
  const after = await readPersisted();
  expect(after[id]).toBeDefined();
  expect({ x: after[id].x, y: after[id].y }).not.toEqual({ x: before[id].x, y: before[id].y });

  // 2) Visible and flush against the right edge of the viewport: at the
  //    boot viewport the dock math targets screen x = innerWidth - w - 20,
  //    y = 20 — allow slack for zoom drift, but it must sit in the
  //    top-right quadrant hugging the edge.
  const vw = await page.evaluate(() => window.innerWidth);
  await expect.poll(async () => {
    const box = await panel.boundingBox();
    return box && box.x + box.width > vw - 120 && box.y < 160;
  }, { timeout: 5_000 }).toBe(true);
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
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


test("releasing a dragged agent card settles with a quick spring-back and respects reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await boot(page);
  await spawnTerm(page);
  const node = page.locator(".react-flow__node-agent").first();
  const surface = node.locator(":scope > .glass-panel");
  await expect(surface).toBeVisible({ timeout: 8_000 });

  const dragAndRelease = async () => {
    const box = await surface.boundingBox();
    if (!box) throw new Error("agent card has no box");
    const x = box.x + 42;
    const y = box.y + 13;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 34, y + 20, { steps: 3 });
    await expect(node).toHaveClass(/dragging/);
    await page.mouse.up();
    await expect(node).not.toHaveClass(/dragging/);
    return surface.evaluate((el) => getComputedStyle(el).animationName);
  };

  // The release settle runs right after the drop…
  expect(await dragAndRelease()).toBe("cv-node-release");
  // …and it fully clears: no lingering animation or scale once settled.
  await expect
    .poll(async () => surface.evaluate((el) => getComputedStyle(el).animationName), { timeout: 2_000 })
    .toBe("none");
  const resting = await surface.evaluate((el) => getComputedStyle(el).scale);
  expect(resting === "none" || Number.parseFloat(resting) === 1).toBe(true);

  // Reduced motion: neither pickup nor release animation may run.
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await dragAndRelease()).toBe("none");
});

test("agent card CLI identity row is accessible, non-redundant, and optically aligned", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const card = page.locator(".react-flow__node-agent").first();
  await expect(card).toBeVisible({ timeout: 8_000 });

  // The CLI badge carries the provider identity accessibly, not just visually.
  const badge = card.getByTestId("agent-card-cli");
  await expect(badge).toHaveAttribute("role", "img");
  await expect(badge).toHaveAttribute("aria-label", "Terminal");

  // The provider mark is a real vector glyph, not a missing-image fallback.
  const mark = badge.locator("svg").first();
  await expect(mark).toBeAttached();

  // No triple redundancy: a plain shell must not repeat the CLI label in the
  // role slot — the row reads title · status · badge, not Terminal×3.
  const identity = card.getByTestId("agent-card-identity");
  await expect(identity).toContainText("Terminal 1");
  const roleTexts = await identity.locator("span").allTextContents();
  expect(roleTexts.filter((t) => t.trim().toLowerCase() === "terminal")).toEqual([]);

  // Optical alignment: the mark's center stays within a pixel of the badge's.
  const centers = await badge.evaluate((el) => {
    const b = el.getBoundingClientRect();
    const s = el.querySelector("svg")!.getBoundingClientRect();
    return {
      mark: s.y + s.height / 2 - (b.y + b.height / 2),
      text: (() => { const t = el.querySelector("span")?.getBoundingClientRect(); return t ? t.y + t.height / 2 - (b.y + b.height / 2) : 0; })(),
    };
  });
  expect(Math.abs(centers.mark), "mark vertically centered in the badge").toBeLessThanOrEqual(1);
  expect(Math.abs(centers.text), "label vertically centered in the badge").toBeLessThanOrEqual(1);

  // The popped-out terminal card badge carries the same role/aria
  // identity (term-card-cli) — verified in the build, covered by typecheck.
});
