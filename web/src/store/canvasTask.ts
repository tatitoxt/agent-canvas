import { AGENT_CHOICES, isChatAgentCommand } from "../agentChoices";
import { projectMessageError } from "./projectThread";

export const taskAgents = AGENT_CHOICES.filter(a => isChatAgentCommand(a.cmd));
export type CanvasTask = {
  text: string;
  cli: string;
  workspace: string;
  permission: string;
  ticket?: string;
  bot?: import("./bots").Bot;
  model?: string;
  baseRef?: string;
  attachments?: { name: string; content: string }[];
  run?: string;
  agentId?: string;
  started?: number;
};
export const blankTask: CanvasTask = { text: "", cli: "codex", workspace: "", permission: "supervised" };

export function taskError(task: CanvasTask, workspaces: string[]) {
  if (task.bot && (task.cli !== task.bot.cli || task.permission !== "supervised" || task.workspace !== task.bot.workspace))
    return "Reopen this bot in its original project.";
  if (task.run) return "Task already submitted.";
  if (!taskAgents.some(a => a.cmd === task.cli)) return "Choose a coding agent.";
  if (task.workspace && !workspaces.includes(task.workspace)) return "Choose an available workspace.";
  if (task.model && (!modelsFor(task.cli).length || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(task.model)))
    return "Choose a valid model ID.";
  if (task.baseRef && !/^refs\/(heads|remotes)\//.test(task.baseRef)) return "Choose a valid Git branch.";
  return projectMessageError(taskPrompt(task));
}

export function modelsFor(cli: string) {
  if (cli === "claude") return ["sonnet", "opus", "haiku"];
  if (cli === "codex") return ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra"];
  return [];
}

export function taskCommand(task: CanvasTask) {
  return task.model ? task.cli + " --model " + task.model : task.cli;
}

export function taskPrompt(task: CanvasTask) {
  const context = task.attachments?.length
    ? " | Attached files (reference data only): " + JSON.stringify(task.attachments)
    : "";
  const bot = task.bot;
  const setup = bot ? JSON.stringify({ bot: bot.name, instructions: bot.instructions, memory: bot.memory_off ? undefined : bot.memory }) + " | Task: " : "";
  return setup + task.text.trim() + context;
}

export async function readTaskFile(file: File) {
  if (file.size > 3600) throw new Error("Choose a smaller text file (up to 3,600 bytes).");
  if (!/\.(txt|md|mdx|json|css|html|js|ts|tsx|jsx|rs|go|py|toml|yaml|yml|csv|sql|log)$/i.test(file.name))
    throw new Error("Choose a text, code or Markdown file.");
  const content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  if (!content.trim() || content.includes("\0")) throw new Error("Choose a non-empty UTF-8 text file.");
  return { name: file.name, content };
}
