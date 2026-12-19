import { describe, expect, it } from "vitest";
import { deliveryBytes, deliveryReceiptMessage, excerptDeliveryPayload } from "./delivery";

describe("delivery receipts", () => {
  it("uses one honest receipt vocabulary across statuses", () => {
    expect(deliveryReceiptMessage("preview", "builder", { status: "written" })).toBe("preview queued for builder");
    expect(deliveryReceiptMessage("1 review comment", "builder", { status: "held" })).toBe("1 review comment held for approval");
    expect(deliveryReceiptMessage("note", "builder", { status: "denied", message: "policy denied" })).toBe("note denied before delivery. policy denied");
    expect(deliveryReceiptMessage("artifact", "builder", { status: "rejected" })).toBe("artifact rejected before delivery.");
    expect(deliveryReceiptMessage("diff context", "builder", { status: "unconfirmed", message: "socket closed\nnow" }))
      .toBe("diff context delivery unconfirmed; check builder before retrying. socket closed now");
  });

  it("measures payload size as UTF-8 bytes", () => {
    expect(deliveryBytes("abc")).toBe(3);
    expect(deliveryBytes("🧭")).toBe(4);
  });

  it("caps payload excerpts without splitting a code point", () => {
    const prompt = `x${"🧭".repeat(20)}y`;
    const excerpt = excerptDeliveryPayload(prompt, 8);
    expect(Array.from(excerpt.replace(/…$/, "")).length).toBeLessThanOrEqual(8);
    expect(excerpt.endsWith("…")).toBe(true);
  });
});
