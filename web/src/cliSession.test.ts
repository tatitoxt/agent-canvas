import { describe, expect, it } from "vitest";
import { canContinueProviderConversation, canStartFreshProviderConversation } from "./cliSession";

describe("canContinueProviderConversation", () => {
  it("allows known Codex, Gemini, Claude, and OpenCode continuation adapters", () => {
    expect(
      canContinueProviderConversation("codex", {
        provider: "codex",
        adapter_version: 1,
        strategy: "continue-last-in-cwd",
        session_id: null,
      }),
    ).toBe(true);
    expect(
      canContinueProviderConversation("gemini", {
        provider: "gemini-cli",
        adapter_version: 1,
        strategy: "continue-latest-in-cwd",
        session_id: null,
      }),
    ).toBe(true);
    expect(
      canContinueProviderConversation("claude", {
        provider: "claude-code",
        adapter_version: 1,
        strategy: "explicit-id",
        session_id: "f1a04b12-9d2e-40da-82e8-cb6d23385220",
      }),
    ).toBe(true);
    expect(canContinueProviderConversation("opencode", undefined)).toBe(true);
  });

  it("hides continuation when command, provider, strategy, or metadata disagree", () => {
    expect(canContinueProviderConversation("codex", undefined)).toBe(false);
    expect(
      canContinueProviderConversation("codex", {
        provider: "codex",
        adapter_version: 2,
        strategy: "continue-last-in-cwd",
      }),
    ).toBe(false);
    expect(
      canContinueProviderConversation("codex", {
        provider: "codex",
        adapter_version: 1,
        strategy: "continue-last-in-cwd",
        session_id: "unexpected-id",
      }),
    ).toBe(false);
    expect(canContinueProviderConversation("codex --model x", undefined)).toBe(false);
    expect(canContinueProviderConversation("cd repo && codex", undefined)).toBe(false);
    expect(canContinueProviderConversation("gemini", undefined)).toBe(false);
    expect(canContinueProviderConversation("gemini --model x", undefined)).toBe(false);
    expect(
      canContinueProviderConversation("gemini", {
        provider: "gemini-cli",
        adapter_version: 1,
        strategy: "continue-latest-in-cwd",
        session_id: "unexpected-id",
      }),
    ).toBe(false);
  });
});

describe("canStartFreshProviderConversation", () => {
  it("allows fresh Claude, Codex, and Gemini sessions with validated adapters", () => {
    expect(canStartFreshProviderConversation("claude", {
      provider: "claude-code", adapter_version: 1, strategy: "explicit-id", session_id: "f1a04b12-9d2e-40da-82e8-cb6d23385220",
    })).toBe(true);
    expect(canStartFreshProviderConversation("codex", {
      provider: "codex", adapter_version: 1, strategy: "continue-last-in-cwd", session_id: null,
    })).toBe(true);
    expect(canStartFreshProviderConversation("gemini", {
      provider: "gemini-cli", adapter_version: 1, strategy: "continue-latest-in-cwd", session_id: null,
    })).toBe(true);
  });

  it("does not offer a fresh action for custom or unversioned commands", () => {
    expect(canStartFreshProviderConversation("opencode", undefined)).toBe(false);
    expect(canStartFreshProviderConversation("gemini --model x", undefined)).toBe(false);
    expect(canStartFreshProviderConversation("codex", undefined)).toBe(false);
  });
});
