import type { BoardState } from "./board";

type InboxSource = Pick<BoardState, "agents" | "edges" | "attention" | "approvals" | "dismissedReturns" | "planTasks"> & {
  botReviews?: readonly unknown[];
};

/** The bell and Inbox both cover all boards on this canvas. Count independent
 * events once. A blocked/waiting signal may be the same pending approval. */
export function inboxItems({ agents, edges, attention, approvals, dismissedReturns, planTasks, botReviews = [] }: InboxSource) {
  const unclaimed = Object.values(agents).filter(agent =>
    !Object.hasOwn(approvals, agent.id) && !Object.hasOwn(attention, agent.id));
  const needsYou = unclaimed.filter(agent => agent.status === "blocked");
  const possiblyWaiting = unclaimed.filter(agent => agent.status === "waiting"
    && agent.statusSource !== "process" && agent.statusSource !== "canvas");
  const delegations = Object.values(edges);
  const inFlight = delegations.filter(edge => edge.state === "delegated");
  const done = delegations.filter(edge => edge.state === "returned" && !Object.hasOwn(dismissedReturns, edge.id));
  const planQuestions = Object.values(planTasks)
    .filter(task => task.pending_question)
    .sort((a, b) => b.priority - a.priority || a.id - b.id);
  const pending = Object.keys(attention).length + Object.keys(approvals).length
    + needsYou.length + possiblyWaiting.length + done.length + planQuestions.length + botReviews.length;
  return { needsYou, possiblyWaiting, done, inFlight, planQuestions, botReviews, pending };
}
