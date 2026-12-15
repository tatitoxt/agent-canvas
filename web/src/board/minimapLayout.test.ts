import { describe, expect, it } from "vitest";
import { bottomLayout, minimapRightGap } from "./minimapLayout";

describe("bottom canvas controls", () => {
  it("places the minimap immediately right of Ask Clave when there is room", () => {
    for (const width of [1280, 1440, 1600, 1920]) {
      const { shift, right, lift } = bottomLayout(width, 148, 0);
      expect(lift).toBe(0);
      expect(shift).toBe(0);
      expect(width - right - 148).toBe(width / 2 + 176);
    }
  });

  it("uses the open lane only once and keeps a clear gutter", () => {
    for (const width of [1280, 1440, 1600, 1920]) {
      for (const dock of [0, 400]) {
        const { shift, right, lift } = bottomLayout(width, 148, dock);
        const mapLeft = width - dock - right - 148;
        if (lift === 0) expect(mapLeft).toBeGreaterThanOrEqual(width / 2 - shift + 176);
      }
    }
  });
  it("raises an enlarged map instead of pushing controls past the left rail", () => {
    expect(bottomLayout(1110, 320, 430)).toMatchObject({ lift: 74, shift: 0 });
    expect(bottomLayout(892, 148, 0, 400)).toEqual({ lift: 74, shift: 0, right: 418 });
  });

  it("raises compact maps instead of sliding them under the zoom controls", () => {
    expect(bottomLayout(892, 148, 0)).toEqual({ lift: 74, shift: 0, right: 80 });
    expect(bottomLayout(1024, 148, 0)).toMatchObject({ lift: 0, shift: 0 });
    expect(minimapRightGap(892, 148)).toBe(80);
    expect(minimapRightGap(1024, 148)).toBe(188);
  });
});
