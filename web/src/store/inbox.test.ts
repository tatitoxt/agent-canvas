import { expect, it } from "vitest";
import { inboxItems } from "./inbox";

const empty = { agents: {}, edges: {}, approvals: {}, attention: {}, dismissedReturns: {} };
it("counts a held command once even if its process also reports blocked", () => {
  const state = inboxItems({ ...empty, approvals: { a: "command" }, agents: {
    a: { id: "a", name: "Builder", status: "blocked" },
    b: { id: "b", name: "Reviewer", board_id: "other", status: "waiting", statusSource: "heuristic" },
    c: { id: "c", name: "Docs", status: "waiting", statusSource: "canvas" },
  }});
  expect(state.pending).toBe(2);
  expect(state.needsYou).toEqual([]);
  expect(state.possiblyWaiting.map(a => a.id)).toEqual(["b"]);
});
it("omits in-flight and dismissed results from the bell, retains actionable alerts", () => {
  const edge = { from: "a", to: "b", task: "test" };
  const state = inboxItems({ ...empty, attention: { a: "stopped" }, dismissedReturns: { old: true },
    edges: {
      open: { ...edge, id: "open", state: "delegated" },
      old: { ...edge, id: "old", state: "returned" },
      ready: { ...edge, id: "ready", state: "returned" },
    }
  });
  expect(state.pending).toBe(2);
  expect(state.inFlight).toHaveLength(1);
  expect(state.done.map(d => d.id)).toEqual(["ready"]);
});
