import { AGENT_CHOICES, isChatAgentCommand } from "../agentChoices";
import { projectMessageError } from "./projectThread";

export const taskAgents = AGENT_CHOICES.filter(a => isChatAgentCommand(a.cmd));
export type CanvasTask = {
  text: string;
  cli: string;
  workspace: string;
  permission: string;
  run?: string;
  agentId?: string;
  started?: number;
};
export const blankTask: CanvasTask = { text: "", cli: "codex", workspace: "", permission: "supervised" };

export function taskError(task: CanvasTask, workspaces: string[]) {
  if (task.run) return "Task already submitted.";
  if (!taskAgents.some(a => a.cmd === task.cli)) return "Choose a coding agent.";
  if (task.workspace && !workspaces.includes(task.workspace)) return "Choose an available workspace.";
  return projectMessageError(task.text);
}
