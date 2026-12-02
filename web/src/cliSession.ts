import type { SessionDescriptor } from "./daemon/client";

/** Only expose continuation controls when the daemon has a known adapter. */
export function canContinueProviderConversation(
  command: string | undefined,
  session: SessionDescriptor | null | undefined,
): boolean {
  const exactCommand = (command ?? "").trim();
  if (exactCommand === "opencode") return true;
  if (exactCommand === "claude") {
    return (
      session?.provider === "claude-code" &&
      session.adapter_version === 1 &&
      session.strategy === "explicit-id" &&
      !!session.session_id
    );
  }
  if (exactCommand === "codex") {
    return (
      session?.provider === "codex" &&
      session.adapter_version === 1 &&
      session.strategy === "continue-last-in-cwd" &&
      session.session_id == null
    );
  }
  if (exactCommand === "gemini") {
    return (
      session?.provider === "gemini-cli" &&
      session.adapter_version === 1 &&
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
  return exactCommand !== "opencode" && canContinueProviderConversation(exactCommand, session);
}
