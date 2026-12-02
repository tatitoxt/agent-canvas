import { describe, expect, it } from "vitest";
import { requiresPasteConfirmation, terminalPasteLineCount } from "./terminalPasteGuard";

describe("requiresPasteConfirmation", () => {
  it("allows empty and single-line pastes without interruption", () => {
    expect(requiresPasteConfirmation("")).toBe(false);
    expect(requiresPasteConfirmation("npm run build")).toBe(false);
  });

  it("requires confirmation for LF, CRLF, and CR multiline pastes", () => {
    expect(requiresPasteConfirmation("npm test\nnpm run build")).toBe(true);
    expect(requiresPasteConfirmation("npm test\r\nnpm run build")).toBe(true);
    expect(requiresPasteConfirmation("npm test\rnpm run build")).toBe(true);
  });

  it("counts pasted commands without treating a final newline as an extra line", () => {
    expect(terminalPasteLineCount("one\ntwo\n")).toBe(2);
    expect(terminalPasteLineCount("one\r\ntwo")).toBe(2);
    expect(terminalPasteLineCount("one\n\ntwo\n")).toBe(3);
  });
});
