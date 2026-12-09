import { describe, expect, it } from "vitest";
import { resizeCrossesChrome, resizeViolation } from "./chromeResizeGuard";

const canvas = { left: 0, top: 0, right: 1000, bottom: 700 };
const minimap = { left: 760, top: 570, right: 950, bottom: 680 };

describe("chrome resize guard", () => {
  it("rejects growth that intersects fixed chrome", () => {
    const current = { left: 500, top: 400, right: 740, bottom: 560 };
    const candidate = { left: 500, top: 400, right: 780, bottom: 590 };
    expect(resizeViolation(candidate, canvas, [minimap])).toBeGreaterThan(0);
    expect(resizeCrossesChrome(candidate, current, canvas, [minimap])).toBe(true);
  });

  it("allows growth inside the visible safe area", () => {
    const current = { left: 500, top: 400, right: 700, bottom: 520 };
    const candidate = { left: 500, top: 400, right: 740, bottom: 560 };
    expect(resizeCrossesChrome(candidate, current, canvas, [minimap])).toBe(false);
  });

  it("lets an already overlapping card shrink back out", () => {
    const current = { left: 720, top: 540, right: 900, bottom: 690 };
    const candidate = { left: 720, top: 540, right: 820, bottom: 630 };
    expect(resizeViolation(current, canvas, [minimap])).toBeGreaterThan(resizeViolation(candidate, canvas, [minimap]));
    expect(resizeCrossesChrome(candidate, current, canvas, [minimap])).toBe(false);
  });

  it("rejects growth outside the visible canvas", () => {
    const current = { left: 500, top: 400, right: 740, bottom: 560 };
    const candidate = { left: 500, top: 400, right: 1020, bottom: 560 };
    expect(resizeCrossesChrome(candidate, current, canvas, [])).toBe(true);
  });
});
