import { test, expect } from "./fixtures.mjs";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import WebSocket from "ws";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function savedPosition(port: number, token: string, nodeId: string): Promise<[number, number]> {
  return new Promise((resolvePosition, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error("daemon snapshot did not include the pinned note position"));
    }, 5_000);
    ws.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    ws.on("message", (raw) => {
      let message: { type?: string; layout?: Record<string, [number, number]> };
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.type !== "snapshot") return;
      clearTimeout(timeout);
      ws.close();
      const position = message.layout?.[nodeId];
      if (!position) reject(new Error(`snapshot is missing node ${nodeId}`));
      else resolvePosition(position);
    });
  });
}

async function boot(page: import("@playwright/test").Page, captureObsidian = false, vaultDir?: string) {
  const { port, token, vault, repo } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vaultDir ?? vault);
  if (captureObsidian) {
    await page.addInitScript(() => {
      const win = window as Window & { __obsidianOpenUri?: string };
      win.__obsidianOpenUri = undefined;
      window.open = (url) => {
        win.__obsidianOpenUri = String(url);
        return null;
      };
    });
  }
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault, repo };
}

test("Add to Board: popover closes, live note window appears, survives reload", async ({ page }) => {
  await boot(page);
  // Open the vault panel and create a note with formatted content.
  await page.locator("button[title*='your real vault']").first().click();
  await page.locator("button", { hasText: "+ note" }).first().click();
  const name = `e2e-persist-${Date.now()}`;
  const input = page.locator("input[placeholder='folder/note name']").first();
  await input.fill(name);
  await input.press("Enter");
  await page.getByRole("button", { name: "Source" }).click();
  const source = page.locator("textarea").last();
  await source.fill(`# ${name}\n\n**persistent bold** body with [[Missing target]].`);
  await page.getByRole("button", { name: /save to vault/ }).click();

  // The act under audit: Add to Board.
  const add = page.locator("button", { hasText: "Add to Board" }).first();
  await expect(add).toBeVisible({ timeout: 8_000 });
  await add.click();

  // 1. The source popover/panel closes — not both lingering.
  await expect(page.locator(".react-flow__node-panel [data-panel='vault']")).toHaveCount(0, { timeout: 8_000 });
  // 2. A live interactive canvas window appears, rendering formatted content
  //    (bold → <strong>, wikilink → interactive anchor) — not a static dump.
  const noteWindow = page.locator(".react-flow__node-md").filter({ hasText: name });
  await expect(noteWindow).toBeVisible({ timeout: 8_000 });
  await expect(noteWindow.locator("strong", { hasText: "persistent bold" })).toBeVisible();
  await expect(noteWindow.locator('a[title="Missing target (not created yet)"]')).toBeVisible();

  // Record the persisted board coordinates (not screen pixels, which change
  // when fitView chooses a different camera framing after reload).
  const nodeId = await noteWindow.getAttribute("data-id");
  expect(nodeId).toBeTruthy();
  const { port, token } = stack();
  const before = await savedPosition(port, token, nodeId!);

  // 3. Reload — the live window must persist (board membership, position,
  //    and re-hydrated live content from the vault).
  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  const restored = page.locator(".react-flow__node-md").filter({ hasText: name });
  await expect(restored, "md note window must survive a reload").toBeVisible({ timeout: 10_000 });
  await expect(restored.locator("strong", { hasText: "persistent bold" }), "live content must re-hydrate after reload").toBeVisible({ timeout: 10_000 });
  await expect(restored).toHaveAttribute("data-id", nodeId!);
  const after = await savedPosition(port, token, nodeId!);
  expect(after[0], `board x changed ${before[0]} → ${after[0]}`).toBe(before[0]);
  expect(after[1], `board y changed ${before[1]} → ${after[1]}`).toBe(before[1]);
});

test("reader hands off the active note to the official Obsidian app URI", async ({ page }) => {
  const { vault } = stack();
  // Use a fresh nested vault. Other specs can still flush delayed vault events
  // for the shared root after they finish; a distinct mounted dir keeps those
  // broadcasts out of this assertion without weakening the product path.
  const isolated = join(vault, `obsidian-handoff-${Date.now()}`);
  mkdirSync(isolated, { recursive: true });
  writeFileSync(join(isolated, "Official handoff.md"), "# Official handoff\n\nOpen me in Obsidian.\n");
  await boot(page, true, isolated);
  await page.locator("button[title*='your real vault']").first().click();
  await page.locator(".react-flow__node[data-id='panel-vault'] .vault-file", { hasText: "Official handoff" }).first().click();
  const handoff = page.locator("button", { hasText: "Obsidian" }).first();
  await expect(handoff).toBeVisible({ timeout: 8_000 });
  await handoff.click();
  await expect.poll(async () => page.evaluate(() => (window as Window & { __obsidianOpenUri?: string }).__obsidianOpenUri)).toBe(
    `obsidian://open?path=${encodeURIComponent(`${isolated}/Official handoff.md`)}`,
  );
});

test("vault menus close predictably and an open panel refits when the window shrinks", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 841 });
  await boot(page);
  await page.locator("button[title*='your real vault']").first().click();
  const panel = page.locator(".react-flow__node[data-id='panel-vault']");
  await expect(panel).toBeVisible({ timeout: 8_000 });

  const menuButton = page.locator("button[title*='vault menu']").first();
  const followItem = page.locator(".vp-menuitem", { hasText: "Follow Obsidian note changes" });
  await menuButton.click();
  await expect(followItem).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(followItem).toHaveCount(0);

  await menuButton.click();
  await expect(followItem).toBeVisible();
  const panelBox = await panel.boundingBox();
  expect(panelBox).toBeTruthy();
  await page.mouse.click(panelBox!.x + panelBox!.width / 2, panelBox!.y + panelBox!.height - 12);
  await expect(followItem).toHaveCount(0);

  const before = await panel.boundingBox();
  expect(before).toBeTruthy();
  await page.setViewportSize({ width: 884, height: 459 });
  await expect.poll(async () => {
    const box = await panel.boundingBox();
    return Boolean(box && box.width < before!.width && box.height < before!.height && box.y + box.height <= 459);
  }, { timeout: 5_000 }).toBe(true);
  const after = await panel.boundingBox();
  expect(after).toBeTruthy();
  expect(after!.width).toBeLessThan(before!.width);
  expect(after!.height).toBeLessThan(before!.height);
  expect(after!.y + after!.height).toBeLessThanOrEqual(459);

  const minimap = page.locator(".react-flow__minimap");
  if (await minimap.isVisible()) {
    const mm = await minimap.boundingBox();
    expect(mm).toBeTruthy();
    const overlapX = Math.max(0, Math.min(after!.x + after!.width, mm!.x + mm!.width) - Math.max(after!.x, mm!.x));
    const overlapY = Math.max(0, Math.min(after!.y + after!.height, mm!.y + mm!.height) - Math.max(after!.y, mm!.y));
    expect(overlapX * overlapY).toBe(0);
  }
});

test("Canvas Bridge installs, reads official plugin state and queues note commands", async ({ page }) => {
  const { vault } = stack();
  const isolated = join(vault, `obsidian-bridge-${Date.now()}`);
  mkdirSync(isolated, { recursive: true });
  writeFileSync(join(isolated, "Bridge target.md"), "# Bridge target\n\nOpen through the plugin channel.\n");
  await boot(page, true, isolated);
  await page.locator("button[title*='your real vault']").first().click();

  const status = page.getByTestId("obsidian-bridge-status");
  await expect(status).toContainText("bridge off", { timeout: 8_000 });
  await status.locator("button", { hasText: "install" }).click();

  const pluginDir = join(isolated, ".obsidian", "plugins", "canvas-bridge");
  await expect.poll(() => {
    try {
      return readdirSync(pluginDir).sort().join(",");
    } catch {
      return "";
    }
  }, { timeout: 8_000 }).toContain("main.js");
  await expect(status).toContainText("enable in Obsidian", { timeout: 8_000 });

  // Simulate what the plugin writes when it is enabled inside the official
  // app: heartbeat, active note and real metadata-cache links. The product
  // path under test is Canvas's installer/status/command transport.
  writeFileSync(join(pluginDir, "bridge-state.json"), JSON.stringify({
    protocol: 1,
    activeFile: "Bridge target.md",
    heartbeatAt: new Date().toISOString(),
    reason: "heartbeat",
  }));
  writeFileSync(join(pluginDir, "bridge-graph.json"), JSON.stringify({
    protocol: 1,
    updatedAt: new Date().toISOString(),
    resolvedLinks: { "Bridge target.md": {} },
    unresolvedLinks: {},
  }));
  await expect(status).toContainText("bridge linked", { timeout: 10_000 });
  await expect(status).toContainText("Bridge target", { timeout: 10_000 });
  await status.locator("button", { hasText: "open" }).click();
  await expect(page.locator(".react-flow__node[data-id='panel-vault']")).toContainText("Bridge target", { timeout: 8_000 });

  writeFileSync(join(isolated, "Bridge target.md"), "# Bridge target\n\nUpdated inside official Obsidian.\n");
  writeFileSync(join(pluginDir, "bridge-state.json"), JSON.stringify({
    protocol: 1,
    activeFile: "Bridge target.md",
    heartbeatAt: new Date().toISOString(),
    reason: "vault-modify",
    lastVaultEvent: { kind: "modify", path: "Bridge target.md", at: new Date().toISOString() },
  }));
  await expect(page.locator(".react-flow__node[data-id='panel-vault']")).toContainText("Updated inside official Obsidian", { timeout: 10_000 });

  writeFileSync(join(isolated, "Follow target.md"), "# Follow target\n\nOpened automatically from Obsidian.\n");
  await page.locator("button[title*='vault menu']").first().click();
  await page.locator(".vp-menuitem", { hasText: "Follow Obsidian note changes" }).click();
  writeFileSync(join(pluginDir, "bridge-state.json"), JSON.stringify({
    protocol: 1,
    activeFile: "Follow target.md",
    heartbeatAt: new Date().toISOString(),
    reason: "file-open",
  }));
  await expect(page.locator(".react-flow__node[data-id='panel-vault']")).toContainText("Opened automatically from Obsidian", { timeout: 10_000 });

  await page.locator(".react-flow__node[data-id='panel-vault'] .vault-file", { hasText: "Bridge target" }).first().click();
  const handoff = page.locator("button", { hasText: "Obsidian" }).first();
  await expect(handoff).toBeVisible({ timeout: 8_000 });
  await handoff.click();

  const inbox = join(pluginDir, "inbox");
  await expect.poll(() => {
    try {
      return readdirSync(inbox).filter((name) => name.endsWith(".json")).map((name) => {
        const command = JSON.parse(readFileSync(join(inbox, name), "utf8"));
        return `${command.type}:${command.path}`;
      }).join(",");
    } catch {
      return "";
    }
  }, { timeout: 8_000 }).toContain("open_note:Bridge target.md");
  await expect.poll(async () => page.evaluate(() => (window as Window & { __obsidianOpenUri?: string }).__obsidianOpenUri)).toBeUndefined();
});

test("Artifacts can opt into vault search and open notes without losing a dirty editor", async ({ page }) => {
  const dir = join(stack().vault, `artifact-vault-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "First.md"), "# First\n\nfirst-marker");
  writeFileSync(join(dir, "Second.md"), "# Second\n\nsecond-marker");
  await boot(page, false, dir);
  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const library = page.locator(".react-flow__node-panel [data-panel=artifacts]").first();
  const search = library.getByPlaceholder("Search artifacts and board notes");
  await search.fill("first-marker");
  const include = library.getByRole("button", { name: "Obsidian", exact: true });
  await expect(include).toHaveAttribute("aria-pressed", "false");
  await include.click();
  const results = library.getByRole("region", { name: "Obsidian matches" });
  await results.getByTitle("First.md").click();
  const vault = page.locator(".react-flow__node[data-id=panel-vault]");
  await expect(vault.getByText("first-marker", { exact: true })).toBeVisible();
  await vault.getByRole("button", { name: "Source" }).click();
  await vault.locator("textarea").last().fill("unsaved changes");
  const focusLibrary = async () => {
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("button", { name: "Go to Artifacts on canvas" }).click();
  };
  await focusLibrary();
  await search.fill("second-marker");
  await expect(results.getByTitle("First.md")).toHaveCount(0);
  await results.getByTitle("Second.md").click();
  await expect(vault.locator("textarea").last()).toHaveValue(/second-marker/);
  expect(readFileSync(join(dir, "First.md"), "utf8")).toBe("unsaved changes");
  await focusLibrary();
  await include.click();
  await expect(results).toHaveCount(0);
});
