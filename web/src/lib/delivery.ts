import type { CoordinatorInputResult } from "../daemon/client";

const encoder = new TextEncoder();

export function deliveryBytes(text: string): number {
  return encoder.encode(text).length;
}

function detail(message: string | undefined): string {
  const clean = (message ?? "").replace(/[\s\x00-\x1f\x7f-\x9f]+/gu, " ").trim();
  return clean ? ` ${clean}` : "";
}

/** One receipt vocabulary for every operator-initiated review delivery. The
 * status remains transport-honest: `written` means the daemon confirmed the
 * input write/queue operation, not that the agent finished the review. */
export function deliveryReceiptMessage(
  subject: string,
  recipient: string,
  receipt: CoordinatorInputResult,
): string {
  switch (receipt.status) {
    case "written":
      return `${subject} queued for ${recipient}`;
    case "held":
      return `${subject} held for approval`;
    case "denied":
      return `${subject} denied before delivery.${detail(receipt.message)}`;
    case "rejected":
      return `${subject} rejected before delivery.${detail(receipt.message)}`;
    case "unconfirmed":
      return `${subject} delivery unconfirmed; check ${recipient} before retrying.${detail(receipt.message)}`;
  }
}

export function notifyDeliveryReceipt(
  notify: (message: string) => void,
  subject: string,
  recipient: string,
  receipt: CoordinatorInputResult,
) {
  notify(deliveryReceiptMessage(subject, recipient, receipt));
}

export function excerptDeliveryPayload(prompt: string, cap = 2_400): string {
  const chars = Array.from(prompt);
  if (chars.length <= cap) return prompt;
  return `${chars.slice(0, cap).join("").trimEnd()}…`;
}
