import { describe, expect, it } from "vitest";
import type { ThreadEvent } from "../daemon/client";
import { conversationForkCheckpoints } from "./ConversationForkDialog";

function event(seq: number, kind: string, body: string, requestId?: string): ThreadEvent {
  return {
    event_id: `event-${seq}`,
    thread_id: "thread-a",
    seq,
    kind,
    author: kind === "operator_input" ? "operator" : "agent",
    body,
    request_id: requestId ?? null,
    metadata: {},
    created_at: "2026-12-19T00:00:00Z",
  };
}

describe("conversationForkCheckpoints", () => {
  it("uses only the final model row for each completed multi-message turn", () => {
    const checkpoints = conversationForkCheckpoints([
      event(1, "operator_input", "first question", "turn-1"),
      event(2, "model_message", "first partial answer", "turn-1"),
      event(3, "model_message", "first final answer", "turn-1"),
      event(4, "operator_input", "second question", "turn-2"),
      event(5, "model_message", "second final answer", "turn-2"),
    ]);
    expect(checkpoints.map((checkpoint) => checkpoint.seq)).toEqual([5, 3]);
  });

  it("falls back to operator input boundaries when no authoritative model output exists", () => {
    const checkpoints = conversationForkCheckpoints([
      event(1, "operator_input", "first terminal prompt"),
      event(2, "delivery_receipt", "written"),
      event(3, "operator_input", "second terminal prompt"),
    ]);
    expect(checkpoints.map((checkpoint) => checkpoint.seq)).toEqual([3, 1]);
  });

  it("keeps finished turns authoritative instead of mixing later operator input boundaries", () => {
    const checkpoints = conversationForkCheckpoints([
      event(1, "operator_input", "question", "turn-1"),
      event(2, "model_message", "answer", "turn-1"),
      event(3, "operator_input", "in-flight follow-up", "turn-2"),
    ]);
    expect(checkpoints.map((checkpoint) => checkpoint.seq)).toEqual([2]);
  });
});
