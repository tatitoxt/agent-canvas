import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBoard } from "../store/board";
import { getDaemonClient } from "../store/board-connect";
import { blankTask } from "../store/canvasTask";
import type { Bot, BotSkin } from "../store/bots";
import "./BotIdentity.css";

const palettes: {name:string; colors:BotSkin["colors"]}[] = [
  {name:"Graphite",colors:["#cbcdd4","#191b21","#ffffff"]},
  {name:"Orchid",colors:["#a68aff","#fff7ff","#dc247f"]},
  {name:"Neon",colors:["#986bff","#110e1b","#96ff64"]},
  {name:"Solar",colors:["#ffc24c","#241729","#fff5c0"]},
  {name:"Frost",colors:["#87dfff","#102954","#b8fff2"]},
];
const shapes=["orbit","lynx","pixel"] as const;
const initial:BotSkin={shape:"orbit",colors:palettes[0].colors};

export function BotFace({bot,size=32}:{bot:Pick<Bot,"avatar"|"skin">;size?:number}) {
  const {shape,colors}=bot.skin??initial;
  const [body,mask,eyes]=colors;
  const photo=bot.avatar?.startsWith("data:image/jpeg;base64,");
  return <span className="bot-face" data-shape={shape} aria-hidden="true" style={{width:size,height:size,backgroundColor:body}}>
    {photo ? <img src={bot.avatar} alt=""/> :
      <svg viewBox="0 0 64 64" fill="none">
        {shape==="orbit" ? <>
          <path d="M32 21V11" stroke={body} strokeWidth="4"/><circle cx="32" cy="9" r="5" fill={eyes}/>
          <rect x="2" y="29" width="60" height="15" rx="7" fill={eyes}/>
          <rect x="7" y="16" width="50" height="40" rx="19" fill={body}/>
          <rect x="12" y="22" width="40" height="27" rx="13.5" fill={mask}/>
          <path d="M23 32v7m18-7v7" stroke={eyes} strokeWidth="6" strokeLinecap="round"/>
          <path d="M18 20Q27 15 40 19" stroke="white" strokeOpacity=".42" strokeWidth="2.5" strokeLinecap="round"/>
        </> : shape==="lynx" ? <>
          <path d="M7 35 6 11Q6 5 12 9L25 18Q32 16 39 18L52 9Q58 5 58 11L57 35Q57 54 32 56Q7 54 7 35" fill={body}/>
          <path d="M12 16 19 21 12 25M52 16 45 21 52 25" fill={eyes}/>
          <path d="M12 32Q12 23 23 25L32 28 41 25Q52 23 52 32V38Q52 49 32 50Q12 49 12 38Z" fill={mask}/>
          <path d="m20 34 6 3m18-3-6 3" stroke={eyes} strokeWidth="5" strokeLinecap="round"/>
          <path d="M29 41h6l-3 3Z" fill={eyes}/>
        </> : <>
          <path d="M15 9h7v7h20V9h7v7h6v7h6v21h-6v7h-8v6H17v-6H9v-7H3V23h6v-7h6Z" fill={body}/>
          <path d="M13 24h38v20H13Z" fill={mask}/>
          <path d="M19 29h7v10h-7zm19 0h7v10h-7zM26 48h12v4H26z" fill={eyes}/>
        </>}
      </svg>}
  </span>;
}

export function SkinEditor({bot,change}:{bot:Bot;change:(next:Bot)=>void}) {
  if(bot.avatar) return null;
  const skin=bot.skin??initial;
  const update=(patch:Partial<BotSkin>)=>change({...bot,skin:{...skin,...patch}});
  return <details className="bot-skins">
    <summary>Customize robot <span>{skin.shape}</span></summary>
    <div className="bot-shapes">{shapes.map(shape=>
      <button key={shape} type="button" aria-label={shape+" shape"} aria-pressed={skin.shape===shape} onClick={()=>update({shape})}>
        <BotFace bot={{skin:{...skin,shape}}} size={40}/>{shape}
      </button>)}</div>
    <div className="bot-palettes">{palettes.map(({name,colors})=>
      <button key={name} type="button" aria-label={name+" palette"} title={name} aria-pressed={colors.join()===skin.colors.join()} onClick={()=>update({colors})}>
        {colors.map((color,i)=><i key={i} style={{backgroundColor:color}}/>)}
      </button>)}</div>
    <div className="bot-colors">{["Shell","Visor","Eyes"].map((part,i)=>
      <label key={part}><input aria-label={part+" color"} type="color" value={skin.colors[i]} onChange={e=>{
        const colors:BotSkin["colors"]=[...skin.colors];
        colors[i]=e.target.value; update({colors});
      }}/>{part}</label>)}</div>
  </details>;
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
  const ready=useBoard(s=>s.botAccess&&s.connected&&!s.snapshotPending);
  const [bot,setBot]=useState<Bot>();
  const [pos,move]=useState({x:88,y:100});
  useEffect(()=>{
    try {
      const raw=localStorage.getItem(pinKey()+":position");
      const saved=raw && JSON.parse(raw);
      move(saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) ? saved : {x:Math.min(innerWidth-120,(document.querySelector('[data-panel="bots"]')?.getBoundingClientRect().right ?? 76)+12),y:100});
    } catch { move({x:88,y:100}); }
  },[board,canvas,id]);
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
  if(!ready || !bot || bot.id!==id) return null;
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
