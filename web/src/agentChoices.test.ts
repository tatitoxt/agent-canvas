import { describe, expect, it } from "vitest";
import { commandBinary } from "./agentChoices";

describe("CLI identity for project search", () => {
  it("omits launch flags and prompt text", () => {
    expect(commandBinary("amp --fixture-preview http://localhost:5021/")).toBe("amp");
    expect(commandBinary("codex 'review the docs'")).toBe("codex");
  });

  it("resolves the displayed tool through environment prefixes and launchers", () => {
    expect(commandBinary("LANG=en_US.UTF-8 /bin/npx -y claude --help")).toBe("claude");
    expect(commandBinary("/tools/Codex.exe --version")).toBe("codex");
    expect(commandBinary("LANG=C")).toBe("");
  });
});
