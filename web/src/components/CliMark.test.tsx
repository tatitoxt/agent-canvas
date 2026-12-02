import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CliMark } from "./CliMark";

describe("CliMark", () => {
  it("uses a crisp vector mark for Aider at compact sizes", () => {
    const markup = renderToStaticMarkup(<CliMark cli="aider" color="#00ffb1" size={11} />);

    // Vector either way: the real aider.svg logo if present, else the
    // inline SVG terminal glyph — never the old blurry raster.
    expect(markup).not.toContain("aider.png");
    expect(markup.includes("<svg") || markup.includes("aider.svg")).toBe(true);
  });
});
