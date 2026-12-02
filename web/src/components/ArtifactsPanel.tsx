import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { panelRoot } from "./panelChrome";
import { useBoard } from "../store/board";
import { useNodeId, useReactFlow } from "@xyflow/react";
import { cleanPinSpot } from "./PinBtn";
import { downloadPdf } from "../lib/pdf";
import { ShareCapacityError, shareArtifactPdf } from "../lib/share";
import { buildDoc, buildAskDoc } from "../lib/boardDocs";
import { GeneratePdfMenu } from "./GeneratePdfMenu";
import { Icon } from "./icons";
import { resolveNotePath } from "./notePath";
import { artifactDraftStorageKey, legacyArtifactDraftScope, recoverySourceForScope } from "../lib/artifactDraft";

/** Markdown reader for inline artifact previews — lazy, same as the vault. */
const ReadingView = lazy(() =>
  import("./noteView").then((m) => ({ default: m.ReadingView })),
);

/** Each artifact kind gets its own symbol + muted color (Deska-style
 * deliverable templates). */
const KINDS: Record<string, { icon: string; color: string }> = {
  report: { icon: "digest", color: "#7ba3cf" },
  plan: { icon: "tasks", color: "#c2a15e" },
  diff: { icon: "code", color: "#9a7fd4" },
  log: { icon: "history", color: "#86817a" },
  image: { icon: "shot", color: "#7ba389" },
  note: { icon: "notes", color: "var(--cv-accent)" },
  pdf: { icon: "pdf", color: "#c96b6b" },
};
const kindMeta = (k: string) => KINDS[k] ?? KINDS.note;

type ArtifactDraft = { creating?: boolean; kind: string; title: string; text: string };
const EMPTY_DRAFT: ArtifactDraft = Object.freeze({ kind: "note", title: "", text: "" });
const artifactDrafts = new Map<string, ArtifactDraft>();
const hydratedDraftScopes = new Set<string>();
const draftListeners = new Map<string, Set<() => void>>();
const daemonEndpoint = new URLSearchParams(location.search).get("daemon") ?? location.host;
function loadArtifactDraft(key: string): ArtifactDraft {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return EMPTY_DRAFT;
    const value = JSON.parse(raw) as Partial<ArtifactDraft>;
    return {
      creating: value.creating === true,
      kind: typeof value.kind === "string" && KINDS[value.kind] ? value.kind : "note",
      title: typeof value.title === "string" ? value.title : "",
      text: typeof value.text === "string" ? value.text : "",
    };
  } catch {
    return EMPTY_DRAFT;
  }
}
function subscribeDraft(scope: string, listener: () => void) {
  const listeners = draftListeners.get(scope) ?? new Set<() => void>();
  listeners.add(listener);
  draftListeners.set(scope, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) draftListeners.delete(scope);
  };
}
function getDraft(scope: string) { return artifactDrafts.get(scope) ?? EMPTY_DRAFT; }
function writeDraft(scope: string, draft: ArtifactDraft) {
  artifactDrafts.set(scope, draft);
  draftListeners.get(scope)?.forEach((listener) => listener());
}
function storedDraftKey(scope: string) {
  return scope.startsWith("legacy:") ? `cv-artifact-draft:${scope}` : scope;
}
function recoveryStorageKey(scope: string) { return `cv-artifact-recovery:${scope}`; }

const SUGGESTIONS: { icon: string; color: string; label: string; dex: string }[] = [
  { icon: "canvas", color: "#7ba3cf", label: "Design a landing page for my app", dex: "spawn codex to design a landing page for my app" },
  { icon: "code", color: "#7ba389", label: "Build me a budget calculator", dex: "spawn codex to build me a budget calculator" },
  { icon: "notes", color: "var(--cv-accent)", label: "Write a new document", dex: "pdf Project overview" },
];

export function ArtifactsPanel() {
  const artifacts = useBoard((s) => s.artifacts);
  const connected = useBoard((s) => s.connected);
  const snapshotPending = useBoard((s) => s.snapshotPending);
  const activeBoard = useBoard((s) => s.activeBoard);
  const canvasId = useBoard((s) => s.canvasId);
  const artifactCreate = useBoard((s) => s.artifactCreate);
  const artifactDelete = useBoard((s) => s.artifactDelete);
  const closePanelNode = useBoard((s) => s.closePanelNode);
  const threadSend = useBoard((s) => s.threadSend);
  const requestNav = useBoard((s) => s.requestNav);
  const pinCard = useBoard((s) => s.pinCard);
  const vaultDir = useBoard((s) => s.vaultDir);
  const vaultAppend = useBoard((s) => s.vaultAppend);
  const notify = useBoard((s) => s.notify);
  const { screenToFlowPosition } = useReactFlow();
  const boardId = activeBoard ?? "main";
  const panelNodeId = useNodeId() ?? "artifacts";
  const draftScope = canvasId
    ? artifactDraftStorageKey(canvasId, boardId)
    : legacyArtifactDraftScope(daemonEndpoint, boardId);
  const formVisibilityKey = `cv-artifact-form:${draftScope}:${panelNodeId}`;
  const draft = useSyncExternalStore(
    (listener) => subscribeDraft(draftScope, listener),
    () => getDraft(draftScope),
    () => getDraft(draftScope),
  );
  const [creating, setCreating] = useState(() => {
    try { return localStorage.getItem(formVisibilityKey) === "true"; } catch { return false; }
  });
  const [hydratedScope, setHydratedScope] = useState<string | null>(null);
  const currentScope = useRef<string | null>(null);
  const [recovery, setRecovery] = useState<{ destination: string; source: string } | null>(null);
  const draftReady = hydratedScope === draftScope;
  const { kind, title, text } = draft;
  const setKind = (kind: string) => updateDraft((current) => ({ ...current, kind }));
  const setTitle = (title: string) => updateDraft((current) => ({ ...current, title }));
  const setText = (text: string) => updateDraft((current) => ({ ...current, text }));
  const [query, setQuery] = useState("");
  const [shared, setShared] = useState<Record<string, string>>({});
  const [genOpen, setGenOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  function updateDraft(update: (current: ArtifactDraft) => ArtifactDraft) {
    const next = update(getDraft(draftScope));
    writeDraft(draftScope, next);
    // Persist in the input event itself. A passive effect can run after a fast
    // board switch unmounts this panel, losing the last characters of a draft.
    if (hydratedScope === draftScope) {
      try { localStorage.setItem(storedDraftKey(draftScope), JSON.stringify(next)); } catch { /* storage may be unavailable */ }
    }
  }

  useEffect(() => {
    try { localStorage.setItem(formVisibilityKey, String(creating)); } catch { /* storage may be unavailable */ }
  }, [creating, formVisibilityKey]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== storedDraftKey(draftScope) || !event.newValue) return;
      writeDraft(draftScope, loadArtifactDraft(storedDraftKey(draftScope)));
      hydratedDraftScopes.add(draftScope);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [draftScope]);

  useEffect(() => {
    if (hydratedScope !== draftScope) return;
    try { localStorage.setItem(storedDraftKey(draftScope), JSON.stringify(draft)); } catch { /* storage may be unavailable */ }
  }, [draftScope, draft, hydratedScope]);

  useEffect(() => {
    if (currentScope.current === draftScope) return;
    const previousScope = currentScope.current;
    setRecovery(null);
    if (previousScope?.startsWith("legacy:") && !draftScope.startsWith("legacy:")) {
      const previousDraft = getDraft(previousScope);
      if (previousDraft.title.trim() || previousDraft.text.trim()) {
        setRecovery({ destination: draftScope, source: previousScope });
        try { localStorage.setItem(recoveryStorageKey(draftScope), previousScope); } catch { /* storage may be unavailable */ }
      }
    }
    currentScope.current = draftScope;

    if (!hydratedDraftScopes.has(draftScope)) {
      const nextDraft = artifactDrafts.has(draftScope)
        ? getDraft(draftScope)
        : loadArtifactDraft(storedDraftKey(draftScope));
      writeDraft(draftScope, nextDraft);
      hydratedDraftScopes.add(draftScope);
    }
    if (!draftScope.startsWith("legacy:")) {
      try {
        let savedRecovery = localStorage.getItem(recoveryStorageKey(draftScope));
        // A minimized panel has no mounted ArtifactsPanel to observe the
        // legacy → canvas snapshot transition. Recover the endpoint+board
        // fallback when the card next mounts after reconnect.
        if (!savedRecovery) {
          const legacyScope = legacyArtifactDraftScope(daemonEndpoint, boardId);
          const offlineDraft = artifactDrafts.has(legacyScope)
            ? getDraft(legacyScope)
            : loadArtifactDraft(storedDraftKey(legacyScope));
          if (offlineDraft.title.trim() || offlineDraft.text.trim()) {
            writeDraft(legacyScope, offlineDraft);
            hydratedDraftScopes.add(legacyScope);
            savedRecovery = legacyScope;
            localStorage.setItem(recoveryStorageKey(draftScope), legacyScope);
          }
        }
        if (savedRecovery) {
          if (!hydratedDraftScopes.has(savedRecovery)) {
            writeDraft(savedRecovery, loadArtifactDraft(storedDraftKey(savedRecovery)));
            hydratedDraftScopes.add(savedRecovery);
          }
          setRecovery({ destination: draftScope, source: savedRecovery });
          setCreating(true);
        }
      } catch { /* recovery pointer may be unavailable */ }
    }
    setHydratedScope(draftScope);
  }, [boardId, canvasId, draftScope]);

  const recoveryScope = recoverySourceForScope(recovery, draftScope);
  const recoveryDraft = recoveryScope ? getDraft(recoveryScope) : EMPTY_DRAFT;
  const recoverOfflineDraft = async () => {
    if (!recoveryScope || (!recoveryDraft.title.trim() && !recoveryDraft.text.trim())) return;
    const recoveredTitle = recoveryDraft.title.trim() || "Recovered artifact draft";
    const accepted = await artifactCreate(recoveryDraft.kind, recoveredTitle, undefined, recoveryDraft.text || undefined);
    if (!accepted) {
      notify("Offline artifact draft is still available here.");
      return;
    }
    writeDraft(recoveryScope, EMPTY_DRAFT);
    try { localStorage.setItem(storedDraftKey(recoveryScope), JSON.stringify(EMPTY_DRAFT)); } catch { /* storage may be unavailable */ }
    try { localStorage.removeItem(recoveryStorageKey(draftScope)); } catch { /* storage may be unavailable */ }
    setRecovery(null);
    notify("Offline artifact draft added to this board.");
  };

  // Generate-PDF lives here too (not only in the vault panel): same
  // templates, same "ask for anything", saved straight into this list.
  const generate = (k: "overview" | "onboarding" | "architecture") => {
    const { title, md } = buildDoc(k);
    downloadPdf(title, md);
    artifactCreate("pdf", `PDF — ${title}`, undefined, md);
    setGenOpen(false);
  };
  const askAnything = (q: string) => {
    const { title, md } = buildAskDoc(q);
    downloadPdf(title, md);
    artifactCreate("pdf", `PDF — ${title}`, undefined, md);
    setGenOpen(false);
  };

  const list = Object.values(artifacts)
    .filter((a) => a.board_id === (activeBoard ?? "main"))
    .filter((a) => !query || a.title.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  // Deska "From earlier tasks" — artifacts left behind on other boards.
  const earlier = Object.values(artifacts)
    .filter((a) => a.board_id !== (activeBoard ?? "main"))
    .filter((a) => !query || a.title.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));

  return (
    <div
      data-panel="artifacts"
      style={{ ...panelRoot, padding: "12px 10px" }}
    >
      {/* search */}
      <div style={{ padding: "10px 12px 8px", borderBottom: "1px solid var(--cv-glass-edge)" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            background: "var(--cv-glass-hi)",
            border: "1px solid var(--cv-glass-edge)",
            borderRadius: 10,
            padding: "6px 10px",
          }}
        >
          <Icon name="bot" size={13} color="var(--cv-ink-faint)" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && query.trim() && list.length === 0 && earlier.length === 0) {
                e.preventDefault();
                const question = query.trim();
                const hasUnsavedDraft = creating && (title.trim().length > 0 || text.trim().length > 0);
                if (!hasUnsavedDraft) closePanelNode("panel-artifacts");
                threadSend(question);
                setQuery("");
                useBoard.getState().openPanelNode("thread", screenToFlowPosition({ x: window.innerWidth * 0.42, y: window.innerHeight * 0.18 }));
                requestNav("thread");
              }
            }}
            placeholder="Search artifacts (press Enter to ask Dex if none match)"
            aria-label="Search artifacts or ask Dex when there are no matches"
            style={{ flex: 1, minWidth: 0, border: "none", background: "transparent", outline: "none", color: "var(--cv-ink)", fontSize: "var(--cv-text-xs)" }}
          />
          <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>Filter as you type</span>
        </div>
      </div>

      <div
        style={{
          padding: "8px 16px",
          display: "flex",
          justifyContent: "flex-end",
          alignItems: "center",
          flexShrink: 0,
        }}
      >
        <span style={{ display: "flex", gap: 5, position: "relative" }}>
          <button
            className="cv-mini-btn"
            style={{ padding: "3px 11px", color: "var(--cv-ink)" }}
            title="Generate a PDF document from the board"
            onClick={() => setGenOpen((o) => !o)}
          >
            ⎙ pdf
          </button>
          <button
            className="cv-mini-btn"
            style={{ padding: "3px 11px", color: "var(--cv-ink)" }}
            disabled={!draftReady}
            title={
              !draftScope
                ? "Waiting for the canvas database identity"
                : !draftReady
                  ? "Loading this board's artifact draft"
                  : "Create an artifact"
            }
            onClick={() => setCreating((c) => !c)}
          >
            + new
          </button>
          {genOpen && (
            <div className="cv-menu" style={{ position: "absolute", right: 0, top: "calc(100% + 6px)", width: 240, padding: 8, zIndex: 50 }}>
              <GeneratePdfMenu onPick={generate} onAsk={askAnything} />
            </div>
          )}
        </span>
      </div>

      {recoveryScope && connected && (recoveryDraft.title.trim() || recoveryDraft.text.trim()) && (
        <div role="status" style={{ margin: "0 12px 8px", padding: "9px 12px", borderRadius: 12, border: "1px solid color-mix(in srgb, var(--cv-accent) 38%, transparent)", background: "color-mix(in srgb, var(--cv-accent) 8%, transparent)", display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{ flex: 1, minWidth: 0, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>
            <strong style={{ color: "var(--cv-ink)" }}>Offline draft available</strong>
            <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {recoveryDraft.title || recoveryDraft.text.slice(0, 100) || "Untitled artifact"}
            </div>
          </div>
          <button className="cv-mini-btn" onClick={() => void recoverOfflineDraft()}>
            Create on this board
          </button>
        </div>
      )}

      {creating && (
        <div className="glass" style={{ margin: "0 12px 8px", padding: "10px 12px" }}>
          <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value)}
              disabled={snapshotPending || hydratedScope !== draftScope}
              style={{ background: "var(--cv-glass-hi)", border: "1px solid var(--cv-glass-edge)", borderRadius: 999, padding: "5px 10px", fontSize: "var(--cv-text-xs)", color: "var(--cv-ink)", outline: "none" }}
            >
              {Object.keys(KINDS).map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={snapshotPending || hydratedScope !== draftScope}
              placeholder="title"
              style={{ flex: 1, minWidth: 0, background: "var(--cv-glass-hi)", border: "1px solid var(--cv-glass-edge)", borderRadius: 999, padding: "5px 12px", fontSize: "var(--cv-text-xs)", color: "var(--cv-ink)", outline: "none" }}
            />
          </div>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={snapshotPending || hydratedScope !== draftScope}
            placeholder="contents (optional)"
            style={{ width: "100%", boxSizing: "border-box", minHeight: 56, background: "var(--cv-glass-hi)", border: "1px solid var(--cv-glass-edge)", borderRadius: 12, padding: "7px 10px", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink)", outline: "none", resize: "vertical" }}
          />
          <button
            className="cv-mini-btn"
            disabled={snapshotPending || hydratedScope !== draftScope}
            style={{ marginTop: 6, padding: "5px 14px", color: "var(--cv-accent)" }}
            onClick={async () => {
              if (!title.trim()) return;
              const accepted = await artifactCreate(kind, title.trim(), undefined, text || undefined);
              if (!accepted) {
                if (!connected) {
                  notify("Artifact draft kept here. Reconnect, then press create to submit it.");
                } else {
                  notify("Artifact could not be sent. Your draft is still here.");
                }
                return;
              }
              updateDraft((current) => ({ ...current, title: "", text: "" }));
              setCreating(false);
            }}
          >
            create
          </button>
        </div>
      )}

      {list.length === 0 && !creating && (
        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "0 22px", gap: 14 }}>
          <div
            style={{
              width: 58,
              height: 58,
              borderRadius: 18,
              background: "var(--cv-glass-hi)",
              border: "1px solid var(--cv-glass-edge)",
              display: "grid",
              placeItems: "center",
            }}
          >
            <Icon name="bot" size={26} color="var(--cv-ink)" />
          </div>
          <div style={{ textAlign: "center" }}>
            <div style={{ fontSize: "var(--cv-text-md)", fontWeight: 700, color: "var(--cv-ink)" }}>What you make with Dex shows up here</div>
            <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", marginTop: 5, lineHeight: 1.5 }}>
              Pages, designs, apps and documents your agents make, next to your notes. Ask for something to start.
            </div>
          </div>
          <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: 6 }}>
            {SUGGESTIONS.map((s) => (
              <button
                key={s.label}
                onClick={() => { threadSend(s.dex); requestNav("thread"); }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "9px 12px",
                  borderRadius: 12,
                  border: "1px solid var(--cv-glass-edge)",
                  background: "var(--cv-glass-hi)",
                  color: "var(--cv-ink)",
                  fontSize: "var(--cv-text-xs)",
                  fontWeight: 500,
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <span
                  style={{
                    flex: "none",
                    width: 24,
                    height: 24,
                    borderRadius: 7,
                    display: "grid",
                    placeItems: "center",
                    background: `color-mix(in srgb, ${s.color} 14%, transparent)`,
                    border: `1px solid color-mix(in srgb, ${s.color} 32%, transparent)`,
                  }}
                >
                  <Icon name={s.icon} size={12} color={s.color} />
                </span>
                <span style={{ flex: 1 }}>{s.label}</span>
                <span style={{ color: "var(--cv-ink-faint)" }}>→</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div style={{ flex: 1, overflowY: "auto", padding: "0 8px" }}>
        {list.map(renderRow)}
        {earlier.length > 0 && (
          <>
            <div
              style={{
                fontSize: "var(--cv-text-xxs)",
                fontWeight: 400,
                letterSpacing: "0.02em",
                color: "var(--cv-ink-faint)",
                padding: "12px 12px 4px",
              }}
            >
              From earlier tasks
            </div>
            {earlier.map(renderRow)}
          </>
        )}
      </div>
    </div>
  );

  function renderRow(a: (typeof list)[number]) {
    const meta = kindMeta(a.kind);
    return (
            <div
              key={a.artifact_id}
              style={{ margin: "0 4px 6px", padding: "9px 12px", borderRadius: 14, background: "var(--cv-glass-hi)", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}
            >
              <span
                style={{
                  flex: "none",
                  width: 22,
                  height: 22,
                  borderRadius: 7,
                  display: "grid",
                  placeItems: "center",
                  fontSize: "var(--cv-text-xs)",
                  color: meta.color,
                  background: `color-mix(in srgb, ${meta.color} 12%, transparent)`,
                  border: `1px solid color-mix(in srgb, ${meta.color} 30%, transparent)`,
                }}
              >
                <Icon name={meta.icon} size={13} color={meta.color} />
              </span>
              <div
                role="button"
                aria-expanded={expanded === a.artifact_id}
                title={a.text ? (expanded === a.artifact_id ? "close preview" : "read preview") : "no stored contents"}
                style={{ flex: 1, minWidth: 0, cursor: a.text ? "pointer" : "default" }}
                tabIndex={a.text ? 0 : -1}
                onKeyDown={(e) => {
                  if (!a.text || (e.key !== "Enter" && e.key !== " ")) return;
                  e.preventDefault();
                  setExpanded((cur) => (cur === a.artifact_id ? null : a.artifact_id));
                }}
                onClick={() => {
                  if (!a.text) return;
                  setExpanded((cur) => (cur === a.artifact_id ? null : a.artifact_id));
                }}
              >
                <div style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600, color: "var(--cv-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {a.title}
                </div>
                <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}>
                  <span style={{ color: meta.color }}>{a.kind}</span>
                  {a.agent_name && ` · ${a.agent_name}`}
                  {a.created_at && ` · ${a.created_at.slice(5, 16)}`}
                  {a.text && (
                    <span style={{ marginLeft: 6, color: "var(--cv-ink-faint)" }}>{expanded === a.artifact_id ? "▾" : "▸"}</span>
                  )}
                </div>
              </div>
              <button
                title="Add to Board — pin as a card on the canvas"
                style={{
                  border: "1px solid color-mix(in srgb, var(--cv-accent) 45%, transparent)",
                  borderRadius: 999,
                  background: "color-mix(in srgb, var(--cv-accent) 10%, transparent)",
                  cursor: "pointer",
                  color: "var(--cv-accent)",
                  display: "flex",
                  alignItems: "center",
                  gap: 4,
                  padding: "3px 8px",
                  fontSize: "var(--cv-text-xxs)",
                  fontWeight: 600,
                  flexShrink: 0,
                }}
                onClick={() => {
                  pinCard(
                    a.title,
                    a.text ?? a.path ?? "",
                    undefined,
                    "artifacts",
                    screenToFlowPosition(cleanPinSpot("artifacts")),
                  );
                  closePanelNode("panel-artifacts");
                  requestNav("canvas");
                  notify("Added the full artifact window to the board.");
                }}
              >
                <Icon name="pin" size={11} />
                board
              </button>
              <button
                title={vaultDir ? "save to your Obsidian vault (Canvas/Artifacts/<title>.md)" : "open a vault first — Library → Obsidian"}
                style={{ border: "none", background: "none", cursor: "pointer", display: "grid", placeItems: "center", padding: 0, opacity: vaultDir ? 1 : 0.45 }}
                onClick={() => {
                  if (!vaultDir) { notify("open a vault first — Library → Obsidian"); return; }
                  const safe = a.title.replace(/[\\/:*?"<>|]/g, "-").slice(0, 60) || "artifact";
                  vaultAppend(`Canvas/Artifacts/${safe}.md`, `## ${a.title}\n\n${a.text ?? a.path ?? ""}`);
                  notify(`saved to vault → Canvas/Artifacts/${safe}.md`);
                }}
              >
                <img src="/obsidian.svg" alt="" width={12} height={12} />
              </button>
              {a.text && (
                <button
                  title={shared[a.artifact_id] ? `link copied — ${shared[a.artifact_id]}` : "publish — get a link anyone can open while the app runs"}
                  style={{
                    border: "none",
                    background: "none",
                    cursor: "pointer",
                    color: shared[a.artifact_id] ? "#7ba389" : "var(--cv-ink-dim)",
                    display: "grid",
                    placeItems: "center",
                  }}
                  onClick={async () => {
                    try {
                      const url = await shareArtifactPdf(a.title.replace(/^PDF — /, ""), a.text ?? "");
                      if (url) {
                        await navigator.clipboard.writeText(url).catch(() => {});
                        setShared((m) => ({ ...m, [a.artifact_id]: url }));
                      } else {
                        notify("Could not publish this artifact link.");
                      }
                    } catch (error) {
                      notify(error instanceof ShareCapacityError
                        ? "Share storage is full. Restart Canvas to clear temporary links."
                        : "Could not publish this artifact link.");
                    }
                  }}
                >
                  <Icon name="link" size={13} />
                </button>
              )}
              {a.kind === "pdf" && a.text && (
                <button
                  title="download PDF again"
                  style={{ border: "none", background: "none", cursor: "pointer", color: "var(--cv-accent)", display: "grid", placeItems: "center" }}
                  onClick={() => downloadPdf(a.title.replace(/^PDF — /, ""), a.text ?? "")}
                >
                  <Icon name="download" size={14} />
                </button>
              )}
              <button
                title="delete artifact"
                style={{ border: "none", background: "none", cursor: "pointer", color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-sm)" }}
                onClick={() => artifactDelete(a.artifact_id)}
              >
                ×
              </button>
              {expanded === a.artifact_id && a.text && (
                <div
                  data-artifact-preview
                  className="nowheel"
                  style={{
                    flexBasis: "100%",
                    maxHeight: 260,
                    overflowY: "auto",
                    marginTop: 8,
                    padding: "8px 10px",
                    borderTop: "1px solid var(--cv-glass-edge)",
                    fontSize: "var(--cv-text-xs)",
                  }}
                >
                  <Suspense fallback={<div style={{ color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)" }}>Loading preview…</div>}>
                    <ReadingView
                      text={a.text}
                      onLink={(name) => {
                        const base = name.split("#")[0].trim();
                        const st = useBoard.getState();
                        const hit = resolveNotePath(st.vaultEntries.filter((e) => e.endsWith(".md")), base);
                        if (hit) st.vaultRead(hit);
                      }}
                    />
                  </Suspense>
                </div>
              )}
            </div>
    );
  }
}
