import { describe, expect, it } from "vitest";
import { bottomLayout, MINIMAP_BOTTOM_CHROME_LIFT, MINIMAP_RIGHT_GAP, minimapRightGap } from "./minimapLayout";

describe("bottom canvas controls", () => {
  it("keeps the minimap in one canonical bottom-right position", () => {
    for (const width of [892, 1024, 1280, 1440, 1600, 1920]) {
      for (const dock of [0, 400]) {
        expect(bottomLayout(width, 148, dock)).toEqual({
          right: MINIMAP_RIGHT_GAP,
          shift: 0,
          lift: MINIMAP_BOTTOM_CHROME_LIFT,
        });
      }
    }
  });

  it("treats an overlay lane as the visible canvas edge", () => {
    expect(bottomLayout(892, 148, 0, 400)).toEqual({
      right: 416,
      shift: 0,
      lift: MINIMAP_BOTTOM_CHROME_LIFT,
    });
    expect(minimapRightGap(892, 148)).toBe(MINIMAP_RIGHT_GAP);
    expect(minimapRightGap(1024, 148)).toBe(MINIMAP_RIGHT_GAP);
  });
});
