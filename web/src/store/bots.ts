export type BotSkin = {shape:"orbit"|"pixel"|"lynx";colors:[string,string,string]};
export interface Bot {
  id: string;
  name: string;
  workspace: string;
  cli: string;
  instructions: string;
  memory: string;
  avatar?: string;
  skin?: BotSkin | null;
  memory_off?: boolean;
  paused?: boolean;
  minutes?: number;
}
export type BotAction = {kind:"due"} | {kind:"skip";ticket:string} | { kind: "set_paused"; id: string; paused: boolean } | { kind: "list" } | { kind: "save"; bot: Bot } |
  { kind: "reserve"; ticket?:string; bot: Bot; task_id: string; run: string } |
  { kind: "release"; bot_id: string; ticket?: string; task_id: string; run: string };
export type BotData = {
  reminders: {ticket:string; due:string; bot:Bot}[];
  bots: Bot[];
  runs: {
    execution_id: string;
    bot_id: string;
    task_id: string;
    run: string;
    created: string;
    agent_id: string | null;
    state: "reserved" | "started" | "ended" | "spawn_failed" | "released" | "interrupted" | string;
    origin: "manual" | "reminder" | string;
    dedupe_key: string;
    started_at: string | null;
    finished_at: string | null;
    error: string | null;
    thread_id: string | null;
    /** Derived live process status retained for compatibility; use state for durable lifecycle. */
    status: string;
    bot?: Bot | null;
  }[];
  released?: boolean;
  reminder_restored?: boolean;
};
