import { useEffect } from "react";
import { create } from "zustand";
import { useBoard } from "./board";
import { getDaemonClient } from "./board-connect";
import type { BotData } from "./bots";

type Reminders = BotData["reminders"];
const empty: Reminders = [];
const useQueue = create<{ scope:string; items:Reminders }>(()=>({scope:"",items:empty}));
let revision = 0;

export function refreshBotReminders() {
  const {activeBoard,canvasId,connected,botAccess,snapshotPending} = useBoard.getState();
  const client = getDaemonClient();
  if (!botAccess || !client || !connected || snapshotPending || !canvasId || !client.bots) return;
  const scope = JSON.stringify([canvasId,activeBoard]);
  const request = ++revision;
  void client.bots(activeBoard,{kind:"due"}).then(({reminders})=>{
    if (request !== revision || client !== getDaemonClient()) return;
    const old = useQueue.getState();
    if (scope !== old.scope || JSON.stringify(old.items)!==JSON.stringify(reminders))
      useQueue.setState({scope,items:reminders ?? empty});
  }).catch(()=>{ /* Retain last known queue during a transient disconnect. */ });
}

if (typeof window !== "undefined") {
  window.addEventListener("cv-bot-runs-changed", refreshBotReminders);
}

export function useBotReminders(poll=false) {
  const scope = useBoard(s=>s.botAccess && s.connected && !s.snapshotPending && s.canvasId
    ? JSON.stringify([s.canvasId,s.activeBoard]) : "");
  useEffect(()=>{
    if (!poll || !scope) return;
    refreshBotReminders();
    const timer = window.setInterval(refreshBotReminders,15000);
    return ()=>{ ++revision; window.clearInterval(timer); useQueue.setState({scope:"",items:empty}); };
  },[scope,poll]);
  return useQueue(s=>!poll && scope === s.scope ? s.items : empty);
}
