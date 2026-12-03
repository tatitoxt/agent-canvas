import { describe, expect, it } from "vitest";
import { hiddenLinesForFoldedHeadings } from "./noteView";

describe("hiddenLinesForFoldedHeadings", () => {
  it("folds through the next heading at the same or higher level", () => {
    const lines = ["# Root", "root text", "## Child", "child text", "### Grandchild", "deep text", "## Next child", "next text", "# Next root"];
    expect([...hiddenLinesForFoldedHeadings(lines, new Set([0]))]).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect([...hiddenLinesForFoldedHeadings(lines, new Set([2]))]).toEqual([3, 4, 5]);
  });

  it("ignores heading syntax inside fenced code and merges nested folded ranges", () => {
    const lines = ["# Root", "visible", "## Child", "```md", "# Not a heading", "```", "child text", "# Next"];
    expect([...hiddenLinesForFoldedHeadings(lines, new Set([0, 2]))]).toEqual([1, 2, 3, 4, 5, 6]);
    expect([...hiddenLinesForFoldedHeadings(lines, new Set([4]))]).toEqual([]);
  });

  it("handles thousands of headings without changing section boundaries", () => {
    const lines = ["# Root", ...Array.from({ length: 19_999 }, (_, index) => `${"#".repeat(6)} Heading ${index}`)];
    const hidden = hiddenLinesForFoldedHeadings(lines, new Set([0]));
    expect(hidden.size).toBe(19_999);
    expect(hidden.has(19_999)).toBe(true);
  });
});
