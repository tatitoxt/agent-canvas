import { refreshBotReminders } from "../store/botReminders";
import { useEffect, useRef, useState } from "react";
import { useBoard } from "../store/board";
import { getDaemonClient } from "../store/board-connect";
import { blankTask } from "../store/canvasTask";
import type { Bot, BotData } from "../store/bots";
import { CliMark } from "./CliMark";
import { cliMeta } from "../board/nodes";
import "./BotsPanel.css";

export function BotsPanel() {
  const board = useBoard(s => s.activeBoard);
  const canvas = useBoard(s => s.canvasId);
  const ready = useBoard(s => s.connected && !s.snapshotPending);
  return ready ? <Profiles key={JSON.stringify([canvas,board])} board={board}/> : <p>Connecting…</p>;
}

function Profiles({board}: {board:string}) {
  const [data,setData] = useState<BotData>();
  const [draft,edit] = useState<Bot>();
  const [error,fail] = useState("");
  const [busy,setBusy] = useState(false);
  const spaces = useBoard(s=>s.workspaces);
  const agents = useBoard(s=>s.agents);
  const panels = useBoard(s=>s.panelNodes[board]);
  const version = useRef(0);
  async function load(bot?:Bot, toggle=false) {
    const request = ++version.current;
    setBusy(true);
    fail("");
    try {
      const client = getDaemonClient();
      if (!client) throw new Error("Reconnect to continue.");
      const result = await client.bots(board,bot && toggle ? {kind:"set_paused",id:bot.id,paused:!bot.paused} : bot ? {kind:"save",bot} : {kind:"list"});
      if (version.current !== request) return;
      setData(result);
      if (bot) {edit(undefined); refreshBotReminders();}
    } catch(e) { if (version.current === request) fail(String(e)); }
    finally { if (version.current === request) setBusy(false); }
  }
  useEffect(()=>{ void load(); },[board]);
  function open(bot:Bot) {
    const s = useBoard.getState();
    s.closePanelNode("panel-bots");
    s.requestNav("canvas");
    s.openPanelNode("task",undefined,undefined,{...blankTask,bot,cli:bot.cli,workspace:bot.workspace});
  }
  return <section className="bot-profiles nodrag nokey nopan nowheel">
    {error && <p role="alert">{error}</p>}
    {draft ? <form onSubmit={e=>{e.preventDefault();void load(draft)}}>
      <label>Name<input required maxLength={80} value={draft.name} onChange={e=>edit({...draft,name:e.target.value})}/></label>
      <div><label>Agent<select value={draft.cli} onChange={e=>edit({...draft,cli:e.target.value})}>
        <option value="codex">Codex</option><option value="claude">Claude Code</option><option value="amp">Amp</option><option value="gemini">Gemini</option>
      </select></label>
      <label>Workspace<select value={draft.workspace} onChange={e=>edit({...draft,workspace:e.target.value})}>
        <option value="">Board repository</option>
        {Object.values(spaces).filter(w=>(w.board_id??"main")===board).map(w=><option key={w.id} value={w.id}>{w.name}</option>)}
      </select></label></div>
      <label>Instructions<textarea required rows={3} value={draft.instructions} onChange={e=>edit({...draft,instructions:e.target.value})}/></label>
      <label>Memory<textarea rows={2} value={draft.memory} onChange={e=>edit({...draft,memory:e.target.value})}/></label>
      <label>Inbox reminder<select value={draft.minutes ?? 0} onChange={e=>edit({...draft,minutes:Number(e.target.value)})}>
        <option value={0}>Manual only</option><option value={30}>Every 30 minutes</option>
        <option value={60}>Hourly</option><option value={1440}>Daily</option><option value={10080}>Weekly</option>
      </select></label>
      <small>Reminders wait for Start. Memory goes to the agent. Keep secrets out.</small>
      <div><button disabled={busy} type="button" onClick={()=>{edit(undefined);fail("")}}>Cancel</button><button disabled={busy} className="primary">Save bot</button></div>
    </form> : <>
      <div><b>Project bots</b><button disabled={busy} onClick={()=>load()}>Refresh</button>
      <button className="primary" disabled={busy||!data} onClick={()=>edit({id:crypto.randomUUID(),name:"",workspace:"",cli:"codex",instructions:"",memory:""})}>New bot</button></div>
      <small>Supervised · Review each Task before starting it.</small>
      {data?.bots.map(bot=><article key={bot.id}>
        <div><CliMark cli={bot.cli} size={17} color={cliMeta(bot.cli).color}/><b>{bot.name}</b>
        <button disabled={busy} onClick={()=>edit(bot)}>Edit</button>
        <button disabled={busy} onClick={()=>load(bot,true)}>{bot.paused ? "Resume" : "Pause"}</button>
        <button disabled={busy || bot.paused} aria-label={"Draft task with "+bot.name} onClick={()=>open(bot)}>New task</button></div>
        {bot.paused && <small role="status">Paused · Existing runs continue.</small>}
        {!!bot.minutes && <small>Inbox · every {bot.minutes < 60 ? bot.minutes+" min" : bot.minutes < 1440 ? bot.minutes/60+" h" : bot.minutes/1440+" d"}</small>}
        <p>{bot.instructions}</p><small>{bot.cli} · {bot.workspace ? spaces[bot.workspace]?.name || "Missing workspace" : "Board repository"}</small>
      </article>)}
      {!!data?.runs.length && <h4>Recent runs</h4>}
      {data?.runs.map(r=>{
        const agent = r.agent_id ? agents[r.agent_id] : undefined;
        const id = panels?.[r.task_id] ? r.task_id : agent?.id;
        return <div key={r.task_id}><b>{data.bots.find(b=>b.id===r.bot_id)?.name}</b>
          <small>{agent?.status ?? r.status}</small>
          <button disabled={!id} title={r.created} onClick={()=>{
            if (!id) return;
            const s=useBoard.getState();
            if (panels?.[id]?.collapsed) s.collapsePanelNode(id);
            s.bringCardToFront(id); s.requestFocus(id);
          }}>{r.run}</button></div>
      })}
    </>}
  </section>;
}
