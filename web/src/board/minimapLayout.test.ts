import { describe, expect, it } from "vitest";
import { bottomLayout } from "./minimapLayout";

describe("bottom canvas controls", () => {
  it("uses the open lane only once and keeps a clear gutter", () => {
    for (const width of [1280, 1440, 1600, 1920]) {
      for (const dock of [0, 400]) {
        const { shift, right, lift } = bottomLayout(width, 148, dock);
        expect(lift).toBe(0);
        expect(width - dock - right - 148).toBeGreaterThanOrEqual(width / 2 - shift + 176);
      }
    }
  });
  it("raises an enlarged map instead of pushing controls past the left rail", () => {
    expect(bottomLayout(1110, 320, 430)).toMatchObject({ lift: 74, shift: 0 });
    expect(bottomLayout(892, 148, 0, 400)).toEqual({ lift: 74, shift: 0, right: 418 });
  });
});
