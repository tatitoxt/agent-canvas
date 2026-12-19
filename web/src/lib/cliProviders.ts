export const FALLBACK_CLIS = ["claude", "codex", "gemini", "aider", "goose", "amp", "opencode", "cursor-agent"] as const;

export const CLI_PROVIDERS = [
  { cmd: "claude", label: "◆ Claude Code" },
  { cmd: "codex", label: "◈ Codex" },
  { cmd: "gemini", label: "✦ Gemini CLI" },
  { cmd: "aider", label: "▣ Aider" },
  { cmd: "cursor-agent", label: "◐ Cursor" },
  { cmd: "opencode", label: "❖ OpenCode" },
  { cmd: "amp", label: "▲ Amp" },
  { cmd: "droid", label: "⬡ Droid" },
  { cmd: "goose", label: "◈ Goose" },
  { cmd: "kilocode", label: "◈ Kilocode" },
  { cmd: "qwen", label: "✧ Qwen Code" },
  { cmd: "hermes", label: "◧ Hermes" },
  { cmd: "kimi", label: "◻ Kimi Code" },
  { cmd: "vibe", label: "▦ Mistral Vibe" },
  { cmd: "pi", label: "▶ Pi" },
  { cmd: "antigravity", label: "▲ Antigravity" },
] as const;

export function cliProviderLabel(cmd: string): string {
  return CLI_PROVIDERS.find((provider) => provider.cmd === cmd)?.label ?? cmd;
}
