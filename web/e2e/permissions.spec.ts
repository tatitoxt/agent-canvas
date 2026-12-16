import { test, expect } from "./fixtures.mjs";
import WebSocket from "ws";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

/** Fresh control connection — the snapshot is the daemon's own state of
 * record: agent permission levels and held (unapproved) inputs. */
function snapshotOf(): Promise<any> {
  const { port, token } = stack();
  return new Promise((res) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.onopen = () => ws.send(JSON.stringify({ cmd: "authenticate", token }));
    const timer = setTimeout(() => { try { ws.close(); } catch {} res(null); }, 6_000);
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") {
          clearTimeout(timer);
          ws.close();
          res(msg);
        }
      } catch { /* binary frames */ }
    };
    ws.onerror = () => { clearTimeout(timer); res(null); };
  });
}

async function boot(page: import("@playwright/test").Page) {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/#token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
}

test("permission lifecycle: supervised gate approve/deny, ladder cycle, daemon state", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  const card = page.locator(".react-flow__node-agent").first();
  await expect(card).toBeVisible({ timeout: 10_000 });
  const agentId = await card.getAttribute("data-id");
  expect(agentId).toBeTruthy();

  // Fresh spawns land on the most restrictive rung.
  const pill = card.locator("button[title^='Permission level']");
  await expect(pill).toHaveText("supervised");

  // Terminal drawer — where command output is observed. Right-click through
  // the locator (not a pre-measured bounding box): spawning the card focuses
  // it with an animated fitView, so raw coordinates can land off the card
  // while the camera is still in flight. locator.click waits for the
  // element's box to be stable before dispatching.
  await card.click({ button: "right", position: { x: 30, y: 30 } });
  await page.locator(".cv-menu").getByRole("button", { name: "open terminal" }).click();
  const rows = page.locator(".terminal-drawer .xterm-rows");
  await expect(rows).toBeVisible({ timeout: 8_000 });

  const steer = async (command: string) => {
    const input = card.locator("[data-testid='agent-steering-input']");
    // The submit path drops input silently while canSteer is false (ws
    // reconnect / transient status) — it early-returns without sending and
    // without clearing. A successful submit empties the textarea, so retry
    // fill+Enter until the field clears: that is the observable "sent".
    await expect(async () => {
      await input.fill(command);
      await expect(input).toHaveValue(command);
      await input.press("Enter");
      await expect(input).toHaveValue("");
    }, { timeout: 10_000 }).toPass();
  };
  const uniq = Date.now().toString(36);

  // Benign input is NOT gated even when supervised — the gate is selective.
  await steer(`echo benign-${uniq}`);
  await expect(rows).toContainText(`benign-${uniq}`, { timeout: 8_000 });

  // Sensitive input IS held: no execution, and the daemon's own snapshot
  // records the held line under approvals.
  await steer(`sudo -n true; echo gated-one-${uniq}`);
  await page.waitForTimeout(1_500);
  await expect(rows).not.toContainText(`gated-one-${uniq}`);
  let snap = await snapshotOf();
  expect(snap?.approvals?.[agentId!], "daemon must hold the sensitive input").toContain("sudo");

  // A maximized terminal cannot bury the global approval decision. Restore it
  // afterwards so the rest of this test continues to exercise Inbox delivery.
  const drawer = page.locator(".terminal-drawer").first();
  await drawer.locator("button[title='maximize — full terminal']").click();
  const approvalBar = page.getByTestId("global-approval-bar");
  await expect(approvalBar).toBeVisible();
  const terminalZ = await drawer.evaluate((el) => Number(getComputedStyle(el).zIndex));
  const approvalZ = await page.getByTestId("global-approval-bar-frame").evaluate((el) => Number(getComputedStyle(el).zIndex));
  expect(approvalZ).toBeGreaterThan(terminalZ);
  await expect(approvalBar.getByRole("button", { name: "allow" })).toBeVisible();

  // A modal palette in a short window wins hit-testing wherever it overlaps
  // the approval surface; palette clicks must never become approval clicks.
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 680, height: 520 });
  await page.keyboard.press("Control+K");
  const palette = page.getByTestId("command-palette");
  await expect(palette).toBeVisible();
  await palette.locator("input").fill("spawn");
  const paletteBox = await palette.boundingBox();
  const overlapApprovalBox = await approvalBar.boundingBox();
  expect(paletteBox).toBeTruthy();
  expect(overlapApprovalBox).toBeTruthy();
  const hitX = (Math.max(paletteBox!.x, overlapApprovalBox!.x) + Math.min(paletteBox!.x + paletteBox!.width, overlapApprovalBox!.x + overlapApprovalBox!.width)) / 2;
  const hitY = (Math.max(paletteBox!.y, overlapApprovalBox!.y) + Math.min(paletteBox!.y + paletteBox!.height, overlapApprovalBox!.y + overlapApprovalBox!.height)) / 2;
  const hitIsPalette = await page.evaluate(([x, y]) => {
    return Boolean(document.elementFromPoint(x, y)?.closest('[data-testid="command-palette"]'));
  }, [hitX, hitY]);
  expect(hitIsPalette, "command palette must intercept overlapping clicks").toBe(true);
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  if (viewport) await page.setViewportSize(viewport);

  await drawer.locator("button[title='restore']").click();

  // Approve through the live Inbox panel — the stashed payload executes.
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Inbox to canvas" }).click();
  const inbox = page.locator(".react-flow__node-panel [data-panel='inbox']").first();
  await expect(inbox).toBeVisible();
  await expect(inbox).toContainText("sudo", { timeout: 8_000 });
  const group = inbox.getByRole("button", { name: /Approve commands/ });
  const bell = page.locator(".cv-topbar-fuse").getByRole("button", { name: "Inbox", exact: true });
  await expect(bell.locator(".cv-chrome-count")).toHaveText("1");
  await group.click();
  await expect(group).toHaveAttribute("aria-expanded", "false");
  await expect(inbox.getByRole("button", { name: "allow", exact: true })).toHaveCount(0);
  await expect(bell.locator(".cv-chrome-count")).toHaveText("1");
  await group.click();
  await inbox.getByRole("button", { name: "allow", exact: true }).click();
  await expect(rows).toContainText(`gated-one-${uniq}`, { timeout: 8_000 });
  snap = await snapshotOf();
  expect(snap?.approvals?.[agentId!], "approval consumed the held input").toBeUndefined();

  // Deny: the stashed payload is dropped — it never reaches the PTY.
  await steer(`sudo -n true; echo gated-two-${uniq}`);
  await expect(inbox).toContainText("sudo", { timeout: 8_000 });
  await inbox.getByRole("button", { name: "deny", exact: true }).click();
  await page.waitForTimeout(1_500);
  await expect(rows).not.toContainText(`gated-two-${uniq}`);
  snap = await snapshotOf();
  expect(snap?.approvals?.[agentId!]).toBeUndefined();

  // Ladder up, verifying each rung in the daemon's own state.
  const expectLevel = async (level: string) => {
    await expect.poll(async () => {
      const s = await snapshotOf();
      return s?.agents?.find?.((a: any) => a.agent_id === agentId || a.id === agentId)?.permission
        ?? s?.agents?.[agentId!]?.permission;
    }, { timeout: 6_000 }).toBe(level);
  };
  await pill.click(); // supervised → auto_accept
  await expectLevel("auto_accept");
  await pill.click(); // auto_accept → auto
  await expectLevel("auto");

  // At auto the same sensitive input runs immediately — no approval roundtrip.
  await steer(`sudo -n true; echo free-three-${uniq}`);
  await expect(rows).toContainText(`free-three-${uniq}`, { timeout: 8_000 });
  snap = await snapshotOf();
  expect(snap?.approvals?.[agentId!]).toBeUndefined();

  await pill.click(); // auto → full
  await expectLevel("full");

  // Back down the ladder — the gate re-engages.
  await pill.click(); // full → supervised (cycles)
  await expectLevel("supervised");
  await steer(`sudo -n true; echo gated-four-${uniq}`);
  await page.waitForTimeout(1_500);
  await expect(rows).not.toContainText(`gated-four-${uniq}`);
  snap = await snapshotOf();
  expect(snap?.approvals?.[agentId!], "gate re-engaged after cycling back").toContain("sudo");
});
