import type { SessionDescriptor } from "./daemon/client";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;

function explicitModel(command: string): string | null {
  const parts = command.trim().split(/\s+/);
  const model = parts.length === 3 && parts[1] === "--model"
    ? parts[2]
    : parts.length === 2 && parts[1].startsWith("--model=")
      ? parts[1].slice("--model=".length)
      : null;
  return model && MODEL_RE.test(model) ? model : null;
}

function providerInvocation(command: string, cli: string): boolean {
  const trimmed = command.trim();
  return trimmed === cli || (!!explicitModel(trimmed) && trimmed.split(/\s+/)[0] === cli);
}

/** Only expose continuation controls when the daemon has a known adapter. */
export function canContinueProviderConversation(
  command: string | undefined,
  session: SessionDescriptor | null | undefined,
): boolean {
  const exactCommand = (command ?? "").trim();
  // Match the daemon's resume_session_command contract: descriptors use an
  // exact adapter/version/strategy, while descriptor-less legacy rows are
  // eligible only for providers with a documented fallback command.
  if (!session) {
    return exactCommand === "opencode" || exactCommand === "codex" || exactCommand === "gemini";
  }
  if (session.capabilities?.restore === "none") return false;
  if (session.adapter_version !== 1) return false;
  if (exactCommand.startsWith("acp:")) {
    return session.provider === "acp" && session.strategy === "acp-v1-restore" && !!session.session_id;
  }
  if (providerInvocation(exactCommand, "opencode")) {
    return session.provider === "opencode" && session.strategy === "continue-latest";
  }
  if (providerInvocation(exactCommand, "claude")) {
    return (
      session?.provider === "claude-code" &&
      session.adapter_version === 1 &&
      session.strategy === "explicit-id" &&
      !!session.session_id &&
      UUID_RE.test(session.session_id)
    );
  }
  if (providerInvocation(exactCommand, "codex")) {
    return (
      session?.provider === "codex" &&
      session.strategy === "continue-last-in-cwd" &&
      session.session_id == null
    );
  }
  if (providerInvocation(exactCommand, "gemini")) {
    return (
      session?.provider === "gemini-cli" &&
      session.strategy === "continue-latest-in-cwd" &&
      session.session_id == null
    );
  }
  return false;
}

/** Show a safe fresh-session fallback only when the daemon knows the adapter. */
export function canStartFreshProviderConversation(
  command: string | undefined,
  session: SessionDescriptor | null | undefined,
): boolean {
  const exactCommand = (command ?? "").trim();
  // ACP always starts an isolated provider session for an explicit fresh
  // launch; unlike continuation, that does not depend on restore support or
  // on any surviving opaque session reference.
  if (exactCommand.startsWith("acp:")) {
    return exactCommand.slice("acp:".length).trim().length > 0;
  }
  return !providerInvocation(exactCommand, "opencode") && canContinueProviderConversation(exactCommand, session);
}

/** Honest operator copy for provider restoration. `latest_in_worktree` is
 * useful but must never be presented as exact-session restoration. */
export function providerRestoreTitle(
  command: string | undefined,
  session: SessionDescriptor | null | undefined,
): string {
  const exactCommand = (command ?? "").trim();
  let restore = session?.capabilities?.restore;
  if (!restore) {
    if (providerInvocation(exactCommand, "claude") && session?.provider === "claude-code" && session.strategy === "explicit-id") {
      restore = "exact_session";
    } else if (providerInvocation(exactCommand, "codex") || providerInvocation(exactCommand, "gemini")) {
      restore = "latest_in_worktree";
    } else if (providerInvocation(exactCommand, "opencode")) {
      restore = "provider_continuation";
    }
  }
  if (restore === "exact_session") {
    return "continue the exact saved provider conversation in this worktree";
  }
  if (restore === "latest_in_worktree") {
    return "continue the latest provider conversation recorded in this worktree; Canvas cannot prove it is the exact prior session";
  }
  if (restore === "provider_continuation") {
    return "ask the provider to continue its previous conversation; Canvas cannot prove which session it selects";
  }
  return "continue this provider conversation in the same worktree";
}
