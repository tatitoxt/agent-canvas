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
  const key = input.toLowerCase().replace(/s$/, "");
  const command = CLI_ALIASES[key] ?? key;
  return SPAWNABLE_COMMANDS.has(command as SpawnableCommand) ? command : null;
}

export function describeAgentCommands(): string {
  return AGENT_CHOICES.filter((choice) => choice.cmd !== "custom")
    .map((choice) => choice.cmd === "bash" ? "terminal" : choice.cmd)
    .join(", ");
}
