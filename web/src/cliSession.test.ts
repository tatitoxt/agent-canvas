import { describe, expect, it } from "vitest";
import { canContinueProviderConversation, canStartFreshProviderConversation, providerRestoreTitle } from "./cliSession";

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
    expect(canContinueProviderConversation("codex", undefined)).toBe(true);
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
    expect(canContinueProviderConversation("gemini", undefined)).toBe(true);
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


  it("allows exact ACP continuation only after restorable capability classification", () => {
    const restorable = {
      provider: "acp",
      adapter_version: 1,
      strategy: "acp-v1-restore",
      session_id: "opaque-provider-session",
      capabilities: { input: "acp_prompt" as const, output: "structured_acp" as const, restore: "exact_session" as const },
    };
    expect(canContinueProviderConversation("acp:codex-acp", restorable)).toBe(true);
    expect(canStartFreshProviderConversation("acp:codex-acp", restorable)).toBe(true);
    expect(providerRestoreTitle("acp:codex-acp", restorable)).toContain("exact saved provider conversation");
    expect(canContinueProviderConversation("acp:codex-acp", { ...restorable, strategy: "acp-v1-no-restore" })).toBe(false);
    expect(canContinueProviderConversation("acp:codex-acp", { ...restorable, session_id: null })).toBe(false);
    expect(canStartFreshProviderConversation("acp:codex-acp", { ...restorable, strategy: "acp-v1-no-restore" })).toBe(true);
    expect(canStartFreshProviderConversation("acp:codex-acp", undefined)).toBe(true);
    expect(canStartFreshProviderConversation("acp:", undefined)).toBe(false);
  });

  it("keeps continuation and fresh controls available for validated explicit-model invocations", () => {
    const claude = {
      provider: "claude-code",
      adapter_version: 1,
      strategy: "explicit-id",
      session_id: "f1a04b12-9d2e-40da-82e8-cb6d23385220",
    };
    expect(canContinueProviderConversation("claude --model sonnet", claude)).toBe(true);
    expect(canStartFreshProviderConversation("claude --model sonnet", claude)).toBe(true);
    expect(providerRestoreTitle("claude --model sonnet", claude)).toContain("exact saved provider conversation");

    const codex = {
      provider: "codex",
      adapter_version: 1,
      strategy: "continue-last-in-cwd",
      session_id: null,
    };
    expect(canContinueProviderConversation("codex --model gpt-6.2-astra", codex)).toBe(true);
    expect(canStartFreshProviderConversation("codex --model gpt-6.2-astra", codex)).toBe(true);
    expect(providerRestoreTitle("codex --model gpt-6.2-astra", codex)).toContain("latest provider conversation");

    expect(canContinueProviderConversation("codex --model gpt-6.2-astra --verbose", codex)).toBe(false);
    expect(canContinueProviderConversation("codex --model bad model", codex)).toBe(false);
  });

  it("honors declared adapter capabilities and keeps restore copy honest", () => {
    const exact = {
      provider: "claude-code",
      adapter_version: 1,
      strategy: "explicit-id",
      session_id: "f1a04b12-9d2e-40da-82e8-cb6d23385220",
      capabilities: { input: "terminal_pty" as const, output: "terminal_scrollback" as const, restore: "exact_session" as const },
    };
    expect(canContinueProviderConversation("claude", exact)).toBe(true);
    expect(providerRestoreTitle("claude", exact)).toContain("exact saved provider conversation");

    const latest = {
      provider: "codex",
      adapter_version: 1,
      strategy: "continue-last-in-cwd",
      session_id: null,
      capabilities: { input: "terminal_pty" as const, output: "terminal_scrollback" as const, restore: "latest_in_worktree" as const },
    };
    expect(providerRestoreTitle("codex", latest)).toContain("latest provider conversation");
    expect(providerRestoreTitle("codex", latest)).toContain("cannot prove");
    expect(providerRestoreTitle("opencode", undefined)).toContain("cannot prove which session");

    expect(canContinueProviderConversation("codex", {
      ...latest,
      capabilities: { ...latest.capabilities, restore: "none" as const },
    })).toBe(false);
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
    expect(canStartFreshProviderConversation("codex", undefined)).toBe(true);
  });
});
