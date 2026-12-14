import { isChatAgentCommand } from "../agentChoices";
import type { BoardState } from "./board";

// Run the same checks both while rendering and immediately before dispatch.
export function projectDraftBlock(s: BoardState, id: string, canvas: string | null) {
  const agent = s.agents[id];
  if (!canvas || canvas !== s.canvasId) return "Reconnect to this canvas to send.";
  if (!agent || !isChatAgentCommand(agent.command)) return "Chat unavailable.";
  if ((agent.board_id ?? "main") !== s.activeBoard) return "Switch to this board to send.";
  if (agent.status === "done" || agent.status === "exited") return "Session ended.";
  if (agent.paused || agent.status === "paused") return "Resume this agent to send.";
  if (s.approvals[id] != null || s.approvalRequests[id]) return "Resolve the pending approval first.";
  return "";
}

export function projectThreadBlock(s: BoardState, id: string, canvas: string | null) {
  return projectDraftBlock(s, id, canvas) ||
    (!s.connected || s.snapshotPending ? "Reconnecting… Send when ready." : "");
}

export function projectMessageError(text: string) {
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(text)) return "Send one line without control characters.";
  if (new TextEncoder().encode(text).length > 3600) return "Shorten the message to 3,600 bytes.";
  return "";
}

/** The shared log stores PTY replies separately from correlated delivery receipts.
 * Never interpret operator text as output or a successful delivery. */
export function threadEntryKind(line: { role: "you" | "thread"; text: string; coordinatorReceiptId?: string }) {
  if (line.role === "you") return "message";
  if (line.coordinatorReceiptId) return "receipt";
  return line.text.startsWith("← ") ? "reply" : "activity";
}
