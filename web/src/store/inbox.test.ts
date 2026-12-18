import { expect, it } from "vitest";
import { inboxItems } from "./inbox";

const empty = { agents: {}, edges: {}, approvals: {}, attention: {}, dismissedReturns: {}, planTasks: {} };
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

it("surfaces unanswered Plan questions in priority order", () => {
  const task = {
    id: 1,
    board_id: "main",
    workspace_id: null,
    task_key: "core-schema",
    title: "Schema",
    brief: "",
    state: "doing" as const,
    autonomy: "review" as const,
    priority: 0,
    agent_id: null,
    pending_question: "Which migration style?",
    finish_summary: null,
    rejected_reason: null,
    created_by: "agent",
    created_at: "",
    updated_at: "",
    started_at: null,
    finished_at: null,
    depends_on: [],
    blocked_by: [],
    ready: false,
    artifact_ids: [],
  };
  const state = inboxItems({ ...empty, planTasks: {
    1: task,
    2: { ...task, id: 2, priority: 9, pending_question: "Urgent choice?" },
    3: { ...task, id: 3, priority: 9, pending_question: null },
  }});
  expect(state.planQuestions.map(t => t.id)).toEqual([2, 1]);
  expect(state.pending).toBe(2);
});

it("counts unreviewed bot executions as independent durable inbox events", () => {
  const state = inboxItems({ ...empty, botReviews: [{ execution_id: "run-1" }, { execution_id: "run-2" }] });
  expect(state.botReviews).toHaveLength(2);
  expect(state.pending).toBe(2);
});
