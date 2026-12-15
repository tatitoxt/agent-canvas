import type { Guardrails } from "../store/board";

export const GUARDRAIL_ROWS: Array<{ key: keyof Guardrails; label: string; copy: string; options: Array<[Guardrails[keyof Guardrails], string]> }> = [
  { key: "onNotAllowed", label: "If a command is not allowed", copy: "Whether rejected policy commands wait for you or are denied.", options: [["ask", "ask me"], ["deny", "deny"]] },
  { key: "unresponsiveAfter", label: "If it stops responding", copy: "Silence threshold before the operator is alerted.", options: [["15m", "after 15m"], ["30m", "after 30m"], ["1h", "after 1h"]] },
];

export function guardrailIdleSecs(value: Guardrails["unresponsiveAfter"]): number {
  if (value === "15m") return 15 * 60;
  if (value === "1h") return 60 * 60;
  return 30 * 60;
}

export function guardrailApprovalPolicy(value: Guardrails["onNotAllowed"]): "hold" | "deny" {
  return value === "deny" ? "deny" : "hold";
}
