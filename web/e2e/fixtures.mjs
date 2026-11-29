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

// The whole run shares ONE canvasd (globalSetup). Tests spawn agents
// whose PTYs stay alive in that daemon forever, so every later page
// reload has to rehydrate more scrollback and more snapshot state —
// reloads get slower as the run progresses and late-file timeouts
// cascade (the panels.spec chain failures). After each test, forget
// every agent through the real control path (no test-only backdoor):
// PTYs die, cards disappear, and the next test's reload is as cheap as
// the first. Cleanup must never fail a test — any error is swallowed.
async function forgetAllAgents() {
  let port, token;
  try {
    ({ port, token } = JSON.parse(readFileSync(STATE, "utf8")));
  } catch {
    return;
  }
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const snapshot = await new Promise((res) => {
      const timer = setTimeout(() => res(null), 5_000);
      ws.onmessage = (ev) => {
        if (typeof ev.data !== "string") return;
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "snapshot") {
            clearTimeout(timer);
            res({ agents: msg.agents ?? [], boards: msg.boards ?? [], workspaces: msg.workspaces ?? [] });
          }
        } catch { /* partial frame */ }
      };
      ws.onerror = () => { clearTimeout(timer); res(null); };
    });
    const pending = new Set();
    for (const a of snapshot?.agents ?? []) {
      if (ws.readyState === WebSocket.OPEN) {
        pending.add(a.agent_id);
        ws.send(JSON.stringify({ cmd: "confirm_destructive", agent_id: a.agent_id, action: "forget" }));
      }
    }
    // Wait for the daemon's per-forget Status acknowledgements instead of a
    // fixed beat: on a loaded CI runner 250ms is not always enough for the
    // batch to be processed before the socket closes, and a missed forget
    // resurrects the agent in every later test. State-based, capped at 3s —
    // in practice it resolves in a few milliseconds.
    await new Promise((res) => {
      const timer = setTimeout(res, 3_000);
      ws.onmessage = (ev) => {
        if (typeof ev.data !== "string") return;
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "status" && pending.delete(msg.agent_id) && pending.size === 0) {
            clearTimeout(timer);
            res();
          }
        } catch { /* partial frame */ }
      };
      if (pending.size === 0) { clearTimeout(timer); res(); }
    });

    // Workspace records also live in the shared daemon database. Forgetting
    // their agents first makes ordinary test-created workspaces deletable.
    const workspaces = snapshot?.workspaces ?? [];
    if (workspaces.length > 0 && ws.readyState === WebSocket.OPEN) {
      const pendingWorkspaces = new Set(workspaces.map((workspace) => workspace.workspace_id));
      await new Promise((res) => {
        const timer = setTimeout(res, 3_000);
        ws.onmessage = (ev) => {
          if (typeof ev.data !== "string") return;
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === "workspace_deleted" && pendingWorkspaces.delete(msg.workspace_id)) {
              if (pendingWorkspaces.size === 0) { clearTimeout(timer); res(); }
            } else if (msg.type === "error" && pendingWorkspaces.size > 0) {
              pendingWorkspaces.clear();
              clearTimeout(timer);
              res();
            }
          } catch { /* partial frame */ }
        };
        for (const workspaceId of pendingWorkspaces) {
          ws.send(JSON.stringify({ cmd: "delete_workspace", workspace_id: workspaceId }));
        }
      });
    }

    // Boards are shared by the suite's one daemon. Tests create temporary
    // Spaces, so remove empty ones after agents are forgotten; otherwise
    // tabs accumulate and make later canvas navigation/layout stateful.
    const boards = (snapshot?.boards ?? []).filter((board) => board.board_id !== "main");
    if (boards.length > 0 && ws.readyState === WebSocket.OPEN) {
      const pendingBoards = new Set(boards.map((board) => board.board_id));
      await new Promise((res) => {
        const timer = setTimeout(res, 3_000);
        ws.onmessage = (ev) => {
          if (typeof ev.data !== "string") return;
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === "board_deleted" && pendingBoards.delete(msg.board_id)) {
              if (pendingBoards.size === 0) { clearTimeout(timer); res(); }
            } else if (msg.type === "error" && pendingBoards.size > 0) {
              // A board that still owns a workspace is intentionally kept;
              // the daemon rejects its deletion and the next suite run starts
              // with a fresh temporary database.
              pendingBoards.clear();
              clearTimeout(timer);
              res();
            }
          } catch { /* partial frame */ }
        };
        for (const boardId of pendingBoards) {
          ws.send(JSON.stringify({ cmd: "delete_board", board_id: boardId }));
        }
      });
    }
  } catch { /* cleanup never fails a test */ } finally {
    try { ws?.close(); } catch { /* gone */ }
  }
}

export const test = base.extend({
  page: async ({ page }, use) => {
    await use(page);
    await forgetAllAgents();
  },
});

export { expect };
