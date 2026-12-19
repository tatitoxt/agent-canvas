import { uuidV4 } from "../lib/uuid";
import { BotFace, avatarFromFile, setPinnedBot, usePinnedId } from "./BotIdentity";
import { refreshBotReminders } from "../store/botReminders";
import { useEffect, useRef, useState } from "react";
import { useBoard } from "../store/board";
import { getDaemonClient } from "../store/board-connect";
import { blankTask, modelsFor } from "../store/canvasTask";
import type { Bot, BotData } from "../store/bots";
import { CliMark } from "./CliMark";
import { cliMeta } from "../board/nodes";
import "./BotsPanel.css";

export function BotsPanel() {
  const board = useBoard(s => s.activeBoard);
  const canvas = useBoard(s => s.canvasId);
  const ready = useBoard(s => s.connected && !s.snapshotPending);
  const access = useBoard(s=>s.botAccess);
  if (ready && !access) return <p>Bot profiles require an operator connection.</p>;
  return ready ? <Profiles key={JSON.stringify([canvas,board])} board={board}/> : <p>Connecting…</p>;
}

function Profiles({board}: {board:string}) {
  const [data,setData] = useState<BotData>();
  const [draft,edit] = useState<Bot>();
  const [error,fail] = useState("");
  const pinned=usePinnedId();
  const input=useRef<HTMLInputElement>(null);
  const [busy,setBusy] = useState(false);
  const spaces = useBoard(s=>s.workspaces);
  const accounts = useBoard(s=>s.accounts);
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
      if (bot) {edit(undefined); refreshBotReminders(); window.dispatchEvent(new Event("cv-bot-pin"));}
    } catch(e) { if (version.current === request) fail(String(e)); }
    finally { if (version.current === request) setBusy(false); }
  }
  useEffect(()=>{ void load(); },[board]);
  function open(bot:Bot) {
    const s = useBoard.getState();
    s.closePanelNode("panel-bots");
    s.requestNav("canvas");
    s.openPanelNode("task",undefined,undefined,{...blankTask,bot,cli:bot.cli,workspace:bot.workspace,model:bot.model,account_id:bot.account_id});
  }
  async function upload(file?:File) {
    if(!file || busy) return;
    setBusy(true);
    fail("");
    try {
      const avatar=await avatarFromFile(file);
      edit(current=>current && {...current,avatar});
    } catch(err) {
      fail(err instanceof Error?err.message:"Image could not be loaded");
    } finally { setBusy(false); }
  }
  const bytes=(value:string)=>new TextEncoder().encode(value).length;
  const providerAccounts = draft ? Object.values(accounts).filter(a=>a.cli===draft.cli) : [];
  const models = draft ? modelsFor(draft.cli) : [];
  const modelValid = !draft?.model || /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(draft.model);
  const accountMissing = !!draft?.account_id && !providerAccounts.some(a=>a.account_id===draft.account_id);
  const setupCount = Number(models.length > 0) + Number(providerAccounts.length > 0 || accountMissing);
  const invalid=draft && (bytes(draft.name)>80 ? "Shorten the name to 80 bytes." :
    bytes(draft.instructions)+bytes(draft.memory)>2400 ? "Instructions and memory can use up to 2,400 bytes together." :
    !modelValid ? "Use one model ID with letters, numbers, dots, underscores or hyphens." :
    accountMissing ? "Choose an available sign-in." : "");
  return <section className="bot-profiles nodrag nokey nopan nowheel">
    {error && <p role="alert">{error}</p>}
    {draft ? <form onSubmit={e=>{e.preventDefault();if(!busy && !invalid && draft.name.trim() && draft.instructions.trim()) void load({...draft,name:draft.name.trim()})}}
      onPaste={e=>{
        const file=e.clipboardData.files[0];
        if(file){e.preventDefault();void upload(file);}
      }}
      onDragOver={e=>{if(e.dataTransfer.types.includes("Files")) e.preventDefault();}}
      onDrop={e=>{e.preventDefault();e.stopPropagation();void upload(e.dataTransfer.files[0]);}}>
      <header className="bot-editor-head">
        <span>{data?.bots.some(b=>b.id===draft.id)?"Bot profile":"New teammate"}</span>
        <h3>{data?.bots.some(b=>b.id===draft.id)?"Edit bot":"Create bot"}</h3>
        <p>Give the bot one clear job. Instructions guide every task; memory is only for durable project context.</p>
      </header>
      <div className="bot-identity">
        <button type="button" className="bot-photo" aria-label="Upload bot image" title="Choose an image" disabled={busy} onClick={()=>input.current?.click()}><BotFace bot={draft} size={68}/></button>
        <input ref={input} hidden type="file" aria-label="Bot image file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" onChange={e=>{
          void upload(e.currentTarget.files?.[0]); e.currentTarget.value="";
        }}/>
        <div className="bot-person">
          <label className="bot-name-field"><span>Name</span><input aria-label="Name" placeholder="Scout" required maxLength={80} value={draft.name} onChange={e=>edit(current=>current && {...current,name:e.target.value})}/></label>
          <div className="photo-help">
            <button type="button" disabled={busy} title="PNG, JPEG, WebP, GIF or AVIF up to 5 MB" onClick={()=>input.current?.click()}>{draft.avatar?"Change image":"Upload image"}</button>
            {draft.avatar?<button type="button" disabled={busy} onClick={()=>edit(current=>current && {...current,avatar:""})}>Remove image</button>:<small>Drop or paste a custom image</small>}
          </div>
        </div>
      </div>
      <section className="bot-section bot-brief">
        <div className="bot-section-heading">
          <div><h4>Job instructions</h4><p>What it owns, what it reads, what it returns and when it asks you.</p></div>
          <small title="Instructions and memory share a 2,400-byte limit">{bytes(draft.instructions)+bytes(draft.memory)} / 2,400</small>
        </div>
        <label><span className="bot-field-label">Instructions</span><textarea placeholder="Own design review for this project. Check every active diff for visual regressions, report risks with file references, and wait for approval before editing." required rows={5} value={draft.instructions} onChange={e=>edit(current=>current && {...current,instructions:e.target.value})}/></label>
      {!draft.instructions && <div className="bot-starters">{[
        ["Review code","Review the current diff. Report risks, affected files and missing tests. Wait for approval before editing."],
        ["Test UI","Check the main user flow at narrow and wide widths. Report clipping, alignment and keyboard issues."],
        ["Triage bugs","Reproduce the reported problem and summarize steps, expected behavior and actual behavior."]
      ].map(([label,instructions])=><button type="button" key={label} onClick={()=>edit(current=>current && {...current,instructions})}>{label}</button>)}</div>}
      </section>
      <details className="bot-context">
        <summary><span><b>Memory</b><small>Durable facts the bot should carry forward.</small></span><em>{draft.memory_off?"Off":draft.memory.trim()?"Included":"Optional"}</em></summary>
      <div className="memory-body">
        <p>Keep this short and stable. Do not store secrets, tokens or task-specific details.</p>
        <label className="memory-toggle"><input type="checkbox" checked={!draft.memory_off} onChange={e=>edit(current=>current && {...current,memory_off:!e.target.checked})}/><span>Include in tasks</span></label>
      <textarea aria-label="Memory" placeholder="Example: this repo uses serial Playwright runs; never commit node_modules; prefer small PRs." rows={3} value={draft.memory} onChange={e=>edit(current=>current && {...current,memory:e.target.value})}/>
      <div className="memory-foot"><small>{bytes(draft.memory)} bytes</small></div>
      </div>
      </details>
      <section className="bot-setup">
        <div className="bot-section-heading compact">
          <div><h4>Run setup</h4><p>Choose where tasks start. Every task still waits for your review.</p></div>
        </div>
      <div className="profile-pair"><label>Agent<span className="bot-choice has-mark"><CliMark cli={draft.cli} size={15} color={cliMeta(draft.cli).color}/><select value={draft.cli} onChange={e=>edit(current=>current && {...current,cli:e.target.value,model:undefined,account_id:undefined})}>
        <option value="codex">Codex</option><option value="claude">Claude Code</option><option value="amp">Amp</option><option value="gemini">Gemini</option>
      </select></span></label>
      <label>Workspace<span className="bot-choice"><select value={draft.workspace} onChange={e=>edit(current=>current && {...current,workspace:e.target.value})}>
        <option value="">Board repository</option>
        {Object.values(spaces).filter(w=>(w.board_id??"main")===board).map(w=><option key={w.id} value={w.id}>{w.name}</option>)}
      </select></span></label></div>
      {setupCount > 0 && <div className="profile-pair" style={setupCount===1?{gridTemplateColumns:"minmax(0,1fr)"}:undefined}>
        {models.length > 0 && <label>Model<input list="bot-model-choices" aria-label="Bot model" placeholder="Default model"
          title="Choose a suggestion or enter a model ID available on the selected account"
          value={draft.model ?? ""} onChange={e=>edit(current=>current && {...current,model:e.target.value||undefined})}/>
          <datalist id="bot-model-choices">{models.map(m=><option key={m} value={m}/>)}</datalist></label>}
        {(providerAccounts.length > 0 || accountMissing) && <label>Sign-in<span className="bot-choice"><select aria-label="Bot sign-in" value={draft.account_id ?? ""} onChange={e=>edit(current=>current && {...current,account_id:e.target.value||undefined})}>
          <option value="">Machine default</option>
          {draft.account_id && !providerAccounts.some(a=>a.account_id===draft.account_id) && <option value={draft.account_id}>Missing account — choose another sign-in</option>}
          {providerAccounts.map(a=><option key={a.account_id} value={a.account_id}>@{a.label}</option>)}
        </select></span></label>}
      </div>}
      <label>Inbox reminder<span className="bot-choice"><select value={draft.minutes ?? 0} onChange={e=>edit(current=>current && {...current,minutes:Number(e.target.value)})}>
        <option value={0}>Manual only</option><option value={30}>Every 30 minutes</option>
        <option value={60}>Hourly</option><option value={1440}>Daily</option><option value={10080}>Weekly</option>
      </select></span></label>
      </section>

      {invalid && <small role="alert">{invalid}</small>}
      <div className="bot-actions"><button disabled={busy} type="button" onClick={()=>{edit(undefined);fail("")}}>Cancel</button><button disabled={busy||!!invalid||!draft.name.trim()||!draft.instructions.trim()} className="primary">Save bot</button></div>
    </form> : <>
      <div><b>Project bots</b><button disabled={busy} onClick={()=>load()}>Refresh</button>
      <button className="primary" disabled={busy||!data} onClick={()=>edit({id:uuidV4(),name:"",workspace:"",cli:"codex",instructions:"",memory:""})}>New bot</button></div>
      <small>Supervised · Review each Task before starting it.</small>
      {data && !data.bots.length && <div className="bot-empty"><BotFace bot={{}} size={56}/><b>Create your first bot</b><small>Give it a role, choose an agent and review its tasks here.</small></div>}
      {data?.bots.map(bot=><article key={bot.id}>
        <div className="bot-heading"><BotFace bot={bot} size={40}/><b title={bot.name}>{bot.name}</b>
        <button aria-pressed={pinned===bot.id} title="Keep one bot on screen for this board" onClick={()=>setPinnedBot(pinned===bot.id?"":bot.id)}>{pinned===bot.id?"Unpin":"Pin on screen"}</button></div>
        <p>{bot.instructions}</p>
        <div className="bot-runtime"><CliMark cli={bot.cli} size={15} color={cliMeta(bot.cli).color}/><small>{[
          bot.cli,
          bot.model,
          bot.workspace ? spaces[bot.workspace]?.name || "Missing workspace" : "Board repository",
          bot.account_id ? accounts[bot.account_id] ? "@"+accounts[bot.account_id].label : "Missing account" : "",
        ].filter(Boolean).join(" · ")}</small></div>
        <div className="bot-actions">
        <button disabled={busy} onClick={()=>edit(bot)}>Edit</button>
        <button disabled={busy} onClick={()=>load(bot,true)}>{bot.paused ? "Resume" : "Pause"}</button>
        <button className="primary" disabled={busy || bot.paused} aria-label={"Draft task with "+bot.name} onClick={()=>open(bot)}>New task</button></div>
        {bot.paused && <small role="status">Paused · Existing runs continue.</small>}
        {!!bot.minutes && <small>Inbox · every {bot.minutes < 60 ? bot.minutes+" min" : bot.minutes < 1440 ? bot.minutes/60+" h" : bot.minutes/1440+" d"}</small>}

      </article>)}
      {!!data?.runs.length && <h4>Recent runs</h4>}
      {data?.runs.map(r=>{
        const agent = r.agent_id ? agents[r.agent_id] : undefined;
        const id = panels?.[r.task_id] ? r.task_id : agent?.id;
        const transport = r.state === "started"
          ? agent?.status === "exited" ? "ended" : agent?.status ?? r.status
          : r.state;
        const status = transport.replaceAll("_", " ");
        const detail = [r.origin, r.created, r.error].filter(Boolean).join(" · ");
        return <div className="bot-run" key={r.execution_id}><b>{data.bots.find(b=>b.id===r.bot_id)?.name}</b>
          <small title={detail}>{status}</small>
          <button disabled={!id} title={detail} onClick={()=>{
            if (!id) return;
            const s=useBoard.getState();
            if (panels?.[id]?.collapsed) s.collapsePanelNode(id, false);
            s.bringCardToFront(id); s.requestFocus(id);
          }}>{r.run}</button>
          {r.error && <small className="bot-run-detail">{r.error}</small>}</div>
      })}
    </>}
  </section>;
}
