import { test, expect } from "./fixtures.mjs";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import WebSocket from "ws";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

test("offline demo mounts without a React update loop", async ({ page }) => {
  const { port } = stack();
  const depthErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && message.text().includes("Maximum update depth exceeded")) {
      depthErrors.push(message.text());
    }
  });
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(900);
  expect(depthErrors).toEqual([]);
  const card = page.locator('.react-flow__node[data-id="a1"]');
  await expect(card.getByTestId("agent-card-title")).toHaveText("Terminal 1");
  await expect(card.getByTestId("agent-card-status")).toContainText("running");
  await expect(card.getByTestId("agent-card-cli")).toContainText("Claude Code");
  await expect(card.getByTestId("agent-steering-input")).toHaveCount(0);
  const identity = await card.getByTestId("agent-card-identity").boundingBox();
  const meta = await card.getByTestId("agent-card-meta").boundingBox();
  // Single-line header: title, role, status and cli share one row — meta must
  // sit on the SAME line as identity, not below it.
  expect(Math.abs(meta!.y - identity!.y)).toBeLessThan(6);
  const cards = await page.locator(".react-flow__node-agent").evaluateAll((nodes) =>
    nodes.map((node) => {
      const r = node.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    }),
  );
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const overlapX = Math.min(cards[i].right, cards[j].right) - Math.max(cards[i].left, cards[j].left);
      const overlapY = Math.min(cards[i].bottom, cards[j].bottom) - Math.max(cards[i].top, cards[j].top);
      expect(overlapX > 1 && overlapY > 1, `demo cards ${i + 1} and ${j + 1} should not overlap: ${JSON.stringify({ a: cards[i], b: cards[j] })}`).toBe(false);
    }
  }
  const soloFrame = await page.locator('.react-flow__node[data-id="ws-2"]').boundingBox();
  const soloCard = await page.locator('.react-flow__node[data-id="b1"]').boundingBox();
  expect(soloFrame).not.toBeNull();
  expect(soloCard).not.toBeNull();
  expect(soloCard!.x).toBeGreaterThanOrEqual(soloFrame!.x);
  expect(soloCard!.y).toBeGreaterThanOrEqual(soloFrame!.y);
  expect(soloCard!.x + soloCard!.width).toBeLessThanOrEqual(soloFrame!.x + soloFrame!.width + 1);
  expect(soloCard!.y + soloCard!.height).toBeLessThanOrEqual(soloFrame!.y + soloFrame!.height + 1);
});

test("topbar keeps connection status compact and accessible in demo mode", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  const status = page.getByTestId("daemon-status");
  await expect(status).toHaveAttribute("role", "status");
  await expect(status).toHaveAttribute("aria-label", "Canvas demo mode; daemon offline");
  await expect(status).toHaveAttribute("title", "demo mode · start canvasd to connect");
  await expect(page.locator(".cv-topbar-fuse")).not.toContainText("offline");
});

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault, repo } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault, repo };
}

test("opening a panel raises it above a previously selected high-z card", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("cv-panelnodes", JSON.stringify({ main: {
      "panel-settings": { panel: "settings", x: 420, y: 100, w: 420, h: 500 },
    } }));
    localStorage.setItem("cv-cardz", JSON.stringify({ "panel-settings": 60 }));
  });
  await boot(page);
  const old = page.locator('.react-flow__node-panel[data-id="panel-settings"]');
  await expect(old).toBeVisible();
  await old.click({ position: { x: 70, y: 18 } });
  await expect(old).toHaveClass(/selected/);
  await page.getByRole("button", { name: /Inbox/ }).click();
  const inbox = page.locator('.react-flow__node-panel[data-id="panel-inbox"]');
  await expect(inbox).toBeVisible();
  await expect.poll(async () => inbox.evaluate((el) => getComputedStyle(el).zIndex)).not.toBe("30");
  const addedZ = await inbox.evaluate((el) => Number(getComputedStyle(el).zIndex));
  const oldZ = await old.evaluate((el) => Number(getComputedStyle(el).zIndex));
  expect(addedZ).toBeGreaterThan(oldZ);
  await expect(inbox.getByText("Needs you")).toBeVisible();
});

test("Rename region focuses its label so Backspace edits text instead of deleting the region", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("cv-shapes", JSON.stringify({ main: {
      "shape-rename-e2e": { id: "shape-rename-e2e", kind: "rect", x: 180, y: 140, w: 420, h: 300, color: "#e8b25a", text: "Keep this region", group: true },
    } }));
  });
  await boot(page);
  const region = page.locator('.react-flow__node-shape[data-id="shape-rename-e2e"]');
  await expect(region).toBeVisible();
  await region.click({ button: "right", position: { x: 100, y: 80 } });
  await page.getByRole("button", { name: "Rename region" }).click();
  const label = region.locator("input");
  await expect(label).toBeFocused();
  await expect(label).toHaveAttribute("value", "Keep this region");
  await label.press("Backspace");
  await expect(region).toBeVisible();
  await expect(label).toHaveValue("");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("cv-shapes") ?? "{}").main?.["shape-rename-e2e"]?.text)).toBe("");
});

test("restoring a minimized maximized panel keeps its hitbox collapsed and restores its prior height", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Settings']").click();
  const panel = page.locator(".react-flow__node-panel").filter({ has: page.locator("[data-panel='settings']") }).first();
  await expect(panel).toBeVisible({ timeout: 8_000 });
  const panelId = await panel.getAttribute("data-id");
  expect(panelId).toBeTruthy();
  const expandedHeight = await page.evaluate((id) => {
    const state = JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}");
    return state.main[id].h;
  }, panelId);

  await panel.locator(".glass-panel > div").first().click();
  await panel.getByRole("button", { name: "Maximize panel" }).click();
  await expect(panel.getByRole("button", { name: "Restore panel size" })).toBeVisible();
  await panel.getByRole("button", { name: "Minimize panel" }).click();
  // getBoundingClientRect includes React Flow's canvas zoom transform; offsetHeight
  // measures the node's logical layout size and stays stable across zoom levels.
  await expect.poll(() => panel.evaluate((el) => el.offsetHeight)).toBe(34);

  await panel.getByRole("button", { name: "Restore panel size" }).click();
  await expect.poll(() => panel.evaluate((el) => el.offsetHeight)).toBe(34);
  await expect(panel.getByRole("button", { name: "Expand panel" })).toBeVisible();
  await panel.getByRole("button", { name: "Expand panel" }).click();
  await expect.poll(() => panel.evaluate((el) => el.offsetHeight)).toBe(expandedHeight);
});

test("Paper theme switches the canvas to a readable warm light palette and persists", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(settings.getByRole("button", { name: "Use Obsidian theme", pressed: true })).toBeVisible();
  await settings.getByRole("button", { name: "Use Paper theme" }).click();
  await expect(settings.getByRole("button", { name: "Use Paper theme", pressed: true })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
  expect(await page.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(236, 232, 225)");
  expect(await page.locator("html").evaluate((el) => getComputedStyle(el).getPropertyValue("--cv-shadow-card"))).toContain("#3f2f19");
  expect(await page.locator("html").evaluate((el) => getComputedStyle(el).getPropertyValue("--cv-minimap-mask"))).toContain("#3f2f19");
  expect(await page.locator(".react-flow").evaluate((el) => getComputedStyle(el, "::after").opacity)).toBe("0.12");
  await expect.poll(() => page.locator(".react-flow__minimap-mask").evaluate((el) => getComputedStyle(el).fill)).toBe("rgba(63, 47, 25, 0.12)");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
  await page.locator("button[title='Settings']").click();
  await expect(page.locator(".react-flow__node-panel [data-panel='settings']").first().getByRole("button", { name: "Use Paper theme", pressed: true })).toBeVisible();
});

test("terminal font setting applies to live terminals, clamps, and persists", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  const card = page.locator(".agent-card").first();
  await expect(card).toBeVisible({ timeout: 8_000 });
  // Card chrome is only interactive once the card is selected — select first.
  await card.locator("[data-testid='agent-card-header']").click();
  await expect(card.locator("[title='Open terminal']")).toBeVisible();
  await card.locator("[title='Open terminal']").click();
  const terminal = page.locator(".terminal-drawer .xterm").first();
  await expect(terminal).toBeVisible({ timeout: 5_000 });

  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  const font = settings.getByRole("status", { name: "Terminal font 13 pixels" });
  await expect(font).toBeVisible();
  await settings.getByRole("button", { name: "Increase terminal font" }).click();
  await expect(settings.getByRole("status", { name: "Terminal font 14 pixels" })).toBeVisible();
  await expect.poll(() => terminal.locator(".xterm-rows").evaluate((el) => getComputedStyle(el).fontSize)).toBe("14px");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-term-font"))).toBe("14");
  for (let i = 0; i < 8; i++) await settings.getByRole("button", { name: "Increase terminal font" }).click();
  await expect(settings.getByRole("status", { name: "Terminal font 22 pixels" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Increase terminal font" })).toBeDisabled();
});

test("terminal font preference restores after reload", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("cv-term-font", "17"));
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(settings.getByRole("status", { name: "Terminal font 17 pixels" })).toBeVisible();
});

test("card summary preference hides live previews and restores after reload", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  const card = page.locator(".agent-card").first();
  await expect(card.getByTestId("agent-card-task")).toBeVisible();
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("button", { name: "Card summaries on" }).click();
  await expect(settings.getByRole("button", { name: "Card summaries off", pressed: false })).toBeVisible();
  await expect(card.getByTestId("agent-card-task")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-panel-summaries"))).toBe("false");
  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const restored = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(restored.getByRole("button", { name: "Card summaries off" })).toBeVisible();
  await expect(page.locator(".agent-card").first().getByTestId("agent-card-task")).toHaveCount(0);
});

test("Settings clear action names its exited-agent scope and reports an empty result", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  const clear = settings.getByRole("button", { name: "Clear exited agents" });
  await expect(clear).toHaveText("clear exited agents");
  await clear.click();
  await expect(settings.getByRole("button", { name: "Clear exited agents" })).toHaveText("no exited agents");
});

test("Settings alignment preference persists and exports to a portable JSON file", async ({ page }) => {
  const { port, vault } = stack();
  await page.addInitScript(() => {
    if (localStorage.getItem("cv-snap-align") === null) localStorage.setItem("cv-snap-align", "false");
  });
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  const snap = settings.getByRole("button", { name: "Alignment snap off" });
  await expect(snap).toHaveAttribute("aria-pressed", "false");
  await snap.click();
  await expect(settings.getByRole("button", { name: "Alignment snap on" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-snap-align"))).toBe("true");

  const exportDownload = page.waitForEvent("download");
  await settings.getByRole("button", { name: "Export board settings as JSON" }).click();
  const download = await exportDownload;
  expect(download.suggestedFilename()).toBe("canvas-export.json");
  const exportedPath = resolve(vault, download.suggestedFilename());
  await download.saveAs(exportedPath);
  const exported = JSON.parse(readFileSync(exportedPath, "utf8"));
  expect(exported).toMatchObject({ app: "agent-canvas", v: 1, data: { "cv-snap-align": "true" } });

  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-snap-align"))).toBe("true");
  await page.locator("button[title='Settings']").click();
  await expect(page.locator(".react-flow__node-panel [data-panel='settings']").first().getByRole("button", { name: "Alignment snap on" })).toHaveAttribute("aria-pressed", "true");
});

test("Automation create, run, and delete drives a real harmless shell prompt", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Automations to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='automations']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new", exact: true }).click();

  const name = `automation-e2e-${Date.now()}`;
  const marker = `automation-run-${Date.now()}`;
  await panel.getByPlaceholder("name — e.g. nightly audit").fill(name);
  await panel.getByPlaceholder("prompt the agent receives on run").fill(`printf '%s\\n' '${marker}'`);
  await panel.getByRole("combobox").nth(0).selectOption("bash");
  await panel.getByRole("button", { name: "save automation" }).click();

  const heading = panel.getByText(name, { exact: true });
  await expect(heading).toBeVisible();
  const row = heading.locator("xpath=..");
  await row.getByRole("button", { name: "run", exact: true }).click();
  // Distinguish the execution timestamp from the phrase “never ran”.
  await expect.poll(async () => (await row.innerText()).includes("· ran ") && !(await row.innerText()).includes("never ran"), { timeout: 8_000 }).toBe(true);
  const agent = page.locator(".agent-card").filter({ hasText: name });
  await expect(agent).toBeVisible({ timeout: 10_000 });
  await agent.locator("[data-testid='agent-card-header']").click();
  await agent.locator("[title='Open terminal']").click();
  const terminalRows = page.locator(".terminal-drawer .xterm-rows").first();
  await expect(terminalRows).toContainText(marker, { timeout: 12_000 });

  await row.getByRole("button", { name: "delete", exact: true }).click();
  await expect(heading).toBeHidden();
});

test("Loops create, run, pause, resume, and delete through the connected daemon", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  const card = page.locator(".agent-card").first();
  await expect(card).toBeVisible({ timeout: 8_000 });
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Loops to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='loops']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new", exact: true }).click();

  const marker = `loop-run-${Date.now()}`;
  await panel.getByPlaceholder("the instruction the agent receives").fill(`printf '%s\\n' '${marker}'`);
  await panel.getByRole("combobox").nth(0).selectOption({ label: "Terminal" });
  await panel.getByRole("combobox").nth(1).selectOption("interval");
  await panel.getByRole("button", { name: "start loop" }).click();

  const instruction = panel.getByText(`printf '%s\\n' '${marker}'`, { exact: true });
  await expect(instruction).toBeVisible({ timeout: 8_000 });
  const row = instruction.locator("xpath=../..");
  await row.getByRole("button", { name: "run now" }).click();
  await expect.poll(async () => (await row.innerText()).includes("· fired ") && !(await row.innerText()).includes("never fired"), { timeout: 8_000 }).toBe(true);

  await expect(card.getByTestId("agent-terminal-preview")).toContainText(marker, { timeout: 8_000 });
  await row.getByRole("button", { name: "pause", exact: true }).click();
  await expect(row.getByRole("button", { name: "resume", exact: true })).toBeVisible();
  await row.getByRole("button", { name: "resume", exact: true }).click();
  await expect(row.getByRole("button", { name: "pause", exact: true })).toBeVisible();
  await row.getByRole("button", { name: "delete", exact: true }).click();
  await expect(instruction).toBeHidden();
});

test("board settings import rejects malformed data without partial writes", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("cv-theme", "obsidian"));
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const panel = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await panel.getByLabel("Import board settings JSON").setInputFiles({ name: "invalid.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ app: "agent-canvas", v: 1, data: { "cv-theme": "paper", bad: "injected" } })) });
  await expect(panel.getByRole("status").last()).toHaveText("The export contains invalid settings.");
  expect(await page.evaluate(() => localStorage.getItem("cv-theme"))).toBe("obsidian");
});

test("board settings import restores a valid exported theme", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const panel = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await panel.getByLabel("Import board settings JSON").setInputFiles({ name: "canvas-export.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ app: "agent-canvas", v: 1, data: { "cv-theme": "paper" } })) });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
});

test("Tools opens as a dock and collapses to panel icons", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await expect(dock).toBeVisible();
  await expect(dock.getByText("Apps & panels", { exact: true })).toBeVisible();
  const inboxRow = await dock.getByRole("button", { name: "Inbox", exact: true }).boundingBox();
  const boardActions = await dock.getByRole("button", { name: "New orchestrator" }).boundingBox();
  expect(inboxRow!.y).toBeLessThan(boardActions!.y);
  await expect(dock.getByText("Board", { exact: true })).toBeVisible();
  await dock.getByRole("button", { name: "Collapse Tools panel" }).click();
  await expect(dock.getByRole("button", { name: "Inbox" })).toBeVisible();
  await expect(dock.getByRole("button", { name: "Expand Tools panel" })).toBeVisible();
  await dock.getByRole("button", { name: "Expand Tools panel" }).click();
  await expect(dock.getByText("Board", { exact: true })).toBeVisible();
  await dock.getByRole("button", { name: "Close Tools panel" }).click();
  await expect(dock).toBeHidden();
});

test("Tools dock scrolls to the lower library items in a short viewport", async ({ page }) => {
  await boot(page);
  await page.setViewportSize({ width: 800, height: 620 });
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  const scroll = dock.locator(".cv-menu-scroll");
  const sizes = await scroll.evaluate((el) => ({ client: el.clientHeight, total: el.scrollHeight }));
  expect(sizes.total).toBeGreaterThan(sizes.client);
  await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(dock.getByRole("button", { name: /Mission Map/ }).first()).toBeVisible();
  await expect(dock.getByRole("button", { name: /Issues/ }).first()).toBeVisible();
});

test("Library expands horizontally to labeled tools without a flyout", async ({ page }) => {
  await boot(page);
  const expand = page.getByRole("button", { name: "Expand Library" });
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  const library = page.locator("nav.glass").filter({ has: expand });
  const before = await library.boundingBox();
  await expand.click();
  const collapse = page.getByRole("button", { name: "Collapse Library" });
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  // The expanded Library is the same rail nav grown wider — a header row
  // plus one scrollable column of labeled rows, never a separate flyout.
  const rail = page.locator("nav.glass").filter({ has: collapse });
  const scroll = rail.locator(".cv-menu-scroll");
  await expect(scroll.getByRole("button", { name: "Source Control" })).toBeVisible();
  await expect(scroll.getByRole("button", { name: "Obsidian" })).toBeVisible();
  await expect(scroll.getByRole("button", { name: "Dex Tickets" })).toBeVisible();
  await expect(scroll.getByRole("button", { name: "GitHub Actions" })).toBeVisible();
  const after = await rail.boundingBox();
  expect(after!.width).toBeGreaterThan(before!.width * 2);
  // Labels share the row with their icons — the rail expands horizontally
  // rather than opening a popup panel beside it.
  const label = scroll.getByRole("button", { name: "Obsidian" });
  const labelBox = await label.boundingBox();
  expect(labelBox!.x).toBeLessThan(after!.x + after!.width);
  expect(labelBox!.width).toBeGreaterThan(60);
  await scroll.getByRole("button", { name: "Obsidian" }).click();
  await expect(page.locator(".react-flow__node-panel [data-panel='vault']").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Collapse Library" })).toBeVisible();
});

test("every visible Library button opens its matching live panel on the board", async ({ page }) => {
  await boot(page);
  // This fixture has no GitHub remote, so the repo-dependent Pull requests
  // and Issues entries are intentionally absent. Every other Library row is
  // traversed by a real click, then its live canvas window is closed before
  // moving on to catch both routing mistakes and stale active state.
  const expand = page.getByRole("button", { name: "Expand Library" });
  if (await expand.isVisible()) await expand.click();
  const rail = page.locator("nav.glass").filter({ has: page.getByRole("button", { name: "Collapse Library" }) });
  const scroll = rail.locator(".cv-menu-scroll");
  const rows = [
    ["Obsidian", "vault"],
    ["Dex Tickets", "tickets"],
    ["Notes", "notes"],
    ["Artifacts", "artifacts"],
    ["Loops", "loops"],
  ] as const;

  for (const [label, panelKey] of rows) {
    const row = scroll.getByRole("button", { name: label, exact: true });
    await expect(row).toBeVisible();
    await row.click();
    const panel = page.locator(`.react-flow__node-panel [data-panel='${panelKey}']`).first();
    await expect(panel, `${label} should route to the ${panelKey} panel`).toBeVisible();
    // Select the canvas card before using its header controls; React Flow
    // intentionally reveals card chrome only for the selected window.
    await panel.click({ position: { x: 48, y: 14 } });
    await panel.getByRole("button", { name: "Close panel" }).click();
    await expect(page.locator(`.react-flow__node-panel [data-panel='${panelKey}']`)).toHaveCount(0);
  }
});

test("topbar Tasks, Worktrees, Search, and Extras actions reach their destinations", async ({ page }) => {
  await boot(page);
  const worktrees = page.locator("button[title^='Worktrees']");
  await worktrees.click();
  await expect(page.locator(".cv-menu-scroll").filter({ hasText: "Worktrees" }).getByText("no worktrees", { exact: true })).toBeVisible();
  await page.locator(".cv-menu-scroll").getByRole("button", { name: "＋ spawn an agent" }).click();
  await expect(page.locator("button[title='Terminal']")).toBeVisible();

  // Close the spawn chooser with Escape, then exercise the empty Tasks path
  // and its route into task history.
  await page.keyboard.press("Escape");
  await page.locator("button[title^='Tasks']").click();
  const tasks = page.locator(".cv-menu-scroll").filter({ hasText: "Tasks" });
  await expect(tasks.getByRole("button", { name: "no tasks in flight" })).toBeVisible();
  await tasks.getByRole("button", { name: "Open task history" }).click();
  await expect(page.locator(".react-flow__node-panel [data-panel='history']").first()).toBeVisible();

  await page.locator("button[title^='Search —']").click();
  await expect(page.getByPlaceholder(/search/i).first()).toBeVisible();
  await page.keyboard.press("Escape");

  await page.locator("button[title^='Extras —']").click();
  await page.getByRole("button", { name: "Obsidian vault" }).click();
  await expect(page.locator(".react-flow__node-panel [data-panel='vault']").first()).toBeVisible();
});

test("Extras opens GitHub Actions as a live canvas panel", async ({ page }) => {
  await boot(page);
  await page.route("**/api/github/repos/canvas-e2e/sample/actions/runs?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ workflow_runs: [
        { id: 7, name: "Build and test", run_number: 18, status: "completed", conclusion: "success", event: "push", head_branch: "main", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/7" },
        { id: 8, name: "Preview deploy", run_number: 19, status: "in_progress", conclusion: null, event: "pull_request", head_branch: "feature/ui", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/8" },
        { id: 9, name: "Cancelled preview", run_number: 20, status: "completed", conclusion: "cancelled", event: "pull_request", head_branch: "feature/old", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/9" },
        { id: 10, name: "Docs only", run_number: 21, status: "completed", conclusion: "skipped", event: "push", head_branch: "docs/readme", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/10" },
        { id: 11, name: "Broken build", run_number: 22, status: "completed", conclusion: "failure", event: "push", head_branch: "feature/broken", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/11" },
        { id: 12, name: "Runner startup error", run_number: 23, status: "completed", conclusion: "startup_failure", event: "push", head_branch: "feature/startup", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/12" },
        { id: 13, name: "Unknown run", run_number: 24, status: null, conclusion: null, event: "workflow_dispatch", head_branch: "feature/unknown", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/13" },
      ] }),
    });
  });
  await page.locator("button[title^='Extras —']").click();
  await page.getByRole("button", { name: "GitHub Actions" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='actions']").first();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Build and test");
  await expect(panel).toContainText("Succeeded");
  await expect(panel).toContainText("Preview deploy");
  await expect(panel).toContainText("Running");
  await expect(panel).toContainText("feature/ui");
  await expect(panel).toContainText("Cancelled preview");
  await expect(panel).toContainText("Cancelled");
  await expect(panel).toContainText("Docs only");
  await expect(panel).toContainText("Skipped");
  await expect(panel).toContainText("Broken build");
  await expect(panel).toContainText("Failed");
  await expect(panel).toContainText("Runner startup error");
  await expect(panel).toContainText("Failed to start");
  await expect(panel).toContainText("Unknown run");
  await expect(panel).toContainText("Unknown");
  await expect(page.locator(".cv-menu")).toHaveCount(0);
});

test("Extras opens Code Editor in the repo explorer and leaves unavailable integrations visible", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Extras —']").click();
  const menu = page.locator(".cv-menu").filter({ hasText: "Extras" }).first();
  const discord = menu.getByRole("button", { name: /Discord bridge/ });
  await expect(discord).toContainText("soon");
  await discord.click();
  await expect(menu).toBeVisible();

  await menu.getByRole("button", { name: "Code Editor" }).click();
  await expect(page.locator(".react-flow__node-panel [data-panel='explorer']").first()).toBeVisible();
  await expect(page.locator(".cv-menu")).toHaveCount(0);
});

test("Extras opens Code Editor in the repo explorer and leaves unavailable integrations visible", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Extras —']").click();
  const menu = page.locator(".cv-menu").filter({ hasText: "Extras" }).first();
  const discord = menu.getByRole("button", { name: /Discord bridge/ });
  await expect(discord).toContainText("soon");
  await discord.click();
  await expect(menu).toBeVisible();

  await menu.getByRole("button", { name: "Code Editor" }).click();
  await expect(page.locator(".react-flow__node-panel [data-panel='explorer']").first()).toBeVisible();
  await expect(page.locator(".cv-menu")).toHaveCount(0);
});

test("topbar controls fuse into one glass bubble on hover", async ({ page }) => {
  await boot(page);
  const showChrome = page.getByTitle("Show panels and menus");
  if (await showChrome.isVisible().catch(() => false)) await showChrome.click();
  const bar = page.locator(".cv-topbar-fuse");
  const leftCluster = bar.locator(":scope > .glass-pill");
  await expect(bar).toBeVisible();
  await expect(bar).toHaveCSS("box-shadow", "none");
  await bar.hover({ position: { x: 250, y: 20 } });
  await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe("none");
  await expect(leftCluster).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.locator(".react-flow").hover({ position: { x: 500, y: 300 } });
  await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).boxShadow)).toBe("none");
});

test("machine menu marks This Mac as selected without exposing a dead action", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Machine — where agents run']").click();
  const menu = page.locator(".cv-menu").filter({ hasText: "Machine" }).first();
  await expect(menu.getByRole("status", { name: "This Mac selected; agents run locally" })).toBeVisible();
  await expect(menu.getByRole("button", { name: "This Mac" })).toHaveCount(0);
  const cloud = menu.getByRole("button", { name: /Cloud box.*soon/ });
  const phone = menu.getByRole("button", { name: /Phone.*soon/ });
  await expect(cloud).toBeDisabled();
  await expect(phone).toBeDisabled();
  await expect(menu).toBeVisible();
});

test("topbar labels Panels and opens Mission Map from its live summary", async ({ page }) => {
  await boot(page);
  await page.locator("button[title*='New task']").first().click();
  await page.locator("button[title='Terminal']").click();
  await page.locator("button", { hasText: "+ spawn" }).last().click();
  await expect(page.locator(".react-flow__node-agent").first()).toBeVisible({ timeout: 10_000 });
  const panelsButton = page.getByRole("button", { name: /Panels/ });
  await expect(panelsButton).toBeVisible();
  await panelsButton.click();
  const panelsMenu = page.locator(".cv-menu-scroll").filter({ hasText: "Panels ·" }).first();
  await expect(panelsMenu).toBeVisible();
  await expect(panelsMenu.getByRole("button", { name: /Terminal/ }).first()).toBeVisible();
  await panelsButton.click();
  const mission = page.getByRole("button", { name: /Mission Map.*live/ });
  await expect(mission).toBeVisible();
  await mission.click();
  const panel = page.locator(".react-flow__node-panel").filter({ hasText: "Mission Map" }).first();
  await expect(panel).toBeVisible();
  await expect(panel.getByText(/terminals · .*active/)).toBeVisible();
  await expect(page.locator("button[title='Automations']")).toContainText("Automations");
  await expect(page.locator("button[title^='Notifications']")).toContainText("Inbox");
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.locator(".cv-topbar-control-label").first()).toBeHidden();
  await expect(page.locator("button[title='Automations']")).toHaveCSS("width", "34px");
});

test("Tools can add each of the four canvas shape types", async ({ page }) => {
  await boot(page);
  for (const kind of ["rect", "ellipse", "diamond", "sticky"]) {
    await page.locator("button[title^='Tools —']").click();
    const dock = page.getByRole("dialog", { name: "Tools panel" });
    await dock.getByRole("button", { name: "Add shape" }).click();
    await dock.locator(`button[title='${kind}']`).click();
    await expect(dock).toBeHidden();
  }
  await expect(page.locator(".react-flow__node-shape")).toHaveCount(4);
  const savedKinds = await page.evaluate(() => {
    const all = JSON.parse(localStorage.getItem("cv-shapes") ?? "{}");
    return Object.values(all.main ?? {}).map((shape: any) => shape.kind).sort();
  });
  expect(savedKinds).toEqual(["diamond", "ellipse", "rect", "sticky"]);
});

test("Tools Panel summaries toggle exposes state and persists after reload", async ({ page }) => {
  await boot(page);
  await page.evaluate(() => localStorage.setItem("cv-panel-summaries", "false"));
  await page.reload();

  const openTools = async () => {
    await page.locator("button[title^='Tools —']").click();
    return page.getByRole("dialog", { name: "Tools panel" });
  };

  let dock = await openTools();
  let summaries = dock.getByRole("button", { name: "Panel summaries" });
  await expect(summaries).toHaveAttribute("aria-pressed", "false");
  await summaries.click();
  await expect(dock.getByRole("button", { name: "Panel summaries" })).toHaveAttribute("aria-pressed", "true");

  await page.reload();
  dock = await openTools();
  summaries = dock.getByRole("button", { name: "Panel summaries" });
  await expect(summaries).toHaveAttribute("aria-pressed", "true");
  await summaries.click();
  await expect(summaries).toHaveAttribute("aria-pressed", "false");
});

test("Tools capture and documentation actions produce usable outputs", async ({ page }) => {
  const { repo } = await boot(page);

  // Canvas shot must export a real image rather than merely dismissing Tools.
  await page.locator("button[title^='Tools —']").click();
  let dock = page.getByRole("dialog", { name: "Tools panel" });
  const shotDownload = page.waitForEvent("download");
  await dock.getByRole("button", { name: "Canvas shot" }).click();
  const shot = await shotDownload;
  expect(shot.suggestedFilename()).toMatch(/^canvas-.*\.png$/);
  await expect(dock).toBeHidden();

  // Digest is backed by the live daemon and offers the documented copy,
  // PDF/artifact, memory, and dismiss actions.
  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Session digest" }).click();
  const digest = page.getByText("Session digest", { exact: true }).last();
  await expect(digest).toBeVisible({ timeout: 10_000 });
  const digestDialog = page.locator(".glass").filter({ has: digest }).last();
  await expect(digestDialog.locator("pre")).toContainText("# Session digest");
  await expect(digestDialog.getByRole("button", { name: "copy" })).toBeVisible();
  const pdfDownload = page.waitForEvent("download");
  await digestDialog.getByRole("button", { name: "→ PDF" }).click();
  expect((await pdfDownload).suggestedFilename()).toMatch(/\.pdf$/);
  await digestDialog.getByRole("button", { name: "→ board memory" }).click();
  await expect(page.getByText("Session digest", { exact: true })).toHaveCount(0);

  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Memory to canvas" }).click();
  const memory = page.locator(".react-flow__node-panel [data-panel='memory']").first();
  await expect(memory.locator("textarea")).toContainText("# Session digest");
  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const artifacts = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(artifacts).toBeVisible();
  await expect(artifacts.getByText("PDF — Session digest", { exact: true })).toBeVisible({ timeout: 10_000 });

  // Studio doc is generated from the configured repository and downloads as
  // Markdown, with the repo dossier's expected sections.
  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Studio doc" }).click();
  const studioTitle = page.getByText("studio doc", { exact: true });
  await expect(studioTitle).toBeVisible({ timeout: 10_000 });
  const studioDialog = page.locator(".glass").filter({ has: studioTitle }).last();
  await expect(studioDialog.locator("pre")).toContainText("# Studio — repo dossier");
  await expect(studioDialog.locator("pre")).toContainText("## Tree");
  await expect(studioDialog.locator("pre")).toContainText(repo.split("/").at(-1)!);
  const mdDownload = page.waitForEvent("download");
  await studioDialog.getByRole("button", { name: "▤ .md" }).click();
  expect((await mdDownload).suggestedFilename()).toMatch(/^studio-.*\.md$/);
  await studioDialog.getByRole("button").last().click();
  await expect(studioTitle).toHaveCount(0);
});

test("Tools creates an Orchestrator and Team builder spawns a configured shell member", async ({ page }) => {
  await boot(page);

  const openTools = async () => {
    await page.locator("button[title^='Tools —']").click();
    return page.getByRole("dialog", { name: "Tools panel" });
  };

  let dock = await openTools();
  await dock.getByRole("button", { name: "New orchestrator" }).click();
  await expect(page.locator(".react-flow__node[data-id^='orch-']")).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("canvas:orchestrators") ?? "{}")).length)).toBe(1);

  dock = await openTools();
  await dock.getByRole("button", { name: "Team builder" }).click();
  const team = page.getByRole("dialog", { name: "Team builder" });
  await expect(team).toBeVisible();
  const spawn = team.getByRole("button", { name: "Spawn" });
  await expect(spawn).toBeDisabled();
  await team.getByRole("combobox", { name: "CLI for every member" }).selectOption("bash");
  await team.getByRole("button", { name: "Add one Frontend" }).click();
  await expect(team.getByRole("button", { name: "Spawn 1" })).toBeEnabled();
  await team.getByRole("button", { name: "Remove one Frontend" }).click();
  await expect(team.getByRole("button", { name: "Spawn" })).toBeDisabled();
  await team.getByRole("button", { name: "Add one Frontend" }).click();
  await team.getByRole("button", { name: "Spawn 1" }).click();

  const member = page.locator(".agent-card").filter({ hasText: "frontend-1" });
  await expect(member).toBeVisible({ timeout: 10_000 });
  await expect(member.getByTestId("agent-card-cli")).toContainText("Terminal");
  await expect(team).toHaveCount(0);
});

test("Pencil and Region shot modes have working visible and Escape exits", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });

  const openTools = async () => {
    await page.locator("button[title^='Tools —']").click();
    return page.getByRole("dialog", { name: "Tools panel" });
  };

  const tools = await openTools();
  await tools.getByRole("button", { name: "Pencil markups" }).click();
  await expect(page.getByTestId("pencil-overlay")).toBeVisible();
  await expect(page.getByRole("button", { name: /Turn off pencil/ })).toBeVisible();
  await page.getByRole("button", { name: /Turn off pencil/ }).click();
  await expect(page.getByTestId("pencil-overlay")).toHaveCount(0);

  const toolsAgain = await openTools();
  await toolsAgain.getByRole("button", { name: "Pencil markups" }).click();
  await expect(page.getByTestId("pencil-overlay")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("pencil-overlay")).toHaveCount(0);

  const toolsForRegion = await openTools();
  await toolsForRegion.getByRole("button", { name: "Region shot" }).click();
  await expect(page.getByTestId("region-shot-overlay")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("region-shot-overlay")).toHaveCount(0);
});

test("Tools Add shape creates each supported shape from its live menu", async ({ page }) => {
  await boot(page);
  for (const kind of ["rect", "ellipse", "diamond", "sticky"] as const) {
    await page.locator("button[title^='Tools —']").click();
    const dock = page.getByRole("dialog", { name: "Tools panel" });
    await dock.getByRole("button", { name: "Add shape" }).click();
    const shapeChoice = dock.locator(`button[title='${kind}']`);
    await expect(shapeChoice).toBeVisible();
    const previousCount = await page.locator(`.react-flow__node-shape svg ${kind === "rect" || kind === "sticky" ? "rect" : kind === "diamond" ? "polygon" : "ellipse"}`).count();
    await shapeChoice.click();
    await expect(dock).toBeHidden();
    const primitive = kind === "rect" || kind === "sticky" ? "rect" : kind === "diamond" ? "polygon" : "ellipse";
    await expect(page.locator(`.react-flow__node-shape svg ${primitive}`)).toHaveCount(previousCount + 1);
    if (kind === "sticky") await expect(page.locator(".react-flow__node-shape textarea[placeholder='note…']")).toBeVisible();
  }
});

test("Team Builder role counters clamp at zero and expose an accessible CLI chooser", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Team builder" }).click();
  await expect(tools).toBeHidden();
  const team = page.getByRole("dialog", { name: "Team builder" });
  await expect(team).toBeVisible();
  const frontendCount = team.getByLabel("Frontend agents", { exact: true });
  await expect(frontendCount).toHaveText("0");
  await expect(team.getByRole("button", { name: "Spawn", exact: true })).toBeDisabled();
  await team.getByRole("button", { name: "Remove one Frontend agent" }).click();
  await expect(frontendCount).toHaveText("0");
  await team.getByRole("button", { name: "Add one Frontend agent" }).click();
  await team.getByRole("button", { name: "Add one Frontend agent" }).click();
  await expect(frontendCount).toHaveText("2");
  await expect(team.getByRole("button", { name: "Spawn 2" })).toBeEnabled();
  await team.getByRole("combobox", { name: "CLI for every member" }).selectOption("claude");
  await team.getByRole("button", { name: "Close Team builder" }).click();
  await expect(team).toBeHidden();
});

test("Team Builder spawns the selected number of live shell agents into the waiting shell state", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Team builder" }).click();
  const team = page.getByRole("dialog", { name: "Team builder" });
  await team.getByRole("button", { name: "Add one Frontend agent" }).click();
  await team.getByRole("button", { name: "Add one Frontend agent" }).click();
  await team.getByRole("combobox", { name: "CLI for every member" }).selectOption("bash");
  await team.getByRole("button", { name: "Spawn 2" }).click();
  await expect(team).toBeHidden();

  const first = page.locator(".react-flow__node-agent").filter({ hasText: "frontend-1" });
  const second = page.locator(".react-flow__node-agent").filter({ hasText: "frontend-2" });
  await expect(first).toBeVisible({ timeout: 10_000 });
  await expect(second).toBeVisible({ timeout: 10_000 });
  // A spawned bash shell reaches its prompt and waits for input. `running`
  // is not an AgentStatus; waiting is the correct ready-for-command state.
  await expect(first.getByTestId("agent-card-status")).toContainText("waiting");
  await expect(second.getByTestId("agent-card-status")).toContainText("waiting");
  const one = await first.boundingBox();
  const two = await second.boundingBox();
  expect(one).not.toBeNull();
  expect(two).not.toBeNull();
  expect(Math.abs(one!.x - two!.x) + Math.abs(one!.y - two!.y)).toBeGreaterThan(40);
});

test("Pencil markup can be activated, cleared, and exited from its own controls", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Pencil markups" }).click();
  await expect(dock).toBeHidden();
  await expect(page.getByText("drag to mark up the canvas")).toBeVisible();
  const box = await page.locator(".react-flow__pane").boundingBox();
  expect(box).toBeTruthy();
  await page.mouse.move(box!.x + 220, box!.y + 250);
  await page.mouse.down();
  await page.mouse.move(box!.x + 300, box!.y + 290, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator("svg polyline")).toHaveCount(1);
  await page.locator("button[title='Clear every stroke']").click();
  await expect(page.locator("svg polyline")).toHaveCount(0);
  await page.locator("button[title^='Turn off pencil']").click();
  await expect(page.getByText("drag to mark up the canvas")).toBeHidden();
});

test("Capture tools export the canvas and a selected region as PNG downloads", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  let dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add shape" }).click();
  await dock.locator("button[title='rect']").click();
  const node = page.locator(".react-flow__node-shape").last();
  await expect(node).toBeVisible();
  const bounds = await node.boundingBox();
  expect(bounds).toBeTruthy();

  const canvasShot = page.waitForEvent("download");
  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Canvas shot" }).click();
  const fullCanvas = await canvasShot;
  expect(fullCanvas.suggestedFilename()).toMatch(/^canvas-.*\.png$/);

  const regionShot = page.waitForEvent("download");
  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Region shot" }).click();
  await page.mouse.move(bounds!.x - 8, bounds!.y - 8);
  await page.mouse.down();
  await page.mouse.move(bounds!.x + bounds!.width + 8, bounds!.y + bounds!.height + 8, { steps: 5 });
  await page.mouse.up();
  const selectedRegion = await regionShot;
  expect(selectedRegion.suggestedFilename()).toMatch(/^canvas-region-.*\.png$/);
});

test("Session digest and Studio doc open, display content, and export a Markdown file", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  let dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Session digest" }).click();
  await expect(dock).toBeHidden();
  const digest = page.getByRole("dialog", { name: "Session digest" });
  await expect(digest).toBeVisible();
  await expect(digest.locator("pre")).toContainText("# Session digest");
  await digest.getByRole("button", { name: "Close session digest" }).click();
  await expect(digest).toBeHidden();

  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Studio doc" }).click();
  await expect(dock).toBeHidden();
  const studio = page.getByRole("dialog", { name: "Studio doc" });
  await expect(studio).toBeVisible({ timeout: 10_000 });
  await expect(studio.locator("pre")).toContainText(/README\.md|Repository/);
  const markdown = page.waitForEvent("download");
  await studio.getByRole("button", { name: "▤ .md" }).click();
  expect((await markdown).suggestedFilename()).toMatch(/^studio-.*\.md$/);
  await studio.getByRole("button", { name: "Close Studio doc" }).click();
  await expect(studio).toBeHidden();
});

test("Add to canvas closes Tools and mounts a live Inbox panel", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await expect(dock).toBeVisible();
  await dock.getByRole("button", { name: "Add Inbox to canvas" }).click();
  await expect(dock).toBeHidden();
  await expect(page.locator(".react-flow__node-panel [data-panel='inbox']").first()).toBeVisible();
});

test("Add Obsidian to canvas closes Tools and mounts the live vault explorer", async ({ page }) => {
  const { vault } = await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await expect(dock).toBeVisible();
  await dock.getByRole("button", { name: "Add Obsidian to canvas" }).click();
  await expect(dock).toBeHidden();
  const vaultPanel = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  await expect(vaultPanel).toBeVisible();
  await expect(vaultPanel.getByText("Vault Explorer")).toBeVisible();
  await expect(page.locator(".react-flow__node-panel").first()).toHaveCSS("width", /460px/);
  expect(vault).toContain("canvas-e2e-vault-");
});

test("pinned Obsidian note edits and saves back to the real vault", async ({ page }) => {
  const { vault } = await boot(page);
  // The vault is shared by the whole run (one daemon) — a retry of this test
  // would otherwise read the half-saved content the previous attempt left
  // behind. Re-seed the note so every attempt starts from the same bytes.
  writeFileSync(resolve(vault, "Canvas E2E note.md"), "# Canvas E2E note\n\nOriginal vault text.\n");
  await page.locator("button[title='Files — open your Obsidian vault']").click();
  const explorer = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  await expect(explorer).toBeVisible();
  // The pre-seeded vault file arrives over a daemon scan roundtrip — assert
  // it listed before clicking so a scan failure surfaces HERE (with the
  // panel state in the error context) instead of as an opaque test timeout
  // inside a bare click().
  const fileRow = explorer.locator("button.vault-file").filter({ hasText: "Canvas E2E note" });
  await expect(fileRow).toBeVisible({ timeout: 10_000 });
  await fileRow.click();
  const reader = page.locator(".react-flow__node-panel [data-panel='vault']").filter({ hasText: "Canvas E2E note" }).last();
  await expect(reader.getByRole("button", { name: "Add to Board" })).toBeVisible();
  await reader.getByRole("button", { name: "Add to Board" }).click();
  const note = page.locator(".react-flow__node[data-id^='md-']");
  await expect(note).toBeVisible();
  const editButton = note.getByRole("button", { name: "Edit Canvas E2E note.md" });
  await expect(editButton).toBeVisible();
  await editButton.click();
  const editor = note.getByRole("textbox", { name: "Edit Canvas E2E note.md" });
  await expect(editor).toContainText("Original vault text.");
  await editor.fill("# Local draft\n\nThis draft must not overwrite Obsidian.\n");
  writeFileSync(resolve(vault, "Canvas E2E note.md"), "# External edit\n\nChanged in Obsidian.\n");
  await expect(note.getByRole("status")).toHaveText("CHANGED IN OBSIDIAN", { timeout: 8_000 });
  await expect(note.getByRole("button", { name: "Save" })).toBeDisabled();
  await note.getByRole("button", { name: "Reload" }).click();
  await editor.fill("# Canvas E2E note\n\nSaved from the live board window.\n");
  await note.getByRole("button", { name: "Save" }).click();
  await expect(note.getByText("Saved from the live board window.")).toBeVisible();
  await expect.poll(() => readFileSync(resolve(vault, "Canvas E2E note.md"), "utf8")).toContain("Saved from the live board window.");
});

test("Obsidian creates, opens, renames, and trashes a note from Files", async ({ page }) => {
  test.setTimeout(20_000);
  const sentFrames: string[] = [];
  page.on("websocket", (socket) => socket.on("framesent", (frame) => {
    if (typeof frame.payload === "string") sentFrames.push(frame.payload);
  }));
  const { vault } = await boot(page);
  await page.locator("button[title='Files — open your Obsidian vault']").click();
  const panels = page.locator(".react-flow__node-panel [data-panel='vault']");
  const explorer = panels.first();
  await expect(explorer).toBeVisible();

  const noteName = `Vault-created-${Date.now()}`;
  await explorer.getByTitle("new note in this vault").click();
  await explorer.getByPlaceholder("folder/note name").fill(noteName);
  await explorer.getByRole("button", { name: "create", exact: true }).click();
  await expect.poll(() => {
    try { return readFileSync(resolve(vault, `${noteName}.md`), "utf8"); } catch { return ""; }
  }).toContain(`# ${noteName}`);

  const row = explorer.locator("button.vault-file").filter({ hasText: noteName });
  await expect(row).toBeVisible({ timeout: 8_000 });
  await row.click();
  const reader = panels.last();
  await expect(reader.locator("span[title='click to rename / move (use folder/name)']")).toHaveText(noteName, { timeout: 5_000 });
  await expect(reader.locator("#vh-0")).toContainText(noteName);

  const title = reader.locator("span[title='click to rename / move (use folder/name)']");
  await title.click({ timeout: 2_000 });
  const rename = reader.locator("input").first();
  await expect(rename).toBeVisible();
  await rename.fill(`${noteName}-renamed`);
  // A blur can commit and unmount the editor during a board rerender. Enter
  // through the page path, then verify the actual daemon command and file
  // effect instead of asserting transient focus on that editor.
  await page.keyboard.press("Enter");
  await expect.poll(() => sentFrames.some((frame) => frame.includes('"cmd":"vault_rename"')), { timeout: 3_000 }).toBe(true);

  const renamedPath = `${noteName}-renamed.md`;
  await expect.poll(() => {
    try { return readFileSync(resolve(vault, renamedPath), "utf8"); } catch { return ""; }
  }, { timeout: 3_000 }).toContain(`# ${noteName}`);
  await expect.poll(() => existsSync(resolve(vault, `${noteName}.md`))).toBe(false);

  const renamedRow = explorer.locator("button.vault-file").filter({ hasText: `${noteName}-renamed` });
  await expect(renamedRow).toBeVisible();
  await renamedRow.hover();
  const armDelete = renamedRow.getByTitle("delete this note (removes the real file)");
  await expect(armDelete).toBeVisible({ timeout: 2_000 });
  await armDelete.click({ timeout: 2_000 });
  const confirmDelete = renamedRow.getByTitle("click again to delete for real");
  await expect(confirmDelete).toBeVisible({ timeout: 2_000 });
  await confirmDelete.click({ timeout: 2_000 });
  await expect.poll(() => existsSync(resolve(vault, renamedPath))).toBe(false);
  await expect.poll(() => existsSync(resolve(vault, ".trash", renamedPath))).toBe(true);
});

test("Obsidian blur does not rename an untouched title containing punctuation", async ({ page }) => {
  const { vault } = stack();
  const original = "Projects: Q4.md";
  writeFileSync(resolve(vault, original), "# Keep this path\n");
  await boot(page);
  await page.locator("button[title='Files — open your Obsidian vault']").click();
  const panel = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  const row = panel.locator("button.vault-file").filter({ hasText: "Projects: Q4" });
  await row.click();
  const reader = page.locator(".react-flow__node-panel [data-panel='vault']").last();
  const title = reader.locator("span[title='click to rename / move (use folder/name)']");
  await expect(title).toHaveText("Projects: Q4");
  await title.click();
  const rename = reader.locator("input").first();
  await expect(rename).toBeVisible();
  // The input intentionally unmounts synchronously on blur. Dispatch blur on
  // the current element instead of asking Playwright to keep re-resolving a
  // locator that the expected state transition removes.
  await rename.evaluate((input: HTMLInputElement) => input.blur());
  await expect.poll(() => existsSync(resolve(vault, original))).toBe(true);
  await expect.poll(() => existsSync(resolve(vault, "Projects- Q4.md"))).toBe(false);
});

test("Obsidian reading tools support bookmarks, outline, graphs, backlinks, export, and board pinning", async ({ page }) => {
  const { vault } = stack();
  // The E2E stack shares one throwaway vault across tests. Start from a known
  // graph so the expected nodes and links do not depend on which tests ran first.
  for (const entry of readdirSync(vault)) rmSync(resolve(vault, entry), { recursive: true, force: true });
  writeFileSync(resolve(vault, "Canvas E2E note.md"), "# Canvas E2E note\n\n## Linked section\n\nSee [[Linked note]].\n");
  writeFileSync(resolve(vault, "Linked note.md"), "# Linked note\n\nMention Canvas E2E note here.\n");
  await boot(page);

  await page.locator("button[title='Files — open your Obsidian vault']").click();
  const panels = page.locator(".react-flow__node-panel [data-panel='vault']");
  const explorer = panels.first();
  const file = (name: string) => explorer.locator("button.vault-file").filter({ hasText: name }).first();
  await expect(file("Canvas E2E note")).toBeVisible({ timeout: 8_000 });
  await expect(file("Linked note")).toBeVisible({ timeout: 8_000 });

  const primaryFile = file("Canvas E2E note");
  await primaryFile.hover();
  await primaryFile.getByTitle("bookmark — pin to the top").click();
  await expect(explorer.getByText("Bookmarks", { exact: true })).toBeVisible();
  await expect(explorer.getByRole("button", { name: "Canvas E2E note" }).first()).toBeVisible();
  await primaryFile.click();

  const reader = panels.last();
  await expect(reader.getByText("Linked section", { exact: false })).toBeVisible();
  await reader.getByTitle("Outline — jump to a heading (Obsidian's Outline panel)").click();
  const outline = reader.getByRole("button", { name: "Linked section", exact: true });
  await expect(outline).toBeVisible();
  await outline.click();
  await expect(reader.locator("#vh-2")).toBeInViewport();

  await reader.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(reader.locator("svg g[style*='cursor: pointer']")).toHaveCount(1);
  await reader.getByTitle("whole-vault graph — every note and every [[link]] between them").click();
  await expect(reader.getByText("2 notes · 1 links", { exact: true })).toBeVisible({ timeout: 8_000 });

  await reader.getByTitle("Linked mentions — notes that link to this one").click();
  await expect(reader.getByRole("button", { name: "Linked note" })).toBeVisible({ timeout: 8_000 });
  await expect(reader.getByRole("button", { name: /Linked note:3.*Mention Canvas E2E note here/ })).toBeVisible();

  await reader.getByTitle("Export as PDF (saved to artifacts)").click();
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const artifacts = page.locator(".react-flow__node-panel [data-panel='artifacts']");
  await expect(artifacts.getByText("PDF — Canvas E2E note", { exact: true })).toBeVisible({ timeout: 8_000 });
  // The panel takes focus and may overlap the Vault Explorer. Close it before
  // pinning a note there so the floating panel cannot intercept the pointer.
  await artifacts.getByRole("button", { name: "Close panel" }).click();
  await expect(artifacts).toHaveCount(0);

  const linkedFile = file("Linked note");
  await linkedFile.hover();
  await expect(linkedFile.getByTitle("pin as live card on the board")).toBeVisible();
  await linkedFile.getByTitle("pin as live card on the board").click();
  await expect(page.locator(".react-flow__node[data-id^='md-']")).toBeVisible();
});

test("Add Artifacts to canvas closes Tools and mounts the interactive artifact library", async ({ page }) => {
  const { vault } = await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await expect(dock).toBeVisible();
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  await expect(dock).toBeHidden();
  const artifacts = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(artifacts).toBeVisible();
  const search = artifacts.getByPlaceholder("Search artifacts (press Enter to ask Dex if none match)");
  await expect(search).toBeVisible();
  await expect(artifacts.getByRole("button", { name: "+ new" })).toBeVisible();

  const question = `Dex question ${Date.now()}`;
  await search.fill(question);
  await search.press("Enter");
  await expect(page.locator(".react-flow__node-panel [data-panel='artifacts']")).toHaveCount(0);
  await expect(page.locator(".react-flow__node-panel [data-panel='thread']")).toContainText(question);
  // Return to the artifact panel to exercise creation and Add to Board too.
  await page.locator("button[title^='Tools —']").click();
  const reopenedDock = page.getByRole("dialog", { name: "Tools panel" });
  await reopenedDock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  await expect(reopenedDock).toBeHidden();
  const artifactPanel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  const reopenedSearch = artifactPanel.getByPlaceholder("Search artifacts (press Enter to ask Dex if none match)");

  const title = `Canvas artifact ${Date.now()}`;
  const body = `artifact-body-${"x".repeat(400)}`;
  await artifactPanel.getByRole("button", { name: "+ new" }).click();
  await artifactPanel.getByPlaceholder("title").fill(title);
  await artifactPanel.getByPlaceholder("contents (optional)").fill(body);
  await artifactPanel.getByRole("button", { name: "create" }).click();
  // Creation is asynchronous through the live canvas daemon. Wait until its
  // snapshot reaches the library before filtering, or Enter can look like a
  // no-result Dex query and unmount the panel on a loaded runner.
  await expect(artifactPanel.getByText(title, { exact: true })).toBeVisible();
  // The artifact library is daemon-backed and shared across the whole e2e
  // run — retries of this test leave their created rows behind. An unscoped
  // "Add to Board" click then violates strict mode (or worse, silently pins
  // a previous attempt's artifact). Filter the library down to exactly this
  // artifact through the panel's own search before clicking its row action.
  await reopenedSearch.fill(title);
  await reopenedSearch.press("Enter");
  await expect(reopenedSearch).toBeVisible(); // matching results stay in the artifact library
  const addToBoard = artifactPanel.locator("button[title^='Add to Board']");
  await expect(addToBoard).toHaveCount(1);
  const vaultFile = resolve(vault, "Canvas", "Artifacts", `${title}.md`);
  await artifacts.locator("button[title^='save to your Obsidian vault']").click();
  await expect.poll(() => {
    try { return readFileSync(vaultFile, "utf8"); } catch { return ""; }
  }).toBe(`## ${title}\n\n${body}\n`);
  unlinkSync(vaultFile);
  const artifactRow = addToBoard.locator("xpath=..");
  await expect(artifactRow.locator("svg[viewBox='0 0 24 24']")).toHaveCount(2);
  await addToBoard.click();

  await expect(page.locator(".react-flow__node-panel [data-panel='artifacts']")).toHaveCount(0);
  const card = page.locator(".react-flow__node-shape").filter({ hasText: title });
  await expect(card).toBeVisible();
  await expect(card.locator("textarea")).toHaveValue(body);
  await card.click({ position: { x: 80, y: 20 } });
  await expect(card).toHaveClass(/selected/);
  const grip = card.locator(".react-flow__resize-control.line.right");
  await expect(grip).toBeAttached();
  await expect(grip).toHaveCSS("opacity", "0");
  // Add-to-board requests a fitView; wait for that viewport animation before
  // comparing screen-space dimensions with the resize result.
  let stableSamples = 0;
  let previousRect = "";
  await expect.poll(async () => {
    const rect = await card.boundingBox();
    const current = rect ? `${rect.x.toFixed(1)}:${rect.y.toFixed(1)}:${rect.width.toFixed(1)}:${rect.height.toFixed(1)}` : "";
    stableSamples = current && current === previousRect ? stableSamples + 1 : 0;
    previousRect = current;
    return stableSamples;
  }, { intervals: [100, 100, 100, 100, 100, 100], timeout: 3_000 }).toBeGreaterThanOrEqual(4);
  const original = await card.boundingBox();
  const shapeId = await card.getAttribute("data-id");
  const originalShape = await page.evaluate((id) => {
    const all = JSON.parse(localStorage.getItem("cv-shapes") ?? "{}");
    return all.main?.[id] ?? null;
  }, shapeId);
  expect(original).not.toBeNull();
  expect(original!.x + original!.width).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth - 60));
  const handlePoint = await page.evaluate((id) => {
    const node = document.querySelector(`.react-flow__node-shape[data-id="${id}"]`);
    const zone = node?.querySelector<HTMLElement>(".react-flow__resize-control.line.right");
    if (!zone) return null;
    const rect = zone.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, width: rect.width, height: rect.height };
  }, shapeId);
  expect(handlePoint, "the invisible right-edge resize zone should exist").not.toBeNull();
  expect(handlePoint!.width).toBeGreaterThan(0);
  expect(handlePoint!.height).toBeGreaterThan(0);
  // Exercise the real pointer path; DOM elementFromPoint is unreliable for
  // transparent React Flow resize zones layered over embedded card content.
  await page.mouse.move(handlePoint!.x, handlePoint!.y);
  await page.mouse.down();
  await page.mouse.move(handlePoint!.x + 50, handlePoint!.y, { steps: 6 });
  await page.mouse.up();
  const afterRightShape = await page.evaluate((id) => {
    const all = JSON.parse(localStorage.getItem("cv-shapes") ?? "{}");
    return all.main?.[id] ?? null;
  }, shapeId);
  await expect.poll(async () => page.evaluate((id) => {
    const all = JSON.parse(localStorage.getItem("cv-shapes") ?? "{}");
    return all.main?.[id]?.w ?? 0;
  }, shapeId)).toBeGreaterThan(originalShape.w + 20);
  await expect.poll(async () => (await card.boundingBox())?.width ?? 0).toBeGreaterThan(original!.width + 20);

  // Resizing from the corner should grow both dimensions while anchoring the
  // opposite (top-left) edge. The hit zone is invisible but still interactive.
  const afterRightEdge = await card.boundingBox();
  const corner = card.locator(".react-flow__resize-control.handle.bottom.right");
  await expect(corner).toHaveCSS("opacity", "0");
  const cornerBox = await corner.boundingBox();
  expect(afterRightEdge).not.toBeNull();
  expect(cornerBox).not.toBeNull();
  // The right-edge drag can move this newly pinned card past the viewport's
  // right edge. Fit the canvas before checking the corner so its invisible
  // hit area is actually on-screen; resizing the corner must then preserve
  // the new screen-space top-left, not its pre-fit position.
  await page.getByRole("button", { name: "Zoom to fit — frame the whole board" }).click();
  let fitSamples = 0;
  let previousFitRect = "";
  await expect.poll(async () => {
    const rect = await card.boundingBox();
    const current = rect ? `${rect.x.toFixed(1)}:${rect.y.toFixed(1)}:${rect.width.toFixed(1)}:${rect.height.toFixed(1)}` : "";
    fitSamples = current && current === previousFitRect ? fitSamples + 1 : 0;
    previousFitRect = current;
    return fitSamples;
  }, { intervals: [100, 100, 100, 100, 100], timeout: 3_000 }).toBeGreaterThanOrEqual(3);
  const cornerAnchor = await card.boundingBox();
  const fittedCornerBox = await corner.boundingBox();
  expect(cornerAnchor).not.toBeNull();
  expect(fittedCornerBox).not.toBeNull();
  const visibleCorner = await page.evaluate((id) => {
    const node = document.querySelector(`.react-flow__node-shape[data-id="${id}"]`);
    const zone = node?.querySelector(".react-flow__resize-control.handle.bottom.right");
    if (!zone) return false;
    const r = zone.getBoundingClientRect();
    return r.x + r.width / 2 >= 0 && r.x + r.width / 2 < innerWidth &&
      r.y + r.height / 2 >= 0 && r.y + r.height / 2 < innerHeight;
  }, shapeId);
  expect(visibleCorner, "the invisible bottom-right corner must be in the viewport before hit-testing").toBe(true);
  // Measure and hit-test in ONE evaluate: splitting them lets a React
  // re-render commit between the two CDP roundtrips and the point lands
  // where the corner zone was a frame ago — a pure measurement race.
  await expect.poll(async () => page.evaluate((id) => {
    const node = document.querySelector(`.react-flow__node-shape[data-id="${id}"]`);
    const zone = node?.querySelector(".react-flow__resize-control.handle.bottom.right");
    if (!zone) return false;
    const r = zone.getBoundingClientRect();
    const target = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return !!target?.closest(".react-flow__resize-control.handle.bottom.right");
  }, shapeId), { timeout: 4_000, message: "the invisible bottom-right corner zone must win over both edge zones" }).toBe(true);
  await page.mouse.move(fittedCornerBox!.x + fittedCornerBox!.width / 2, fittedCornerBox!.y + fittedCornerBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(fittedCornerBox!.x + fittedCornerBox!.width / 2 + 55, fittedCornerBox!.y + fittedCornerBox!.height / 2 + 45, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => page.evaluate((id) => {
    const all = JSON.parse(localStorage.getItem("cv-shapes") ?? "{}");
    return all.main?.[id]?.w ?? 0;
  }, shapeId)).toBeGreaterThan(afterRightShape.w + 30);
  await expect.poll(async () => page.evaluate((id) => {
    const all = JSON.parse(localStorage.getItem("cv-shapes") ?? "{}");
    return all.main?.[id]?.h ?? 0;
  }, shapeId)).toBeGreaterThan(afterRightShape.h + 30);
  const afterCorner = await card.boundingBox();
  expect(afterCorner).not.toBeNull();
  expect(Math.abs(afterCorner!.x - cornerAnchor!.x)).toBeLessThan(4);
  expect(Math.abs(afterCorner!.y - cornerAnchor!.y)).toBeLessThan(4);
  const savedShape = await page.evaluate((id) => {
    const all = JSON.parse(localStorage.getItem("cv-shapes") ?? "{}");
    return all.main?.[id] ?? null;
  }, shapeId);
  expect(savedShape.w).toBeGreaterThan(originalShape.w + 40);
  expect(savedShape.h).toBeGreaterThan(originalShape.h + 30);
  // The daemon is shared across the E2E run and may have several live PTYs;
  // wait for the app document, then let the node assertion verify restoration
  // instead of waiting for every embedded page and terminal to finish loading.
  await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
  const restoredCard = page.locator(`.react-flow__node-shape[data-id="${shapeId}"]`);
  await expect(restoredCard).toBeVisible();
  await expect.poll(async () => restoredCard.evaluate((el) => Number.parseFloat(getComputedStyle(el).width))).toBe(savedShape.w);
  await expect.poll(async () => restoredCard.evaluate((el) => Number.parseFloat(getComputedStyle(el).height))).toBe(savedShape.h);
  const pinnedNote = resolve(vault, "Canvas", `${title}.md`);
  await restoredCard.locator("button[title^='append this note to your Obsidian vault']").click();
  await expect.poll(() => {
    try { return readFileSync(pinnedNote, "utf8"); } catch { return ""; }
  }).toBe(`## ${title}\n\n${body}\n`);
  unlinkSync(pinnedNote);
});

test("artifact creation remains available when an older daemon omits canvas identity", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args) {
        const socket = Reflect.construct(target, args) as WebSocket;
        let onmessage: ((event: MessageEvent) => void) | null = null;
        Object.defineProperty(socket, "onmessage", {
          configurable: true,
          get: () => onmessage,
          set: (handler: ((event: MessageEvent) => void) | null) => {
            onmessage = handler;
            if (!handler) return;
            socket.addEventListener("message", (event) => {
              if (typeof event.data === "string") {
                const message = JSON.parse(event.data);
                if (message.type === "snapshot") {
                  // Older daemon protocol snapshots have no database identity.
                  delete message.canvas_id;
                  handler(new MessageEvent("message", { data: JSON.stringify(message) }));
                  return;
                }
              }
              handler(event);
            });
          },
        });
        return socket;
      },
    });
  });
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  const create = panel.getByRole("button", { name: "+ new" });
  await expect(create).toBeEnabled();
  await create.click();
  const title = `Legacy artifact ${Date.now()}`;
  await panel.getByPlaceholder("title").fill(title);
  await panel.getByPlaceholder("contents (optional)").fill("created without canvas_id");
  await panel.getByRole("button", { name: "create" }).click();
  await expect(panel.getByText(title, { exact: true })).toBeVisible({ timeout: 8_000 });

  // Two split Artifacts cards share one reactive legacy draft source. Opening
  // or updating the second card must not write its stale blank copy over it.
  const draftTitle = `Shared legacy draft ${Date.now()}`;
  const draftBody = `shared body ${Date.now()}`;
  const card = panel.locator("xpath=ancestor::div[contains(@class,'react-flow__node-panel')]");
  await card.click({ button: "right", position: { x: 260, y: 120 } });
  await page.getByRole("button", { name: "Split Right" }).click();
  const artifactCards = page.locator(".react-flow__node[data-id^='panel-artifacts']");
  await expect(artifactCards).toHaveCount(2);
  const [firstId, secondId] = await artifactCards.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-id")!));
  const firstCard = page.locator(`.react-flow__node[data-id="${firstId}"]`);
  const secondCard = page.locator(`.react-flow__node[data-id="${secondId}"]`);
  const first = firstCard.locator("[data-panel='artifacts']").first();
  await first.getByRole("button", { name: "+ new" }).click();
  await first.getByPlaceholder("title").fill(draftTitle);
  await first.getByPlaceholder("contents (optional)").fill(draftBody);
  const second = secondCard.locator("[data-panel='artifacts']").first();
  await second.getByRole("button", { name: "+ new" }).click();
  await expect(second.getByPlaceholder("title")).toHaveValue(draftTitle);
  await expect(second.getByPlaceholder("contents (optional)")).toHaveValue(draftBody);
  const updatedBody = `${draftBody} updated in the split card`;
  await second.getByPlaceholder("contents (optional)").fill(updatedBody);
  await expect(first.getByPlaceholder("contents (optional)")).toHaveValue(updatedBody);
  await second.getByRole("button", { name: "create" }).click();
  await expect(first.getByText(draftTitle, { exact: true })).toBeVisible({ timeout: 8_000 });
});

test("offline artifact creation keeps the form and draft until the user retries", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await panel.getByRole("button", { name: "+ new" }).click();
  const title = `Offline artifact ${Date.now()}`;
  const body = `retain offline text ${Date.now()}`;
  await panel.getByPlaceholder("title").fill(title);
  await panel.getByPlaceholder("contents (optional)").fill(body);
  await panel.getByRole("button", { name: "create" }).click();
  await expect(panel.getByPlaceholder("title")).toHaveValue(title);
  await expect(panel.getByPlaceholder("contents (optional)")).toHaveValue(body);
  await expect(page.getByText("Artifact draft kept here. Reconnect, then press create to submit it.")).toBeVisible();
});

test("opening Artifacts before the first snapshot preserves the saved canvas draft", async ({ page }) => {
  const { port, token } = stack();
  const snapshot = await new Promise<any>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const timeout = setTimeout(() => { socket.close(); reject(new Error("snapshot timed out")); }, 5_000);
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data);
      if (message.type === "snapshot") {
        clearTimeout(timeout);
        socket.close();
        resolve(message);
      }
    };
  });
  expect(snapshot.canvas_id).toBeTruthy();
  const title = `Saved before connect ${Date.now()}`;
  const body = `stored artifact text ${Date.now()}`;
  await page.addInitScript(({ canvasId, title: savedTitle, text: savedText }) => {
    const key = `cv-artifact-draft:${encodeURIComponent(canvasId)}:main`;
    localStorage.setItem(key, JSON.stringify({ creating: true, kind: "note", title: savedTitle, text: savedText }));
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args) {
        const socket = Reflect.construct(target, args) as WebSocket;
        let onmessage: ((event: MessageEvent) => void) | null = null;
        Object.defineProperty(socket, "onmessage", {
          configurable: true,
          get: () => onmessage,
          set: (handler: ((event: MessageEvent) => void) | null) => {
            onmessage = handler;
            if (!handler) return;
            socket.addEventListener("message", (event) => {
              if (typeof event.data === "string" && JSON.parse(event.data).type === "snapshot") {
                // Hold the initial snapshot until the test has opened the
                // panel and asserted its pending state. A fixed delay races
                // page startup on slower CI runners.
                (window as any).__heldCanvasSnapshot = event;
                (window as any).__releaseCanvasSnapshot = () => {
                  const held = (window as any).__heldCanvasSnapshot as MessageEvent | undefined;
                  if (!held) return false;
                  (window as any).__heldCanvasSnapshot = undefined;
                  handler(held);
                  return true;
                };
                return;
              }
              handler(event);
            });
          },
        });
        return socket;
      },
    });
  }, { canvasId: snapshot.canvas_id, title, text: body });
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await panel.getByRole("button", { name: "+ new" }).click();
  await expect(panel.getByPlaceholder("title")).toBeDisabled();
  await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseCanvasSnapshot)).toBe("function");
  expect(await page.evaluate(() => (window as any).__releaseCanvasSnapshot())).toBe(true);
  await expect(panel.getByPlaceholder("title")).toHaveValue(title, { timeout: 8_000 });
  await expect(panel.getByPlaceholder("contents (optional)")).toHaveValue(body);
  await expect(panel.getByPlaceholder("title")).toBeEnabled();
});

test("offline draft remains recoverable after reconnect without replacing the canvas draft", async ({ page }) => {
  const { port, token } = stack();
  const snapshot = await new Promise<any>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const timeout = setTimeout(() => { socket.close(); reject(new Error("snapshot timed out")); }, 5_000);
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data);
      if (message.type === "snapshot") { clearTimeout(timeout); socket.close(); resolve(message); }
    };
  });
  const savedTitle = `Canvas saved draft ${Date.now()}`;
  const offlineTitle = `Recovered offline ${Date.now()}`;
  const offlineBody = `offline text ${Date.now()}`;
  await page.addInitScript(({ canvasId, savedTitle: title }) => {
    localStorage.setItem(`cv-artifact-draft:${encodeURIComponent(canvasId)}:main`, JSON.stringify({ kind: "note", title, text: "keep this canvas draft" }));
    const NativeWebSocket = window.WebSocket;
    let connections = 0;
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args) {
        const socket = Reflect.construct(target, args) as WebSocket;
        const connection = ++connections;
        if (connection === 1) (window as any).__legacyCanvasSocket = socket;
        let onmessage: ((event: MessageEvent) => void) | null = null;
        Object.defineProperty(socket, "onmessage", {
          configurable: true,
          get: () => onmessage,
          set: (handler: ((event: MessageEvent) => void) | null) => {
            onmessage = handler;
            if (!handler) return;
            socket.addEventListener("message", (event) => {
              if (connection === 1 && typeof event.data === "string") {
                const message = JSON.parse(event.data);
                if (message.type === "snapshot") delete message.canvas_id;
                handler(new MessageEvent("message", { data: JSON.stringify(message) }));
                return;
              }
              handler(event);
            });
          },
        });
        return socket;
      },
    });
  }, { canvasId: snapshot.canvas_id, savedTitle });
  await boot(page);
  await page.waitForFunction(() => Boolean((window as any).__legacyCanvasSocket));
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await panel.getByRole("button", { name: "+ new" }).click();
  await expect(panel.getByPlaceholder("title")).toBeEnabled();
  await panel.getByPlaceholder("title").fill(offlineTitle);
  await panel.getByPlaceholder("contents (optional)").fill(offlineBody);
  await page.evaluate(() => (window as any).__legacyCanvasSocket.close());
  await expect(panel.getByText("Offline draft available")).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByPlaceholder("title")).toHaveValue(savedTitle);
  await panel.getByRole("button", { name: "Create on this board" }).click();
  await expect(panel.getByText(offlineTitle, { exact: true })).toBeVisible({ timeout: 8_000 });
  await expect(panel.getByPlaceholder("title")).toHaveValue(savedTitle);
});

test("a second Artifacts tab receives and keeps the newest draft", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const live = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();

  const secondTab = await page.context().newPage();
  await boot(secondTab);
  await secondTab.locator("button[title^='Tools —']").click();
  await secondTab.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const stale = secondTab.locator(".react-flow__node-panel [data-panel='artifacts']").first();

  const title = `Cross-tab artifact draft ${Date.now()}`;
  const body = `fresh text from another tab ${Date.now()}`;
  await stale.getByRole("button", { name: "+ new" }).click();
  await live.getByRole("button", { name: "+ new" }).click();
  await live.getByPlaceholder("title").fill(title);
  await live.getByPlaceholder("contents (optional)").fill(body);
  await expect(stale.getByPlaceholder("title")).toHaveValue(title);
  await expect(stale.getByPlaceholder("contents (optional)")).toHaveValue(body);

  await secondTab.reload();
  await expect(secondTab.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await secondTab.locator("button[title^='Tools —']").click();
  await secondTab.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const restored = secondTab.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(restored.getByPlaceholder("title")).toHaveValue(title);
  await expect(restored.getByPlaceholder("contents (optional)")).toHaveValue(body);
  await secondTab.close();
});

test("Artifacts actions save to Obsidian, publish, download PDFs, and delete", async ({ page }) => {
  const { vault } = await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new" }).click();
  const title = `Artifact PDF ${Date.now()}`;
  const body = `e2e artifact contents ${Date.now()}`;
  await panel.getByRole("combobox").selectOption("pdf");
  await panel.getByPlaceholder("title").fill(title);
  await panel.getByPlaceholder("contents (optional)").fill(body);
  await panel.getByRole("button", { name: "create" }).click();
  const heading = panel.getByText(title, { exact: true });
  await expect(heading).toBeVisible();
  const row = heading.locator("xpath=../..");
  const obsidian = row.locator("button[title^='save to your Obsidian vault']");
  await obsidian.click();
  await expect.poll(() => {
    try { return readFileSync(resolve(vault, "Canvas", "Artifacts", `${title}.md`), "utf8"); }
    catch { return ""; }
  }).toContain(body);

  const publish = row.locator("button[title^='publish']");
  const shareResponse = page.waitForResponse((response) => response.url().endsWith("/api/share") && response.request().method() === "POST");
  await publish.click();
  const response = await shareResponse;
  if (!response.ok()) throw new Error(`Artifact share failed: ${response.status()} ${await response.text()}`);
  await expect(row.locator("button[title^='link copied']")).toBeVisible();

  const pdfDownload = page.waitForEvent("download");
  await row.locator("button[title='download PDF again']").click();
  expect((await pdfDownload).suggestedFilename()).toMatch(/^Artifact-PDF-.*\.pdf$/);

  await row.locator("button[title='delete artifact']").click();
  await expect(heading).toBeHidden();
});

test("Artifacts PDF menu exports each board document template and custom prompt", async ({ page }) => {
  await boot(page);

  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(panel).toBeVisible();

  const pdfMenu = panel.getByRole("button", { name: "⎙ pdf" });
  const templates = [
    { label: "Project overview" },
    { label: "Onboarding guide" },
    { label: "Architecture" },
  ];
  for (const template of templates) {
    await pdfMenu.click();
    const download = page.waitForEvent("download");
    await panel.getByRole("button", { name: new RegExp(template.label) }).click();
    const downloaded = await download;
    expect(downloaded.suggestedFilename()).toContain(template.label.replaceAll(" ", "-"));
    const pdfPath = await downloaded.path();
    expect(pdfPath).not.toBeNull();
    expect(readFileSync(pdfPath!).subarray(0, 8).toString()).toBe("%PDF-1.4");
    await expect(panel.getByRole("button", { name: "+ new" })).toBeVisible();
  }

  await pdfMenu.click();
  const question = `E2E custom PDF ${Date.now()}`;
  await panel.getByPlaceholder("Ask for anything…").fill(question);
  const customDownload = page.waitForEvent("download");
  await panel.getByTitle("Write a PDF about this from the board's state").click();
  const customFile = await customDownload;
  expect(customFile.suggestedFilename()).toContain(question.slice(0, 40).replaceAll(" ", "-"));
  const customPath = await customFile.path();
  expect(customPath).not.toBeNull();
  expect(readFileSync(customPath!).subarray(0, 8).toString()).toBe("%PDF-1.4");
  await expect(panel.getByRole("button", { name: "+ new" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "+ new" })).toBeVisible();
});

test("Artifacts actions save to Obsidian, publish, download PDFs, and delete", async ({ page }) => {
  const { vault } = await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new" }).click();
  const title = `Artifact PDF ${Date.now()}`;
  const body = `e2e artifact contents ${Date.now()}`;
  await panel.getByRole("combobox").selectOption("pdf");
  await panel.getByPlaceholder("title").fill(title);
  await panel.getByPlaceholder("contents (optional)").fill(body);
  await panel.getByRole("button", { name: "create" }).click();
  const heading = panel.getByText(title, { exact: true });
  await expect(heading).toBeVisible();
  const row = heading.locator("xpath=../..");
  const obsidian = row.locator("button[title^='save to your Obsidian vault']");
  await obsidian.click();
  await expect.poll(() => {
    try { return readFileSync(resolve(vault, "Canvas", "Artifacts", `${title}.md`), "utf8"); }
    catch { return ""; }
  }).toContain(body);

  const publish = row.locator("button[title^='publish']");
  const shareResponse = page.waitForResponse((response) => response.url().endsWith("/api/share") && response.request().method() === "POST");
  await publish.click();
  const response = await shareResponse;
  if (!response.ok()) throw new Error(`Artifact share failed: ${response.status()} ${await response.text()}`);
  await expect(row.locator("button[title^='link copied']")).toBeVisible();

  const pdfDownload = page.waitForEvent("download");
  await row.locator("button[title='download PDF again']").click();
  expect((await pdfDownload).suggestedFilename()).toMatch(/^Artifact-PDF-.*\.pdf$/);

  await row.locator("button[title='delete artifact']").click();
  await expect(heading).toBeHidden();
});

test("Artifacts PDF menu exports each board document template and custom prompt", async ({ page }) => {
  await boot(page);

  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(panel).toBeVisible();

  const pdfMenu = panel.getByRole("button", { name: "⎙ pdf" });
  const templates = [
    { label: "Project overview" },
    { label: "Onboarding guide" },
    { label: "Architecture" },
  ];
  for (const template of templates) {
    await pdfMenu.click();
    const download = page.waitForEvent("download");
    await panel.getByRole("button", { name: new RegExp(template.label) }).click();
    const downloaded = await download;
    expect(downloaded.suggestedFilename()).toContain(template.label.replaceAll(" ", "-"));
    const pdfPath = await downloaded.path();
    expect(pdfPath).not.toBeNull();
    expect(readFileSync(pdfPath!).subarray(0, 8).toString()).toBe("%PDF-1.4");
    await expect(panel.getByRole("button", { name: "+ new" })).toBeVisible();
  }

  await pdfMenu.click();
  const question = `E2E custom PDF ${Date.now()}`;
  await panel.getByPlaceholder("Ask for anything…").fill(question);
  const customDownload = page.waitForEvent("download");
  await panel.getByTitle("Write a PDF about this from the board's state").click();
  const customFile = await customDownload;
  expect(customFile.suggestedFilename()).toContain(question.slice(0, 40).replaceAll(" ", "-"));
  const customPath = await customFile.path();
  expect(customPath).not.toBeNull();
  expect(readFileSync(customPath!).subarray(0, 8).toString()).toBe("%PDF-1.4");
  await expect(panel.getByRole("button", { name: "+ new" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "+ new" })).toBeVisible();
});

test("Artifacts draft stays with its canvas database across a Dex handoff and reload", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();

  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await panel.getByRole("button", { name: "+ new" }).click();
  const title = `Unsaved artifact ${Date.now()}`;
  const body = `private draft ${Date.now()}`;
  await panel.getByPlaceholder("title").fill(title);
  await panel.getByPlaceholder("contents (optional)").fill(body);

  const search = panel.getByPlaceholder("Search artifacts (press Enter to ask Dex if none match)");
  await search.fill(`ask Dex ${Date.now()}`);
  await search.press("Enter");
  await expect(panel.getByPlaceholder("title")).toHaveValue(title);
  await expect(panel.getByPlaceholder("contents (optional)")).toHaveValue(body);

  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await page.locator("button[title^='Tools —']").click();
  const reopenedDock = page.getByRole("dialog", { name: "Tools panel" });
  await reopenedDock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const restored = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(restored.getByPlaceholder("title")).toHaveValue(title);
  await expect(restored.getByPlaceholder("contents (optional)")).toHaveValue(body);
  const draftKeys = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("cv-artifact-draft:")));
  expect(draftKeys).toHaveLength(1);
  expect(draftKeys[0]).toMatch(/^cv-artifact-draft:[^:]+:main$/);
});

test("Artifacts drafts stay isolated while switching between board spaces", async ({ page }) => {
  await boot(page);
  await expect(page.getByTestId("daemon-status")).toHaveAttribute(
    "aria-label",
    "Canvas daemon connected",
    { timeout: 10_000 },
  );
  const openArtifacts = async () => {
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Artifacts to canvas" }).click();
    return page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  };

  const mainPanel = await openArtifacts();
  await mainPanel.getByRole("button", { name: "+ new" }).click();
  const mainTitle = `Main draft ${Date.now()}`;
  const mainBody = `main-only draft ${Date.now()}`;
  await mainPanel.getByPlaceholder("title").fill(mainTitle);
  await expect(mainPanel.getByPlaceholder("title")).toHaveValue(mainTitle);
  const mainDraftKey = await page.evaluate(() =>
    Object.keys(localStorage).find((key) => key.startsWith("cv-artifact-draft:") && key.endsWith(":main")) ?? null,
  );
  expect(mainDraftKey).toBeTruthy();
  await expect.poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key!) ?? "{}"), mainDraftKey))
    .toMatchObject({ title: mainTitle });
  await mainPanel.getByPlaceholder("contents (optional)").fill(mainBody);
  await expect.poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key!) ?? "{}"), mainDraftKey))
    .toMatchObject({ title: mainTitle, text: mainBody });

  const spaces = page.locator("nav.glass").filter({ hasText: "Spaces" });
  const boardName = `Draft isolation ${Date.now()}`;
  await spaces.locator("button[title='New board']").click();
  const boardInput = spaces.locator("input[placeholder='+']");
  await boardInput.fill(boardName);
  await boardInput.press("Enter");
  // Board tiles render only the initial, while the full name lives in title.
  const board = spaces.locator(`button[data-board-tab][title^='${boardName}']`);
  await expect(board).toBeVisible({ timeout: 8_000 });
  const boardId = await board.getAttribute("data-board-tab");
  expect(boardId).toBeTruthy();
  await board.click();
  await expect.poll(() => new URL(page.url()).searchParams.get("board")).toBe(boardId);

  const reviewPanel = await openArtifacts();
  await reviewPanel.getByRole("button", { name: "+ new" }).click();
  await expect(reviewPanel.getByPlaceholder("title")).toHaveValue("");
  await expect(reviewPanel.getByPlaceholder("contents (optional)")).toHaveValue("");
  const reviewTitle = `Review draft ${Date.now()}`;
  const reviewBody = `review-only draft ${Date.now()}`;
  await reviewPanel.getByPlaceholder("title").fill(reviewTitle);
  await expect(reviewPanel.getByPlaceholder("title")).toHaveValue(reviewTitle);
  const reviewDraftKey = await page.evaluate(
    (mainKey) => {
      const activeBoard = new URLSearchParams(location.search).get("board");
      return Object.keys(localStorage).find(
        (key) => key.startsWith("cv-artifact-draft:") && key.endsWith(`:${activeBoard}`) && key !== mainKey,
      ) ?? null;
    },
    mainDraftKey,
  );
  expect(reviewDraftKey).toBeTruthy();
  await expect.poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key!) ?? "{}"), reviewDraftKey))
    .toMatchObject({ title: reviewTitle });
  await reviewPanel.getByPlaceholder("contents (optional)").fill(reviewBody);
  await expect(reviewPanel.getByPlaceholder("contents (optional)")).toHaveValue(reviewBody);
  await expect.poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key!) ?? "{}"), reviewDraftKey))
    .toMatchObject({ title: reviewTitle, text: reviewBody });

  await spaces.locator("button[data-board-tab='main']").click();
  await expect.poll(() => new URL(page.url()).searchParams.get("board")).toBe("main");
  const restoredMain = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(restoredMain.getByPlaceholder("title")).toHaveValue(mainTitle);
  await expect(restoredMain.getByPlaceholder("contents (optional)")).toHaveValue(mainBody);

  await board.click();
  await expect.poll(() => new URL(page.url()).searchParams.get("board")).toBe(boardId);
  const restoredReview = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(restoredReview.getByPlaceholder("title")).toHaveValue(reviewTitle);
  await expect(restoredReview.getByPlaceholder("contents (optional)")).toHaveValue(reviewBody);
});

test("web preview windows resize and keep their dimensions after reload", async ({ page }) => {
  await page.route("https://example.com/**", (route) => route.fulfill({
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><html><body style='margin:0;background:#f5f1e8;color:#24211d;font:16px system-ui;padding:32px'><small>LIVE PREVIEW</small><h1>Canvas workspace</h1><p>A responsive web window beside your agents.</p><button>Preview action</button></body></html>",
  }));
  await boot(page);
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  if (!(await tools.isVisible())) await page.locator("button[title^='Tools —']").click({ timeout: 5_000 });
  await expect(tools).toBeVisible({ timeout: 5_000 });
  await tools.getByRole("button", { name: "Open a page" }).click({ timeout: 5_000 });
  const launcher = page.getByRole("dialog", { name: "Open a page" });
  const address = launcher.getByPlaceholder("address — example.com or localhost:3000");
  await address.fill("example.com", { timeout: 5_000 });
  await address.press("Enter", { timeout: 5_000 });

  const web = page.locator(".react-flow__node[data-id^='web-']").last();
  await expect(web).toBeVisible();
  await expect(web.frameLocator("iframe").getByText("Canvas workspace")).toBeVisible();
  const webId = await web.getAttribute("data-id");
  await web.click({ position: { x: 90, y: 18 } });
  const cornerHandles = web.locator(".react-flow__resize-control.handle");
  await expect(cornerHandles).toHaveCount(4);
  for (const handle of await cornerHandles.all()) await expect(handle).toHaveCSS("opacity", "0");
  const edgeZones = web.locator(".react-flow__resize-control.line");
  await expect(edgeZones).toHaveCount(4);
  for (const line of await edgeZones.all()) await expect(line).toHaveCSS("opacity", "0");
  const grip = web.locator(".react-flow__resize-control.line.bottom");
  await expect(grip).toBeAttached();
  // Opening a page requests a fitView; the invisible resize zones hug the
  // card edge, so the drag must wait for the viewport animation to settle —
  // same stability wait the artifact resize flow uses.
  let stableSamples = 0;
  let previousRect = "";
  await expect.poll(async () => {
    const rect = await web.boundingBox();
    const current = rect ? `${rect.x.toFixed(1)}:${rect.y.toFixed(1)}:${rect.width.toFixed(1)}:${rect.height.toFixed(1)}` : "";
    stableSamples = current && current === previousRect ? stableSamples + 1 : 0;
    previousRect = current;
    return stableSamples;
  }, { intervals: [100, 100, 100, 100, 100, 100], timeout: 3_000 }).toBeGreaterThanOrEqual(4);
  const original = await web.boundingBox();
  expect(original).not.toBeNull();
  const originalSize = await web.evaluate((el) => ({
    width: Number.parseFloat(getComputedStyle(el).width),
    height: Number.parseFloat(getComputedStyle(el).height),
  }));
  const dragInvisibleEdge = async (edge: "top" | "right" | "bottom" | "left", dx: number, dy: number, dimension: "width" | "height") => {
    const bounds = await web.boundingBox();
    expect(bounds).not.toBeNull();
    // Start three screen pixels inside the visible card boundary. Measuring
    // from the card (rather than the resize strip) prevents the test from
    // passing if a shifted strip silently leaves a dead band at the edge.
    const x = edge === "left"
      ? bounds!.x + 3
      : edge === "right"
        ? bounds!.x + bounds!.width - 3
        : bounds!.x + bounds!.width / 2;
    const y = edge === "top"
      ? bounds!.y + 3
      : edge === "bottom"
        ? bounds!.y + bounds!.height - 3
        : bounds!.y + bounds!.height / 2;
    const before = await web.boundingBox();
    expect(before).not.toBeNull();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await web.boundingBox())?.[dimension] ?? 0).toBeGreaterThan(before![dimension] + 25);
  };

  // All four invisible edge hit areas must resize the live web node. Drag
  // outward for top/left so xyflow grows from the opposite anchored edge.
  await dragInvisibleEdge("bottom", 0, 60, "height");
  await dragInvisibleEdge("top", 0, -45, "height");
  await dragInvisibleEdge("right", 55, 0, "width");
  await dragInvisibleEdge("left", -45, 0, "width");
  const savedHeight = await page.evaluate((id) => {
    const sizes = JSON.parse(localStorage.getItem("cv-webnodesizes") ?? "{}");
    return sizes[`main:${id}`]?.h ?? 0;
  }, webId);
  const savedWidth = await page.evaluate((id) => {
    const sizes = JSON.parse(localStorage.getItem("cv-webnodesizes") ?? "{}");
    return sizes[`main:${id}`]?.w ?? 0;
  }, webId);
  expect(savedHeight).toBeGreaterThan(originalSize.height + 25);
  expect(savedWidth).toBeGreaterThan(originalSize.width + 25);
  if (process.env.CANVAS_PREVIEW_PATH) {
    await page.screenshot({ path: process.env.CANVAS_PREVIEW_PATH, animations: "disabled" });
    const detail = await web.boundingBox();
    if (detail) {
      const x = Math.max(0, detail.x - 18);
      const y = Math.max(0, detail.y - 18);
      await page.screenshot({
        path: process.env.CANVAS_DETAIL_PATH ?? process.env.CANVAS_PREVIEW_PATH.replace(/\.png$/i, "-web-window.png"),
        clip: { x, y, width: Math.min(detail.width + 36, 1440 - x), height: Math.min(detail.height + 36, 900 - y) },
        animations: "disabled",
      });
    }
  }
  // The daemon is shared across the E2E run and may have several live PTYs;
  // wait for the app document, then let the node assertion verify restoration
  // instead of waiting for every embedded page and terminal to finish loading.
  await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
  const restored = page.locator(`.react-flow__node[data-id="${webId}"]`);
  await expect(restored).toBeVisible();
  // fitView changes screen-space dimensions on reload, so compare the node's
  // own CSS size with the persisted flow-space size rather than its bbox.
  await expect.poll(async () => restored.evaluate((el) => Number.parseFloat(getComputedStyle(el).height))).toBe(savedHeight);
  await expect.poll(async () => restored.evaluate((el) => Number.parseFloat(getComputedStyle(el).width))).toBe(savedWidth);
});

test("Add to canvas closes Tools even when the dock is pinned", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Pin Tools panel" }).click();
  await dock.getByRole("button", { name: "Add Automations to canvas" }).click();
  await expect(dock).toBeHidden();
  await expect(page.locator(".react-flow__node-panel [data-panel='automations']").first()).toBeVisible();
});

test("automation creation survives reload and can be deleted", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Automations to canvas" }).click();
  await expect(dock).toBeHidden();

  const panel = page.locator(".react-flow__node-panel [data-panel='automations']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new", exact: true }).click();
  const automationName = `E2E automation ${Date.now()}`;
  await panel.getByPlaceholder("name — e.g. nightly audit").fill(automationName);
  await panel.getByPlaceholder("prompt the agent receives on run").fill("Report the current repository branch and stop.");
  await panel.getByRole("button", { name: "save automation" }).click();
  await expect(panel.getByText(automationName, { exact: true })).toBeVisible();
  await expect(panel.getByText("Report the current repository branch and stop.", { exact: true })).toBeVisible();

  await page.reload();
  const restoredPanel = page.locator(".react-flow__node-panel [data-panel='automations']").first();
  await expect(restoredPanel).toBeVisible();
  const savedAutomation = restoredPanel.locator("div").filter({ hasText: automationName }).filter({ has: page.getByRole("button", { name: "delete" }) }).last();
  await expect(savedAutomation).toContainText("Report the current repository branch and stop.");
  await savedAutomation.getByRole("button", { name: "delete" }).click();
  await expect(restoredPanel.getByText(automationName, { exact: true })).toHaveCount(0);
});

test("loop creation, pause, resume, persistence, and delete work from the canvas panel", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Loops to canvas" }).click();
  await expect(dock).toBeHidden();

  const panel = page.locator(".react-flow__node-panel [data-panel='loops']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new", exact: true }).click();
  const instruction = `E2E loop ${Date.now()}: record status only`;
  await panel.getByPlaceholder("the instruction the agent receives").fill(instruction);
  await panel.getByRole("combobox").nth(1).selectOption("match");
  const pattern = `E2E_NEVER_MATCH_${Date.now()}`;
  await panel.getByPlaceholder('text to watch for — e.g. "FAILED" or "DO YOU WANT"').fill(pattern);
  await panel.getByRole("button", { name: "start loop" }).click();
  await expect(panel.getByText(instruction, { exact: true })).toBeVisible();
  await expect(panel).toContainText(`on "${pattern}"`);
  await expect(panel.getByRole("button", { name: "pause" })).toBeVisible();

  await panel.getByRole("button", { name: "pause" }).click();
  await expect(panel.getByRole("button", { name: "resume" })).toBeVisible();
  await panel.getByRole("button", { name: "resume" }).click();
  await expect(panel.getByRole("button", { name: "pause" })).toBeVisible();

  await page.reload();
  const restoredPanel = page.locator(".react-flow__node-panel [data-panel='loops']").first();
  await expect(restoredPanel.getByText(instruction, { exact: true })).toBeVisible();
  await restoredPanel.getByRole("button", { name: "delete" }).click();
  await expect(restoredPanel.getByText(instruction, { exact: true })).toHaveCount(0);
});

test("panel chrome minimizes, restores, and closes with accessible controls", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Inbox to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel").filter({ has: page.locator("[data-panel='inbox']") }).first();
  await expect(panel).toBeVisible();
  // Activate native titlebar controls by keyboard even before the chrome has
  // been revealed by selection.
  const minimize = panel.getByRole("button", { name: "Minimize panel" });
  await minimize.press("Enter");
  await expect(panel.locator(".nodrag.nowheel")).toBeHidden();
  const expand = panel.getByRole("button", { name: "Expand panel" });
  await expand.press("Enter");
  await expect(expand).toBeVisible();
  await expand.focus();
  await page.keyboard.press("Space");
  await expect(panel.locator(".nodrag.nowheel")).toBeVisible();
  const original = await panel.boundingBox();
  const maximize = panel.getByRole("button", { name: "Maximize panel" });
  await maximize.press("Enter");
  await expect(panel.getByRole("button", { name: "Restore panel size" })).toBeVisible();
  await expect.poll(async () => {
    const rect = await panel.boundingBox();
    return rect!.width * rect!.height;
  }).toBeGreaterThan(original!.width * original!.height * 2);
  const restore = panel.getByRole("button", { name: "Restore panel size" });
  await restore.press("Enter");
  await expect(panel.getByRole("button", { name: "Maximize panel" })).toBeVisible();
  await expect.poll(async () => {
    const rect = await panel.boundingBox();
    return Math.abs(rect!.width - original!.width) + Math.abs(rect!.height - original!.height);
  }).toBeLessThan(6);
  const restored = await panel.boundingBox();
  expect(Math.abs(restored!.width - original!.width)).toBeLessThan(3);
  expect(Math.abs(restored!.height - original!.height)).toBeLessThan(3);
  const close = panel.getByRole("button", { name: "Close panel" });
  await close.press("Enter");
  await expect(panel).toBeHidden();
});

test("bottom Files opens Obsidian and Code Editor opens the repo explorer", async ({ page }) => {
  await boot(page);
  const filesButton = page.locator("button[title='Files — open your Obsidian vault']");
  await expect(filesButton).toBeVisible();
  await filesButton.click();
  await expect(page.locator(".react-flow__node-panel [data-panel='vault']").first()).toBeVisible();
  await page.locator("button[title='Code Editor — open the workspace file tree and code viewer']").click();
  await expect(page.locator(".react-flow__node-panel [data-panel='explorer']").first()).toBeVisible();
  await expect(page.getByLabel("1 open code editor")).toBeVisible();
});

test("bottom dock shortcuts reveal labels on hover and focus without widening at rest", async ({ page }) => {
  await boot(page);
  await page.setViewportSize({ width: 1024, height: 768 });
  const terminal = page.locator(".cv-bottom-dock-actions button[title^='Terminal']");
  const label = terminal.locator(".cv-bottom-dock-label");
  await expect(label).toHaveCSS("opacity", "0");
  await terminal.scrollIntoViewIfNeeded();
  await terminal.hover();
  await expect(label).toHaveText("Terminal");
  await expect.poll(() => label.evaluate((el) => Number(getComputedStyle(el).opacity))).toBeGreaterThan(0.9);
  await expect.poll(() => terminal.evaluate((el) => Number.parseFloat(getComputedStyle(el).width))).toBeGreaterThan(32);
  await page.locator(".react-flow__pane").first().hover({ position: { x: 200, y: 200 } });
  await expect(label).toHaveCSS("opacity", "0");
});

test("double-click empty canvas opens the spawn chooser (spawn-at-click)", async ({ page }) => {
  await boot(page);
  const pane = page.locator(".react-flow__pane").first();
  const bounds = await pane.boundingBox();
  const nodeBoxes = await Promise.all((await page.locator(".react-flow__node").all()).map((n) => n.boundingBox()));
  const candidates = [
    [0.78, 0.78], [0.78, 0.58], [0.62, 0.78], [0.38, 0.78], [0.78, 0.35],
    [0.58, 0.58], [0.38, 0.58], [0.62, 0.35], [0.38, 0.35], [0.5, 0.78],
  ];
  const point = candidates.map(([rx, ry]) => ({ x: bounds!.x + bounds!.width * rx, y: bounds!.y + bounds!.height * ry }))
    .find((p) => !nodeBoxes.some((b) => b && p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height));
  expect(point, "find an unobstructed point on the canvas").toBeTruthy();
  await page.mouse.dblclick(point!.x, point!.y);
  await expect(page.locator("text=Spawn an agent")).toBeVisible({ timeout: 8_000 });
});

test("panel card drags to a new position", async ({ page }) => {
  await boot(page);
  await page.locator("button[title*='your real vault']").first().click();
  const node = page.locator(".react-flow__node-panel").first();
  await expect(node).toBeVisible({ timeout: 8_000 });
  const before = await node.boundingBox();
  // Drag from the actual titlebar target, clear of the invisible resize strip
  // and the panel chrome buttons. Deriving the point from the handle avoids
  // assuming the panel's screen-space titlebar height at every zoom level.
  const handle = await node.locator("[data-panel-drag-handle]").boundingBox();
  expect(handle).not.toBeNull();
  const start = { x: handle!.x + Math.min(80, handle!.width / 2), y: handle!.y + handle!.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 14, start.y + 10, { steps: 2 });
  await expect(node.locator(":scope > .glass-panel")).toHaveCSS("animation-name", "cv-card-grab");
  await page.mouse.move(start.x + 140, start.y + 40, { steps: 14 });
  await page.mouse.up();
  await expect.poll(async () => {
    const after = await node.boundingBox();
    return Math.abs(after!.x - before!.x);
  }).toBeGreaterThan(40);
});

test("alignment snap aligns card edges only when enabled and survives reload", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Inbox to canvas" }).click();
  await expect(dock).toBeHidden();
  const inbox = page.locator('.react-flow__node[data-id="panel-inbox"]');
  await expect(inbox).toBeVisible();
  const inboxStart = await inbox.boundingBox();
  expect(inboxStart).not.toBeNull();
  // Place the target where its title bar does not overlap Obsidian's.
  await page.mouse.move(inboxStart!.x + inboxStart!.width / 2, inboxStart!.y + 12);
  await page.mouse.down();
  await page.mouse.move(inboxStart!.x + inboxStart!.width / 2 + 420, inboxStart!.y + 52, { steps: 12 });
  await page.mouse.up();
  await expect.poll(async () => (await inbox.boundingBox())!.x).toBeGreaterThan(inboxStart!.x + 350);
  await page.locator("button[title='Files — open your Obsidian vault']").click();
  const vault = page.locator('.react-flow__node[data-id="panel-vault"]');
  await expect(vault).toBeVisible();

  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  const snap = settings.getByRole("button", { name: "Alignment snap off" });
  await expect(snap).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("cv-snap-align"))).not.toBe("true");
  const settingsNode = page.locator('.react-flow__node[data-id="panel-settings"]');
  const dismissSettings = async () => {
    await settingsNode.click({ position: { x: 90, y: 18 } });
    await expect(settingsNode).toHaveClass(/selected/);
    await settingsNode.locator("button[title='Close panel']").click();
    await expect(settingsNode).toHaveCount(0);
  };
  const dropVaultNearTop = async (gap: number) => {
    const source = await vault.boundingBox();
    const target = await inbox.boundingBox();
    expect(source).not.toBeNull();
    expect(target).not.toBeNull();
    const start = { x: source!.x + source!.width / 2, y: source!.y + 12 };
    const end = { x: start.x, y: start.y + target!.y - source!.y - gap };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    // Cross the drag threshold, then return to the same x so short alignment
    // corrections remain a real pointer drag.
    await page.mouse.move(start.x + 18, start.y, { steps: 3 });
    await page.mouse.move(start.x, start.y, { steps: 3 });
    await page.mouse.move(end.x, end.y, { steps: 8 });
    await page.mouse.up();
  };

  await dismissSettings();
  await dropVaultNearTop(2);
  await expect.poll(async () => {
    const a = await inbox.boundingBox();
    const b = await vault.boundingBox();
    return Math.abs(a!.y - b!.y);
  }).toBeGreaterThan(1);
  await expect.poll(async () => {
    const a = await inbox.boundingBox();
    const b = await vault.boundingBox();
    return Math.abs(a!.y - b!.y);
  }).toBeLessThan(5);

  await page.locator("button[title='Settings']").click();
  const enabledSettings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await enabledSettings.getByRole("button", { name: "Alignment snap off" }).click();
  await expect(enabledSettings.getByRole("button", { name: "Alignment snap on", pressed: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-snap-align"))).toBe("true");
  await dismissSettings();

  await dropVaultNearTop(2);
  await expect.poll(async () => {
    const a = await inbox.boundingBox();
    const b = await vault.boundingBox();
    return Math.abs(a!.y - b!.y);
  }).toBeLessThan(3);

  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const restored = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(restored.getByRole("button", { name: "Alignment snap on", pressed: true })).toBeVisible();
});

test("gather pulls loose cards into a group", async ({ page }) => {
  await boot(page);
  // Add two windows from the library so this exercises the same mixed-panel
  // gather path users rely on; a single spawnable terminal can legitimately
  // be considered already grouped by fixture/workspace state.
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Inbox to canvas" }).click();
  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const inboxId = await page.locator(".react-flow__node-panel").filter({ has: page.locator("[data-panel='inbox']") }).getAttribute("data-id");
  const artifactsId = await page.locator(".react-flow__node-panel").filter({ has: page.locator("[data-panel='artifacts']") }).getAttribute("data-id");
  expect(inboxId).toBeTruthy();
  expect(artifactsId).toBeTruthy();
  const readPositions = () => page.evaluate(() => JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}").main ?? {});
  const before = await readPositions();
  const beforeInbox = before[inboxId!];
  const beforeArtifacts = before[artifactsId!];

  // Gather must move real cards, create a containing group, and expose undo.
  // It is not enough for the button to avoid throwing or preserve node count.
  const undo = page.locator("button[title*='Undo grouping']").first();
  const canvasButtons = page.locator("button[title*='Gather']");
  await canvasButtons.first().click();
  await expect(undo).toBeVisible({ timeout: 5_000 });
  await expect(page.locator(".react-flow__node-shape")).toHaveCount(1);
  await expect.poll(async () => {
    const positions = await readPositions();
    return JSON.stringify([positions[inboxId!]?.x, positions[inboxId!]?.y, positions[artifactsId!]?.x, positions[artifactsId!]?.y]);
  }).not.toBe(JSON.stringify([beforeInbox.x, beforeInbox.y, beforeArtifacts.x, beforeArtifacts.y]));
  await undo.click();
  await expect(page.locator(".react-flow__node-shape")).toHaveCount(0);
  await expect.poll(async () => {
    const positions = await readPositions();
    return JSON.stringify([positions[inboxId!]?.x, positions[inboxId!]?.y, positions[artifactsId!]?.x, positions[artifactsId!]?.y]);
  }).toBe(JSON.stringify([beforeInbox.x, beforeInbox.y, beforeArtifacts.x, beforeArtifacts.y]));
});

test("panel card resizing from the top-left keeps the resized origin instead of snapping back", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Files — open your Obsidian vault']").click();
  const panelNode = page.locator(".react-flow__node-panel").first();
  await expect(panelNode).toBeVisible({ timeout: 8_000 });
  const panelId = await panelNode.getAttribute("data-id");
  expect(panelId).toBeTruthy();
  const beforeStore = await page.evaluate((id) => JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}").main?.[id], panelId);
  expect(beforeStore).toBeTruthy();

  // Select the card first — resize affordances are intentionally hidden until then.
  await panelNode.click({ position: { x: 90, y: 18 }, force: true });
  const grip = panelNode.locator(".react-flow__resize-control.handle.top.left");
  await expect(grip).toBeAttached();
  let stableSamples = 0;
  let previousRect = "";
  await expect.poll(async () => {
    const rect = await panelNode.boundingBox();
    const current = rect ? `${rect.x.toFixed(1)}:${rect.y.toFixed(1)}:${rect.width.toFixed(1)}:${rect.height.toFixed(1)}` : "";
    stableSamples = current && current === previousRect ? stableSamples + 1 : 0;
    previousRect = current;
    return stableSamples;
  }, { intervals: [100, 100, 100, 100, 100, 100], timeout: 3_000 }).toBeGreaterThanOrEqual(4);
  const beforeRect = await panelNode.boundingBox();
  const handle = await grip.boundingBox();
  expect(beforeRect).not.toBeNull();
  expect(handle).not.toBeNull();
  await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle!.x + handle!.width / 2 - 70, handle!.y + handle!.height / 2 - 45, { steps: 8 });
  await page.mouse.up();

  // The origin reported by xyflow must survive the store round-trip. Before
  // the fix the width/height changed but x/y stayed at the pre-resize value,
  // so the card visually snapped back and grew toward the bottom/right.
  await expect.poll(async () => page.evaluate((id) => JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}").main?.[id]?.x ?? 999999, panelId)).toBeLessThan(beforeStore.x - 20);
  await expect.poll(async () => page.evaluate((id) => JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}").main?.[id]?.y ?? 999999, panelId)).toBeLessThan(beforeStore.y - 12);
  await expect.poll(async () => page.evaluate((id) => JSON.parse(localStorage.getItem("cv-panelnodes") ?? "{}").main?.[id]?.w ?? 0, panelId)).toBeGreaterThan(beforeStore.w + 20);
  const afterRect = await panelNode.boundingBox();
  expect(afterRect).not.toBeNull();
  expect(afterRect!.x).toBeLessThan(beforeRect!.x - 20);
  expect(afterRect!.y).toBeLessThan(beforeRect!.y - 12);
});

test("Tools Pause all freezes every board PTY and Resume all continues them", async ({ page }) => {
  const { repo } = await boot(page);
  const markers = [resolve(repo, "pause-all-one.log"), resolve(repo, "pause-all-two.log")];
  markers.forEach((path) => writeFileSync(path, ""));

  for (let i = 0; i < markers.length; i++) {
    await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
    const card = page.locator(".agent-card").nth(i);
    await expect(card).toBeVisible({ timeout: 8_000 });
    const steering = card.getByTestId("agent-steering-input");
    await steering.fill(`while true; do printf x >> '${markers[i]}'; sleep 0.05; done`);
    await steering.press("Enter");
    await expect.poll(() => statSync(markers[i]).size, { timeout: 8_000 }).toBeGreaterThan(0);
  }

  const openTools = async () => {
    await page.locator("button[title^='Tools —']").click();
    return page.getByRole("dialog", { name: "Tools panel" });
  };
  let tools = await openTools();
  await tools.getByRole("button", { name: "Pause all" }).click();
  // Allow any in-flight `sleep` child to return; then both shell-parent
  // processes must remain stopped across a sustained observation window.
  await page.waitForTimeout(500);
  const pausedSizes = markers.map((path) => statSync(path).size);
  await page.waitForTimeout(650);
  expect(markers.map((path) => statSync(path).size)).toEqual(pausedSizes);

  await tools.getByRole("button", { name: "Resume all" }).click();
  for (let i = 0; i < markers.length; i++) {
    await expect.poll(() => statSync(markers[i]).size, { timeout: 5_000 }).toBeGreaterThan(pausedSizes[i]);
  }
});
