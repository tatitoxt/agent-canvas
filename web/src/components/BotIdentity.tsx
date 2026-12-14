import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBoard } from "../store/board";
import { getDaemonClient } from "../store/board-connect";
import { blankTask } from "../store/canvasTask";
import type { Bot } from "../store/bots";
import "./BotIdentity.css";

export function BotFace({bot,size=32}:{bot:Bot;size?:number}) {
  return <span className="bot-face" aria-hidden="true" style={{width:size,height:size}}>
    {bot.avatar?.startsWith("data:image/jpeg;base64,") ?
      <img src={bot.avatar} alt=""/> :
      <svg viewBox="0 0 48 48" fill="none">
        <path fill="currentColor" d="M6 22Q6 13 16 13H28L37 6V14Q42 16 42 22V29Q42 38 32 38H20L11 43V36Q6 34 6 28Z"/>
        <rect x="11" y="19" width="26" height="13" rx="6.5" fill="#23190d"/>
        <path d="M18 24v3m12-3v3" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round"/>
      </svg>}
  </span>;
}

export function BotLabel({bot}:{bot:Bot}) {
  return <span className="bot-label"><BotFace bot={bot} size={26}/><strong title={bot.name}>{bot.name}</strong><span className="bot-tag">bot</span></span>;
}

export async function avatarFromFile(file:File) {
  if (!["image/png","image/jpeg","image/webp"].includes(file.type) || file.size>5*1024*1024)
    throw new Error("Choose a PNG, JPEG or WebP up to 5 MB.");
  const image=await createImageBitmap(file);
  try {
    const side=Math.min(image.width,image.height);
    const canvas=document.createElement("canvas");
    canvas.width=canvas.height=128;
    const ctx=canvas.getContext("2d");
    if (!ctx || !side) throw new Error("Could not read this image.");
    ctx.fillStyle="#201e22"; ctx.fillRect(0,0,128,128);
    ctx.drawImage(image,(image.width-side)/2,(image.height-side)/2,side,side,0,0,128,128);
    for(const quality of [.88,.7,.5]){
      const result=canvas.toDataURL("image/jpeg",quality);
      if(result.length<=24599) return result;
    }
    throw new Error("Try a smaller image.");
  } finally { image.close(); }
}

function pinKey() {
  const {canvasId,activeBoard}=useBoard.getState();
  return "cv-bot-pin:"+JSON.stringify([canvasId,activeBoard]);
}
export function setPinnedBot(id:string) {
  if(id) localStorage.setItem(pinKey(),id);
  else localStorage.removeItem(pinKey());
  window.dispatchEvent(new Event("cv-bot-pin"));
}
export function usePinnedId() {
  const board=useBoard(s=>s.activeBoard);
  const canvas=useBoard(s=>s.canvasId);
  const [id,setId]=useState("");
  useEffect(()=>{
    const sync=()=>setId(localStorage.getItem(pinKey())??"");
    sync();window.addEventListener("cv-bot-pin",sync);
    return ()=>window.removeEventListener("cv-bot-pin",sync);
  },[board,canvas]);
  return id;
}

export function PinnedBot() {
  const id=usePinnedId();
  const board=useBoard(s=>s.activeBoard);
  const canvas=useBoard(s=>s.canvasId);
  const ready=useBoard(s=>s.connected&&!s.snapshotPending);
  const [bot,setBot]=useState<Bot>();
  const [pos,move]=useState({x:88,y:100});
  useEffect(()=>{
    try {
      const raw=localStorage.getItem(pinKey()+":position");
      const saved=raw && JSON.parse(raw);
      move(saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) ? saved : {x:88,y:100});
    } catch { move({x:88,y:100}); }
  },[board,canvas]);
  const drag=useRef<{x:number;y:number}|null>(null);
  useEffect(()=>{
    let live=true;
    setBot(undefined);
    const sync=()=>{
      if(!ready||!id||localStorage.getItem(pinKey())!==id) return;
      getDaemonClient()?.bots(board,{kind:"list"}).then(result=>{
        if(live)setBot(result.bots.find(b=>b.id===id));
      }).catch(()=>{if(live)setBot(undefined)});
    };
    sync();window.addEventListener("cv-bot-pin",sync);
    return ()=>{live=false;window.removeEventListener("cv-bot-pin",sync)};
  },[id,board,canvas,ready]);
  if(!bot || bot.id!==id) return null;
  return createPortal(<div className="bot-float" style={{left:"clamp(8px,"+pos.x+"px,100vw - 116px)",top:"clamp(8px,"+pos.y+"px,100vh - 60px)"}}>
    <span className="bot-grip" title="Drag to move" onPointerDown={e=>{
      e.currentTarget.setPointerCapture(e.pointerId);
      const rect=e.currentTarget.parentElement!.getBoundingClientRect();
      drag.current={x:e.clientX-rect.left,y:e.clientY-rect.top};
    }} onPointerMove={e=>{if(drag.current)move({x:e.clientX-drag.current.x,y:e.clientY-drag.current.y})}}
    onLostPointerCapture={e=>{
      drag.current=null;
      const rect=e.currentTarget.parentElement!.getBoundingClientRect();
      localStorage.setItem(pinKey()+":position",JSON.stringify({x:rect.left,y:rect.top}));
    }}>⠿</span>
    <button aria-label={"Open "+bot.name+" task"} title={bot.paused?bot.name+" · Paused":bot.name} disabled={bot.paused} onClick={()=>{
      const s=useBoard.getState();
      s.requestNav("canvas");
      s.openPanelNode("task",undefined,undefined,{...blankTask,bot,cli:bot.cli,workspace:bot.workspace});
    }}><BotFace bot={bot} size={36}/></button>
    <button aria-label="Unpin bot" title="Unpin bot" onClick={()=>setPinnedBot("")}>×</button>
  </div>,document.body);
}
