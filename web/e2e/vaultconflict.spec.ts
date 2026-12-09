import { test, expect } from "./fixtures.mjs";
import { writeFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

/** Cross-editor conflict coverage: the same note is edited in the vault
 * panel's Source view AND in a pinned board window. A save from the pinned
 * window echoes back through the daemon and reaches the panel editor as an
 * external change — the panel must keep the dirty draft, flag the conflict
 * and block reflexive saves until the user picks a side. Regression test for
 * the silent draft-loss / blind-overwrite data-loss reviewed in PR #109. */

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault, repo } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault, repo };
}

async function openVaultPanelSource(page: import("@playwright/test").Page, note: string) {
  await page.locator("button[title*='your real vault']").click();
  const explorer = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  await expect(explorer).toBeVisible();
  const fileRow = explorer.locator(".vault-file").filter({ hasText: note });
  await expect(fileRow).toBeVisible({ timeout: 10_000 });
  await fileRow.click();
  const reader = page.locator(".react-flow__node-panel [data-panel='vault']").filter({ hasText: note }).last();
  await expect(reader.getByRole("button", { name: "Split", exact: true })).toBeVisible();
  await reader.getByRole("button", { name: "Split", exact: true }).click();
  return reader;
}

test("vault panel editor keeps dirty draft on external save, flags conflict, resolves both ways", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const uniq = Math.random().toString(36).slice(2, 10);
  const note = `Conflict ${uniq}`;
  // Seed BEFORE the page boots: the daemon scans the vault when the dir
  // mounts, so a note written afterwards never enters the file listing.
  const { vault } = stack();
  writeFileSync(resolve(vault, `${note}.md`), `# ${note}\n\noriginal line.\n`);
  await boot(page);

  // Pin the note to the board first (pinning closes the panel card).
  const reader0 = await openVaultPanelSource(page, note);
  await reader0.getByRole("button", { name: "Add to Board" }).click();
  const pinned = page.locator(".react-flow__node[data-id^='md-']").filter({ hasText: `${note}.md` }).first();
  await expect(pinned).toBeVisible({ timeout: 8_000 });
  // The pinned window lands viewport-relative, potentially under the vault
  // panel card that reopens later — overlapping cards make hit-targets
  // flaky. Drag the pinned window well clear of the panel's spawn area.
  const box = await pinned.boundingBox();
  if (box) {
    await page.mouse.move(box.x + 70, box.y + 14);
    await page.mouse.down();
    await page.mouse.move(box.x + 70 + 620, box.y + 14 + 260, { steps: 12 });
    await page.mouse.up();
  }

  // Reopen the vault explorer and edit the same note in Source view.
  const panel = await openVaultPanelSource(page, note);
  const editor = panel.locator("textarea").first();
  await expect(editor).toBeVisible({ timeout: 8_000 });
  await editor.fill(`# ${note}\n\noriginal line.\nvault panel draft ${uniq}\n`);
  // Let React commit the local draft before the competing save starts; without
  // this synchronization the test itself can race the daemon echo by a few
  // milliseconds and look like application-side draft loss.
  await expect(panel.getByText(`vault panel draft ${uniq}`, { exact: true })).toBeVisible();

  // The pinned window saves its own version — the daemon echo reaches the
  // panel editor as an external change with zero interaction there.
  await pinned.getByRole("button", { name: `Edit ${note}.md` }).click();
  const pinnedEditor = pinned.getByRole("textbox", { name: `Edit ${note}.md` });
  await pinnedEditor.fill(`# ${note}\n\npinned window edit ${uniq}\n`);
  await pinned.getByRole("button", { name: "Save" }).click();

  // The dirty draft is kept silently: an external save never clobbers it,
  // and the editor stays dirty for the user to resolve deliberately.
  await expect(editor).toHaveValue(new RegExp(`vault panel draft ${uniq}`), { timeout: 8_000 });
  // Split preview must keep mirroring the draft, not the vault copy.
  await expect(panel.getByText(`vault panel draft ${uniq}`, { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: /save to vault/ })).toBeEnabled();

  // Reflexive Ctrl+S must NOT overwrite the other copy: the daemon refuses
  // the stale-base write and the editor keeps the draft with an alert.
  await editor.press("Control+s");
  await expect(panel.getByRole("alert")).toContainText("Save not confirmed. Your draft is still here", { timeout: 8_000 });
  await page.waitForTimeout(400);
  expect(readFileSync(resolve(vault, `${note}.md`), "utf8")).toContain(`pinned window edit ${uniq}`);
  expect(readFileSync(resolve(vault, `${note}.md`), "utf8")).not.toContain(`vault panel draft ${uniq}`);
  await expect(editor).toHaveValue(new RegExp(`vault panel draft ${uniq}`));

  // "Copy drafts & reload" is the resolution path: the draft goes to the
  // clipboard and the editor reloads the file that is really on disk.
  await panel.getByRole("button", { name: "Copy drafts & reload" }).click();
  await expect(editor).toHaveValue(new RegExp(`pinned window edit ${uniq}`), { timeout: 8_000 });
  await expect(editor).not.toHaveValue(new RegExp(`vault panel draft ${uniq}`));
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toContain(`vault panel draft ${uniq}`);

  // Reapplying the draft onto the fresh base then saves cleanly — the
  // conflict is gone once the editor tracks the current vault text.
  await editor.fill(`# ${note}\n\nresolved draft ${uniq}\n`);
  await panel.getByRole("button", { name: /save to vault/ }).click();
  await expect.poll(() => readFileSync(resolve(vault, `${note}.md`), "utf8"), { timeout: 8_000 }).toContain(`resolved draft ${uniq}`);
  await expect(panel.getByRole("alert")).toHaveCount(0);

  // External saves never reach back into an open editor — clean or dirty —
  // until the user asks for a reload, so a second save elsewhere stays silent.
  await pinned.getByRole("button", { name: `Edit ${note}.md` }).click();
  await pinned.getByRole("textbox", { name: `Edit ${note}.md` }).fill(`# ${note}\n\npinned third edit ${uniq}\n`);
  await pinned.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => readFileSync(resolve(vault, `${note}.md`), "utf8"), { timeout: 8_000 }).toContain(`pinned third edit ${uniq}`);
  await page.waitForTimeout(500);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "saved" })).toBeVisible();
});

test("offline save never masquerades as saved — draft survives for retry after reconnect", async ({ page }) => {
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
  const uniq = Math.random().toString(36).slice(2, 10);
  const note = `OfflineSave ${uniq}`;
  const { vault } = stack();
  writeFileSync(resolve(vault, `${note}.md`), `# ${note}\n\noriginal line.\n`);
  await boot(page);

  const panel = await openVaultPanelSource(page, note);
  const editor = panel.locator("textarea").first();
  await expect(editor).toBeVisible({ timeout: 8_000 });
  // Wait for the initial file read before typing. Filling into the empty
  // editor first can be overwritten by that read a few milliseconds later,
  // which hides the dirty save button and looks like an application failure.
  await expect(editor).toHaveValue(new RegExp("original line"), { timeout: 8_000 });
  await editor.fill(`# ${note}\n\noffline draft ${uniq}\n`);
  await expect(panel.getByRole("button", { name: /save to vault/ })).toBeVisible({ timeout: 8_000 });

  // Drop the connection, then save: the write would vanish into a dead
  // socket, so the editor must refuse it and keep the draft dirty.
  await page.evaluate(() => (window as any).__canvasSockets[0].close());
  await expect(page.getByTestId("daemon-status")).toHaveAttribute("aria-label", /offline|demo/i, { timeout: 10_000 });
  await panel.getByRole("button", { name: /save to vault/ }).click();
  await expect(panel.getByRole("alert")).toContainText("Save not confirmed. Your draft is still here", { timeout: 6_000 });
  await expect(editor).toHaveValue(new RegExp(`offline draft ${uniq}`));
  expect(readFileSync(resolve(vault, `${note}.md`), "utf8")).not.toContain(`offline draft ${uniq}`);

  // Reconnect (the board auto-reconnects) and retry — now the ack lands.
  await expect(page.getByTestId("daemon-status")).toHaveAttribute("aria-label", "Canvas daemon connected", { timeout: 15_000 });
  await panel.getByRole("button", { name: /save to vault/ }).click();
  await expect.poll(() => readFileSync(resolve(vault, `${note}.md`), "utf8"), { timeout: 8_000 }).toContain(`offline draft ${uniq}`);
  await expect(panel.getByRole("button", { name: "saved" })).toBeVisible({ timeout: 8_000 });
});

test("large vault note saves through the authenticated HTTP path", async ({ page }) => {
  const uniq = Math.random().toString(36).slice(2, 10);
  const note = `LargeSave ${uniq}`;
  const { vault } = stack();
  writeFileSync(resolve(vault, `${note}.md`), `# ${note}\n\noriginal line.\n`);
  await boot(page);

  const panel = await openVaultPanelSource(page, note);
  // Source-only mode keeps this transport regression focused on the write
  // path; Split rendering a megabyte of markdown is a separate performance surface.
  await panel.getByRole("button", { name: "Source", exact: true }).click();
  const editor = panel.locator("textarea").first();
  await expect(editor).toBeVisible({ timeout: 8_000 });
  const line = `large note line ${uniq} — repeated prose bytes for the transport boundary\n`;
  const large = `${line.repeat(Math.ceil((1024 * 1024 + 2048) / line.length))}end-marker-${uniq}\n`;
  expect(new TextEncoder().encode(large).byteLength).toBeGreaterThan(1024 * 1024);

  // Playwright's actionability-oriented fill is not built for megabyte-sized
  // editor payloads. Set the textarea through the same input event path a
  // paste would fire; the regression target is the save transport, not typing.
  await editor.evaluate((el, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, large);
  await expect(editor).toHaveValue(new RegExp(`end-marker-${uniq}`), { timeout: 8_000 });
  const httpWrite = page.waitForRequest((request) => request.method() === "POST" && request.url().includes("/api/vault-write"), { timeout: 8_000 });
  const httpRead = page.waitForRequest((request) => {
    if (request.method() !== "GET" || !request.url().includes("/api/vault-read")) return false;
    return new URL(request.url()).searchParams.get("path") === `${note}.md`;
  }, { timeout: 8_000 });
  await panel.getByRole("button", { name: /save to vault/ }).click();
  await httpWrite;
  // Large writes invalidate by reference; the open reader hydrates the fresh
  // markdown out-of-band instead of receiving it in a websocket broadcast.
  await httpRead;
  await expect.poll(() => {
    try { return readFileSync(resolve(vault, `${note}.md`), "utf8"); } catch { return ""; }
  }, { timeout: 10_000 }).toBe(large);
  await expect(panel.getByRole("button", { name: "saved" })).toBeVisible({ timeout: 8_000 });
  await expect(panel.getByRole("alert")).toHaveCount(0);
});
