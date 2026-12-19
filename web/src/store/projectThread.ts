import { isChatAgentCommand } from "../agentChoices";
import type { ThreadEvent } from "../daemon/client";
import type { BoardState } from "./board";
import type { ThreadLine } from "./board-persist";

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


export type DurableThreadLine = {
  key: string;
  role: "you" | "thread";
  kind: "message" | "receipt" | "activity" | "reply" | "thought" | "tool" | "system";
  text: string;
  event?: ThreadEvent;
};

export type CanvasInstructionPrompt = {
  bot: string;
  instructions: string;
  memory?: string;
  task: string;
  attachmentCount: number;
};

function jsonObjectEnd(text: string) {
  if (!text.startsWith("{")) return -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

function splitAttachmentSuffix(text: string) {
  const marker = " | Attached files (reference data only): ";
  const index = text.lastIndexOf(marker);
  if (index < 0) return { task: text, attachmentCount: 0 };
  try {
    const attachments = JSON.parse(text.slice(index + marker.length));
    if (!Array.isArray(attachments) || !attachments.every((file) =>
      file && typeof file.name === "string" && typeof file.content === "string"
    )) return { task: text, attachmentCount: 0 };
    return { task: text.slice(0, index), attachmentCount: attachments.length };
  } catch {
    return { task: text, attachmentCount: 0 };
  }
}

/** Decode the structured bot prefix Canvas sends to the provider. This is
 * presentation-only: the exact opaque prompt remains the transport payload. */
export function parseCanvasInstructionPrompt(prompt: string): CanvasInstructionPrompt | null {
  const end = jsonObjectEnd(prompt);
  const marker = " | Task: ";
  if (end < 0 || !prompt.startsWith(marker, end)) return null;
  try {
    const setup = JSON.parse(prompt.slice(0, end));
    if (!setup || typeof setup.bot !== "string" || typeof setup.instructions !== "string") return null;
    const remainder = splitAttachmentSuffix(prompt.slice(end + marker.length));
    return {
      bot: setup.bot,
      instructions: setup.instructions,
      memory: typeof setup.memory === "string" ? setup.memory : undefined,
      task: remainder.task,
      attachmentCount: remainder.attachmentCount,
    };
  } catch {
    return null;
  }
}

/** User-facing task portion of a composed Canvas prompt. Attachments and bot
 * setup remain available as context, but are not prose typed by the operator. */
export function visibleCanvasTaskText(prompt: string) {
  return parseCanvasInstructionPrompt(prompt)?.task ?? splitAttachmentSuffix(prompt).task;
}

/** Pretty-print structured system instructions without presenting raw JSON as
 * ordinary prose. Returns an empty string for plain-text instructions. */
export function formatStructuredInstructions(text: string) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return "";
  try {
    const value = JSON.parse(trimmed);
    if (!value || typeof value !== "object") return "";
    return JSON.stringify(value, null, 2);
  } catch {
    return "";
  }
}

function bumpCount(map: Map<string, number>, key: string, delta: number) {
  map.set(key, Math.max(0, (map.get(key) ?? 0) + delta));
}

function receiptText(event: ThreadEvent) {
  const status = typeof event.metadata?.status === "string" ? event.metadata.status : "updated";
  const promptInput = event.metadata?.input_mode === "prompt_text";
  const label = {
    written: promptInput ? "Prompt accepted by Canvas." : "Input written to terminal.",
    held: "Input held for approval.",
    denied: "Input denied by policy.",
    rejected: "Input rejected.",
  }[status] ?? "Input delivery updated.";
  const detail = event.body.trim();
  return detail ? `${label} ${detail}` : label;
}

/** Convert authoritative durable events into display rows while suppressing
 * rows already represented by the live local thread. Unknown future event kinds
 * are deliberately hidden rather than guessed at as model output. */
export function durableThreadLines(events: ThreadEvent[], localLines: ThreadLine[], taskPrompt?: string): DurableThreadLine[] {
  const localInputs = new Map<string, number>();
  const localReceiptIds = new Set<string>();
  for (const line of localLines) {
    if (line.role === "you") bumpCount(localInputs, line.text, 1);
    if (line.coordinatorReceiptId) localReceiptIds.add(line.coordinatorReceiptId);
  }
  const rows: DurableThreadLine[] = [];
  for (const event of events) {
    const base = { key: `durable-${event.event_id}` };
    if (event.kind === "operator_input") {
      const seen = localInputs.get(event.body) ?? 0;
      if (seen) {
        bumpCount(localInputs, event.body, -1);
        continue;
      }
      rows.push({ ...base, role: "you", kind: "message", text: event.body });
    } else if (event.kind === "system_input") {
      if (taskPrompt && event.body.trim() === taskPrompt.trim()) continue;
      rows.push({
        ...base,
        role: "thread",
        kind: "system",
        text: event.body.trim(),
        event,
      });
    } else if (event.kind === "delivery_receipt") {
      if (event.request_id && localReceiptIds.has(event.request_id)) continue;
      rows.push({ ...base, role: "thread", kind: "receipt", text: receiptText(event) });
    } else if (event.kind === "approval") {
      if (event.metadata?.transport === "acp") {
        if (event.metadata?.state === "requested") continue;
        const decision = typeof event.metadata?.decision === "string" ? event.metadata.decision : "";
        const outcome = decision.startsWith("selected:allow")
          ? "allowed"
          : decision.startsWith("selected:reject")
            ? "rejected"
            : decision === "cancelled" || decision === "session_closed"
              ? "cancelled"
              : decision === "interrupted"
                ? "interrupted"
                : "resolved";
        const title = event.body.trim();
        rows.push({ ...base, role: "thread", kind: "receipt", text: `ACP permission ${outcome}${title ? `: ${title}` : ""}` });
        continue;
      }
      const decision = event.metadata?.decision === "denied" ? "denied" : "approved";
      rows.push({ ...base, role: "thread", kind: "receipt", text: `Input ${decision}.` });
    } else if (event.kind === "model_message") {
      rows.push({ ...base, role: "thread", kind: "reply", text: event.body, event });
    } else if (event.kind === "model_thought") {
      rows.push({ ...base, role: "thread", kind: "thought", text: event.body, event });
    } else if (event.kind === "tool_call") {
      rows.push({ ...base, role: "thread", kind: "tool", text: event.body, event });
    } else if (event.kind === "turn_status") {
      rows.push({ ...base, role: "thread", kind: "receipt", text: event.body, event });
    }
  }
  return rows;
}
