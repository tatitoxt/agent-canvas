import type { Guardrails } from "../store/board";

export const GUARDRAIL_ROWS: Array<{ key: keyof Guardrails; label: string; copy: string; options: Array<[string, string]> }> = [
  { key: "waitForAnswer", label: "Wait for my answer", copy: "How long an automation holds before treating silence as no answer.", options: [["15m", "15m"], ["1h", "1h"], ["4h", "4h"], ["forever", "forever"]] },
  { key: "onNoAnswer", label: "If I do not answer", copy: "The fallback after the answer wait expires.", options: [["safest", "choose safest"], ["stop", "stop"], ["proceed", "proceed anyway"]] },
  { key: "onNotAllowed", label: "If a command is not allowed", copy: "Whether rejected policy commands wait for you or are denied.", options: [["ask", "ask me"], ["deny", "deny"]] },
  { key: "unresponsiveAfter", label: "If it stops responding", copy: "Silence threshold before the unresponsive action runs.", options: [["15m", "after 15m"], ["30m", "after 30m"], ["1h", "after 1h"]] },
  { key: "unresponsiveAction", label: "When unresponsive", copy: "What happens to a hung automation run.", options: [["takeover", "the next agent takes over"], ["stop", "stop"]] },
  { key: "onRunCollision", label: "If run times collide", copy: "What happens when two automations are due together.", options: [["queue", "queue for later"], ["skip", "skip"]] },
  { key: "onComputerOff", label: "If the computer was off", copy: "What happens to a scheduled run missed while the machine slept.", options: [["run-once", "run once on return"], ["skip", "skip"]] },
];
