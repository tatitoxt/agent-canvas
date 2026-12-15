import { expect, it } from "vitest";
import { cliBin } from "./board";

it("attributes direct and quoted commands to their executable basename", () => {
  expect(cliBin("claude --model opus")).toBe("claude");
  expect(cliBin('"/opt/my tools/claude" --flag')).toBe("claude");
  expect(cliBin("")).toBe("?");
});

it("attributes package-runner commands to the executed provider", () => {
  expect(cliBin("npx --yes claude@latest --model opus")).toBe("claude");
  expect(cliBin("npx -y @anthropic-ai/claude-code")).toBe("claude");
  expect(cliBin("npx --cache /tmp/npm-cache @openai/codex")).toBe("codex");
  expect(cliBin("pnpm dlx @google/gemini-cli")).toBe("gemini");
  expect(cliBin("yarn exec cowsay")).toBe("cowsay");
});

it("keeps inherited object keys as plain executable names", () => {
  expect(cliBin("pnpm exec __proto__")).toBe("__proto__");
  expect(cliBin("npx constructor")).toBe("constructor");
});

it("does not treat runner option values as commands", () => {
  expect(cliBin("npx --cache /tmp/npm-cache @openai/codex")).toBe("codex");
  expect(cliBin("npx --package @anthropic-ai/claude-code claude --help")).toBe("claude");
  expect(cliBin("npx --package=@openai/codex")).toBe("codex");
});
