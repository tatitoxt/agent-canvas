import { describe, expect, it } from "vitest";
import { resizeTerminalLayout, terminalTitle } from "./TerminalPanel";
import { announcedModel } from "../board/nodes";

describe("terminalTitle", () => {
  it.each([
    ["reviewer-1", 3, "Review 1"],
    ["builder_2", 3, "Builder 2"],
    ["frontend 3", 3, "Frontend 3"],
    ["tester-4", 3, "Test 4"],
    ["docs-1", 3, "Docs 1"],
    ["Terminal", 3, "Terminal 3"],
    ["Terminal-2", 3, "Terminal 3"],
    ["custom-shell", 3, "custom-shell"],
  ])("maps %s to its useful title", (name, number, expected) => {
    expect(terminalTitle(name, number)).toBe(expected);
  });
});

describe("announcedModel", () => {
  it("reads a model announcement after stripping ANSI styling", () => {
    const buf = new TextEncoder().encode("banner\r\n\u001b[1;32mGPT-5.1\u001b[0m\r\nready");
    expect(announcedModel(buf)).toBe("GPT-5.1");
  });

  it("returns no model when the PTY has not announced one", () => {
    expect(announcedModel(new TextEncoder().encode("$ echo hello\r\nhello"))).toBeUndefined();
    expect(announcedModel(undefined)).toBeUndefined();
  });
});

describe("resizeTerminalLayout", () => {
  const docked = {
    width: 576,
    height: 320,
    pos: { x: -1, y: -1 },
    dockOffset: { right: 16, bottom: 16 },
  };

  it("resizes from the left while keeping the docked right edge fixed", () => {
    expect(resizeTerminalLayout(docked, "w", -80, 0, { width: 1440, height: 900 })).toMatchObject({
      width: 656,
      dockOffset: { right: 16 },
    });
  });

  it("moves a docked right edge only through the available viewport gap", () => {
    expect(resizeTerminalLayout(docked, "e", 80, 0, { width: 1440, height: 900 })).toMatchObject({
      width: 592,
      dockOffset: { right: 0 },
    });
  });

  it("resizes vertically from both edges and preserves the opposite dock anchor", () => {
    expect(resizeTerminalLayout(docked, "n", -40, -40, { width: 1440, height: 900 })).toMatchObject({
      height: 360,
      dockOffset: { bottom: 16 },
    });
    expect(resizeTerminalLayout(docked, "s", 0, 80, { width: 1440, height: 900 })).toMatchObject({
      height: 336,
      dockOffset: { bottom: 0 },
    });
  });

  it("keeps the opposite edge anchored when a popped panel is resized from a corner", () => {
    expect(resizeTerminalLayout(
      { ...docked, pos: { x: 200, y: 120 } },
      "nw",
      40,
      30,
      { width: 1440, height: 900 },
    )).toMatchObject({
      width: 536,
      height: 290,
      pos: { x: 240, y: 150 },
    });
  });
});
