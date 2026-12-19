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
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.once("open", () => ws.send(JSON.stringify({ cmd: "authenticate", token })));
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
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.once("open", () => ws.send(JSON.stringify({ cmd: "authenticate", token })));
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

// Bot profiles, reminders and run history are daemon-wide persistent state.
// Like agents, they must not leak across specs or Playwright retries: a due
// reminder left by a failed attempt changes later Inbox counts and duplicate
// display names make role/text selectors ambiguous.
function forgetAllBots() {
  const { repo } = JSON.parse(readFileSync(STATE, "utf8"));
  const db = resolve(repo, ".canvas", "board.db");
  if (!existsSync(db)) return;
  execFileSync("python3", ["-c", `
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("DELETE FROM bot_reminders")
    db.execute("DELETE FROM bot_runs")
    db.execute("DELETE FROM local_bots")
    db.execute("DELETE FROM accounts")
`, db]);
}

export const test = base.extend({
  page: async ({ page }, use) => {
    // Canvas-scoped storage: cv-* maps now persist under "<key>:<canvasId>"
    // (one store per canvas). __cvStore resolves whichever copy — scoped or
    // legacy — the active canvas holds, so specs never hardcode the id.
    await page.addInitScript(() => {
      // Most specs exercise the working canvas, not first-run education. Seed
      // onboarding as complete; onboarding.spec.ts clears this deliberately.
      if (!location.search.includes("e2e-onboarding")) {
        localStorage.setItem("cv-onboarding-v1", JSON.stringify({
          welcomeDismissed: true,
          hints: { spawn: true, complete: true },
        }));
      }
      window.__cvStore = (base) => {
        const key = Object.keys(localStorage).find((k) => k === base || k.startsWith(`${base}:`));
        return key ? JSON.parse(localStorage.getItem(key) ?? "null") : null;
      };
    });
    await use(page);
    try {
      await forgetAllAgents();
    } finally {
      forgetAllBots();
    }
  },
});

export { expect };
