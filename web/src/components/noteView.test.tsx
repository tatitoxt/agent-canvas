import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReadingView } from "./noteView";

describe("ReadingView large notes", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  const render = async (text: string) => {
    await act(async () => root.render(<ReadingView text={text} />));
  };
  const button = (label: string) => [...host.querySelectorAll("button")].find((el) => el.textContent === label);

  it("keeps ordinary notes fully formatted", async () => {
    await render("# Small\n\nA **bold** line.\n");
    expect(host.textContent).not.toContain("plain mode");
    expect(host.querySelector("#vh-0")?.textContent).toContain("Small");
    expect(host.querySelector("strong")?.textContent).toBe("bold");
  });

  it("uses a plain fast path for very large notes and lets users opt into formatting", async () => {
    const large = `# Huge\n\n${Array.from({ length: 5_100 }, (_, i) => `line ${i} with **bold** markup`).join("\n")}\n`;
    await render(large);

    expect(host.textContent).toContain("Large note · plain mode · 5102 lines");
    expect(host.querySelector("pre")?.textContent).toBe(large);
    expect(host.querySelector("#vh-0")?.textContent).toBe("");
    expect(host.querySelectorAll("*").length).toBeLessThan(20);

    await act(async () => button("Render formatted")!.click());
    expect(host.querySelector("#vh-0")?.textContent).toContain("Huge");
    expect(host.textContent).toContain("Large note · formatted rendering can be slow");
    expect(host.querySelector("pre")).toBeNull();

    await act(async () => button("Use fast plain view")!.click());
    expect(host.querySelector("pre")?.textContent).toBe(large);
  });
});
