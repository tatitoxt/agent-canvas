import { expect, it } from "vitest";
import { cliBin } from "./board";

it("attributes direct and quoted commands to their executable basename", () => {
  expect(cliBin("claude --model opus")).toBe("claude");
  expect(cliBin('"/opt/my tools/claude" --flag')).toBe("claude");
  expect(cliBin("/opt/my\\ tools/claude --flag")).toBe("claude");
  expect(cliBin(String.raw`C:\tools\claude.exe`)).toBe("claude.exe");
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
  expect(cliBin("npx --package=@openai/codex")).toBe("npx");
});

it("uses runner-specific option semantics", () => {
  expect(cliBin("pnpm exec -w claude")).toBe("claude");
  expect(cliBin("pnpm exec -c claude")).toBe("claude");
  expect(cliBin("pnpm exec --shell-mode 'claude --model opus'")).toBe("claude");
  expect(cliBin("pnpm exec --shell-mode 'claude && cowsay'")).toBe("pnpm");
  expect(cliBin("pnpm exec --dir /tmp/project claude")).toBe("claude");
  expect(cliBin("pnpm dlx --package @openai/codex codex")).toBe("codex");
  expect(cliBin("bunx --package @anthropic-ai/claude-code claude")).toBe("claude");
  expect(cliBin("yarn dlx --package cowsay cowsay")).toBe("cowsay");
});

it("attributes simple npx call commands without inferring ambiguous shells", () => {
  expect(cliBin("npx -c claude")).toBe("claude");
  expect(cliBin("npx --call 'codex --model gpt'")).toBe("codex");
  expect(cliBin('npx --call="claude --model=sonnet"')).toBe("claude");
  expect(cliBin("npx --package @openai/codex -c cowsay")).toBe("cowsay");
  expect(cliBin("npx -c 'claude && cowsay'")).toBe("npx");
});

it("does not parse executable paths as npm version specs", () => {
  expect(cliBin("pnpm exec /home/alex@example.com/bin/claude")).toBe("claude");
  expect(cliBin("pnpm exec ./tools/claude")).toBe("claude");
});
