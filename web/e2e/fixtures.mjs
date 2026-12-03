import { test as base, expect } from "@playwright/test";
// Node 20 (the CI runtime) has NO global WebSocket — it only became
// stable in Node 22. A bare `new WebSocket(...)` throws ReferenceError
// here, and because cleanup swallows every error by design, the whole
// per-test agent cleanup silently never ran in CI: PTYs accumulated in
// the shared daemon across the run, the board crowded with overlapping
// agent cards, zoom zoomed out, and late-file tests timed out on
// intercepted clicks. `ws` is already a devDependency — use it explicitly
// so the cleanup works on every Node version.
import WebSocket from "ws";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const STATE = resolve(import.meta.dirname, ".e2e-stack.json");

// The whole run shares ONE canvasd (globalSetup). After each test, forget
// every agent through the real control path (no test-only backdoor), wait
// for each acknowledgement, then verify a fresh snapshot is empty. Cleanup
// failures must fail visibly instead of contaminating later tests.
function waitForSnapshot(ws, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("timed out waiting for canvasd snapshot")), timeoutMs);
    const onMessage = (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === "snapshot") finish(null, msg.agents ?? []);
      } catch { /* non-JSON or partial event */ }
    };
    const onError = (error) => finish(error);
    const finish = (error, agents) => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("error", onError);
      if (error) reject(error);
      else resolve(agents);
    };
    ws.on("message", onMessage);
    ws.once("error", onError);
  });
}

async function forgetAllAgents() {
  const { port, token } = JSON.parse(readFileSync(STATE, "utf8"));
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const agents = await waitForSnapshot(ws);
    if (agents.length === 0) return;
    const pending = new Set(agents.map((agent) => agent.agent_id));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(`timed out forgetting ${pending.size} agent(s): ${[...pending].join(", ")}`)), 5_000);
      const onMessage = (data) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === "status" && pending.delete(msg.agent_id) && pending.size === 0) finish();
        } catch { /* non-JSON or partial event */ }
      };
      const onError = (error) => finish(error);
      const finish = (error) => {
        clearTimeout(timer);
        ws.off("message", onMessage);
        ws.off("error", onError);
        if (error) reject(error);
        else resolve();
      };
      ws.on("message", onMessage);
      ws.once("error", onError);
      for (const agentId of pending) {
        ws.send(JSON.stringify({ cmd: "confirm_destructive", agent_id: agentId, action: "forget" }), (error) => {
          if (error) finish(error);
        });
      }
    });
    ws.close();
    ws = undefined;

    // The status event that resolved the wait above is only a hint — status
    // ticks for a not-yet-forgotten agent satisfy it too, so the store row
    // can still exist here. Poll the authoritative snapshot until it is
    // actually empty instead of checking once.
    const deadline = Date.now() + 8_000;
    for (;;) {
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
      const remaining = await waitForSnapshot(ws);
      try { ws.close(); } catch { /* gone */ }
      ws = undefined;
      if (remaining.length === 0) break;
      if (Date.now() > deadline) {
        throw new Error(`canvasd still reports ${remaining.length} agent(s) after cleanup: ${remaining.map((agent) => agent.agent_id).join(", ")}`);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  } finally {
    try { ws?.close(); } catch { /* gone */ }
  }
}

export const test = base.extend({
  page: async ({ page }, use) => {
    // Canvas-scoped storage: cv-* maps now persist under "<key>:<canvasId>"
    // (one store per canvas). __cvStore resolves whichever copy — scoped or
    // legacy — the active canvas holds, so specs never hardcode the id.
    await page.addInitScript(() => {
      window.__cvStore = (base) => {
        const key = Object.keys(localStorage).find((k) => k === base || k.startsWith(`${base}:`));
        return key ? JSON.parse(localStorage.getItem(key) ?? "null") : null;
      };
    });
    await use(page);
    await forgetAllAgents();
  },
});

export { expect };

// Vault mounting is an explicit user choice. Legacy cv-vault-dir is only a
// suggestion; exercise the chooser so save/conflict tests mount their own
// disposable fixture without silently opting in on the user's behalf.
export async function selectFixtureVault(page, vault) {
  await page.locator("button[title*='your real vault']").first().click();
  const panel = page.locator('.react-flow__node[data-id="panel-vault"]');
  await expect(panel).toBeVisible();
  const path = panel.getByPlaceholder("/path/to/vault");
  const mountedPath = panel.locator('[data-panel="vault-explorer"] span[title]').first();
  // The panel shell appears before its lazy-loaded explorer. Wait for one
  // of the actual setup states before choosing a branch.
  await expect(path.or(mountedPath).first()).toBeVisible();
  if (await path.isVisible()) {
    await path.fill(vault);
    await panel.getByRole("button", { name: "open", exact: true }).click();
  }
  // A shared daemon can already have this fixture selected by an earlier
  // test. Verify the exact mounted path rather than reopening a hidden form.
  await expect(mountedPath).toHaveAttribute("title", vault);
  await expect(panel.getByRole("button", { name: "+ note", exact: true })).toBeVisible();
  await panel.getByTitle("Close panel", { exact: true }).click();
  await expect(panel).toHaveCount(0);
}
