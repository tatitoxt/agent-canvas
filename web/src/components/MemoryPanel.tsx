import * as React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { panelRoot } from "./panelChrome";
import { useBoard } from "../store/board";
import type { SnapshotMemoryCard } from "../daemon/client";

const categories = ["Architecture", "Structure", "Commands", "Conventions", "Gotchas", "Context"] as const;
const interactiveAgentClis = new Set(["claude", "codex", "gemini", "opencode", "aider", "amp", "copilot", "cursor", "crush", "goose", "kimi", "qwen"]);
type Scope = { id: string; name: string };

export function MemoryPanel() {
  const workspaces = useBoard((s) => s.workspaces);
  const [scope, setScope] = useState("main");
  const [tab, setTab] = useState<"cards" | "file">("cards");
  const scopes = useMemo<Scope[]>(() => [
    { id: "main", name: "This repo" },
    { id: "all", name: "All repos" },
    ...Object.values(workspaces).map((w) => ({ id: w.id, name: w.name })),
  ], [workspaces]);
  return (
    <div style={{ ...panelRoot, padding: "12px 10px", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "0 4px" }}>
        <select value={scope} onChange={(e) => setScope(e.target.value)} style={{ ...selectStyle, flex: "1 1 0", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }} aria-label="Memory scope">
          {scopes.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <div style={{ display: "flex", gap: 4, marginLeft: "auto", flexShrink: 0 }}>
          {(["cards", "file"] as const).map((value) => (
            <button key={value} className="cv-mini-btn" aria-pressed={tab === value} onClick={() => setTab(value)} style={{ color: tab === value ? "var(--cv-accent)" : "var(--cv-ink-dim)" }}>
              {value === "cards" ? "cards" : "memory.md"}
            </button>
          ))}
        </div>
      </div>
      {tab === "cards" ? <MemoryCardsPanel scope={scope} /> : <MemoryFilePanel scope={scope} />}
    </div>
  );
}

function MemoryFilePanel({ scope }: { scope: string }) {
  const memories = useBoard((s) => s.memories);
  const memoryRead = useBoard((s) => s.memoryRead);
  const memoryWrite = useBoard((s) => s.memoryWrite);
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const draftRef = useRef(draft);
  const dirtyRef = useRef(false);
  draftRef.current = draft;
  const loaded = Object.prototype.hasOwnProperty.call(memories, scope);
  useEffect(() => { memoryRead(scope); }, [scope, memoryRead]);
  useEffect(() => { if (!dirtyRef.current) setDraft(memories[scope] ?? ""); }, [memories, scope]);
  return (
    <>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, alignItems: "center" }}>
        <span role="status" style={{ color: status.startsWith("not") ? "var(--cv-blocked)" : "var(--cv-ink-dim)", fontSize: "var(--cv-text-xxs)" }}>{status}</span>
        <button className="cv-mini-btn" disabled={!loaded || !dirty || saving} onClick={async () => {
          const text = draft;
          setSaving(true); setStatus("saving…");
          const saved = await memoryWrite(scope, text);
          if (saved && draftRef.current === text) {
            dirtyRef.current = false;
            setDirty(false);
          }
          setStatus(saved ? "saved" : "not saved — retry"); setSaving(false);
        }}>{saving ? "saving…" : "save"}</button>
      </div>
      <textarea value={draft} disabled={!loaded} onChange={(e) => { dirtyRef.current = true; setDraft(e.target.value); setDirty(true); setStatus(""); }} placeholder={loaded ? "Shared project notes injected as CANVAS_MEMORY when an agent starts." : "Loading project memory…"} spellCheck={false} style={{ ...textareaStyle, flex: 1, minHeight: 120 }} />
      <div style={hintStyle}>Agents started in this repo receive this file as CANVAS_MEMORY.</div>
    </>
  );
}

function MemoryCardsPanel({ scope }: { scope: string }) {
  const agents = useBoard((s) => s.agents);
  const activeBoard = useBoard((s) => s.activeBoard);
  const orchestrators = useBoard((s) => s.orchestrators);
  const memoryCards = useBoard((s) => s.memoryCards);
  const memoryCardsRead = useBoard((s) => s.memoryCardsRead);
  const memoryCardsWrite = useBoard((s) => s.memoryCardsWrite);
  const pinCard = useBoard((s) => s.pinCard);
  const sendInput = useBoard((s) => s.sendInput);
  const notify = useBoard((s) => s.notify);
  const [category, setCategory] = useState<string>("Context");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [targets, setTargets] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pendingPush, setPendingPush] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const cards = memoryCards[scope] ?? [];
  const agentList = Object.values(agents).filter((a) => {
    if (a.status === "exited") return false;
    const executable = (a.command ?? "").trim().split(/\s+/)[0]?.split(/[\\/]/).pop()?.toLowerCase();
    if (!executable || !interactiveAgentClis.has(executable)) return false;
    if (scope === "all") return true;
    return scope === "main" ? !a.workspace_id : a.workspace_id === scope;
  });
  const groups = Object.entries(orchestrators).filter(([, group]) =>
    group.board === activeBoard && group.wired.some((id) => agentList.some((agent) => agent.id === id)),
  );
  const selectedFor = (card: SnapshotMemoryCard) => {
    const direct = agentList.filter((agent) => card.targets.includes(agent.id));
    const groupTargets = groups.filter(([id]) => card.targets.includes(`group:${id}`));
    const members = groupTargets.flatMap(([, group]) => agentList.filter((agent) => group.wired.includes(agent.id)));
    return {
      agents: [...new Map([...direct, ...members].map((agent) => [agent.id, agent])).values()],
      groups: groupTargets,
    };
  };
  useEffect(() => { memoryCardsRead(scope); }, [scope, memoryCardsRead]);

  const reset = () => { setEditingId(null); setCategory("Context"); setTitle(""); setContent(""); setTargets([]); setStatus(""); };
  const save = async () => {
    if (!content.trim()) { setStatus("content is required"); return; }
    const cardId = editingId ?? `memory-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
    const card: SnapshotMemoryCard = { card_id: cardId, scope_id: scope, category, title: title.trim(), content: content.trim(), targets };
    const next = editingId ? cards.map((item) => item.card_id === editingId ? card : item) : [card, ...cards];
    setSaving(true); setStatus("saving…");
    const saved = await memoryCardsWrite(scope, next);
    setSaving(false); setStatus(saved ? "saved" : "not saved — retry");
    if (saved) { reset(); setStatus("saved"); }
  };
  const remove = async (cardId: string) => {
    setSaving(true); setStatus("saving…");
    const saved = await memoryCardsWrite(scope, cards.filter((c) => c.card_id !== cardId));
    setSaving(false); setStatus(saved ? "saved" : "not saved — retry");
    if (saved && editingId === cardId) reset();
  };
  const edit = (card: SnapshotMemoryCard) => {
    setEditingId(card.card_id); setCategory(card.category); setTitle(card.title); setContent(card.content); setTargets(card.targets); setStatus("");
  };
  const push = (card: SnapshotMemoryCard) => {
    const { agents: selected } = selectedFor(card);
    if (!selected.length) { notify("Nothing active — choose one or more live consoles for this memory card."); return; }
    setPendingPush(card.card_id);
  };
  const confirmPush = (card: SnapshotMemoryCard) => {
    const { agents: selected } = selectedFor(card);
    const payload = `[Project memory · ${card.category}${card.title ? ` · ${card.title}` : ""}]\n${card.content}\n`;
    for (const agent of selected) sendInput(agent.id, new TextEncoder().encode(payload));
    setPendingPush(null);
    notify(`Memory pushed to ${selected.length} console${selected.length === 1 ? "" : "s"}.`);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, minHeight: 0, flex: 1 }}>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <select aria-label="Memory category" value={category} onChange={(e) => setCategory(e.target.value)} style={selectStyle}>
          {categories.map((item) => <option key={item}>{item}</option>)}
        </select>
        <input aria-label="Optional title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Optional title" style={inputStyle} />
      </div>
      <textarea aria-label="Memory content" value={content} onChange={(e) => setContent(e.target.value)} placeholder="Architecture, commands, conventions, gotchas, or useful context…" spellCheck={false} style={{ ...textareaStyle, minHeight: 82 }} />
      <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>Connect this card to live consoles. Push sends it once after the confirmation below.</div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", maxHeight: 76, overflowY: "auto" }}>
        {agentList.length ? agentList.map((agent) => (
          <label key={agent.id} style={targetLabelStyle}>
            <input type="checkbox" checked={targets.includes(agent.id)} onChange={(e) => setTargets((old) => e.target.checked ? [...old, agent.id] : old.filter((id) => id !== agent.id))} />
            {agent.name}
          </label>
        )) : <span style={hintStyle}>No live consoles in this scope.</span>}
        {groups.map(([id, group]) => (
          <label key={`group:${id}`} style={{ ...targetLabelStyle, borderStyle: "dashed" }}>
            <input type="checkbox" checked={targets.includes(`group:${id}`)} onChange={(e) => setTargets((old) => e.target.checked ? [...old, `group:${id}`] : old.filter((value) => value !== `group:${id}`))} />
            {group.name} · group ({group.wired.filter((agentId) => agentList.some((agent) => agent.id === agentId)).length})
          </label>
        ))}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <button className="cv-mini-btn" disabled={saving || !content.trim()} onClick={save}>{saving ? "saving…" : editingId ? "update card" : "save card"}</button>
        {editingId && <button className="cv-mini-btn" onClick={reset}>cancel edit</button>}
        <span role="status" style={{ marginLeft: "auto", color: status.startsWith("not") ? "var(--cv-blocked)" : "var(--cv-ink-dim)", fontSize: "var(--cv-text-xxs)" }}>{status}</span>
      </div>
      <div style={{ borderTop: "1px solid var(--cv-glass-edge)", paddingTop: 8, overflowY: "auto", minHeight: 0, flex: 1, display: "flex", flexDirection: "column", gap: 7 }}>
        {cards.length === 0 ? <div style={emptyStyle}>Nothing active. A memory card's Push would send nothing.</div> : cards.map((card) => {
          const { agents: selected, groups: selectedGroups } = selectedFor(card);
          const confirming = pendingPush === card.card_id;
          return <article key={card.card_id} style={cardStyle}>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <span style={categoryStyle}>{card.category}</span>
              <strong style={{ fontSize: "var(--cv-text-xs)", color: "var(--cv-ink)" }}>{card.title || "Untitled memory"}</strong>
            </div>
            <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: "var(--cv-text-xs)", color: "var(--cv-ink-dim)", maxHeight: 90, overflowY: "auto" }}>{card.content}</div>
            <div style={hintStyle}>Connected: {selectedGroups.map(([, group]) => `${group.name} (${group.wired.filter((id) => agentList.some((agent) => agent.id === id)).length})`).concat(agentList.filter((agent) => card.targets.includes(agent.id)).map((agent) => agent.name)).join(", ") || "none active"}</div>
            {confirming && <div style={confirmStyle}>
              <div style={hintStyle}>Send this card once to {selected.map((a) => a.name).join(", ") || "no active consoles"}?</div>
              <div style={{ whiteSpace: "pre-wrap", maxHeight: 76, overflow: "auto", fontSize: "var(--cv-text-xxs)" }}>{card.content}</div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                <button className="cv-mini-btn" onClick={() => setPendingPush(null)}>cancel</button>
                <button className="cv-mini-btn" disabled={!selected.length} onClick={() => confirmPush(card)}>confirm push</button>
              </div>
            </div>}
            <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
              <button
                className="cv-mini-btn"
                onClick={() => {
                  const heading = card.title.trim() || card.category;
                  pinCard(`${card.category} · ${heading}`, card.content, "#a98af0", `memory:${scope}:${card.card_id}`);
                  notify("Memory snapshot placed on the canvas.");
                }}
                title="Place a snapshot of this memory on the canvas"
              >Place on board</button>
              <button className="cv-mini-btn" onClick={() => edit(card)}>edit</button>
              <button className="cv-mini-btn" disabled={!selected.length} title={!selected.length ? "Select a live console while editing this card" : undefined} onClick={() => push(card)}>push</button>
              <button className="cv-mini-btn" onClick={() => void remove(card.card_id)}>delete</button>
            </div>
          </article>;
        })}
      </div>
    </div>
  );
}

const selectStyle: React.CSSProperties = { background: "var(--cv-glass-hi)", border: "1px solid var(--cv-glass-edge)", borderRadius: 999, padding: "6px 10px", fontSize: "var(--cv-text-xs)", color: "var(--cv-ink)", outline: "none" };
const inputStyle: React.CSSProperties = { ...selectStyle, minWidth: 0, flex: 1 };
const textareaStyle: React.CSSProperties = { margin: 0, padding: "9px 11px", borderRadius: 12, border: "1px solid var(--cv-glass-edge)", background: "var(--cv-glass-hi)", color: "var(--cv-ink)", fontSize: "var(--cv-text-xs)", fontFamily: "var(--cv-font-mono)", lineHeight: 1.45, resize: "vertical", outline: "none" };
const hintStyle: React.CSSProperties = { fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" };
const targetLabelStyle: React.CSSProperties = { display: "inline-flex", alignItems: "center", gap: 4, background: "var(--cv-glass-hi)", border: "1px solid var(--cv-glass-edge)", borderRadius: 999, padding: "3px 8px", color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xxs)" };
const emptyStyle: React.CSSProperties = { padding: 18, textAlign: "center", color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xs)" };
const cardStyle: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 7, padding: 10, border: "1px solid var(--cv-glass-edge)", borderRadius: 12, background: "var(--cv-glass)" };
const categoryStyle: React.CSSProperties = { fontSize: "var(--cv-text-xxs)", color: "var(--cv-accent)", border: "1px solid var(--cv-glass-edge)", borderRadius: 999, padding: "2px 7px" };
const confirmStyle: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 6, padding: 8, borderRadius: 9, border: "1px solid var(--cv-accent)", background: "var(--cv-glass-hi)" };
