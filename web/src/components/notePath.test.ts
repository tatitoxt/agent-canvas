import { describe, expect, it } from "vitest";
import { isExternalMarkdownHref, resolveMarkdownNotePath } from "./notePath";

const entries = [
  "Home.md",
  "Projects/Overview.md",
  "Projects/Specs/Auth Spec.md",
  "Archive/Overview.md",
];

describe("resolveMarkdownNotePath", () => {
  it("resolves markdown links relative to the source note before basename fallback", () => {
    expect(resolveMarkdownNotePath(entries, "Specs/Auth%20Spec.md", "Projects/Overview.md")).toBe("Projects/Specs/Auth Spec.md");
    expect(resolveMarkdownNotePath(entries, "../Archive/Overview.md", "Projects/Overview.md")).toBe("Archive/Overview.md");
  });

  it("resolves vault-root links and keeps backward-compatible basename lookup", () => {
    expect(resolveMarkdownNotePath(entries, "/Projects/Overview.md", "Archive/Overview.md")).toBe("Projects/Overview.md");
    expect(resolveMarkdownNotePath(entries, "Overview.md", "Home.md")).toBe("Projects/Overview.md");
  });

  it("never resolves traversal outside the indexed vault entries", () => {
    expect(resolveMarkdownNotePath(entries, "../../../outside.md", "Projects/Overview.md")).toBeNull();
    expect(resolveMarkdownNotePath(entries, "..%2F..%2Foutside.md", "Projects/Overview.md")).toBeNull();
  });

  it("treats scheme and protocol-relative URLs as external even when they end in markdown", () => {
    expect(isExternalMarkdownHref("https://example.org/README.md#setup")).toBe(true);
    expect(isExternalMarkdownHref("//example.org/README.md")).toBe(true);
    expect(resolveMarkdownNotePath(entries, "https://example.org/README.md", "Home.md")).toBeNull();
  });
});
