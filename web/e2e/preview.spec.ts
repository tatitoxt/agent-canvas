import { execFileSync } from "node:child_process";
import { expect, test } from "./fixtures.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import WebSocket from "ws";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault, repo } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault, repo };
}

type ControlMessage = { type?: string; name?: string; agent_id?: string };

function nextJsonMessage(ws: WebSocket, predicate: (msg: ControlMessage) => boolean, timeoutMs = 5_000): Promise<ControlMessage> {
  return new Promise((resolveMessage, reject) => {
    const timer = setTimeout(() => finish(new Error("timed out waiting for canvasd message")), timeoutMs);
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(data.toString()) as ControlMessage;
        if (predicate(msg)) finish(null, msg);
      } catch { /* binary PTY frames are not control JSON */ }
    };
    const finish = (error: Error | null, msg?: ControlMessage) => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      if (error) reject(error);
      else resolveMessage(msg!);
    };
    ws.on("message", onMessage);
  });
}

async function spawnPreviewAgent(port: number, token: string, name: string, url: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise<void>((resolveOpen, reject) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ cmd: "authenticate", token }));
  await nextJsonMessage(ws, (msg) => msg.type === "snapshot");
  const command = `amp --fixture-preview ${url}`;
  ws.send(JSON.stringify({
    cmd: "spawn_agent",
    name,
    command,
    cwd: ".",
    workspace_id: null,
    permission: "auto",
    board_id: "main",
    account_id: null,
    initial_input: null,
  }));
  const spawned = await nextJsonMessage(ws, (msg) => msg.type === "spawned" && msg.name === name);
  ws.close();
  return spawned.agent_id!;
}

test("agent localhost output opens a preview that can be sent back for review", async ({ page }, info) => {
  const { port, token, repo } = await boot(page);
  const name = `preview-e2e-${Date.now()}`;
  const previewPort = 5700 + (Date.now() % 500);
  const url = `http://localhost:${previewPort}/`;
  const agentId = await spawnPreviewAgent(port, token, name, url);

  const agent = page.locator(".agent-card").filter({ hasText: name });
  await expect(agent).toBeVisible({ timeout: 10_000 });
  const openPreview = agent.getByRole("button", { name: `Open preview — ${url}` });
  await expect(openPreview).toBeVisible({ timeout: 8_000 });
  await openPreview.evaluate((element: HTMLButtonElement) => element.click());

  const web = page.locator(".react-flow__node[data-id^='web-']").filter({ hasText: url }).last();
  await expect(web).toBeVisible({ timeout: 5_000 });
  await openPreview.evaluate((element: HTMLButtonElement) => element.click());
  await expect(page.locator(".react-flow__node[data-id^='web-']").filter({ hasText: url })).toHaveCount(1);

  await page.getByTitle("Terminal — spawn a plain shell", { exact: true }).first().click();
  await expect(page.locator(".agent-card")).toHaveCount(2);
  await web.getByRole("button", { name: "send page to agent" }).evaluate((element: HTMLButtonElement) => element.click());
  const menu = page.getByRole("menu", { name: "Send page to agent" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveCount(1);
  await menu.getByRole("menuitem", { name: new RegExp(name) }).evaluate((element: HTMLButtonElement) => element.click());
  const delivery = page.getByRole("dialog", { name: "Confirm delivery" });
  await expect(delivery).toBeVisible();
  await expect(delivery).toContainText("web preview");
  await expect(delivery).toContainText(name);
  await expect(delivery).toContainText(url);
  await expect(delivery).toContainText("bytes");
  await expect(delivery).toContainText("navigation:");
  await expect(delivery).toContainText("region: not included");
  await expect(delivery).toContainText("element/DOM: not included");
  await expect(delivery).toContainText("screenshot: not captured");
  await expect(delivery.getByTestId("delivery-payload-preview")).toContainText("Review this web preview");
  await delivery.screenshot({ path: info.outputPath("delivery-confirm.png") });
  await delivery.getByRole("button", { name: "Cancel" }).click();
  await expect(delivery).toHaveCount(0);
  const previewInputCount = () => Number(execFileSync("python3", ["-c", `
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    print(db.execute("SELECT COUNT(*) FROM thread_events te JOIN agent_threads at ON at.thread_id=te.thread_id WHERE at.agent_id=? AND te.kind='operator_input' AND te.body LIKE '%Review this web preview%'",(sys.argv[2],)).fetchone()[0])
`, resolve(repo, ".canvas", "board.db"), agentId]).toString().trim());
  expect(previewInputCount()).toBe(0);
  await web.getByRole("button", { name: "send page to agent" }).evaluate((element: HTMLButtonElement) => element.click());
  await menu.getByRole("menuitem", { name: new RegExp(name) }).evaluate((element: HTMLButtonElement) => element.click());
  await expect(delivery).toBeVisible();
  await delivery.getByRole("button", { name: "Send preview" }).click();
  await expect(delivery).toHaveCount(0);
  await expect.poll(previewInputCount, { timeout: 5_000 }).toBe(1);
  await expect(page.locator(".glass-pill").filter({ hasText: `preview queued for ${name}` }).last()).toBeVisible({ timeout: 5_000 });

  await agent.locator("[title='Open terminal']").evaluate((element: HTMLButtonElement) => element.click());
  const terminalRows = page.locator(".terminal-drawer .xterm-rows").first();
  await expect(terminalRows).toContainText("Review this web preview opened in Canvas", { timeout: 8_000 });
  await expect(terminalRows).toContainText(`\"url\":\"${url}\"`, { timeout: 8_000 });
});

test("annotate a scrolled localhost preview, cancel replacement, send and clear", async ({ page }, info) => {
  const { createServer } = await import("node:http");
  const server = createServer((_, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<body style="margin:0;font:18px system-ui;background:#eef2f5"><div style="height:150px">Overview</div><main style="padding:30px;height:1200px;background:#143148;color:white"><h1>Activity</h1>Recent changes</main>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port, token } = await boot(page);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    const url = `http://127.0.0.1:${address.port}/`;
    const name = "region-" + Date.now();
    await spawnPreviewAgent(port, token, name, url);
    const agent = page.locator(".agent-card").filter({ hasText: name });
    await agent.getByTestId("agent-card-header").click();
    await agent.getByTitle(`Open preview — ${url}`).click();
    const web = page.locator(".react-flow__node[data-id^='web-']").filter({ hasText: url });
    const frame = web.frameLocator("iframe");
    await frame.locator("main").evaluate(el => el.scrollIntoView());
    await expect(frame.locator("h1")).toBeInViewport();
    await web.locator(".glass-panel > div").filter({ hasText: url }).first().click();
    const initialWidth = (await web.boundingBox())!.width;
    await page.getByTitle("Zoom out", { exact: true }).click();
    await expect.poll(async () => (await web.boundingBox())!.width).toBeLessThan(initialWidth - 10);
    await web.getByTitle("annotate region").click();
    const capturedWidth = await web.locator("iframe").evaluate(el => el.clientWidth);
    const surface = web.getByLabel("Draw preview region");
    // Wait for the animated canvas zoom to settle before sampling screen coordinates.
    await surface.hover({ trial: true });
    const box = (await surface.boundingBox())!;
    await page.mouse.move(box.x + box.width * .65, box.y + box.height * .45);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * .04, box.y + box.height * .08, { steps: 5 });
    await page.mouse.up();
    await web.getByLabel("Region comment").fill("Check heading alignment");
    await web.getByRole("button", { name: "Save", exact: true }).click();
    const region = web.getByTestId("preview-region");
    expect((await region.boundingBox())!.width / box.width).toBeCloseTo(.61, 2);
    await web.getByTitle("replace region").click();
    await page.keyboard.press("Escape");
    await expect(web.getByText(/Annotated region.*Check heading/)).toBeVisible();
    const grip = (await web.locator(".react-flow__resize-control.handle.bottom.right").boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 90, grip.y + 60, { steps: 8 });
    await page.mouse.up();
    const resized = (await web.locator("iframe").boundingBox())!;
    expect(resized.width).toBeGreaterThan(box.width + 30);
    expect((await region.boundingBox())!.width / resized.width).toBeCloseTo(.61, 2);
    await web.screenshot({ path: info.outputPath("region.png") });
    await web.getByTitle("send page to agent").click();
    await web.getByRole("menuitem", { name: new RegExp(name) }).click();
    const delivery = page.getByRole("dialog", { name: "Confirm delivery" });
    await expect(delivery).toContainText("region: x");
    await delivery.getByRole("button", { name: "Send preview" }).click();
    await web.getByRole("button", { name: "Clear", exact: true }).click();
    await expect(region).toHaveCount(0);
    await agent.locator("[title='Open terminal']").evaluate((el: HTMLButtonElement) => el.click());
    const rows = page.locator(".terminal-drawer .xterm-rows").first();
    await expect(rows).toContainText('"comment":"Check heading alignment"');
    await expect(rows).toContainText(`"viewport":{"width":${capturedWidth},`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("grab a cross-origin preview element with explicit coordinate-only fallback", async ({ page }) => {
  test.setTimeout(60_000);
  const { createServer } = await import("node:http");
  const server = createServer((_, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<body style="margin:0"><button id="save" style="margin:80px;padding:20px">Save changes</button></body>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port, token } = await boot(page);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    const url = `http://127.0.0.1:${address.port}/`;
    const name = "grab-" + Date.now();
    await spawnPreviewAgent(port, token, name, url);
    const agent = page.locator(".agent-card").filter({ hasText: name });
    await expect(agent).toBeVisible({ timeout: 10_000 });
    await agent.getByTitle(`Open preview — ${url}`).evaluate((element: HTMLButtonElement) => element.click());
    const web = page.locator(".react-flow__node[data-id^='web-']").filter({ hasText: url });
    await expect(web).toBeVisible();
    await expect(web.frameLocator("iframe").getByRole("button", { name: "Save changes" })).toBeVisible({ timeout: 8_000 });
    await web.locator(".glass-panel > div").filter({ hasText: url }).first().click();
    await web.getByTitle("grab element").click();
    const surface = web.getByLabel("Grab preview element");
    await expect(surface).toBeVisible();
    const box = (await surface.boundingBox())!;
    await page.mouse.click(box.x + box.width * .28, box.y + box.height * .3);
    await expect(web.getByText("DOM blocked · point only")).toBeVisible();
    await web.getByLabel("Element comment").fill("Inspect the save button");
    await web.getByRole("button", { name: "Save", exact: true }).click();
    await expect(web.getByTestId("preview-grab-marker")).toBeVisible();
    await expect(web.getByText(/Grabbed point.*Inspect the save button/)).toBeVisible();
    await web.getByTitle("send page to agent").click();
    await web.getByRole("menuitem", { name: new RegExp(name) }).click();
    const delivery = page.getByRole("dialog", { name: "Confirm delivery" });
    await expect(delivery).toContainText("coordinate only · cross-origin DOM blocked");
    await delivery.getByRole("button", { name: "Send preview" }).click();
    await agent.locator("[title='Open terminal']").evaluate((el: HTMLButtonElement) => el.click());
    const rows = page.locator(".terminal-drawer .xterm-rows").first();
    await expect(rows).toContainText('"domAccess":"cross-origin-blocked"', { timeout: 8_000 });
    await expect(rows).toContainText('"comment":"Inspect the save button"');
    await expect(rows).toContainText("same-origin policy");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("grab a same-origin preview element with structured DOM context", async ({ page }) => {
  test.setTimeout(60_000);
  const { port, token } = await boot(page);
  const url = `http://127.0.0.1:${port}/favicon.svg`;
  const name = "grab-same-" + Date.now();
  await spawnPreviewAgent(port, token, name, "http://localhost:5081/");
  const agent = page.locator(".agent-card").filter({ hasText: name });
  await expect(agent).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("button", { name: "Open a page" }).click();
  await page.getByPlaceholder("address — example.com or localhost:3000").fill(url);
  await page.keyboard.press("Enter");
  const web = page.locator(".react-flow__node[data-id^='web-']").filter({ hasText: url });
  await expect(web).toBeVisible({ timeout: 5_000 });
  await web.locator(".glass-panel > div").filter({ hasText: url }).first().click();
  await web.getByTitle("grab element").click();
  const surface = web.getByLabel("Grab preview element");
  const box = (await surface.boundingBox())!;
  await page.mouse.click(box.x + box.width * .5, box.y + box.height * .5);
  await expect(web.getByTestId("preview-grab-element")).toBeVisible({ timeout: 5_000 });
  await web.getByLabel("Element comment").fill("Check the mark");
  await web.getByRole("button", { name: "Save", exact: true }).click();
  await web.getByTitle("send page to agent").click();
  await web.getByRole("menuitem", { name: new RegExp(name) }).click();
  const delivery = page.getByRole("dialog", { name: "Confirm delivery" });
  await expect(delivery).toContainText("same-origin DOM");
  await delivery.getByRole("button", { name: "Send preview" }).click();
  await agent.locator("[title='Open terminal']").evaluate((el: HTMLButtonElement) => el.click());
  const rows = page.locator(".terminal-drawer .xterm-rows").first();
  await expect(rows).toContainText('"domAccess":"same-origin"', { timeout: 8_000 });
  await expect(rows).toContainText('"comment":"Check the mark"');
  await expect(rows).toContainText('"selector"');
});

for (const kind of ["note", "artifact"] as const) {
  test(`review a saved ${kind} through the selected chat PTY`, async ({ page }, info) => {
    const name = "review-" + Date.now();
    const title = "Scope-" + Date.now();
    const body = "Focus on the heading";
    if (kind === "note") {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(resolve(stack().vault, title + ".md"), body);
    }
    const { port, token } = await boot(page);
    await spawnPreviewAgent(port, token, name, "http://localhost:5080/");
    const agent = page.locator(".agent-card").filter({ hasText: name });
    await expect(agent).toBeVisible();
    if (kind === "note") {
      await page.locator("button[title*='your real vault']").first().click();
      await page.locator(".vault-file").filter({ hasText: title }).first().click();
      await page.getByTitle("Review saved note with agent").click();
    } else {
      await page.locator("button[title^='Tools —']").click();
      await page.getByRole("button", { name: "Add Artifacts to canvas" }).click();
      const panel = page.locator("[data-panel='artifacts']").first();
      await panel.getByRole("button", { name: "+ new" }).click();
      await panel.getByPlaceholder("title").fill(title);
      await panel.getByPlaceholder("contents (optional)").fill(body);
      await panel.getByRole("button", { name: "create" }).click();
      await panel.getByText(title, { exact: true }).first().click();
      await panel.getByTitle("Review artifact with agent").click();
    }
    const dialog = page.getByRole("dialog", { name: "Review document" });
    const send = dialog.getByRole("button", { name: "Send for review" });
    await expect(send).toBeDisabled();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await page.getByTitle(kind === "note" ? "Review saved note with agent" : "Review artifact with agent").click();
    await expect(send).toBeDisabled();
    await expect(dialog.locator("pre")).toHaveText(body);
    await expect(dialog.locator("h3")).toContainText(title);
    await expect(dialog).toContainText(`Included: ${kind} excerpt`);
    await expect(dialog).toContainText("no screenshot or other attachments");
    await dialog.getByRole("combobox").selectOption({ index: 1 });
    await expect(dialog.locator("option:checked")).toContainText(name);
    await dialog.screenshot({ path: info.outputPath("document.png") });
    await send.click();
    await expect(dialog).toHaveCount(0);
    await agent.locator("[title='Open terminal']").evaluate((el: HTMLButtonElement) => el.click());
    const rows = page.locator(".terminal-drawer .xterm-rows").first();
    await expect(rows).toContainText(`"kind":"${kind}"`);
    await expect(rows).toContainText(`"excerpt":"${body}"`);
  });
}

test("Command Center keeps a separate thread for each chat CLI and restores messages", async ({ page }, info) => {
  const { port, token } = await boot(page);
  const builder = await spawnPreviewAgent(port, token, "Builder", "http://localhost:5021/");
  await spawnPreviewAgent(port, token, "Reviewer", "http://localhost:5022/");
  await page.getByTitle("Terminal — spawn a plain shell", { exact: true }).first().click();
  await page.getByRole("button", { name: "Toggle Command Center dock" }).click();
  const dock = page.getByTestId("command-dock");
  await expect(dock.locator("[data-testid^='command-agent-']")).toHaveCount(3);
  await expect(dock.getByRole("button", { name: /^Chat with/ })).toHaveCount(2);
  const filter = dock.getByLabel("Filter projects and agents");
  // Both agents start with --fixture-preview. Only the name Reviewer should match.
  await filter.fill("Review");
  await expect(dock.getByRole("button", { name: /^Chat with/ })).toHaveCount(1);
  await expect(dock.getByRole("button", { name: "Chat with Reviewer" })).toBeVisible();
  await filter.fill("amp");
  await expect(dock.getByRole("button", { name: /^Chat with/ })).toHaveCount(2);
  await filter.clear();
  const chat = (name: string) => dock.getByRole("button", { name: "Chat with " + name });
  const input = dock.getByRole("textbox", { name: /^Message / });
  await chat("Builder").click();
  await input.focus();
  const composer = input.locator("..");
  await expect(composer).toHaveCSS("outline-style", "none");
  await expect(composer).toHaveCSS("border-radius", "18px");
  const tool = dock.getByTitle("open Builder's terminal");
  const before = await tool.boundingBox();
  await tool.hover();
  await expect(tool).toHaveAccessibleName("Open Builder's terminal");
  expect(await tool.boundingBox()).toEqual(before);
  await input.fill("Review the sidebar spacing");
  const toggle = dock.getByRole("button", { name: /^Toggle .* agents/ }).first();
  await toggle.click();
  await expect(input).toHaveCount(0);
  await toggle.click();
  await chat("Reviewer").click();
  await expect(input).toHaveValue("");
  await input.fill("Check the README");
  await chat("Builder").click();
  await expect(input).toHaveValue("Review the sidebar spacing");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  const log = dock.getByRole("log");
  await expect(log).toContainText("Review the sidebar spacing");
  await expect(log).toContainText("input queued by Canvas");
  await expect(page.locator(".terminal-drawer")).toBeHidden();
  await dock.screenshot({ path: info.outputPath("project-thread.png") });
  await chat("Reviewer").click();
  await expect(input).toHaveValue("Check the README");
  await expect(log).not.toContainText("Review the sidebar spacing");
  await page.reload();
  await chat("Builder").click();
  await expect(log).toContainText("Review the sidebar spacing");
  await expect(log).not.toContainText("Check the README");
  await dock.getByTestId("command-agent-" + builder).getByTitle("open Builder's terminal").click();
  await expect(page.locator(".terminal-drawer .xterm-rows").first()).toContainText("Review the sidebar spacing");
});

test("minimap keyboard navigation pans, zooms and refits without resizing", async ({ page }) => {
  const { port, token } = await boot(page);
  await spawnPreviewAgent(port, token, "Builder", "http://localhost:5021/");
  const nav = page.getByRole("group", { name: "Minimap navigation" });
  const camera = () => page.locator(".react-flow__viewport").evaluate(el => {
    const m = new DOMMatrix(getComputedStyle(el).transform);
    return { x: m.e, y: m.f, zoom: m.a };
  });
  const map = page.locator(".react-flow__minimap");
  const bounds = await map.boundingBox();
  await page.getByRole("button", { name: "Resize minimap" }).press("Tab");
  await expect(nav).toBeFocused();
  await expect(map).toHaveCSS("outline-style", "solid");
  await nav.press("0");
  await page.waitForTimeout(400);
  const start = await camera();
  await nav.press("ArrowRight");
  await expect.poll(async () => (await camera()).x).toBeCloseTo(start.x - 64, 0);
  await nav.press("Shift+ArrowDown");
  await expect.poll(async () => (await camera()).y).toBeCloseTo(start.y - 240, 0);
  await nav.press("-");
  await expect.poll(async () => (await camera()).zoom).toBeLessThan(start.zoom);
  await nav.press("=");
  await expect.poll(async () => (await camera()).zoom).toBeCloseTo(start.zoom, 3);
  await nav.press("0");
  // The terminal can grow once its preview URL arrives. Fit the live node.
  await expect.poll(() => page.evaluate(() => {
    const node = document.querySelector(".agent-card")!.closest(".react-flow__node")!.getBoundingClientRect();
    const pane = document.querySelector(".react-flow")!.getBoundingClientRect();
    return Math.hypot(node.x + node.width / 2 - pane.x - pane.width / 2,
      node.y + node.height / 2 - pane.y - pane.height / 2);
  })).toBeLessThan(2);
  expect(await map.boundingBox()).toEqual(bounds);
  await page.setViewportSize({ width: 680, height: 800 });
  await expect(nav).toBeHidden();
});

test("Agent counts stay inside the controls and the minimap clears Ask Clave with Command Center", async ({ page }) => {
  const { port, token } = await boot(page);
  for (const name of ["Builder", "Reviewer", "Docs"]) {
    await spawnPreviewAgent(port, token, name, "http://localhost:5021/");
  }
  const dock = page.getByRole("button", { name: "Toggle Command Center dock" });
  await expect(page.getByTestId("dock-terminal")).toContainText("3");
  await expect(page.locator('[data-board-tab="main"]')).toContainText("3");
  await expect(page.getByRole("button", { name: "Panels", exact: true })).toContainText("3");
  await expect(page.locator(".cv-left-rail .cv-chrome-count").first()).toContainText("3");
  for (const open of [false, true]) {
    if (open) await dock.click();
    for (const width of [1440, 1280, 1024, 892, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(() => page.evaluate(() => {
        const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        const map = rect(".react-flow__minimap");
        const ask = rect(".cv-bottom-dock-dex");
        const grip = rect(".cv-minimap-resize");
        const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        const overflow = [...document.querySelectorAll(".cv-chrome-count, .cv-topbar-brand img, .cv-topbar-brand-label")].filter(el => {
          const r = el.getBoundingClientRect();
          const p = el.parentElement!.getBoundingClientRect();
          return r.width && (r.x < p.x || r.right > p.right || r.y < p.y || r.bottom > p.bottom || el.scrollHeight > el.clientHeight + 1);
        });
        const offset = [...document.querySelectorAll("button:has(> .cv-chrome-count) > svg")].some(glyphEl => {
          const glyph = glyphEl.getBoundingClientRect();
          const count = glyphEl.parentElement!.querySelector(".cv-chrome-count")!.getBoundingClientRect();
          return glyph.right > count.left || Math.abs(glyph.y + glyph.height / 2 - count.y - count.height / 2) > 1;
        });
        const adjacentRight = Math.abs(map.left - (ask.right + 16)) <= 3;
        const verticallyClear = map.bottom <= ask.top + 1;
        return [overflow.length, offset, overlap(map, ask), Math.abs(grip.x + grip.width / 2 - (map.x + 13)) > 1,
          Math.abs(grip.y + grip.height / 2 - (map.y + 13)) > 1,
          !(adjacentRight || verticallyClear),
          !!document.querySelector("[data-testid=command-dock]") && overlap(map, rect("[data-testid=command-dock]"))];
      })).toEqual([0, false, false, false, false, false, false]);
    }
  }
});

test("Canvas agent conversations share a PTY with Terminal and open the correct review", async ({ page }, info) => {
  const { port, token } = await boot(page);
  const ampPath = resolve(stack().home, "bin", "amp");
  const previous = readFileSync(ampPath, "utf8");
  try {
    writeFileSync(ampPath, "#!/bin/sh\nprintf 'Amp test session\\n'\nwhile IFS= read -r line; do printf 'The changes are ready for review.\\n> '; done\n");
    const builderId = await spawnPreviewAgent(port, token, "Builder", "http://localhost:5021/");
    const reviewerId = await spawnPreviewAgent(port, token, "Reviewer", "http://localhost:5022/");
    const card = (id: string) => page.locator(`.react-flow__node[data-id="${id}"] .agent-card`);
    const builder = card(builderId);
    const reviewer = card(reviewerId);
    await expect(builder.getByTestId("agent-terminal-preview")).toContainText("Amp test session");
    await expect(reviewer.getByTestId("agent-terminal-preview")).toContainText("Amp test session");
    for (const agent of [builder, reviewer]) await agent.getByRole("button", { name: "Chat", exact: true }).click();
    const draft = reviewer.getByRole("textbox", { name: "Message Reviewer" });
    await expect(draft).toBeFocused();
    await reviewer.screenshot({ path: info.outputPath("task.png") });
    for (const [name, match] of [["Fix a bug", /^Reproduce/], ["Plan a task", /^Propose/], ["Review a change", /^Review/]] as const) {
      await reviewer.getByRole("button", { name, exact: true }).click();
      await expect(draft).toBeFocused();
      await expect(draft).toHaveValue(match);
      await expect(reviewer.getByRole("group", { name: "Draft a task" })).toHaveCount(0);
      await expect(builder.getByRole("textbox", { name: "Message Builder" })).toHaveValue("");
      await draft.fill("");
    }
    await draft.fill("Check the changed files");
    const toggleDock = page.getByRole("button", { name: "Toggle Command Center dock" });
    await toggleDock.click();
    const dock = page.getByTestId("command-dock");
    await dock.getByRole("button", { name: "Chat with Reviewer" }).click();
    const shared = dock.getByRole("textbox", { name: "Message Reviewer" });
    await expect(shared).toHaveValue("Check the changed files");
    await shared.fill("Check the changed files first");
    await expect(draft).toHaveValue("Check the changed files first");
    await toggleDock.click();
    await reviewer.getByRole("button", { name: "Terminal", exact: true }).click();
    await expect(reviewer.getByTestId("agent-steering-input")).toBeFocused();
    await expect(reviewer.getByTestId("agent-terminal-preview")).toBeVisible();
    await reviewer.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(draft).toHaveValue("Check the changed files first");
    const input = builder.getByRole("textbox", { name: "Message Builder" });
    await expect(input).toHaveValue("");
    await input.fill("Review the sidebar spacing");
    await input.press("Enter");
    const log = builder.getByRole("log");
    await expect(log).toContainText("input queued by Canvas");
    await expect(log).toContainText("The changes are ready for review.", { timeout: 14_000 });
    await expect(reviewer.getByRole("log")).not.toContainText("sidebar spacing");

    // Durable operator input/delivery history is server-backed. Clearing the
    // browser's local thread cache must not erase the conversation spine —
    // while terminal output still must not be misrepresented as a model reply.
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await expect(builder).toBeVisible({ timeout: 10_000 });
    await builder.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(log).toContainText("Review the sidebar spacing", { timeout: 8_000 });
    await expect(log).toContainText("Input written to terminal.");
    await expect(log).not.toContainText("The changes are ready for review.");
    await expect(builder.getByText("Via terminal · Durable history")).toBeVisible();

    await expect(page.getByTestId("command-dock")).toHaveCount(0);
    await expect(page.locator(".terminal-drawer")).toBeHidden();
    await page.screenshot({ path: info.outputPath("canvas-thread.png") });
    await builder.getByRole("button", { name: "Terminal", exact: true }).click();
    await expect(builder.getByTestId("agent-terminal-preview")).toContainText("The changes are ready");
    await builder.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(log).toContainText("Review the sidebar spacing");
    await expect(page.locator(".agent-card")).toHaveCount(2);
    await reviewer.getByRole("button", { name: "Review changes for Reviewer" }).click();
    const review = page.locator(".react-flow__node[data-id='panel-review']");
    await expect(review.getByTitle("reload diff for Reviewer")).toBeVisible();
    await expect(review.getByTitle("reload diff for Builder")).toHaveCount(0);
  } finally {
    writeFileSync(ampPath, previous);
  }
});

test("durable project threads update live from another operator client", async ({ page }) => {
  const { port, token } = await boot(page);
  const ampPath = resolve(stack().home, "bin", "amp");
  const previous = readFileSync(ampPath, "utf8");
  let ws: WebSocket | undefined;
  try {
    writeFileSync(ampPath, "#!/bin/sh\nprintf 'Live durable session\\n'\nwhile true; do sleep 5; done\n");
    const builderId = await spawnPreviewAgent(port, token, "LiveBuilder", "http://localhost:5031/");
    const localCard = page.locator(`.react-flow__node[data-id="${builderId}"] .agent-card`);
    await expect(localCard).toBeVisible({ timeout: 10_000 });
    await localCard.getByRole("button", { name: "Chat", exact: true }).click();

    ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolveOpen, reject) => {
      ws!.once("open", () => resolveOpen());
      ws!.once("error", reject);
    });
    ws.send(JSON.stringify({ cmd: "authenticate", token }));
    const snapshot = await nextJsonMessage(ws, (msg) => msg.type === "snapshot") as ControlMessage & { canvas_id?: string };
    const data = Buffer.from("Cross-client durable update\r", "utf8").toString("base64");
    ws.send(JSON.stringify({
      cmd: "coordinator_input",
      request_id: `live-thread-${Date.now()}`,
      canvas_id: snapshot.canvas_id,
      board_id: "main",
      agent_id: builderId,
      data,
    }));

    const log = localCard.getByRole("log");
    await expect(log).toContainText("Cross-client durable update", { timeout: 8_000 });
    await expect(log).toContainText("Input written to terminal.");
  } finally {
    writeFileSync(ampPath, previous);
    ws?.close();
  }
});

test("structured ACP thread events render as conversation, thought, and tool activity", async ({ page }, info) => {
  const { port, token, repo } = await boot(page);
  const ampPath = resolve(stack().home, "bin", "amp");
  const previous = readFileSync(ampPath, "utf8");
  try {
    writeFileSync(ampPath, "#!/bin/sh\nprintf 'ACP fixture terminal ready\\n'\nwhile true; do sleep 5; done\n");
    const agentId = await spawnPreviewAgent(port, token, "AcpStructured", "http://localhost:5032/");
    const card = page.locator(`.react-flow__node[data-id="${agentId}"] .agent-card`);
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.getByRole("button", { name: "Chat", exact: true }).click();

    execFileSync("python3", ["-c", `
import json,sqlite3,sys
db_path,agent_id=sys.argv[1:]
with sqlite3.connect(db_path) as db:
    row=db.execute("SELECT thread_id FROM agent_threads WHERE agent_id=? AND state='active' ORDER BY created_at DESC LIMIT 1",(agent_id,)).fetchone()
    if not row: raise SystemExit("missing durable thread")
    thread_id=row[0]
    db.execute("DELETE FROM thread_events WHERE thread_id=?",(thread_id,))
    rows=[
      (agent_id+"-e1",thread_id,1,"operator_input","operator","Use ACP for this fix","{}"),
      (agent_id+"-e2",thread_id,2,"model_message","agent","Implemented the parser fix.",json.dumps({"transport":"acp","message_id":"m1"})),
      (agent_id+"-e3",thread_id,3,"model_thought","agent","First inspect the parser.",json.dumps({"transport":"acp","visibility":"collapsed"})),
      (agent_id+"-e4",thread_id,4,"tool_call","agent","Read parser.ts\\nPreview of the parser output",json.dumps({"transport":"acp","title":"Read parser.ts","status":"completed","kind":"read","name":"read","locations":[{"path":"/repo/parser.ts","line":12}],"omitted_locations":0})),
      (agent_id+"-e5",thread_id,5,"turn_status","canvas","ACP turn finished: cancelled",json.dumps({"transport":"acp","stop_reason":"cancelled"})),
    ]
    db.executemany("INSERT INTO thread_events(event_id,thread_id,seq,kind,author,body,metadata) VALUES (?,?,?,?,?,?,?)",rows)
`, resolve(repo, ".canvas", "board.db"), agentId]);

    await page.reload();
    const reloadedCard = page.locator(`.react-flow__node[data-id="${agentId}"] .agent-card`);
    await expect(reloadedCard).toBeVisible({ timeout: 10_000 });
    await reloadedCard.getByRole("button", { name: "Chat", exact: true }).click();
    const log = reloadedCard.getByRole("log");
    await expect(log).toContainText("Use ACP for this fix");
    await expect(log.locator(".cv-thread-author")).toHaveText(/Agent · ACP/);
    await expect(log).toContainText("Implemented the parser fix.");
    await expect(log.locator('[data-kind="reply"]')).toContainText("ACP");
    await expect(log.locator('[data-kind="thought"]')).toContainText("Reasoning");
    await log.locator('[data-kind="thought"] summary').click();
    await expect(log.locator('[data-kind="thought"]')).toContainText("First inspect the parser.");
    await expect(log.locator('[data-kind="tool"]')).toContainText("completed");
    await log.locator('[data-kind="tool"] summary').click();
    await expect(log.locator('[data-kind="tool"]')).toHaveAttribute("open", "");
    await expect(log.locator(".cv-thread-tool-detail")).toBeVisible();
    await expect(log.locator(".cv-thread-tool-detail")).toContainText("Preview of the parser output");
    await expect(log.locator(".cv-thread-tool-locations")).toContainText("/repo/parser.ts:12");
    await expect(log).toContainText("ACP turn finished: cancelled");
    const overflow = await log.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await card.screenshot({ path: info.outputPath("structured-acp-thread.png") });
  } finally {
    writeFileSync(ampPath, previous);
  }
});

test("Task drafts survive reload independently and Start launches a single PTY", async ({ page }, info) => {
  await boot(page);
  const ampPath = resolve(stack().home, "bin", "amp");
  const previous = readFileSync(ampPath, "utf8");
  try {
    writeFileSync(ampPath, "#!/bin/sh\nprintf 'Task session ready\\n'\nwhile IFS= read -r line; do printf 'Received %s\\n' \"$line\"; done\n");
    const create = page.getByRole("button", { name: "New task", exact: true }).first();
    const panels = page.locator('[data-panel="task"]');
    const agents = page.locator(".react-flow__node-agent");
    await create.click();
    const one = panels.first();
    await expect(one.getByRole("button", { name: "Start", exact: true })).toBeDisabled();
    await one.getByLabel("Task agent").selectOption("amp");
    await one.screenshot({ path: info.outputPath("draft.png") });
    await one.getByText("Review a change").click();
    await expect(one.getByRole("textbox")).toHaveValue("Review a change: ");
    await one.getByRole("textbox").fill("Check the login flow");
    await create.click();
    await expect(panels).toHaveCount(2);
    await panels.last().getByRole("textbox").fill("Second draft");
    await page.reload();
    await expect(panels).toHaveCount(2);
    await expect(one.getByRole("textbox")).toHaveValue("Check the login flow");
    await expect(panels.last().getByRole("textbox")).toHaveValue("Second draft");
    await expect(agents).toHaveCount(0);
    await panels.last().click({ position: { x: 60, y: 16 } });
    await panels.last().getByRole("button", { name: "Close panel" }).click({ timeout: 4000 });
    await one.getByRole("button", { name: "Start", exact: true }).click();
    await expect(one.getByText("Show terminal")).toBeVisible();
    await expect(agents).toHaveCount(1);
    await expect(agents).toContainText("Received Check the login flow", { timeout: 12000 });
    await expect(agents.getByText("Show task")).toBeVisible();
    await agents.getByText("Show task").click();
    await expect(agents).toHaveCount(1);
    // The terminal preview grows line-by-line as xterm consumes the shell
    // output. Zoom-to-fit can only frame the size that exists when clicked,
    // so wait for two consecutive stable measurements before exercising it.
    let previousSize = "";
    let stableMeasurements = 0;
    await expect(async () => {
      await page.waitForTimeout(160);
      const box = await agents.boundingBox();
      const size = box ? `${Math.round(box.width)}x${Math.round(box.height)}` : "";
      stableMeasurements = size && size === previousSize ? stableMeasurements + 1 : 0;
      previousSize = size;
      expect(stableMeasurements).toBeGreaterThanOrEqual(2);
    }).toPass({ timeout: 6000 });
    await page.getByTitle("Zoom to fit — frame the whole board").click();
    await page.locator(".react-flow__viewport").evaluate(async el => {
      let previous = "";
      for (let i = 0; i < 60; i++) {
        await new Promise(requestAnimationFrame);
        const current = getComputedStyle(el).transform;
        if (previous === current && i > 12) break;
        previous = current;
      }
    });
    await expect(agents).toBeInViewport({ ratio: 0.98 });
    await expect(one).toBeInViewport({ ratio: 0.98 });
    const dock = (await page.locator(".cv-bottom-dock-actions").boundingBox())!;
    const terminal = (await agents.boundingBox())!;
    const task = (await one.boundingBox())!;
    expect(terminal.y + terminal.height).toBeLessThan(dock.y);
    expect(terminal.x).toBeGreaterThan(task.x + task.width);
    await page.screenshot({ path: info.outputPath("linked.png") });
    await one.getByText("Show terminal").click();
    await page.reload();
    await expect(one.getByText("Show terminal")).toBeVisible();
    await expect(agents).toHaveCount(1);
    await page.getByTestId("dock-terminal").click();
    await expect(agents).toHaveCount(2);
    await expect(panels).toHaveCount(1);
  } finally {
    writeFileSync(ampPath, previous);
  }
});

test("Task keeps the first answer and a later collapsible failure across reload", async ({page}, info) => {
  await boot(page);
  const bin = resolve(stack().home, "bin", "amp");
  const old = readFileSync(bin);
  try {
    writeFileSync(bin, `#!/bin/sh
IFS= read -r line
printf 'Keyboard navigation is ready.\\nThe submit button still needs a visible focus ring.\\n'
while IFS= read -r line; do printf 'ERROR: Test provider unavailable\\n'; done
`);
    await page.getByRole("button", {name:"New task",exact:true}).first().click();
    const panel = page.locator('[data-panel="task"]');
    await panel.getByLabel("Task agent").selectOption("amp");
    await panel.getByLabel("Task description").fill("Review accessibility");
    await panel.getByRole("button", {name:"Start",exact:true}).click();
    const log = panel.getByRole("log");
    await expect(log).toContainText("visible focus ring", {timeout:15000});
    await panel.getByRole("textbox").fill("Check again");
    await panel.getByRole("button", {name:"Send message"}).click();
    const failure = log.locator('[data-kind="failure"]');
    await expect(failure).toContainText("Test provider unavailable", {timeout:12000});
    await failure.locator("summary").click();
    await expect(failure.locator("div")).toBeHidden();
    await page.reload();
    await expect(failure).toContainText("Test provider unavailable");
    await expect(log.getByText(/Keyboard navigation is ready/)).toHaveCount(1);
    await expect(log.locator('[data-role="you"]')).toHaveText(["Review accessibility", "Check again"]);
    await panel.screenshot({path:info.outputPath("history.png")});
  } finally {
    writeFileSync(bin, old);
  }
});

test("Claude fixture renders a multiline answer beyond the old terminal excerpt", async ({ page }, info) => {
  await boot(page);
  const bin = resolve(stack().home, "bin", "claude");
  const old = readFileSync(bin);
  try {
    writeFileSync(bin, `#!/bin/sh
IFS= read -r line
printf '%s\\n' 'Simulación de Claude Code' '1. Verificá que Tab recorra usuario, contraseña y el botón de ingreso en ese orden.' '2. Probá el envío con un campo vacío. El lector de pantalla debería anunciar el error.' '3. Confirmá que el foco vuelva al primer campo inválido.'
exec cat
`);
    await page.getByRole("button", { name: "New task", exact: true }).first().click();
    const panel = page.locator('[data-panel="task"]');
    const logo = panel.locator("header svg path").first();
    const emphasis = await panel.locator("h3 em").evaluate(el => getComputedStyle(el).color);
    await expect(logo).toHaveAttribute("fill", "#3dd68c");
    await panel.getByLabel("Task agent").selectOption("claude");
    await expect(logo).toHaveAttribute("fill", "#ff7a5c");
    await expect(panel.locator("h3 em")).toHaveCSS("color", emphasis);
    await panel.screenshot({ path: info.outputPath("claude-draft.png") });
    await panel.getByLabel("Task description").fill("¿Cómo pruebo la accesibilidad del login?");
    await panel.getByRole("button", { name: "Start", exact: true }).click();
    const log = panel.getByRole("log");
    await expect(log).toContainText("primer campo inválido", { timeout: 15000 });
    await expect(log).toContainText("Simulación de Claude Code");
    await panel.screenshot({ path: info.outputPath("claude-fixture.png") });
    await page.reload();
    await expect(log).toContainText("primer campo inválido");
  } finally {
    writeFileSync(bin, old);
  }
});

test("Task sends model and text attachment to a real worktree based on a selected branch", async ({ page }, info) => {
  const { repo } = await boot(page);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const head = git("rev-parse", "HEAD");
  const base = git("commit-tree", "HEAD^{tree}", "-p", head, "-m", "independent task branch");
  const branch = "review/login";
  git("branch", branch, base);
  const bin = resolve(stack().home, "bin", "claude");
  const old = readFileSync(bin);
  try {
    writeFileSync(bin, `#!/bin/sh
IFS= read -r line
printf 'Model flags: %s\\nBase: %s\\nBranch: %s\\nContext: %s\\n' "$*" "$(git rev-parse HEAD)" "$(git branch --show-current)" "$line"
exec cat
`);
    await page.getByRole("button", { name: "New task", exact: true }).first().click();
    const panel = page.locator('[data-panel="task"]');
    await panel.getByLabel("Task agent").selectOption("claude");
    await panel.getByLabel("Task model").fill("sonnet");
    await panel.getByLabel("Task description").fill("Review the sign-in form");
    await panel.getByLabel("Base branch").click();
    await panel.getByLabel("Search branches").fill("review/");
    await expect(panel.getByTitle("refs/heads/" + branch)).toBeVisible();
    await panel.screenshot({ path: info.outputPath("branches.png") });
    await panel.getByTitle("refs/heads/" + branch).click();
    await panel.getByLabel("Attach files", {exact:true}).click();
    await panel.getByLabel("Project reference").fill("README.md:1");
    await panel.screenshot({ path: info.outputPath("context.png") });
    await panel.getByRole("button", {name:"Reference", exact:true}).click();
    const attach = panel.getByLabel("Attach text files");
    await attach.setInputFiles({ name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("Check keyboard focus") });
    await panel.getByTitle("Remove notes.md").click();
    await expect(panel.getByTitle("Remove notes.md")).toHaveCount(0);
    await attach.setInputFiles({ name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("Check keyboard focus") });
    await expect(panel.getByTitle("Remove notes.md")).toBeVisible();
    await page.reload();
    await expect(panel.getByLabel("Task model")).toHaveValue("sonnet");
    await expect(panel.getByLabel("Base branch")).toHaveAttribute("title", "refs/heads/" + branch);
    await expect(panel.getByRole("button", {name:"Start", exact:true})).toBeEnabled();
    await panel.screenshot({path:info.outputPath("phase3.png")});
    await panel.getByRole("button", {name:"Start", exact:true}).click();
    const log = panel.getByRole("log");
    await expect(log).toContainText("--model sonnet", {timeout:15000});
    await expect(log).toContainText(base);
    await expect(log).toContainText("Branch: canvas/review-the-sign-in-");
    await expect(log).toContainText("Check keyboard focus");
    await expect(log.locator('[data-kind="activity"], [data-kind="reply"]').last()).toContainText("README.md:1");
    expect(git("rev-parse", "HEAD")).toBe(head);
  } finally {
    writeFileSync(bin, old);
    git("branch", "-D", branch);
  }
});

test("captures an authorized preview in a controlled browser and includes it in review", async ({ page }, info) => {
  const { createServer } = await import("node:http");
  const server = createServer((_, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<body style="margin:0;background:#284"><main style="padding:32px;color:white;font:20px system-ui"><h1>Controlled capture target</h1><p>evidence</p></main></body>');
  });
  await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  try {
    const { port, token, repo } = await boot(page);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    const url = `http://127.0.0.1:${address.port}/`;
    const name = "capture-" + Date.now();
    const agentId = await spawnPreviewAgent(port, token, name, url);
    const agent = page.locator(".agent-card").filter({ hasText: name });
    await expect(agent).toBeVisible({ timeout: 10_000 });
    await agent.getByTitle(`Open preview — ${url}`).evaluate((element: HTMLButtonElement) => element.click());
    const web = page.locator(".react-flow__node[data-id^='web-']").filter({ hasText: url });
    await expect(web).toBeVisible({ timeout: 5_000 });
    await expect(web.frameLocator("iframe").locator("h1")).toBeVisible({ timeout: 8_000 });

    await web.getByRole("button", { name: "capture authorized page in controlled browser" }).evaluate((element: HTMLButtonElement) => element.click());
    await expect(page.locator(".glass-pill").filter({ hasText: "Captured this authorized preview in a controlled browser" }).last()).toBeVisible({ timeout: 10_000 });

    const db = resolve(repo, ".canvas", "board.db");
    const artifactRow = () => execFileSync("python3", ["-c", `
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    row=db.execute("SELECT id,path,mime,length(blob),text FROM artifacts WHERE kind='web-preview-capture' ORDER BY created_at DESC LIMIT 1").fetchone()
    print("\\t".join("" if value is None else str(value) for value in row) if row else "")
`, db]).toString().trim();
    await expect.poll(artifactRow, { timeout: 5_000 }).not.toBe("");
    const [artifactId, capturePath, mime, blobBytes, artifactText] = artifactRow().split("\t");
    expect(artifactId).toMatch(/^art-/);
    expect(mime).toBe("image/png");
    expect(Number(blobBytes)).toBeGreaterThan(100);
    expect(artifactText).toContain("fresh controlled-browser capture");
    expect(artifactText).toContain("authorization: explicit operator capture action");
    const pngFacts = execFileSync("python3", ["-c", `
import struct,sys
raw=open(sys.argv[1],'rb').read()
print(len(raw), struct.unpack('>II', raw[16:24]))
`, capturePath]).toString().trim();
    expect(pngFacts).toContain("(");
    expect(Number(pngFacts.split(" ")[0])).toBe(Number(blobBytes));

    await page.locator("button[title^='Tools —']").click();
    const dock = page.getByRole("dialog", { name: "Tools panel" });
    await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
    const artifacts = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
    await expect(artifacts).toBeVisible();
    await artifacts.getByText("Web preview capture · 127.0.0.1", { exact: true }).click();
    const imageEvidence = artifacts.getByTestId("artifact-image-preview");
    await expect(imageEvidence).toBeVisible({ timeout: 8_000 });
    await expect.poll(() => imageEvidence.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(100);
    await artifacts.screenshot({ path: info.outputPath("controlled-capture-artifact-evidence.png") });

    await web.getByRole("button", { name: "send page to agent" }).evaluate((element: HTMLButtonElement) => element.click());
    await web.getByRole("menuitem", { name: new RegExp(name) }).evaluate((element: HTMLButtonElement) => element.click());
    const delivery = page.getByRole("dialog", { name: "Confirm delivery" });
    await expect(delivery).toContainText(`screenshot: fresh controlled-browser navigation`);
    await expect(delivery).toContainText(artifactId);
    await expect(delivery.getByTestId("delivery-payload-preview")).toContainText("freshly navigating this URL in an isolated controlled browser");
    await expect(delivery.getByTestId("delivery-payload-preview")).toContainText("not the live iframe state");
    await delivery.screenshot({ path: info.outputPath("controlled-capture-delivery.png") });
    await delivery.getByRole("button", { name: "Send preview" }).click();

    const deliveredPayload = () => execFileSync("python3", ["-c", `
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    row=db.execute("SELECT te.body FROM thread_events te JOIN agent_threads at ON at.thread_id=te.thread_id WHERE at.agent_id=? AND te.kind='operator_input' AND te.body LIKE '%Review this web preview%' ORDER BY te.seq DESC LIMIT 1",(sys.argv[2],)).fetchone()
    print(row[0] if row else "")
`, db, agentId]).toString().trim();
    await expect.poll(deliveredPayload, { timeout: 5_000 }).toContain(artifactId);
    expect(deliveredPayload()).toContain(capturePath);
    expect(deliveredPayload()).toContain("not the live iframe state");
    expect(deliveredPayload()).not.toContain('"stale":true');
  } finally {
    server.close();
  }
});
