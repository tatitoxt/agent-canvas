export interface Bot {
  id: string;
  name: string;
  workspace: string;
  cli: string;
  instructions: string;
  memory: string;
  paused?: boolean;
}
export type BotAction = { kind: "set_paused"; id: string; paused: boolean } | { kind: "list" } | { kind: "save"; bot: Bot } |
  { kind: "reserve"; bot: Bot; task_id: string; run: string };
export type BotData = {
  bots: Bot[];
  runs: { bot_id: string; task_id: string; run: string; created: string; agent_id: string | null; status: string }[];
};
