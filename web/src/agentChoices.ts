export const AGENT_CHOICES = [
  { cmd: "claude", label: "Claude Code" },
  { cmd: "codex", label: "Codex" },
  { cmd: "gemini", label: "Gemini CLI" },
  { cmd: "aider", label: "Aider" },
  { cmd: "cursor-agent", label: "Cursor" },
  { cmd: "opencode", label: "OpenCode" },
  { cmd: "amp", label: "Amp" },
  { cmd: "droid", label: "Droid" },
  { cmd: "goose", label: "Goose" },
  { cmd: "kilocode", label: "Kilocode" },
  { cmd: "qwen", label: "Qwen Code" },
  { cmd: "hermes", label: "Hermes" },
  { cmd: "kimi", label: "Kimi Code" },
  { cmd: "vibe", label: "Mistral Vibe" },
  { cmd: "pi", label: "Pi" },
  { cmd: "antigravity", label: "Antigravity" },
  { cmd: "bash", label: "Terminal" },
  { cmd: "custom", label: "custom command…" },
] as const;

const CLI_ALIASES: Record<string, string> = {
  "claude-code": "claude",
  "gemini-cli": "gemini",
  cursor: "cursor-agent",
  terminal: "bash",
};

type AgentCommand = (typeof AGENT_CHOICES)[number]["cmd"];
type SpawnableCommand = Exclude<AgentCommand, "custom">;

const SPAWNABLE_COMMANDS = new Set<SpawnableCommand>(
  AGENT_CHOICES.filter((choice) => choice.cmd !== "custom").map((choice) => choice.cmd),
);

export function resolveAgentCommand(input: string): string | null {
  const key = input.trim().toLowerCase();
  const command = CLI_ALIASES[key] ?? key;
  return SPAWNABLE_COMMANDS.has(command as SpawnableCommand) ? command : null;
}

export function describeAgentCommands(): string {
  return AGENT_CHOICES.filter((choice) => choice.cmd !== "custom")
    .map((choice) => choice.cmd === "bash" ? "terminal" : choice.cmd)
    .join(", ");
}

const CHAT_COMMANDS = new Set<string>(
  AGENT_CHOICES
    .filter((choice) => choice.cmd !== "custom" && choice.cmd !== "bash")
    .map((choice) => choice.cmd),
);

export function commandBinary(command: string): string {
  const words = command.trim().split(/\s+/).filter(Boolean);
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index])) index += 1;
  let binary = words[index] ?? "";
  if (["npx", "bunx", "uvx", "pnpm", "yarn"].includes(binary.split("/").pop()?.toLowerCase() ?? "")) {
    index += 1;
    while (index < words.length && words[index].startsWith("-")) index += 1;
    binary = words[index] ?? binary;
  }
  return (binary.split("/").pop() ?? binary).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
}

/** Whether a spawn command is a known conversational coding CLI. Shells and
 * custom unknown commands stay excluded because pasted review context must
 * never become executable shell input. */
export function isChatAgentCommand(command?: string): boolean {
  const trimmed = command?.trim();
  if (!trimmed) return false;
  // Structured ACP transport accepts natural-language prompts without ever
  // turning them into shell keystrokes, regardless of the provider command
  // behind the explicit `acp:` opt-in.
  if (trimmed.startsWith("acp:") && trimmed.slice(4).trim()) return true;
  return CHAT_COMMANDS.has(commandBinary(trimmed));
}
