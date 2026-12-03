import { describe, expect, it } from "vitest";
import { shouldShowOfflineDemo } from "./demoMode";

describe("shouldShowOfflineDemo", () => {
  it("shows sample data only in the disconnected browser preview", () => {
    expect(shouldShowOfflineDemo(false, false, 0)).toBe(true);
  });

  it("keeps a fresh desktop canvas free of sample agents", () => {
    expect(shouldShowOfflineDemo(true, false, 0)).toBe(false);
  });

  it("does not replace a connected empty board with samples", () => {
    expect(shouldShowOfflineDemo(false, true, 0)).toBe(false);
  });

  it("does not replace a board that already has agents", () => {
    expect(shouldShowOfflineDemo(false, false, 1)).toBe(false);
  });
});
