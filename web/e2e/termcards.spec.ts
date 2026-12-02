import { test, expect } from "./fixtures.mjs";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import WebSocket from "ws";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault };
}

test("typed memory card pin appends its live content to the registered Obsidian vault", async ({ page }) => {
  const { vault } = await boot(page);
  await page.evaluate((dir) => localStorage.setItem("cv-vault-dir", dir), vault);
  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("daemon-status")).toHaveAttribute("aria-label", "Canvas daemon connected", { timeout: 10_000 });
  await page.locator("button[title^='Tools —']").click();
  const vaultTools = page.getByRole("dialog", { name: "Tools panel" });
  await vaultTools.getByRole("button", { name: "Add Obsidian to canvas" }).click();
  const vaultPanel = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  await expect(vaultPanel.getByText("Canvas E2E note", { exact: true })).toBeVisible({ timeout: 8_000 });
  const toolsButton = page.locator("button[title^='Tools —']");
  await toolsButton.click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Memory to canvas" }).click();
  const memory = page.locator(".react-flow__node-panel [data-panel='memory']").last();
  await memory.getByLabel("Memory category").selectOption("Gotchas");
  await memory.getByLabel("Optional title").fill("Obsidian export E2E");
  await memory.getByLabel("Memory content").fill("Exported from the connected terminal-card E2E.");
  await memory.getByRole("button", { name: "save card" }).click();
  await expect(memory.getByRole("status")).toHaveText("saved");
  const savedCard = memory.locator("article").filter({ hasText: "Obsidian export E2E" });
  await savedCard.getByRole("button", { name: "Place on board" }).click();
  const pin = page.locator(".react-flow__node-shape").filter({ hasText: "Gotchas · Obsidian export E2E" });
  await expect(pin).toBeVisible();
  await memory.getByRole("button", { name: "Close panel" }).click();
  const exportButton = pin.getByRole("button", { name: "append this note to your Obsidian vault" });
  await expect(exportButton).toBeVisible();
  await exportButton.click({ timeout: 4_000 });
  await expect.poll(() => {
    try { return readFileSync(resolve(vault, "Canvas/Gotchas · Obsidian export E2E.md"), "utf8"); } catch { return ""; }
  }).toContain("Exported from the connected terminal-card E2E.");
});

async function spawnTerm(page: import("@playwright/test").Page) {
  const cards = page.locator(".agent-card");
  const previous = await cards.count();
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  await expect(cards).toHaveCount(previous + 1, { timeout: 8_000 });
  await expect(cards.nth(previous)).toBeVisible();
}

async function openDrawer(page: import("@playwright/test").Page) {
  // The most recently spawned terminal is the card this test is opening.
  const card = page.locator(".agent-card").last();
  await expect(card).toBeVisible();
  // The terminal action is an icon-only card control. Select the titlebar
  // first so CardChrome is interactive, then target its accessible name.
  await card.locator("[data-testid='agent-card-header']").click();
  await card.getByRole("button", { name: "Open terminal" }).click();
  await expect(page.locator(".terminal-drawer").first()).toBeVisible({ timeout: 5_000 });
  return (await card.evaluate((el) => el.closest(".react-flow__node")?.getAttribute("data-id")))!;
}

test("agent card terminal control is keyboard-operable", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const openTerminal = page.getByRole("button", { name: "Open terminal" }).last();
  await expect(openTerminal).toBeVisible({ timeout: 5_000 });
  await openTerminal.press("Enter");
  await expect(page.locator(".terminal-drawer").first()).toBeVisible({ timeout: 5_000 });
  await expect(page.locator(".terminal-drawer .xterm").first()).toBeVisible({ timeout: 5_000 });
});

test("PTY queue-limit errors are shown in the terminal that caused them", async ({ page }) => {
  const { port, token } = await boot(page);
  await spawnTerm(page);
  const card = page.locator(".agent-card").first();
  await card.locator("[data-testid='agent-card-header']").click();
  await card.locator("[title='Open terminal']").click();
  const drawer = page.locator(".terminal-drawer").first();
  await expect(drawer.locator(".xterm")).toBeVisible({ timeout: 5_000 });
  const agentId = await card.locator("[data-testid='agent-card-header']").evaluate((el) =>
    el.closest(".react-flow__node")?.getAttribute("data-id")?.replace(/^agent-/, ""),
  );
  expect(agentId).toBeTruthy();

  await page.evaluate(({ port, token, agentId }) => new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const timeout = window.setTimeout(() => reject(new Error("canvasd did not report the PTY queue limit")), 10_000);
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data);
      if (message.type === "error" && message.agent_id === agentId && /queue/i.test(message.message)) {
        window.clearTimeout(timeout);
        ws.close();
        resolve();
      }
    };
    ws.onerror = () => reject(new Error("test websocket failed"));
    ws.onopen = () => {
      const id = new TextEncoder().encode(agentId!);
      const frame = new Uint8Array(1 + id.length + 1024 * 1024 + 1);
      frame[0] = id.length;
      frame.set(id, 1);
      frame.fill(120, 1 + id.length);
      ws.send(frame);
    };
  }), { port, token, agentId });

  const error = drawer.getByTestId("terminal-error");
  await expect(error).toContainText(/queue/i);
  await error.getByRole("button", { name: "Dismiss terminal error" }).click();
  await expect(error).toHaveCount(0);
});

test("agent cards resize from their canvas handles", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const card = page.locator(".react-flow__node").filter({ has: page.locator("[data-testid='agent-card-header']") }).first();
  await expect(card).toBeVisible({ timeout: 5_000 });
  const before = await card.boundingBox();
  await card.locator("[data-testid='agent-card-header']").click();
  const handle = card.locator(".react-flow__resize-control.handle.bottom.right");
  await expect(handle).toBeVisible({ timeout: 5_000 });
  const grip = await handle.boundingBox();
  expect(before).not.toBeNull();
  expect(grip).not.toBeNull();
  await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + grip!.width / 2 + 70, grip!.y + grip!.height / 2 + 55, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await card.boundingBox())?.width ?? 0).toBeGreaterThan(before!.width + 25);
  await expect.poll(async () => (await card.boundingBox())?.height ?? 0).toBeGreaterThan(before!.height + 25);
});

test("agent card terminal preview emphasizes the latest visible row", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const card = page.locator(".agent-card").first();
  await expect(card).toBeVisible({ timeout: 8_000 });
  // Card chrome (open/collapse/kill) only becomes interactive once the card
  // is selected — select it first, like a user would.
  await card.locator("[data-testid='agent-card-header']").click();
  await expect(card.locator("[title='Open terminal']")).toBeVisible();
  await card.locator("[title='Open terminal']").click();
  // Staged assertions: the drawer opening is synchronous store state, but
  // the xterm element hangs off two chained lazy chunks (TerminalPanel
  // itself is React.lazy with a null fallback, then LazyTermHost inside
  // it) — the only unbounded, load-sensitive part of the path. Asserting
  // the drawer frame first keeps "drawer never opened" distinct from
  // "xterm chunk slow under suite load", and the emulator gets a generous
  // budget for the cold chunk fetch on a fresh page.
  await expect(page.locator(".terminal-drawer").first()).toBeVisible({ timeout: 5_000 });
  const terminal = page.locator(".terminal-drawer .xterm").first();
  await expect(terminal).toBeVisible({ timeout: 15_000 });
  await terminal.click();
  await page.keyboard.type("printf '\\033[1;32mpreview-latest-row\\033[0m\\n'");
  await page.keyboard.press("Enter");
  await expect(page.locator(".terminal-drawer .xterm-rows")).toContainText("preview-latest-row", { timeout: 8_000 });
  const preview = card.getByTestId("agent-terminal-preview");
  await expect(preview).toContainText("preview-latest-row", { timeout: 8_000 });
  const rows = preview.locator(":scope > div");
  const lastRow = rows.last();
  await expect(lastRow).toHaveCSS("border-left-color", "rgb(245, 165, 36)");
  const outputRow = rows.filter({ hasText: "preview-latest-row" });
  await expect(outputRow).toHaveCount(1);
  await expect(outputRow.locator("span").filter({ hasText: "preview-latest-row" })).toHaveCSS("font-weight", "700");
});

test("agent card sends inline steering to the live PTY and preserves Shift+Enter newlines", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const card = page.locator(".agent-card").first();
  await expect(card).toBeVisible({ timeout: 8_000 });
  const input = card.getByTestId("agent-steering-input");
  await expect(input).toBeEnabled();
  await input.fill("printf 'inline-steering-ok\\n'");
  // In a raw PTY, submit is carriage return (0x0d); LF is Ctrl+J.
  await expect(input).toHaveValue("printf 'inline-steering-ok\\n'");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(card.getByRole("button", { name: "Send instruction to Terminal 1" })).toContainText("Sent");
  await expect(card.getByTestId("agent-terminal-preview")).toContainText("inline-steering-ok", { timeout: 8_000 });

  await input.fill("printf 'shift");
  await input.press("Shift+Enter");
  // The deterministic client-side signal: Shift+Enter must NOT submit —
  // the textarea keeps its content and gains a real newline. (In a
  // cooked bash PTY the byte streams of submit-then-type and
  // newline-then-type collapse to the same thing, so the output alone
  // cannot tell them apart.)
  await expect(input).toHaveValue("printf 'shift\n");
  await input.type("-newline-ok\\n'");
  await input.press("Enter");
  // The multiline message reaches bash as ONE command: the printf runs
  // and its output shows in the preview. Asserting the flattened rows
  // join into "shift-newline-ok" is wrong — the mini terminal is narrow,
  // so readline redraws wrapped rows with cursor addressing and the
  // screen model concatenates prompt fragments between the two output
  // rows. The semantic signal instead: the output text is present AND
  // bash never split the input into two commands (which would print
  // "-newline-ok: command not found").
  const preview = card.getByTestId("agent-terminal-preview");
  await expect(preview).toContainText("-newline-ok", { timeout: 8_000 });
  await expect(preview).not.toContainText("command not found");
});

test("supervised terminal input is denied or released only from the approval controls", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const card = page.locator(".agent-card").first();
  const permission = card.getByRole("button", { name: "supervised" });
  await expect(permission).toBeVisible();

  const deniedMarker = `deny-e2e-${Date.now()}`;
  const input = card.getByTestId("agent-steering-input");
  await input.fill(`rm -rf ${deniedMarker}`);
  await input.press("Enter");
  await expect(card.getByText(`rm -rf ${deniedMarker}`, { exact: true })).toBeVisible({ timeout: 8_000 });
  await card.getByRole("button", { name: "deny", exact: true }).click();
  await expect(card.getByText(`rm -rf ${deniedMarker}`, { exact: true })).toHaveCount(0);
  const drawerButton = card.locator("[title='Open terminal']");
  await card.locator("[data-testid='agent-card-header']").click();
  await drawerButton.click();
  const terminalRows = page.locator(".terminal-drawer .xterm-rows").first();
  await expect(terminalRows).not.toContainText(deniedMarker);

  const allowedMarker = `allow-e2e-${Date.now()}`;
  const allowedCommand = `rm -rf missing-${allowedMarker}; printf '%s\\n' '${allowedMarker}'`;
  await input.fill(allowedCommand);
  await input.press("Enter");
  await expect(card.getByText(allowedCommand, { exact: true })).toBeVisible({ timeout: 8_000 });
  await card.getByRole("button", { name: "allow", exact: true }).click();
  await expect(terminalRows).toContainText(allowedMarker, { timeout: 8_000 });
});

test("inline steering does not submit while an IME candidate is composing", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const card = page.locator(".agent-card").first();
  const input = card.getByTestId("agent-steering-input");
  await input.fill("composition-safe");
  await input.evaluate((element) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(event, "isComposing", { value: true });
    element.dispatchEvent(event);
  });
  await expect(input).toHaveValue("composition-safe");
  await expect(card.getByRole("button", { name: "Send instruction to Terminal 1" })).not.toContainText("Sent");
});

test("pop out creates a canvas term card; put back returns it to the drawer", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await expect(page.getByLabel(/\d+ open terminals?/)).toBeVisible();
  await openDrawer(page);
  const popBtn = page.locator("button[title='pop out onto the canvas as a card']").first();
  await expect(popBtn).toBeVisible({ timeout: 5_000 });
  await popBtn.click();
  const termCard = page.locator(".react-flow__node-term").first();
  await expect(termCard).toBeVisible({ timeout: 5_000 });
  const original = await termCard.boundingBox();
  await termCard.getByRole("button", { name: "Maximize terminal card" }).press("Enter");
  await expect(termCard.getByRole("button", { name: "Restore terminal card size" })).toBeVisible();
  await expect.poll(async () => {
    const rect = await termCard.boundingBox();
    return rect!.width * rect!.height;
  }).toBeGreaterThan(original!.width * original!.height * 2);
  await termCard.getByRole("button", { name: "Restore terminal card size" }).press("Enter");
  await expect(termCard.getByRole("button", { name: "Maximize terminal card" })).toBeVisible();
  await expect.poll(async () => {
    const rect = await termCard.boundingBox();
    return Math.abs(rect!.width - original!.width) + Math.abs(rect!.height - original!.height);
  }).toBeLessThan(6);
  // put back — the card closes and the terminal lives in the drawer again.
  // Card chrome is only interactive while the card is selected; the header
  // strip left of the title selects without triggering a control.
  // The put-back control is only interactive while the card is selected.
  // Under suite load a single strip click can land on chrome still
  // mid-transition (the maximize/restore round-trip just re-rendered it)
  // and the card never gets selected — then put-back no-ops and the card
  // stays open. Retry the selection click until the state actually lands,
  // and poll the close assertion instead of a fixed 700ms wait + count.
  await expect(async () => {
    if (!(await termCard.evaluate((el) => el.classList.contains("selected")))) {
      await termCard.click({ position: { x: 200, y: 15 } });
    }
    expect(await termCard.evaluate((el) => el.classList.contains("selected"))).toBe(true);
  }).toPass({ timeout: 6_000 });
  const putBack = termCard.locator("button[title*='Put back']").first();
  await expect(putBack).toBeVisible({ timeout: 5_000 });
  await putBack.click();
  await expect(page.locator(".react-flow__node-term")).toHaveCount(0, { timeout: 5_000 });
});

test("shift+click multi-select selects two nodes", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await spawnTerm(page);
  // A second card can intentionally continue below the current viewport when
  // there is no full-size free cell. Fit the board so the selection test
  // interacts with the real visible cards instead of a partially offscreen
  // node that a user would first bring into view.
  await page.getByRole("button", { name: /Zoom to fit/ }).click();
  const nodes = page.locator(".react-flow__node").filter({ has: page.locator("[title='Open terminal']") });
  await expect(nodes).toHaveCount(2);
  // React Flow animates fitView. Wait for both rendered cards to stop moving
  // before computing screen coordinates for the two shift-clicks.
  let previousRects = "";
  let stableSamples = 0;
  await expect.poll(async () => {
    const rects = await nodes.evaluateAll((els) => els.map((el) => {
      const rect = el.getBoundingClientRect();
      return [rect.x, rect.y, rect.width, rect.height].map((value) => Math.round(value)).join(",");
    }).join("|"));
    if (rects === previousRects) stableSamples += 1;
    else {
      previousRects = rects;
      stableSamples = 0;
    }
    return stableSamples >= 2;
  }, { timeout: 8_000 }).toBe(true);
  // Three layout facts make a blind click flaky here:
  //  1. Spawn positions carry a random offset, so the two cards can overlap —
  //     and shift+click TOGGLES selection, so two clicks on the same topmost
  //     card select then deselect it and the count never reaches 2.
  //  2. The steering form inside the card body stopPropagation()s clicks, so
  //     a point landing on it never selects the node. Where exactly it sits
  //     depends on the platform's font metrics.
  //  3. The fused topbar overlay legitimately eats clicks in the viewport's
  //     top ~64px strip.
  // So scan each card in-page for a point whose real hit target is inside
  // THAT card but outside any interactive control — the same strip a user
  // would grab — and click exactly there.
  const pickPoint = (elHandle: import("@playwright/test").ElementHandle) =>
    elHandle.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const nodeId = node.getAttribute("data-id");
      for (const fy of [0.06, 0.12, 0.3, 0.5, 0.7, 0.9]) {
        const y = rect.y + rect.height * fy;
        if (y < 72) continue; // fused topbar strip — clicks never reach the canvas there
        for (const fx of [0.1, 0.25, 0.4, 0.55, 0.7, 0.85]) {
          const x = rect.x + rect.width * fx;
          const hit = document.elementFromPoint(x, y);
          if (!hit) continue;
          const hitNode = hit.closest(".react-flow__node");
          if (hitNode?.getAttribute("data-id") !== nodeId) continue; // overlapped by the other card or a panel
          if (hit.closest("button, a, input, select, textarea, form, [contenteditable]")) continue;
          return { x, y };
        }
      }
      return null;
    });
  const h0 = await nodes.nth(0).elementHandle();
  const h1 = await nodes.nth(1).elementHandle();
  const pickable = async () => Boolean(await pickPoint(h0!) && await pickPoint(h1!));
  await expect.poll(pickable, { timeout: 8_000 }).toBe(true);
  const p0 = await pickPoint(h0!);
  const p1 = await pickPoint(h1!);
  expect(p0, "a grabbable strip of the first card").toBeTruthy();
  expect(p1, "a grabbable strip of the second card").toBeTruthy();
  await page.keyboard.down("Shift");
  await page.mouse.click(p0!.x, p0!.y);
  await page.mouse.click(p1!.x, p1!.y);
  await page.keyboard.up("Shift");
  await expect(page.locator(".react-flow__node.selected")).toHaveCount(2, { timeout: 6_000 });
});

test("split right shows two live xterm panes in the drawer", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  // The split pane mirrors a SECOND agent on the board (per-test cleanup
  // forgets agents, so there is no leftover terminal to pick) — spawn one.
  await spawnTerm(page);
  await openDrawer(page);
  const splitBtn = page.locator("button[title*='split right']").first();
  await expect(splitBtn).toBeVisible({ timeout: 5_000 });
  await splitBtn.click();
  // The second pane auto-picks the other agent on the board — both xterm
  // panes render live inside the drawer.
  await expect(page.locator(".terminal-drawer .xterm")).toHaveCount(2, { timeout: 6_000 });

  const primary = page.getByTestId("terminal-split-primary");
  const separator = page.getByRole("separator", { name: "Resize split terminals" });
  await expect(separator).toHaveAttribute("aria-orientation", "vertical");
  const before = await primary.boundingBox();
  const grip = await separator.boundingBox();
  expect(before).not.toBeNull();
  expect(grip).not.toBeNull();
  await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + grip!.width / 2 + 65, grip!.y + grip!.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await primary.boundingBox())?.width ?? 0).toBeGreaterThan(before!.width + 35);
  const savedRatio = await page.evaluate(() => Number(localStorage.getItem("cv-terminal-split-ratio")));
  expect(savedRatio).toBeGreaterThan(0.5);
  expect(savedRatio).toBeLessThanOrEqual(0.8);

  // The ratio belongs to the drawer preference, so remounting a drawer must
  // restore it before the user resizes again.
  await page.locator(".terminal-drawer > div").first().getByRole("button").last().click();
  await expect(page.locator(".terminal-drawer")).toHaveCount(0);
  await openDrawer(page);
  await page.locator(".terminal-drawer button[title*='split right']").click();
  await expect(page.getByRole("separator", { name: "Resize split terminals" })).toHaveAttribute("aria-valuenow", String(Math.round(savedRatio * 100)));

  await page.locator(".terminal-drawer button[title*='split down']").click();
  const horizontalSeparator = page.getByRole("separator", { name: "Resize split terminals" });
  await expect(horizontalSeparator).toHaveAttribute("aria-orientation", "horizontal");
  const primaryDown = page.getByTestId("terminal-split-primary");
  const beforeDown = await primaryDown.boundingBox();
  const downGrip = await horizontalSeparator.boundingBox();
  expect(beforeDown).not.toBeNull();
  expect(downGrip).not.toBeNull();
  await page.mouse.move(downGrip!.x + downGrip!.width / 2, downGrip!.y + downGrip!.height / 2);
  await page.mouse.down();
  await page.mouse.move(downGrip!.x + downGrip!.width / 2, downGrip!.y + downGrip!.height / 2 + 45, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await primaryDown.boundingBox())?.height ?? 0).toBeGreaterThan(beforeDown!.height + 20);
});

test("split down stacks a second live pane below the first", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await spawnTerm(page);
  await openDrawer(page);
  const splitBtn = page.locator("button[title*='split down']").first();
  await expect(splitBtn).toBeVisible({ timeout: 5_000 });
  await splitBtn.click();
  const panes = page.locator(".terminal-drawer .xterm");
  await expect(panes).toHaveCount(2, { timeout: 6_000 });
  // down = vertical arrangement: the second pane sits BELOW the first,
  // not beside it — that's what distinguishes it from split right.
  const b0 = await panes.nth(0).boundingBox();
  const b1 = await panes.nth(1).boundingBox();
  expect(b0).not.toBeNull();
  expect(b1).not.toBeNull();
  expect(b1!.y).toBeGreaterThan(b0!.y + b0!.height - 40);
  // PTY-level: typing into the second pane produces output in ITS rows,
  // and the first pane stays clean — the panes are independent sessions.
  await panes.nth(1).click();
  await page.keyboard.type("printf 'split-down-pane-two\n'");
  await page.keyboard.press("Enter");
  await expect(panes.nth(1).locator(".xterm-rows")).toContainText("split-down-pane-two", { timeout: 8_000 });
  await expect(panes.nth(0).locator(".xterm-rows")).not.toContainText("split-down-pane-two");
});

test("split with a NEW terminal spawns an independent shell in the pane", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const agentsBefore = await page.locator(".react-flow__node-agent").count();
  await page.locator("button[title*='split right']").first().click();
  // With a single agent on the board the pane has no mirror — the NEW
  // button is the way to fill it.
  await expect(page.locator(".terminal-drawer")).toContainText("no second agent", { timeout: 5_000 });
  await page.locator("button[title*='split with a NEW independent terminal']").click();
  // A fresh bash agent is spawned (and lands on the canvas), then the
  // pane auto-assigns it once the daemon reports it.
  await expect.poll(async () => page.locator(".react-flow__node-agent").count(), { timeout: 8_000 }).toBe(agentsBefore + 1);
  const panes = page.locator(".terminal-drawer .xterm");
  await expect(panes).toHaveCount(2, { timeout: 8_000 });
  // PTY-level: the new pane is a live independent shell.
  await panes.nth(1).click();
  await page.keyboard.type("printf 'split-new-shell-alive\n'");
  await page.keyboard.press("Enter");
  await expect(panes.nth(1).locator(".xterm-rows")).toContainText("split-new-shell-alive", { timeout: 8_000 });
  await expect(panes.nth(0).locator(".xterm-rows")).not.toContainText("split-new-shell-alive");
});

test("close split returns the drawer to a single pane", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await spawnTerm(page);
  await openDrawer(page);
  await page.locator("button[title*='split right']").first().click();
  const panes = page.locator(".terminal-drawer .xterm");
  await expect(panes).toHaveCount(2, { timeout: 6_000 });
  await page.locator("button[title='close split']").click();
  await expect(panes).toHaveCount(1, { timeout: 5_000 });
  // The surviving pane is the original terminal and still takes input.
  await panes.first().click();
  await page.keyboard.type("printf 'after-close-split\n'");
  await page.keyboard.press("Enter");
  await expect(panes.first().locator(".xterm-rows")).toContainText("after-close-split", { timeout: 8_000 });
});

test("terminal drawer toolbar controls split, restore, files, clipboard, and dictation", async ({ page, context }) => {
  await page.addInitScript(() => {
    class FakeRecognition {
      continuous = false;
      interimResults = false;
      onend: (() => void) | null = null;
      start() { (window as any).__fakeSpeechRecognition = this; }
      stop() { this.onend?.(); }
    }
    (window as any).SpeechRecognition = FakeRecognition;
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await boot(page);
  await spawnTerm(page);
  await spawnTerm(page);
  await openDrawer(page);
  const drawer = page.locator(".terminal-drawer").first();

  await drawer.hover();
  await drawer.locator("button[title='split down — second terminal below this one']").click();
  await expect(drawer.locator(".xterm")).toHaveCount(2);
  await expect(drawer.locator(":scope > div.min-h-0.flex-1")).toHaveCSS("flex-direction", "column");
  await drawer.locator("button[title='close split']").click();
  await expect(drawer.locator(".xterm")).toHaveCount(1);

  await drawer.locator("button[title='split right — second terminal beside this one']").click();
  await expect(drawer.locator(".xterm")).toHaveCount(2);
  await drawer.locator("button[title='split with a NEW independent terminal — fresh bash shell in this pane']").click();
  const splitPicker = drawer.locator("select[title='which agent this pane shows']");
  await expect(splitPicker.locator("option")).toHaveCount(3, { timeout: 8_000 });
  await expect(splitPicker.locator("option:checked")).toContainText("split-term-");
  await drawer.locator("button[title='close split']").click();
  await expect(drawer.locator(".xterm")).toHaveCount(1);

  const original = await drawer.boundingBox();
  await drawer.locator("button[title='maximize — full terminal']").click();
  await expect(drawer).toHaveCSS("position", "fixed");
  await drawer.locator("button[title='restore']").click();
  await expect(drawer).toHaveCSS("position", "absolute");
  await expect.poll(async () => {
    const restored = await drawer.boundingBox();
    return Math.abs(restored!.width - original!.width) + Math.abs(restored!.height - original!.height);
  }).toBeLessThan(4);

  await drawer.getByTitle("files — open this agent's worktree in the repo explorer").click();
  await expect(page.locator(".react-flow__node-panel [data-panel='explorer']").first()).toBeVisible();

  const terminal = drawer.locator(".xterm").first();
  await terminal.click();
  await page.keyboard.type("printf 'toolbar-clipboard-e2e\\n'");
  await page.keyboard.press("Enter");
  await expect(drawer.locator(".xterm-rows")).toContainText("toolbar-clipboard-e2e", { timeout: 8_000 });
  // xterm paints the echoed command before the coalesced board preview does;
  // clipboard copy reads the shared PTY buffer, so wait for its flush window.
  await page.waitForTimeout(250);
  await drawer.hover();
  await drawer.locator("button[title='copy terminal output to clipboard']").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("toolbar-clipboard-e2e");

  await drawer.locator("button[title='dictate into this terminal']").click();
  await expect(drawer.locator("button[title='stop dictation']")).toBeVisible();
  await drawer.locator("button[title='stop dictation']").click();
  await expect(drawer.locator("button[title='dictate into this terminal']")).toBeVisible();
});

test("terminal drawer toolbar controls split, restore, files, clipboard, and dictation", async ({ page, context }) => {
  await page.addInitScript(() => {
    class FakeRecognition {
      continuous = false;
      interimResults = false;
      onend: (() => void) | null = null;
      start() { (window as any).__fakeSpeechRecognition = this; }
      stop() { this.onend?.(); }
    }
    (window as any).SpeechRecognition = FakeRecognition;
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await boot(page);
  await spawnTerm(page);
  await spawnTerm(page);
  await openDrawer(page);
  const drawer = page.locator(".terminal-drawer").first();

  await drawer.hover();
  await drawer.locator("button[title='split down — second terminal below this one']").click();
  await expect(drawer.locator(".xterm")).toHaveCount(2);
  await expect(drawer.locator(":scope > div.min-h-0.flex-1")).toHaveCSS("flex-direction", "column");
  await drawer.locator("button[title='close split']").click();
  await expect(drawer.locator(".xterm")).toHaveCount(1);

  await drawer.locator("button[title='split right — second terminal beside this one']").click();
  await expect(drawer.locator(".xterm")).toHaveCount(2);
  await drawer.locator("button[title='split with a NEW independent terminal — fresh bash shell in this pane']").click();
  const splitPicker = drawer.locator("select[title='which agent this pane shows']");
  await expect(splitPicker.locator("option")).toHaveCount(3, { timeout: 8_000 });
  await expect(splitPicker.locator("option:checked")).toContainText("split-term-");
  await drawer.locator("button[title='close split']").click();
  await expect(drawer.locator(".xterm")).toHaveCount(1);

  const original = await drawer.boundingBox();
  await drawer.locator("button[title='maximize — full terminal']").click();
  await expect(drawer).toHaveCSS("position", "fixed");
  await drawer.locator("button[title='restore']").click();
  await expect(drawer).toHaveCSS("position", "absolute");
  await expect.poll(async () => {
    const restored = await drawer.boundingBox();
    return Math.abs(restored!.width - original!.width) + Math.abs(restored!.height - original!.height);
  }).toBeLessThan(4);

  await drawer.getByTitle("files — open this agent's worktree in the repo explorer").click();
  await expect(page.locator(".react-flow__node-panel [data-panel='explorer']").first()).toBeVisible();

  const terminal = drawer.locator(".xterm").first();
  await terminal.click();
  await page.keyboard.type("printf 'toolbar-clipboard-e2e\\n'");
  await page.keyboard.press("Enter");
  await expect(drawer.locator(".xterm-rows")).toContainText("toolbar-clipboard-e2e", { timeout: 8_000 });
  // xterm paints the echoed command before the coalesced board preview does;
  // clipboard copy reads the shared PTY buffer, so wait for its flush window.
  await page.waitForTimeout(250);
  await drawer.hover();
  await drawer.locator("button[title='copy terminal output to clipboard']").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("toolbar-clipboard-e2e");

  await drawer.locator("button[title='dictate into this terminal']").click();
  await expect(drawer.locator("button[title='stop dictation']")).toBeVisible();
  await drawer.locator("button[title='stop dictation']").click();
  await expect(drawer.locator("button[title='dictate into this terminal']")).toBeVisible();
});

test("terminal accepts shell input and renders PTY output", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const terminal = page.locator(".xterm").first();
  await expect(terminal).toBeVisible();
  await terminal.click();
  await page.keyboard.type("printf 'terminal-e2e-ok\\n'");
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-rows")).toContainText("terminal-e2e-ok", { timeout: 8_000 });
});

test("multiline terminal paste waits for explicit confirmation", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const terminal = page.locator(".terminal-drawer .xterm").first();
  const textarea = terminal.locator("textarea.xterm-helper-textarea");
  await terminal.click();

  const dispatchPaste = () => textarea.evaluate((el) => {
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", "printf 'guarded-paste-one\\n'\nprintf 'guarded-paste-two\\n'\n");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }));
  });

  await dispatchPaste();
  const confirmation = page.getByTestId("terminal-paste-confirmation");
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText("Paste 2 lines into terminal?");
  await expect(confirmation.getByTestId("terminal-paste-preview")).toContainText("guarded-paste-one");
  await expect(confirmation.getByRole("button", { name: "Cancel terminal paste" })).toBeFocused();
  await expect(page.locator(".terminal-drawer .xterm-rows")).not.toContainText("guarded-paste-one");

  await page.keyboard.press("Escape");
  await expect(confirmation).toHaveCount(0);
  await expect(page.locator(".terminal-drawer .xterm-rows")).not.toContainText("guarded-paste-one");

  await terminal.click();
  await dispatchPaste();
  await confirmation.getByRole("button", { name: "Cancel terminal paste" }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(page.locator(".terminal-drawer .xterm-rows")).not.toContainText("guarded-paste-one");

  await terminal.click();
  await dispatchPaste();
  await page.getByRole("button", { name: "Paste into terminal" }).click();
  const rows = page.locator(".terminal-drawer .xterm-rows");
  await expect(rows).toContainText("guarded-paste-one", { timeout: 8_000 });
  await expect(rows).toContainText("guarded-paste-two", { timeout: 8_000 });
});

test("Tools Pause all suspends PTY commands until Resume all", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const card = page.locator(".agent-card").first();
  await card.locator("[data-testid='agent-card-header']").click();
  await card.locator("[title='Open terminal']").click();
  const terminal = page.locator(".terminal-drawer .xterm").first();
  await expect(terminal).toBeVisible({ timeout: 5_000 });
  await terminal.click();

  await page.keyboard.type("printf '\\x70\\x72\\x65\\x2d\\x70\\x61\\x75\\x73\\x65\\n'");
  await page.keyboard.press("Enter");
  await expect(page.locator(".terminal-drawer .xterm-rows")).toContainText("pre-pause", { timeout: 8_000 });

  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Pause all", exact: true }).click();
  await expect(tools).toBeVisible();
  await tools.getByRole("button", { name: "Close Tools panel" }).click();

  await terminal.click();
  await page.keyboard.type("printf '\\x72\\x65\\x73\\x75\\x6d\\x65\\x2d\\x6d\\x61\\x72\\x6b\\n'");
  await page.keyboard.press("Enter");
  await expect(page.locator(".terminal-drawer .xterm-rows")).not.toContainText("resume-mark", { timeout: 700 });

  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Resume all", exact: true }).click();
  await expect(page.locator(".terminal-drawer .xterm-rows")).toContainText("resume-mark", { timeout: 8_000 });
});

test("terminal card reflects live running/waiting state and the model announced by its PTY", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);

  const card = page.locator(".agent-card").first();
  const status = card.getByTestId("agent-card-status");
  const terminal = page.locator(".terminal-drawer .xterm").first();
  const rows = page.locator(".terminal-drawer .xterm-rows");
  await expect(terminal).toBeVisible();
  await terminal.click();
  await expect(status).toHaveText(/waiting/i, { timeout: 8_000 });

  // A continuously emitting shell process exercises the real status path
  // without invoking a provider CLI or consuming model usage.
  await page.keyboard.type("while :; do printf 'status-running-pulse\\n'; sleep 0.25; done");
  await page.keyboard.press("Enter");
  await expect(rows).toContainText("status-running-pulse", { timeout: 5_000 });
  await expect(status).toHaveText(/running/i, { timeout: 5_000 });

  await page.keyboard.press("Control+c");
  await expect(status).toHaveText(/waiting/i, { timeout: 8_000 });
  await page.keyboard.type("printf 'GPT-6.2-e2e\\n'");
  await page.keyboard.press("Enter");
  await expect(rows).toContainText("GPT-6.2-e2e", { timeout: 8_000 });
  await expect(card).toContainText("GPT-6.2-e2e", { timeout: 8_000 });
});

test("Tools Pause all suspends PTY commands until Resume all", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  const card = page.locator(".agent-card").first();
  await card.locator("[data-testid='agent-card-header']").click();
  await card.locator("[title='Open terminal']").click();
  const terminal = page.locator(".terminal-drawer .xterm").first();
  await expect(terminal).toBeVisible({ timeout: 5_000 });
  await terminal.click();

  await page.keyboard.type("printf '\\x70\\x72\\x65\\x2d\\x70\\x61\\x75\\x73\\x65\\n'");
  await page.keyboard.press("Enter");
  await expect(page.locator(".terminal-drawer .xterm-rows")).toContainText("pre-pause", { timeout: 8_000 });

  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Pause all", exact: true }).click();
  await expect(tools).toBeVisible();
  await tools.getByRole("button", { name: "Close Tools panel" }).click();

  await terminal.click();
  await page.keyboard.type("printf '\\x72\\x65\\x73\\x75\\x6d\\x65\\x2d\\x6d\\x61\\x72\\x6b\\n'");
  await page.keyboard.press("Enter");
  await expect(page.locator(".terminal-drawer .xterm-rows")).not.toContainText("resume-mark", { timeout: 700 });

  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Resume all", exact: true }).click();
  await expect(page.locator(".terminal-drawer .xterm-rows")).toContainText("resume-mark", { timeout: 8_000 });
});

test("terminal search shortcut finds scrollback and Escape returns focus to the TUI", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const terminal = page.locator(".terminal-drawer .xterm").first();
  await terminal.click();
  await page.keyboard.type("printf 'searchable-terminal-line\\n'");
  await page.keyboard.press("Enter");
  const rows = page.locator(".terminal-drawer .xterm-rows");
  await expect(rows).toContainText("searchable-terminal-line", { timeout: 8_000 });

  await page.keyboard.press("Control+f");
  const find = page.getByTestId("terminal-find-input");
  await expect(find).toBeVisible();
  await expect(find).toBeFocused();
  // Typing after the shortcut must search the scrollback, never reach the PTY.
  await page.keyboard.type("searchable-terminal-line");
  await expect(find).toHaveValue("searchable-terminal-line");
  await expect(rows).not.toContainText("searchable-terminal-linesearchable-terminal-line");
  await expect(page.locator(".xterm-search一" )).toHaveCount(0); // keep search UI local to xterm
  await page.keyboard.press("Escape");
  await expect(find).toHaveCount(0);
  await expect(terminal.locator("textarea.xterm-helper-textarea")).toBeFocused();
  await page.keyboard.type("printf 'terminal-focus-restored\\n'");
  await page.keyboard.press("Enter");
  await expect(rows).toContainText("terminal-focus-restored", { timeout: 8_000 });
});

test("popped-out terminal keeps accepting shell input", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  await page.locator("button[title='pop out onto the canvas as a card']").first().click();
  const cardTerminal = page.locator(".react-flow__node-term .xterm").first();
  await expect(cardTerminal).toBeVisible({ timeout: 5_000 });
  await cardTerminal.click();
  await page.keyboard.type("printf 'canvas-terminal-e2e-ok\\n'");
  await page.keyboard.press("Enter");
  await expect(page.locator(".react-flow__node-term .xterm-rows")).toContainText("canvas-terminal-e2e-ok", { timeout: 8_000 });
});

test("offscreen terminal stays mounted, suspends writes, and flushes output on return", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  await page.locator("button[title='pop out onto the canvas as a card']").first().click();
  const cardTerminal = page.locator(".react-flow__node-term .xterm").first();
  await expect(cardTerminal).toBeVisible({ timeout: 5_000 });
  await cardTerminal.evaluate((el) => { el.setAttribute("data-mount-probe", "original"); });

  const suffix = String(Date.now());
  const marker = `offscreen-flush-${suffix}`;

  const panBy = async (dx: number, dy: number, steps: number) => {
    // Drive the real pane wheel handler directly. This is exactly reversible
    // (React Flow applies -delta * panOnScrollSpeed) and does not depend on
    // whether spawn layout put a nopan card under the mouse cursor. Retry the
    // first step until the transform moves: immediately after popping out a
    // terminal, xterm replay can occasionally delay React Flow's wheel listener
    // attachment long enough to swallow one otherwise-valid burst.
    const dispatch = (count: number) => page.evaluate(({ dx, dy, steps, count }) => {
      const pane = document.querySelector(".react-flow__pane");
      if (!pane) throw new Error("react-flow pane missing");
      for (let i = 0; i < count; i++) {
        pane.dispatchEvent(new WheelEvent("wheel", {
          deltaX: (-dx * 2) / steps,
          deltaY: (-dy * 2) / steps,
          bubbles: true,
          cancelable: true,
        }));
      }
    }, { dx, dy, steps, count });
    const transform = () => page.evaluate(() =>
      document.querySelector(".react-flow__viewport")?.getAttribute("style") ?? "");
    const before = await transform();
    let started = false;
    for (let attempt = 0; attempt < 6 && !started; attempt++) {
      await dispatch(1);
      await page.waitForTimeout(70);
      started = (await transform()) !== before;
    }
    if (!started) throw new Error("canvas pane ignored the pan wheel input");
    await dispatch(steps - 1);
    await page.waitForTimeout(120);
  };

  // Move the canvas far enough that even the 240px activation halo is gone.
  await panBy(2600, 800, 20);
  await expect.poll(async () => page.evaluate(() => {
    const far = (rect: DOMRect) =>
      rect.right < -240 || rect.left > window.innerWidth + 240 || rect.bottom < -240 || rect.top > window.innerHeight + 240;
    const term = document.querySelector(".react-flow__node-term")?.getBoundingClientRect();
    const agent = document.querySelector(".agent-card")?.getBoundingClientRect();
    return !!term && !!agent && far(term) && far(agent);
  })).toBe(true);

  await expect.poll(async () => page.locator(".agent-card").first().getAttribute("data-near-viewport")).toBe("false");

  // PTY input does not depend on xterm visibility. Focus the still-mounted
  // helper textarea programmatically (it is far offscreen, so a mouse click is
  // meaningless) and only then schedule output. The marker therefore cannot
  // exist in either terminal model before the card is outside the halo.
  await cardTerminal.locator("textarea.xterm-helper-textarea").evaluate((el: HTMLTextAreaElement) => el.focus());
  // The echoed command line must never contain the contiguous plaintext
  // marker: if it did, the post-return assertion could be satisfied by the
  // echo alone even when the real output bytes were lost offscreen. Splitting
  // the suffix out as a printf %s argument keeps the two halves apart in the
  // echo while the output reassembles them — and unlike \x hex escapes (a
  // bashism dash prints literally, which is exactly how this test failed on
  // every Ubuntu CI run), printf %s is POSIX and behaves identically in
  // bash, dash, zsh and sh everywhere.
  await page.keyboard.type(`sh -c 'sleep 0.5; printf "offscreen-flush-%s\\n" ${suffix}'`);
  await page.keyboard.press("Enter");

  // The shell emits after the card is offscreen. Neither the interactive
  // xterm nor the card's headless-screen preview may parse/paint it yet —
  // but both must retain enough state to catch up losslessly on return.
  await page.waitForTimeout(900);
  const rows = page.locator(".react-flow__node-term .xterm-rows");
  const preview = page.locator(".agent-card [data-testid='agent-terminal-preview']").first();
  await expect(rows).not.toContainText(marker);
  await expect(preview).not.toContainText(marker);
  expect(await page.locator(".react-flow__node-term .xterm").count()).toBe(1);
  expect(await cardTerminal.getAttribute("data-mount-probe")).toBe("original");

  // Exact inverse pan. IntersectionObserver crosses back into the halo and
  // the queued bytes repaint without recreating the xterm DOM element.
  await panBy(-2600, -800, 26);
  await expect(rows).toContainText(marker, { timeout: 8_000 });
  await expect(preview).toContainText(marker, { timeout: 8_000 });
  expect(await cardTerminal.getAttribute("data-mount-probe")).toBe("original");
});

test("terminal drawer resizes and keeps its PTY interactive", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const handle = page.getByTestId("terminal-resize-handle");
  await expect(handle).toBeVisible();
  const panel = handle.locator("xpath=..");
  const before = await panel.boundingBox();
  const grip = await handle.boundingBox();
  const host = page.getByTestId("terminal-xterm-host").first();
  const hostBefore = await host.boundingBox();
  expect(before).not.toBeNull();
  expect(grip).not.toBeNull();
  expect(hostBefore).not.toBeNull();
  const terminal = page.locator(".xterm").first();
  await terminal.click();
  const rows = page.locator(".terminal-drawer .xterm-rows");
  const readPtySize = async (marker: string) => {
    await page.keyboard.type(`printf '${marker} '; stty size`);
    await page.keyboard.press("Enter");
    await expect(rows).toContainText(marker, { timeout: 8_000 });
    await expect.poll(async () => rows.innerText()).toMatch(new RegExp(`${marker}\\s+\\d+\\s+\\d+`));
    const text = await rows.innerText();
    const match = text.match(new RegExp(`${marker}\\s+(\\d+)\\s+(\\d+)`));
    expect(match, `expected ${marker} followed by PTY rows and columns in: ${text}`).not.toBeNull();
    return { rows: Number(match![1]), cols: Number(match![2]) };
  };
  const sizeBefore = await readPtySize("PTY_SIZE_BEFORE");

  await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + grip!.width / 2 + 90, grip!.y + grip!.height / 2 + 60);
  await page.mouse.up();
  await expect.poll(async () => (await panel.boundingBox())?.width ?? 0).toBeGreaterThan(before!.width + 50);
  await expect.poll(async () => (await panel.boundingBox())?.height ?? 0).toBeGreaterThan(before!.height + 30);
  await expect.poll(async () => (await host.boundingBox())?.height ?? 0).toBeGreaterThan(hostBefore!.height + 20);

  await terminal.click();
  await page.keyboard.type("printf 'resized-terminal-e2e-ok\\n'");
  await page.keyboard.press("Enter");
  await expect(rows).toContainText("resized-terminal-e2e-ok", { timeout: 8_000 });
  const sizeAfter = await readPtySize("PTY_SIZE_AFTER");
  expect(sizeAfter.rows).toBeGreaterThan(sizeBefore.rows);
  expect(sizeAfter.cols).toBeGreaterThan(sizeBefore.cols);
});

test("two canvas clients keep one live PTY attached while either client resizes", async ({ page }) => {
  await boot(page);

  // A second page connects to the same real daemon and board, like opening
  // the workspace in another window. Its drawer resize changes the shared
  // PTY geometry, but must not detach the first page or stop PTY output from
  // reaching both mounted xterms.
  const secondPage = await page.context().newPage();
  await secondPage.setViewportSize({ width: 1024, height: 768 });
  await boot(secondPage);
  await secondPage.locator("button[title='Terminal — spawn a plain shell']").first().click();
  await expect(secondPage.locator(".agent-card").first()).toBeVisible({ timeout: 8_000 });
  // A live command proves this is an interactive PTY rather than a restored
  // or completed terminal transcript before adding the mirrored client.
  const secondCard = secondPage.locator(".agent-card").first();
  await secondCard.getByTestId("agent-steering-input").fill("printf 'resize-pty-live\\n'");
  await secondCard.getByTestId("agent-steering-input").press("Enter");
  await expect(secondCard.getByTestId("agent-terminal-preview")).toContainText("resize-pty-live", { timeout: 8_000 });
  await openDrawer(secondPage);
  await openDrawer(page);

  const firstTerminal = page.locator(".terminal-drawer .xterm").first();
  const secondTerminal = secondPage.locator(".terminal-drawer .xterm").first();
  await expect(firstTerminal).toBeVisible();
  await expect(secondTerminal).toBeVisible();

  // Leave room around the second drawer so both grow and shrink drags can
  // move freely without being clipped by the browser viewport.
  await secondPage.addStyleTag({ content: `
    .terminal-drawer { left: 0 !important; bottom: auto !important; top: 100px !important; }
  ` });

  const readPtySize = async (clientPage: import("@playwright/test").Page, terminal: import("@playwright/test").Locator, marker: string) => {
    await terminal.click();
    await clientPage.keyboard.type(`printf '\\n${marker}\\n'; stty size; printf '%s\\n' '${marker}-end'`);
    await clientPage.keyboard.press("Enter");
    const rows = terminal.locator(".xterm-rows");
    await expect(rows).toContainText(`${marker}-end`, { timeout: 8_000 });
    const screen = await rows.textContent() ?? "";
    const end = screen.indexOf(`${marker}-end`);
    const outputMarker = screen.lastIndexOf(marker, end - 1);
    const size = screen.slice(outputMarker + marker.length, end).match(/(\d+)\s+(\d+)/);
    expect(size, `PTY reported its size between ${marker} markers`).not.toBeNull();
    return { rows: Number(size![1]), cols: Number(size![2]) };
  };

  let latestPtyMarker = "";
  const waitForPtySize = async (predicate: (size: { rows: number; cols: number }) => boolean, label: string) => {
    let size = { rows: 0, cols: 0 };
    await expect.poll(async () => {
      latestPtyMarker = `pty-size-${label}-${Date.now()}`;
      size = await readPtySize(page, firstTerminal, latestPtyMarker);
      return predicate(size);
    }, { timeout: 5_000, intervals: [180, 250, 350, 500] }).toBe(true);
    return size;
  };

  const beforeSize = await readPtySize(page, firstTerminal, `pty-size-before-${Date.now()}`);

  const handle = secondPage.getByTestId("terminal-resize-handle");
  const panel = handle.locator("xpath=..");
  const resizeDrawer = async (dx: number, dy: number) => {
    const before = await panel.boundingBox();
    const grip = await handle.boundingBox();
    expect(before).not.toBeNull();
    expect(grip).not.toBeNull();
    await secondPage.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
    await secondPage.mouse.down();
    await secondPage.mouse.move(grip!.x + grip!.width / 2 + dx, grip!.y + grip!.height / 2 + dy, { steps: 8 });
    await secondPage.mouse.up();
    const width = expect.poll(async () => (await panel.boundingBox())?.width ?? 0);
    const height = expect.poll(async () => (await panel.boundingBox())?.height ?? 0);
    if (dx < 0) await width.toBeLessThan(before!.width - Math.max(20, Math.abs(dx) * 0.55));
    else await width.toBeGreaterThan(before!.width + Math.max(20, dx * 0.55));
    if (dy < 0) await height.toBeLessThan(before!.height - Math.max(15, Math.abs(dy) * 0.55));
    else await height.toBeGreaterThan(before!.height + Math.max(15, dy * 0.55));
  };

  // Wait for both FitAddons to settle and choose a baseline after initial
  // mount resizes. The shared PTY uses the smallest mirrored dimensions.
  await secondPage.waitForTimeout(350);
  const settledSize = await readPtySize(page, firstTerminal, `pty-size-settled-${Date.now()}`);
  expect(settledSize.rows).toBeLessThanOrEqual(beforeSize.rows);
  expect(settledSize.cols).toBeLessThanOrEqual(beforeSize.cols);

  // Shrink the second viewport until it is the shared minimum, then assert
  // the real PTY reports that smaller size through stty on the first client.
  await resizeDrawer(-84, -56);
  const smallerSize = await waitForPtySize(
    (size) => size.rows < settledSize.rows && size.cols < settledSize.cols,
    "smaller",
  );
  expect(smallerSize.rows).toBeLessThan(settledSize.rows);
  expect(smallerSize.cols).toBeLessThan(settledSize.cols);
  await expect(secondPage.locator(".terminal-drawer .xterm-rows").first()).toContainText(`${smallerSize.rows} ${smallerSize.cols}`, { timeout: 8_000 });

  // Grow the same limiting pane and verify the shared PTY follows both axes.
  await resizeDrawer(150, 100);

  const afterSize = await waitForPtySize(
    (size) => size.rows > smallerSize.rows && size.cols > smallerSize.cols,
    "after-grow",
  );
  expect(afterSize.rows).toBeGreaterThan(smallerSize.rows);
  expect(afterSize.cols).toBeGreaterThan(smallerSize.cols);
  // The resized PTY is shared server state: the other attached terminal must
  // receive the same size query output as the first client.
  await expect(secondPage.locator(".terminal-drawer .xterm-rows").first()).toContainText(latestPtyMarker, { timeout: 8_000 });
  await expect(secondPage.locator(".terminal-drawer .xterm-rows").first()).toContainText(`${afterSize.rows} ${afterSize.cols}`, { timeout: 8_000 });

  const marker = `shared-pty-resize-${Date.now()}`;
  await firstTerminal.click();
  await page.keyboard.type(`printf '%s\\n' '${marker}'`);
  await page.keyboard.press("Enter");
  await expect(page.locator(".terminal-drawer .xterm-rows").first()).toContainText(marker, { timeout: 8_000 });
  await expect(secondPage.locator(".terminal-drawer .xterm-rows").first()).toContainText(marker, { timeout: 8_000 });
});

test("terminal drawer resize cleans up when pointer interaction is cancelled", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const handle = page.getByTestId("terminal-resize-handle");
  const panel = handle.locator("xpath=..");
  const initial = await panel.boundingBox();
  const grip = await handle.boundingBox();
  expect(initial).not.toBeNull();
  expect(grip).not.toBeNull();

  await page.mouse.move(grip!.x + 2, grip!.y + 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + 72, grip!.y + 52);
  await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true })));
  const cancelled = await panel.boundingBox();
  expect(cancelled!.width).toBeGreaterThan(initial!.width + 30);

  // Once cancelled, subsequent pointer motion must not keep resizing the drawer.
  await page.mouse.move(grip!.x + 170, grip!.y + 140);
  await page.mouse.up();
  await expect.poll(async () => (await panel.boundingBox())?.width ?? 0).toBeCloseTo(cancelled!.width, 0);
  await expect.poll(async () => (await panel.boundingBox())?.height ?? 0).toBeCloseTo(cancelled!.height, 0);
});

test("Escape cancels drawer resize even while xterm keeps focus", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const handle = page.getByTestId("terminal-resize-handle");
  const panel = handle.locator("xpath=..");
  const terminal = page.locator(".terminal-drawer .xterm").first();
  await terminal.click();
  const grip = await handle.boundingBox();
  const initial = await panel.boundingBox();
  expect(grip).not.toBeNull();
  expect(initial).not.toBeNull();

  await page.mouse.move(grip!.x + 2, grip!.y + 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + 72, grip!.y + 52);
  await page.keyboard.press("Escape");
  const cancelled = await panel.boundingBox();
  await page.mouse.move(grip!.x + 170, grip!.y + 140);
  await page.mouse.up();
  await expect.poll(async () => (await panel.boundingBox())?.width ?? 0).toBeCloseTo(cancelled!.width, 0);
  await expect.poll(async () => (await panel.boundingBox())?.height ?? 0).toBeCloseTo(cancelled!.height, 0);
});

test("two canvas clients keep one live PTY attached while either client resizes", async ({ page }) => {
  await boot(page);

  // A second page connects to the same real daemon and board, like opening
  // the workspace in another window. Its drawer resize changes the shared
  // PTY geometry, but must not detach the first page or stop PTY output from
  // reaching both mounted xterms.
  const secondPage = await page.context().newPage();
  await secondPage.setViewportSize({ width: 1024, height: 768 });
  await boot(secondPage);
  await secondPage.locator("button[title='Terminal — spawn a plain shell']").first().click();
  await expect(secondPage.locator(".agent-card").first()).toBeVisible({ timeout: 8_000 });
  // A live command proves this is an interactive PTY rather than a restored
  // or completed terminal transcript before adding the mirrored client.
  const secondCard = secondPage.locator(".agent-card").first();
  await secondCard.getByTestId("agent-steering-input").fill("printf 'resize-pty-live\\n'");
  await secondCard.getByTestId("agent-steering-input").press("Enter");
  await expect(secondCard.getByTestId("agent-terminal-preview")).toContainText("resize-pty-live", { timeout: 8_000 });
  await openDrawer(secondPage);
  await openDrawer(page);

  const firstTerminal = page.locator(".terminal-drawer .xterm").first();
  const secondTerminal = secondPage.locator(".terminal-drawer .xterm").first();
  await expect(firstTerminal).toBeVisible();
  await expect(secondTerminal).toBeVisible();

  // Leave room around the second drawer so both grow and shrink drags can
  // move freely without being clipped by the browser viewport.
  await secondPage.addStyleTag({ content: `
    .terminal-drawer { left: 0 !important; bottom: auto !important; top: 100px !important; }
  ` });

  const readPtySize = async (clientPage: import("@playwright/test").Page, terminal: import("@playwright/test").Locator, marker: string) => {
    await terminal.click();
    await clientPage.keyboard.type(`printf '\\n${marker}\\n'; stty size; printf '%s\\n' '${marker}-end'`);
    await clientPage.keyboard.press("Enter");
    const rows = terminal.locator(".xterm-rows");
    await expect(rows).toContainText(`${marker}-end`, { timeout: 8_000 });
    const screen = await rows.textContent() ?? "";
    const end = screen.indexOf(`${marker}-end`);
    const outputMarker = screen.lastIndexOf(marker, end - 1);
    const size = screen.slice(outputMarker + marker.length, end).match(/(\d+)\s+(\d+)/);
    expect(size, `PTY reported its size between ${marker} markers`).not.toBeNull();
    return { rows: Number(size![1]), cols: Number(size![2]) };
  };

  let latestPtyMarker = "";
  const waitForPtySize = async (predicate: (size: { rows: number; cols: number }) => boolean, label: string) => {
    let size = { rows: 0, cols: 0 };
    await expect.poll(async () => {
      latestPtyMarker = `pty-size-${label}-${Date.now()}`;
      size = await readPtySize(page, firstTerminal, latestPtyMarker);
      return predicate(size);
    }, { timeout: 5_000, intervals: [180, 250, 350, 500] }).toBe(true);
    return size;
  };

  const beforeSize = await readPtySize(page, firstTerminal, `pty-size-before-${Date.now()}`);

  const handle = secondPage.getByTestId("terminal-resize-handle");
  const panel = handle.locator("xpath=..");
  const resizeDrawer = async (dx: number, dy: number) => {
    const before = await panel.boundingBox();
    const grip = await handle.boundingBox();
    expect(before).not.toBeNull();
    expect(grip).not.toBeNull();
    await secondPage.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
    await secondPage.mouse.down();
    await secondPage.mouse.move(grip!.x + grip!.width / 2 + dx, grip!.y + grip!.height / 2 + dy, { steps: 8 });
    await secondPage.mouse.up();
    const width = expect.poll(async () => (await panel.boundingBox())?.width ?? 0);
    const height = expect.poll(async () => (await panel.boundingBox())?.height ?? 0);
    if (dx < 0) await width.toBeLessThan(before!.width - Math.max(20, Math.abs(dx) * 0.55));
    else await width.toBeGreaterThan(before!.width + Math.max(20, dx * 0.55));
    if (dy < 0) await height.toBeLessThan(before!.height - Math.max(15, Math.abs(dy) * 0.55));
    else await height.toBeGreaterThan(before!.height + Math.max(15, dy * 0.55));
  };

  // Wait for both FitAddons to settle and choose a baseline after initial
  // mount resizes. The shared PTY uses the smallest mirrored dimensions.
  await secondPage.waitForTimeout(350);
  const settledSize = await readPtySize(page, firstTerminal, `pty-size-settled-${Date.now()}`);
  expect(settledSize.rows).toBeLessThanOrEqual(beforeSize.rows);
  expect(settledSize.cols).toBeLessThanOrEqual(beforeSize.cols);

  // Shrink the second viewport until it is the shared minimum, then assert
  // the real PTY reports that smaller size through stty on the first client.
  await resizeDrawer(-84, -56);
  const smallerSize = await waitForPtySize(
    (size) => size.rows < settledSize.rows && size.cols < settledSize.cols,
    "smaller",
  );
  expect(smallerSize.rows).toBeLessThan(settledSize.rows);
  expect(smallerSize.cols).toBeLessThan(settledSize.cols);
  await expect(secondPage.locator(".terminal-drawer .xterm-rows").first()).toContainText(`${smallerSize.rows} ${smallerSize.cols}`, { timeout: 8_000 });

  // Grow the same limiting pane and verify the shared PTY follows both axes.
  await resizeDrawer(150, 100);

  const afterSize = await waitForPtySize(
    (size) => size.rows > smallerSize.rows && size.cols > smallerSize.cols,
    "after-grow",
  );
  expect(afterSize.rows).toBeGreaterThan(smallerSize.rows);
  expect(afterSize.cols).toBeGreaterThan(smallerSize.cols);
  // The resized PTY is shared server state: the other attached terminal must
  // receive the same size query output as the first client.
  await expect(secondPage.locator(".terminal-drawer .xterm-rows").first()).toContainText(latestPtyMarker, { timeout: 8_000 });
  await expect(secondPage.locator(".terminal-drawer .xterm-rows").first()).toContainText(`${afterSize.rows} ${afterSize.cols}`, { timeout: 8_000 });

  const marker = `shared-pty-resize-${Date.now()}`;
  await firstTerminal.click();
  await page.keyboard.type(`printf '%s\\n' '${marker}'`);
  await page.keyboard.press("Enter");
  await expect(page.locator(".terminal-drawer .xterm-rows").first()).toContainText(marker, { timeout: 8_000 });
  await expect(secondPage.locator(".terminal-drawer .xterm-rows").first()).toContainText(marker, { timeout: 8_000 });
});

test("terminal drawer resize cleans up when pointer interaction is cancelled", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const handle = page.getByTestId("terminal-resize-handle");
  const panel = handle.locator("xpath=..");
  const initial = await panel.boundingBox();
  const grip = await handle.boundingBox();
  expect(initial).not.toBeNull();
  expect(grip).not.toBeNull();

  await page.mouse.move(grip!.x + 2, grip!.y + 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + 72, grip!.y + 52);
  await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true })));
  const cancelled = await panel.boundingBox();
  expect(cancelled!.width).toBeGreaterThan(initial!.width + 30);

  // Once cancelled, subsequent pointer motion must not keep resizing the drawer.
  await page.mouse.move(grip!.x + 170, grip!.y + 140);
  await page.mouse.up();
  await expect.poll(async () => (await panel.boundingBox())?.width ?? 0).toBeCloseTo(cancelled!.width, 0);
  await expect.poll(async () => (await panel.boundingBox())?.height ?? 0).toBeCloseTo(cancelled!.height, 0);
});

test("Escape cancels drawer resize even while xterm keeps focus", async ({ page }) => {
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const handle = page.getByTestId("terminal-resize-handle");
  const panel = handle.locator("xpath=..");
  const terminal = page.locator(".terminal-drawer .xterm").first();
  await terminal.click();
  const grip = await handle.boundingBox();
  const initial = await panel.boundingBox();
  expect(grip).not.toBeNull();
  expect(initial).not.toBeNull();

  await page.mouse.move(grip!.x + 2, grip!.y + 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + 72, grip!.y + 52);
  await page.keyboard.press("Escape");
  const cancelled = await panel.boundingBox();
  await page.mouse.move(grip!.x + 170, grip!.y + 140);
  await page.mouse.up();
  await expect.poll(async () => (await panel.boundingBox())?.width ?? 0).toBeCloseTo(cancelled!.width, 0);
  await expect.poll(async () => (await panel.boundingBox())?.height ?? 0).toBeCloseTo(cancelled!.height, 0);
});


test("reconnect replays the latest PTY size when a resize happens before the snapshot", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    const sockets: WebSocket[] = [];
    const resizeFrames: { cols: number; rows: number }[] = [];
    Object.defineProperties(window, {
      __canvasSockets: { value: sockets },
      __ptyResizeFrames: { value: resizeFrames },
      __holdReconnectSnapshot: { value: false, writable: true },
    });
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args) {
        const socket = Reflect.construct(target, args) as WebSocket;
        sockets.push(socket);
        const send = socket.send.bind(socket);
        socket.send = (data) => {
          if (typeof data === "string") {
            const message = JSON.parse(data);
            if (message.cmd === "pty_resize") resizeFrames.push({ cols: message.cols, rows: message.rows });
          }
          send(data);
        };
        let onmessage: ((event: MessageEvent) => void) | null = null;
        Object.defineProperty(socket, "onmessage", {
          configurable: true,
          get: () => onmessage,
          set: (handler: ((event: MessageEvent) => void) | null) => {
            onmessage = handler;
            if (!handler) return;
            socket.addEventListener("message", (event) => {
              const message = typeof event.data === "string" ? JSON.parse(event.data) : null;
              if (sockets.length === 2 && (window as any).__holdReconnectSnapshot && message?.type === "snapshot") {
                (window as any).__snapshotHeld = true;
                (window as any).__releaseReconnectSnapshot = () => {
                  handler(event);
                  (window as any).__snapshotReleased = true;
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
  });
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const handle = page.getByTestId("terminal-resize-handle");
  const panel = handle.locator("xpath=..");
  const resize = async (dx: number, dy: number) => {
    const box = await panel.boundingBox();
    const grip = await handle.boundingBox();
    expect(box).not.toBeNull();
    expect(grip).not.toBeNull();
    await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip!.x + grip!.width / 2 + dx, grip!.y + grip!.height / 2 + dy, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await panel.boundingBox())?.width ?? 0).toBeGreaterThan(box!.width + dx * 0.5);
  };

  await page.evaluate(() => (window as any).__canvasSockets[0].close());
  await page.waitForFunction(() => (window as any).__canvasSockets[0].readyState === WebSocket.CLOSED);
  await page.evaluate(() => { (window as any).__holdReconnectSnapshot = true; });
  await resize(100, 65);
  await page.waitForFunction(() => (window as any).__canvasSockets.length >= 2, { timeout: 12_000 });
  await page.waitForFunction(() => (window as any).__snapshotHeld === true, { timeout: 12_000 });

  // This real drawer resize is sent over the newly open socket while the
  // reconnect snapshot is held. Snapshot replay must not roll it back.
  await resize(120, 75);
  await page.waitForTimeout(250);
  await page.evaluate(() => (window as any).__releaseReconnectSnapshot());
  await page.waitForFunction(() => (window as any).__snapshotReleased === true);

  const expected = await page.evaluate(() => (window as any).__ptyResizeFrames.at(-1));
  expect(expected).toBeTruthy();
  const terminal = page.locator(".terminal-drawer .xterm").first();
  await terminal.click();
  await page.keyboard.type("stty size; printf 'reconnect-latest-size-end\\n'");
  await page.keyboard.press("Enter");
  const rows = page.locator(".terminal-drawer .xterm-rows");
  await expect(rows).toContainText("reconnect-latest-size-end", { timeout: 8_000 });
  const output = await rows.textContent() ?? "";
  const markerIndex = output.lastIndexOf("reconnect-latest-size-end");
  const actual = output.slice(0, markerIndex).match(/(\d+)\s+(\d+)(?!.*\d+\s+\d+)/s);
  expect(actual, "the PTY reports the final size sent through the UI").not.toBeNull();
  expect({ rows: Number(actual![1]), cols: Number(actual![2]) }).toEqual({ rows: expected.rows, cols: expected.cols });
});

test("reconnecting rebuilds a live terminal from scrollback without duplicate history", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    const sockets: WebSocket[] = [];
    Object.defineProperty(window, "__canvasSockets", { value: sockets });
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args) {
        const socket = Reflect.construct(target, args) as WebSocket;
        sockets.push(socket);
        return socket;
      },
    });
  });
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const terminal = page.locator(".terminal-drawer .xterm").first();
  await terminal.click();
  await page.keyboard.type("printf 'reconnect-history-once\\n'");
  await page.keyboard.press("Enter");
  const rows = page.locator(".terminal-drawer .xterm-rows");
  const markerCount = () => rows.evaluate((el) => (el.textContent?.match(/reconnect-history-once/g) ?? []).length);
  await expect.poll(markerCount).toBeGreaterThan(0);
  const beforeReconnect = await markerCount();

  await page.evaluate(() => {
    const socket = (window as any).__canvasSockets[0] as WebSocket;
    socket.close();
  });
  await page.waitForFunction(() => (window as any).__canvasSockets.length >= 2, { timeout: 12_000 });
  await expect(page.locator("[data-testid='daemon-status']")).toHaveAttribute("aria-label", "Canvas daemon connected", { timeout: 12_000 });
  await expect.poll(markerCount).toBe(beforeReconnect);
});

test("exited Claude node starts a fresh provider session in place", async ({ page }) => {
  const { port, token } = await boot(page);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  const messages: Record<string, any>[] = [];
  socket.on("message", (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch { /* binary PTY frames */ }
  });
  await new Promise<void>((resolveOpen, reject) => {
    socket.once("open", resolveOpen);
    socket.once("error", reject);
  });
  const name = `claude-fresh-e2e-${Date.now()}`;
  socket.send(JSON.stringify({
    cmd: "spawn_agent",
    name,
    command: "claude",
    cwd: ".",
    permission: "supervised",
    workspace_id: null,
    board_id: null,
    account_id: null,
    initial_input: null,
  }));
  try {
    await expect.poll(() => messages.find((m) => m.type === "spawned" && m.name === name), { timeout: 8_000 }).toBeTruthy();
    const initial = messages.find((m) => m.type === "spawned" && m.name === name)!;
    await expect.poll(() => messages.some((m) => m.type === "status" && m.agent_id === initial.agent_id && m.status === "exited"), { timeout: 12_000 }).toBe(true);

    const card = page.locator(".agent-card").filter({ hasText: name });
    await expect(card).toBeVisible({ timeout: 8_000 });
    await card.locator("[data-testid='agent-card-header']").click();
    await card.getByRole("button", { name: "Open terminal" }).click();
    const drawer = page.locator(".terminal-drawer").first();
    await expect(drawer.getByRole("button", { name: "new session" })).toBeVisible({ timeout: 5_000 });
    await drawer.hover();
    await drawer.getByRole("button", { name: "new session" }).click();

    await expect.poll(
      () => messages.filter((m) => m.type === "spawned" && m.agent_id === initial.agent_id).length,
      { timeout: 8_000 },
    ).toBeGreaterThanOrEqual(2);
    const starts = messages.filter((m) => m.type === "spawned" && m.agent_id === initial.agent_id);
    expect(starts[1].session.session_id).not.toBe(initial.session.session_id);
    expect(starts[1].command).toBe("claude");
    expect(starts[1].worktree).toBe(initial.worktree);
  } finally {
    socket.close();
  }
});

test("exited Codex node continues its conversation in the same worktree", async ({ page }) => {
  const { port, token } = await boot(page);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  const messages: Record<string, any>[] = [];
  socket.on("message", (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch { /* binary PTY frames */ }
  });
  await new Promise<void>((resolveOpen, reject) => {
    socket.once("open", resolveOpen);
    socket.once("error", reject);
  });
  const name = `codex-resume-e2e-${Date.now()}`;
  socket.send(JSON.stringify({
    cmd: "spawn_agent",
    name,
    command: "codex",
    cwd: ".",
    permission: "supervised",
    workspace_id: null,
    board_id: null,
    account_id: null,
    initial_input: null,
  }));
  try {
    await expect.poll(() => messages.find((m) => m.type === "spawned" && m.name === name), { timeout: 8_000 }).toBeTruthy();
    const initial = messages.find((m) => m.type === "spawned" && m.name === name)!;
    expect(initial.session).toMatchObject({
      provider: "codex",
      adapter_version: 1,
      strategy: "continue-last-in-cwd",
      session_id: null,
    });
    await expect.poll(() => messages.some((m) => m.type === "status" && m.agent_id === initial.agent_id && m.status === "exited"), { timeout: 12_000 }).toBe(true);

    const card = page.locator(".agent-card").filter({ hasText: name });
    await expect(card).toBeVisible({ timeout: 8_000 });
    await card.locator("[data-testid='agent-card-header']").click();
    await card.getByRole("button", { name: "Open terminal" }).click();
    const drawer = page.locator(".terminal-drawer").first();
    await expect(drawer.getByRole("button", { name: "continue" })).toBeVisible({ timeout: 5_000 });
    await drawer.hover();
    await drawer.getByRole("button", { name: "continue" }).click();

    await expect.poll(
      () => messages.filter((m) => m.type === "spawned" && m.agent_id === initial.agent_id).length,
      { timeout: 8_000 },
    ).toBeGreaterThanOrEqual(2);
    const starts = messages.filter((m) => m.type === "spawned" && m.agent_id === initial.agent_id);
    expect(starts[1].command).toBe("codex");
    expect(starts[1].worktree).toBe(initial.worktree);
    await expect(drawer.locator(".xterm-rows")).toContainText(
      "fake Codex invocation: resume --last",
      { timeout: 8_000 },
    );
  } finally {
    socket.close();
  }
});

test("exited Gemini node continues its conversation in the same worktree", async ({ page }) => {
  const { port, token } = await boot(page);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  const messages: Record<string, any>[] = [];
  socket.on("message", (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch { /* binary PTY frames */ }
  });
  await new Promise<void>((resolveOpen, reject) => {
    socket.once("open", resolveOpen);
    socket.once("error", reject);
  });
  const name = `gemini-resume-e2e-${Date.now()}`;
  socket.send(JSON.stringify({
    cmd: "spawn_agent",
    name,
    command: "gemini",
    cwd: ".",
    permission: "supervised",
    workspace_id: null,
    board_id: null,
    account_id: null,
    initial_input: null,
  }));
  try {
    await expect.poll(() => messages.find((m) => m.type === "spawned" && m.name === name), { timeout: 8_000 }).toBeTruthy();
    const initial = messages.find((m) => m.type === "spawned" && m.name === name)!;
    expect(initial.session).toMatchObject({
      provider: "gemini-cli",
      adapter_version: 1,
      strategy: "continue-latest-in-cwd",
      session_id: null,
    });
    await expect.poll(() => messages.some((m) => m.type === "status" && m.agent_id === initial.agent_id && m.status === "exited"), { timeout: 12_000 }).toBe(true);

    const card = page.locator(".agent-card").filter({ hasText: name });
    await expect(card).toBeVisible({ timeout: 8_000 });
    await card.locator("[data-testid='agent-card-header']").click();
    await card.getByRole("button", { name: "Open terminal" }).click();
    const drawer = page.locator(".terminal-drawer").first();
    await expect(drawer.getByRole("button", { name: "continue" })).toBeVisible({ timeout: 5_000 });
    await drawer.hover();
    await drawer.getByRole("button", { name: "continue" }).click();

    await expect.poll(
      () => messages.filter((m) => m.type === "spawned" && m.agent_id === initial.agent_id).length,
      { timeout: 8_000 },
    ).toBeGreaterThanOrEqual(2);
    const resumedMessageOffset = messages.length;
    const starts = messages.filter((m) => m.type === "spawned" && m.agent_id === initial.agent_id);
    expect(starts[1].command).toBe("gemini");
    expect(starts[1].worktree).toBe(initial.worktree);
    await expect(drawer.locator(".xterm-rows")).toContainText(
      "fake Gemini invocation: --resume latest",
      { timeout: 8_000 },
    );
    await expect(drawer.locator(".xterm-rows")).toContainText(
      `fake Gemini cwd: ${realpathSync(initial.worktree)}`,
      { timeout: 8_000 },
    );
    await expect.poll(
      () => messages.slice(resumedMessageOffset).filter((m) => m.type === "status" && m.agent_id === initial.agent_id && m.status === "exited").length,
      { timeout: 12_000 },
    ).toBeGreaterThanOrEqual(1);
    await expect(drawer.getByRole("button", { name: "new session" })).toBeVisible({ timeout: 12_000 });
    await drawer.hover();
    await drawer.getByRole("button", { name: "new session" }).click();
    await expect.poll(
      () => messages.filter((m) => m.type === "spawned" && m.agent_id === initial.agent_id).length,
      { timeout: 8_000 },
    ).toBeGreaterThanOrEqual(3);
    const fresh = messages.filter((m) => m.type === "spawned" && m.agent_id === initial.agent_id)[2];
    expect(fresh.command).toBe("gemini");
    expect(fresh.worktree).toBe(initial.worktree);
    expect(fresh.session).toMatchObject({
      provider: "gemini-cli",
      adapter_version: 1,
      strategy: "continue-latest-in-cwd",
      session_id: null,
    });
  } finally {
    socket.close();
  }
});

test("PTY resize made while disconnected is replayed after reconnect", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    const sockets: WebSocket[] = [];
    Object.defineProperty(window, "__canvasSockets", { value: sockets });
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args) {
        const socket = Reflect.construct(target, args) as WebSocket;
        sockets.push(socket);
        return socket;
      },
    });
  });
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);
  const terminal = page.locator(".terminal-drawer .xterm").first();
  const rows = page.locator(".terminal-drawer .xterm-rows");
  const runSizeProbe = async (label: string) => {
    await terminal.click();
    await page.keyboard.type(`printf '${label}:'; stty size`);
    await page.keyboard.press("Enter");
    await expect(rows).toContainText(`${label}:`, { timeout: 8_000 });
    const text = await rows.innerText();
    const match = text.match(new RegExp(`${label}:(\\d+)\\s+(\\d+)`));
    if (!match) throw new Error(`Could not read PTY size from terminal output: ${text}`);
    return { rows: Number(match[1]), cols: Number(match[2]) };
  };

  const before = await runSizeProbe("before-size");
  await page.evaluate(() => (window as any).__canvasSockets[0].close());
  await page.waitForFunction(() => (window as any).__canvasSockets[0].readyState === WebSocket.CLOSED, { timeout: 5_000 });
  await page.waitForTimeout(100);

  const handle = page.getByTestId("terminal-resize-handle");
  const panel = handle.locator("xpath=..");
  const beforeBox = await panel.boundingBox();
  const grip = await handle.boundingBox();
  expect(beforeBox).not.toBeNull();
  expect(grip).not.toBeNull();
  await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + grip!.width / 2 + 180, grip!.y + grip!.height / 2 + 100, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await panel.boundingBox())?.width ?? 0).toBeGreaterThan(beforeBox!.width + 100);
  await expect.poll(async () => (await panel.boundingBox())?.height ?? 0).toBeGreaterThan(beforeBox!.height + 50);

  await page.waitForFunction(() => (window as any).__canvasSockets.length >= 2, { timeout: 12_000 });
  await expect(page.locator("[data-testid='daemon-status']")).toHaveAttribute("aria-label", "Canvas daemon connected", { timeout: 12_000 });
  const after = await runSizeProbe("after-size");
  expect(after.cols, "reconnected PTY should adopt the wider terminal").toBeGreaterThan(before.cols);
  expect(after.rows, "reconnected PTY should adopt the taller terminal").toBeGreaterThan(before.rows);
});

test("PTY resize stays pending until the daemon ACK arrives", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    const sockets: WebSocket[] = [];
    Object.defineProperties(window, {
      __canvasSockets: { value: sockets },
      __resizeFrames: { value: [] },
      __resizeAckDropped: { value: 0, writable: true },
      __dropResizeAcks: { value: false, writable: true },
    });
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args) {
        const socket = Reflect.construct(target, args) as WebSocket;
        sockets.push(socket);
        const send = socket.send.bind(socket);
        socket.send = (data) => {
          if (typeof data === "string") {
            const message = JSON.parse(data);
            if (message.cmd === "pty_resize") (window as any).__resizeFrames.push(message);
          }
          send(data);
        };
        const onmessage = Object.getOwnPropertyDescriptor(NativeWebSocket.prototype, "onmessage");
        if (onmessage?.get && onmessage.set) {
          Object.defineProperty(socket, "onmessage", {
            configurable: true,
            get() { return onmessage.get!.call(socket); },
            set(value) {
              if (typeof value === "function") {
                onmessage.set!.call(socket, (event: MessageEvent) => {
                if (typeof event.data === "string") {
                  const message = JSON.parse(event.data);
                  if (message.type === "pty_resized" && (window as any).__dropResizeAcks) {
                    (window as any).__resizeAckDropped += 1;
                    return;
                  }
                }
                  value.call(socket, event);
                });
              } else {
                onmessage.set!.call(socket, value);
              }
            },
          });
        }
        return socket;
      },
    });
  });
  await boot(page);
  await spawnTerm(page);
  await openDrawer(page);

  await page.evaluate(() => { (window as any).__dropResizeAcks = true; });
  const handle = page.getByTestId("terminal-resize-handle");
  const panel = handle.locator("xpath=..");
  const beforeBox = await panel.boundingBox();
  const grip = await handle.boundingBox();
  expect(beforeBox).not.toBeNull();
  expect(grip).not.toBeNull();
  await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip!.x + grip!.width / 2 + 160, grip!.y + grip!.height / 2 + 90, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await panel.boundingBox())?.width ?? 0).toBeGreaterThan(beforeBox!.width + 80);
  await expect.poll(() => page.evaluate(() => (window as any).__resizeAckDropped)).toBeGreaterThan(0);

  // The daemon already applied the first request, but the browser never saw
  // its ACK. Reconnect must replay it instead of treating WebSocket.send as
  // proof of application.
  await page.evaluate(() => (window as any).__canvasSockets[0].close());
  await page.waitForFunction(() => (window as any).__canvasSockets.length >= 2, { timeout: 12_000 });
  await expect(page.locator("[data-testid='daemon-status']")).toHaveAttribute("aria-label", "Canvas daemon connected", { timeout: 12_000 });
  await expect.poll(() => page.evaluate(() => (window as any).__resizeFrames.length)).toBeGreaterThan(1);
  await page.evaluate(() => { (window as any).__dropResizeAcks = false; });
});

test("reconnecting a terminal tab without a pending resize does not overwrite another tab's PTY size", async ({ browser }) => {
  const tabA = await browser.newPage();
  const tabB = await browser.newPage();
  for (const page of [tabA, tabB]) {
    await page.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      const sockets: WebSocket[] = [];
      const resizeFrames: unknown[] = [];
      Object.defineProperties(window, {
        __canvasSockets: { value: sockets },
        __ptyResizeFrames: { value: resizeFrames },
      });
      window.WebSocket = new Proxy(NativeWebSocket, {
        construct(target, args) {
          const socket = Reflect.construct(target, args) as WebSocket;
          sockets.push(socket);
          const send = socket.send.bind(socket);
          socket.send = (data) => {
            if (typeof data === "string") {
              const message = JSON.parse(data);
              if (message.cmd === "pty_resize") resizeFrames.push(message);
            }
            send(data);
          };
          return socket;
        },
      });
    });
  }
  await boot(tabA);
  await spawnTerm(tabA);
  const node = tabA.locator(".react-flow__node-agent").first();
  await expect(node).toBeVisible();
  const agentId = await node.getAttribute("data-id");
  expect(agentId).toBeTruthy();
  const open = async (page: import("@playwright/test").Page) => {
    const card = page.locator(`.react-flow__node[data-id="${agentId}"]`);
    await expect(card).toBeVisible({ timeout: 8_000 });
    const rect = await card.boundingBox();
    expect(rect).not.toBeNull();
    await page.mouse.click(rect!.x + 30, rect!.y + 30, { button: "right" });
    await page.locator(".cv-menu").getByRole("button", { name: "open terminal" }).click();
    const terminal = page.locator(".terminal-drawer .xterm").first();
    await expect(terminal).toBeVisible({ timeout: 8_000 });
    return terminal;
  };
  const termA = await open(tabA);
  const stackInfo = stack();
  await tabB.goto(`http://127.0.0.1:${stackInfo.port}/?token=${stackInfo.token}`);
  await expect(tabB.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  const termB = await open(tabB);
  const resizeTabB = tabB.getByTestId("terminal-resize-handle");
  const initialPanelBox = await resizeTabB.locator("xpath=..").boundingBox();
  const initialGrip = await resizeTabB.boundingBox();
  expect(initialPanelBox).not.toBeNull();
  expect(initialGrip).not.toBeNull();
  await tabB.mouse.move(initialGrip!.x + initialGrip!.width / 2, initialGrip!.y + initialGrip!.height / 2);
  await tabB.mouse.down();
  await tabB.mouse.move(initialGrip!.x + initialGrip!.width / 2 + 140, initialGrip!.y + initialGrip!.height / 2 + 60, { steps: 6 });
  await tabB.mouse.up();
  await expect.poll(async () => (await resizeTabB.locator("xpath=..").boundingBox())?.width ?? 0).toBeGreaterThan(initialPanelBox!.width + 100);
  await expect.poll(async () => (await resizeTabB.locator("xpath=..").boundingBox())?.height ?? 0).toBeGreaterThan(initialPanelBox!.height + 40);
  const noPendingResize = (page: import("@playwright/test").Page) =>
    page.evaluate((id) => !(window as any).useBoard?.getState().pendingPtyResize[id], agentId);
  await expect.poll(() => noPendingResize(tabA)).toBe(true);
  await expect.poll(() => noPendingResize(tabB)).toBe(true);
  const sizeOn = async (page: import("@playwright/test").Page, terminal: import("@playwright/test").Locator, marker: string) => {
    await terminal.click();
    await page.keyboard.type(`printf '${marker}:'; stty size`);
    await page.keyboard.press("Enter");
    const rows = page.locator(".terminal-drawer .xterm-rows");
    await expect(rows).toContainText(`${marker}:`, { timeout: 8_000 });
    const text = await rows.innerText();
    const match = text.match(new RegExp(`${marker}:(\\d+)\\s+(\\d+)`));
    if (!match) throw new Error(`Could not read PTY dimensions: ${text}`);
    return { rows: Number(match[1]), cols: Number(match[2]) };
  };
  const initial = await sizeOn(tabA, termA, "shared-before");
  const disconnect = async (page: import("@playwright/test").Page) => {
    await page.evaluate(() => (window as any).__canvasSockets[0].close());
    await page.waitForFunction(() => (window as any).__canvasSockets[0].readyState === WebSocket.CLOSED, { timeout: 5_000 });
  };
  await disconnect(tabA);
  const handle = resizeTabB;
  const beforeBox = await handle.locator("xpath=..").boundingBox();
  const grip = await handle.boundingBox();
  expect(beforeBox).not.toBeNull();
  expect(grip).not.toBeNull();
  await tabB.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
  await tabB.mouse.down();
  await tabB.mouse.move(grip!.x + grip!.width / 2 + 180, grip!.y + grip!.height / 2 + 100, { steps: 8 });
  await tabB.mouse.up();
  await expect.poll(async () => (await handle.locator("xpath=..").boundingBox())?.width ?? 0).toBeGreaterThan(beforeBox!.width + 100);
  await expect.poll(async () => (await handle.locator("xpath=..").boundingBox())?.height ?? 0).toBeGreaterThan(beforeBox!.height + 50);
  const newSharedSize = await sizeOn(tabB, termB, "shared-after-tab-b-resize");
  await expect.poll(() => noPendingResize(tabB)).toBe(true);
  expect(newSharedSize.cols).toBeGreaterThan(initial.cols);
  expect(newSharedSize.rows).toBeGreaterThan(initial.rows);
  await disconnect(tabB);
  const resizeFramesBeforeTabAReconnect = await tabA.evaluate(() => (window as any).__ptyResizeFrames.length);
  await tabA.waitForFunction(() => (window as any).__canvasSockets.length >= 2, { timeout: 12_000 });
  await expect(tabA.locator("[data-testid='daemon-status']")).toHaveAttribute("aria-label", "Canvas daemon connected", { timeout: 12_000 });

  // Reconnect status chrome can briefly change the drawer's measured height.
  // This is observer churn, not a user resize; it must not overwrite tab B's
  // newer dimensions on the shared PTY.
  await tabA.locator(".terminal-drawer").evaluate((drawer) => {
    const previousHeight = (drawer as HTMLElement).style.height;
    (drawer as HTMLElement).style.height = "240px";
    window.setTimeout(() => { (drawer as HTMLElement).style.height = previousHeight; }, 160);
  });
  await tabA.waitForTimeout(750);
  await expect.poll(() => tabA.evaluate(() => (window as any).__ptyResizeFrames.length)).toBe(resizeFramesBeforeTabAReconnect);
  const afterTabAReconnect = await tabA.evaluate(async () => {
    const terminal = document.querySelector(".terminal-drawer .xterm") as HTMLElement | null;
    if (!terminal) throw new Error("terminal drawer missing after reconnect");
    terminal.focus();
    const textarea = terminal.querySelector("textarea.xterm-helper-textarea") as HTMLTextAreaElement | null;
    if (!textarea) throw new Error("xterm input missing after reconnect");
    textarea.value = "";
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true, data: "", inputType: "insertText" }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const screen = terminal.querySelector(".xterm-screen") as HTMLElement | null;
    return { width: screen?.clientWidth, height: screen?.clientHeight };
  });
  expect(afterTabAReconnect.width).toBeGreaterThan(0);
  expect(afterTabAReconnect.height).toBeGreaterThan(0);
  expect(await tabA.evaluate(() => (window as any).__ptyResizeFrames.length)).toBe(resizeFramesBeforeTabAReconnect);
  await tabA.close();
  await tabB.close();
});
