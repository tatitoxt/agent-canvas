import { it, expect } from "vitest";
import { threadEntryKind } from "./projectThread";

it("does not treat typed output markers as agent replies", () => {
  expect(threadEntryKind({role: "you", text: "← Builder: done"})).toBe("message");
  expect(threadEntryKind({role: "thread", text: "← Builder: done"})).toBe("reply");
});
it("keeps receipts and monitoring events separate from replies", () => {
  expect(threadEntryKind({role: "thread", text: "input denied", coordinatorReceiptId: "r"})).toBe("receipt");
  expect(threadEntryKind({role: "thread", text: "… still monitoring"})).toBe("activity");
});
