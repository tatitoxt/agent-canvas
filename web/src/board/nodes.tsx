import { Handle, Position, NodeResizer, useReactFlow, useStore, type NodeProps, type Node, type ReactFlowState } from "@xyflow/react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ProjectThread } from "../components/ProjectThread";
import { CliMark } from "../components/CliMark";
import { CardChrome, CardChromeButton } from "../components/CardChrome";
import { Icon } from "../components/icons";
import { acpPermissionKey, useBoard } from "../store/board";
import { useNearViewport } from "../lib/nearViewport";
import { countRender } from "../lib/renderProbe";
import { screenLines } from "./ptyScreen";
import { useChromeResizeGuard } from "./chromeResizeGuard";
import { isChatAgentCommand } from "../agentChoices";
import { PreviewRegion } from "../components/PreviewRegion";
import { PreviewGrab } from "../components/PreviewGrab";
import { DeliveryConfirmDialog } from "../components/DeliveryConfirmDialog";
import { buildPreviewPrompt, inspectPreviewElement, previewDeliveryInclusions, type PreviewAnnotation, type PreviewElementSelection, type PreviewScreenshotCapture } from "../lib/preview";
import { getDaemonClient } from "../store/board-connect";
import { deliveryBytes, excerptDeliveryPayload, notifyDeliveryReceipt } from "../lib/delivery";
import type {
  AgentNodeData,
  BoardNodeData,
  AgentStatus,
  OrchestratorNodeData,
  WorkspaceNodeData,
  WebNodeData,
} from "./types";

export const STATUS_COLOR: Record<AgentStatus, string> = {
  working: "var(--cv-working)",
  waiting: "var(--cv-waiting)",
  blocked: "var(--cv-blocked)",
  paused: "var(--cv-idle)",
  done: "var(--cv-done)",
  idle: "var(--cv-idle)",
};

export const STATUS_LABEL: Record<AgentStatus, string> = {
  working: "running",
  waiting: "waiting",
  blocked: "blocked",
  paused: "paused",
  done: "done",
  idle: "idle",
};

/** CLI identities use Deska's extracted provider tints. On cards the tint
 * is confined to the terminal icon and agent badge — never the card chrome. */
const CLI_META: Record<string, { mark: string; label: string; color: string }> = {
  "claude-code": { mark: "◆", label: "Claude Code", color: "#ff7a5c" },
  claude: { mark: "◆", label: "Claude Code", color: "#ff7a5c" },
  codex: { mark: "◈", label: "Codex", color: "#3dd68c" },
  "gemini-cli": { mark: "✦", label: "Gemini CLI", color: "#4796e3" },
  gemini: { mark: "✦", label: "Gemini CLI", color: "#4796e3" },
  aider: { mark: "▣", label: "Aider", color: "#14b014" },
  cursor: { mark: "◐", label: "Cursor", color: "#b48cff" },
  "cursor-agent": { mark: "◐", label: "Cursor", color: "#b48cff" },
  opencode: { mark: "❖", label: "OpenCode", color: "#34c77b" },
  amp: { mark: "▲", label: "Amp", color: "#5b9dff" },
  droid: { mark: "⬡", label: "Droid", color: "#a6e22e" },
  goose: { mark: "◈", label: "Goose", color: "#9d7cff" },
  kilocode: { mark: "◈", label: "Kilocode", color: "#f6b73c" },
  qwen: { mark: "✧", label: "Qwen Code", color: "#b48cff" },
  hermes: { mark: "◧", label: "Hermes", color: "#ff7a5c" },
  kimi: { mark: "◻", label: "Kimi Code", color: "#5fd9c4" },
  vibe: { mark: "▦", label: "Mistral Vibe", color: "#ff8a3d" },
  pi: { mark: "▶", label: "Pi", color: "#e5c07b" },
  antigravity: { mark: "▲", label: "Antigravity", color: "#5b9dff" },
  bash: { mark: "›_", label: "Terminal", color: "#5b9dff" },
  live: { mark: "›_", label: "Terminal", color: "#5b9dff" },
};

const PERMISSION_LABEL: Record<string, string> = {
  supervised: "supervised",
  auto_accept: "auto-accept",
  auto: "auto",
  full: "full access",
};

export function cliMeta(cli: string) {
  // A plain object lookup also finds INHERITED properties — a custom spawn
  // named "constructor" (or "toString", "hasOwnProperty", ...) would return
  // the prototype's function instead of the fallback, and every meta.label/
  // meta.color access downstream degraded or crashed the card render.
  const key = cli.toLowerCase();
  const meta = Object.prototype.hasOwnProperty.call(CLI_META, key) ? CLI_META[key] : undefined;
  return meta ?? { mark: "▢", label: cli, color: "var(--cv-ink)" };
}

type VisibleRosterAgent = {
  id: string;
  name: string;
  cli: string;
  status: AgentStatus;
};

function visibleRosterEqual(a: VisibleRosterAgent[], b: VisibleRosterAgent[]) {
  return a.length === b.length && a.every((agent, i) =>
    agent.id === b[i].id
    && agent.name === b[i].name
    && agent.cli === b[i].cli
    && agent.status === b[i].status
  );
}

const ANSI_RE = /\u001b\[[0-9;?><=!$]*[a-zA-Z@]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b[()][0-9A-B]|\u001b[=>#]?[0-9]*.?/g;
const decoder = new TextDecoder();

const MODEL_RE =
  /(opus[\s\d.]*|sonnet[\s\d.]*|haiku[\s\d.]*|gpt-[\w.-]+|gemini-[\w.-]+|o\d[a-z0-9.-]*|kimi-[\w.-]+|qwen[\w.-]*|deepseek[\w.-]*|minimax[\w.-]*|mistral[\w.-]*|codex[\w.-]*mini[\w.-]*)/i;

export function announcedModel(buf?: Uint8Array): string | undefined {
  if (!buf?.length) return undefined;
  const tail = decoder.decode(buf.slice(Math.max(0, buf.length - 4000)));
  const parsed = tail.replace(/\r/g, "").split("\n").map((line) => line.replace(ANSI_RE, ""));
  for (let i = parsed.length - 1; i >= 0; i--) {
    const match = parsed[i].match(MODEL_RE);
    if (match) return match[0];
  }
  return undefined;
}

function MiniTerm({ agentId, active }: { agentId: string; active: boolean }) {
  countRender("MiniTerm", agentId);
  // While the card is outside the viewport halo, do not even subscribe to the
  // rolling PTY object: store flushes would otherwise re-render every offscreen
  // card a few times per second. The headless screen keeps its stream cursor,
  // so the first active effect reparses only the bytes accumulated while away.
  const buf = useBoard((s) => (active ? s.ptyBuffers[agentId] : undefined));
  const [screenRevision, setScreenRevision] = useState(0);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    // xterm parses PTY bytes asynchronously. Trigger a second render after its
    // screen model has consumed them so the canvas preview doesn't lag behind
    // the interactive terminal.
    screenLines(agentId, buf, () => {
      if (alive) setScreenRevision((revision) => revision + 1);
    });
    return () => { alive = false; };
  }, [agentId, buf, active]);
  const lines = useMemo(() => {
    // Real screen model — cursor addressing and TUI repaints resolve to the
    // screen the CLI actually shows (banner, boxes, status bar, input line).
    return screenLines(agentId, undefined).slice(-14);
  }, [agentId, screenRevision]);
  if (lines.length === 0) return null;
  return (
    <div
      data-testid="agent-terminal-preview"
      className="nodrag"
      style={{
        marginTop: 10,
        padding: "8px 10px",
        borderRadius: 8,
        background: "var(--cv-surface-1)",
        border: "1px solid var(--cv-hairline)",
        fontFamily: "var(--cv-font-mono)",
        fontSize: "var(--cv-text-xxs)",
        lineHeight: 1.65,
        color: "var(--cv-text-main)",
        overflow: "hidden",
        whiteSpace: "pre",
        textOverflow: "clip",
        cursor: "default",
        boxShadow: "inset 0 1px 0 rgba(255,255,255,0.025)",
      }}
    >
      {lines.map((l, i) => (
        <div
          key={i}
          style={{
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            opacity: 0.68 + (0.32 * (i + 1)) / lines.length,
            borderLeft: i === lines.length - 1 ? "1px solid var(--cv-accent)" : "1px solid transparent",
            paddingLeft: 7,
            marginLeft: -8,
          }}
        >
          {l.map((sp, j) => (
            <span key={j} style={{ color: sp.color, fontWeight: sp.bold ? 700 : undefined, textShadow: sp.bold ? "0 0 10px color-mix(in srgb, currentColor 12%, transparent)" : undefined }}>
              {sp.text}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Deska's signal bars — three rising bars in the status color, shown in
 * front of "Cursor running". A real glyph, not a colored square. */
export function StatusBars({ color }: { color: string }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "flex-end", gap: 2, height: 10 }}>
      {[4, 7, 10].map((h) => (
        <span key={h} style={{ width: 2.5, height: h, borderRadius: 1, background: color }} />
      ))}
    </span>
  );
}

function AgentTaskLine({ agentId, status, staticTask }: { agentId?: string; status: AgentNodeData["status"]; staticTask?: string }) {
  const activityLine = useBoard((s) => (agentId ? s.activityLines[agentId] : undefined));
  const structuredAcp = useBoard((s) => {
    const agent = agentId ? s.agents[agentId] : undefined;
    return agent?.session?.capabilities?.input === "acp_prompt" || agent?.command?.trimStart().startsWith("acp:") === true;
  });
  const liveLabel = structuredAcp ? "structured ACP · use Chat" : "live PTY — click to open";
  const task = staticTask ?? (status === "done" ? "session ended — transcript" : (activityLine ?? liveLabel));
  return (
    <div
      data-testid="agent-card-task"
      style={{
        display: "flex",
        alignItems: "baseline",
        gap: 9,
        marginTop: 10,
        paddingTop: 9,
        borderTop: "1px solid var(--cv-hairline)",
      }}
    >
      <span style={{ flex: "none", fontSize: "var(--cv-text-xs)", fontWeight: 700, color: "var(--cv-accent)" }}>Task</span>
      <span
        title={task}
        style={{
          minWidth: 0,
          fontSize: "var(--cv-text-md)",
          lineHeight: 1.45,
          color: "var(--cv-text-main)",
          display: "-webkit-box",
          WebkitLineClamp: 2,
          WebkitBoxOrient: "vertical",
          overflow: "hidden",
        }}
      >
        {task}
      </span>
    </div>
  );
}

export const AgentNode = memo(function AgentNode({ id, data, selected, width, height, dragging }: NodeProps<Node<AgentNodeData>>) {
  countRender("AgentNode", id);
  const chromeResizeGuard = useChromeResizeGuard(id);
  // Release settle: React Flow removes .dragging on drop and the pickup
  // animation would snap the card back instantly. The dragging prop flips
  // false here on release, so the surface gets one quick spring-back
  // keyframe — purely cosmetic, removed after it runs.
  const [settling, setSettling] = useState(false);
  const wasDragging = useRef(false);
  useEffect(() => {
    if (wasDragging.current && !dragging) {
      setSettling(true);
      const t = setTimeout(() => setSettling(false), 240);
      return () => clearTimeout(t);
    }
    wasDragging.current = dragging ?? false;
  }, [dragging]);
  const meta = cliMeta(data.cli);
  const { ref: cardRef, near: nearViewport } = useNearViewport<HTMLDivElement>();
  const summaries = useBoard((s) => s.panelSummaries);
  const customSize = useBoard((s) => s.agentSizes[data.id ?? id]);
  // True only for the card being resized right now (scoped selector — other
  // cards never re-render when one starts or ends a resize).
  const resizing = useBoard((s) => Boolean(s.resizingAgents[id]));
  const [collapsed, setCollapsed] = useState(false);
  const canvas = useBoard(s => s.canvasId);
  const linkedTask = useBoard(s => data.id && Object.keys(s.panelNodes[s.activeBoard] ?? {}).find(key =>
    s.panelNodes[s.activeBoard][key].task?.agentId === data.id));
  const chatAvailable = useBoard(s => !!data.id && isChatAgentCommand(s.agents[data.id]?.command));
  const project = useBoard(s => {
    const a = data.id && s.agents[data.id];
    if (!a) return "";
    return (a.workspace_id && s.workspaces[a.workspace_id]?.name) || s.boards[a.board_id ?? "main"] || "Main";
  });
  const hasReview = useBoard(s => {
    const a = data.id && s.agents[data.id];
    return !!a && !!(a.branch || a.worktree) && (a.status !== "exited" || !!a.files);
  });
  const sessionKey = JSON.stringify([canvas, data.id]);
  const [chatSession, setChatSession] = useState<string | null>(null);
  const chatOpen = !linkedTask && chatAvailable && chatSession === sessionKey;
  function chooseMode(button: HTMLButtonElement, chat: boolean) {
    const card = button.closest(".agent-card");
    flushSync(() => setChatSession(chat ? sessionKey : null));
    const selector = chat ? ".cv-canvas-thread input" : "textarea[name=steering]";
    card?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  }
  const [steeringText, setSteeringText] = useState("");
  const [steeringState, setSteeringState] = useState<"idle" | "sending" | "sent" | "held" | "failed">("idle");
  const acpRequest = data.pendingAcpPermission;
  const [confirmAcpAlways, setConfirmAcpAlways] = useState<{ optionId: string } | null>(null);
  useEffect(() => {
    setConfirmAcpAlways(null);
  }, [data.id, acpRequest?.permission_id]);
  const acpDecision = useBoard((s) => data.id && acpRequest
    ? s.acpPermissionRequests[acpPermissionKey(data.id, acpRequest.permission_id)]
    : undefined);
  const submitting = useRef(false);
  const ready = useBoard(s => s.connected && !s.snapshotPending);
  const operatorAccess = useBoard((s) => s.botAccess);
  const agentStatus = useBoard((s) => data.id ? s.agents[data.id]?.status : undefined);
  const previewUrl = useBoard((s) => data.id ? s.previewUrls[data.id] : undefined);
  const liveStatus = agentStatus ?? (data.status === "done" ? "exited" : data.status);
  const ended = liveStatus === "exited" || liveStatus === "done";
  const reconnecting = !ended && !ready;
  const observerReadOnly = ready && !operatorAccess;
  const canSteer = ready && operatorAccess && Boolean(data.id) && !ended;
  const steeringActive = canSteer && steeringState !== "sending" && steeringText.trim().length > 0;
  const steeringTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(steeringTimer.current), []);
  const statusColor = STATUS_COLOR[data.status];
  const launchTerminal = () => {
    if (data.id) useBoard.getState().requestTerm(data.id, data.name);
  };
  // "builder-1" reads as Terminal 1 · builder — the terminal number is the
  // identity, the role rides next to it (Fausto's naming spec).
  const roleMatch = data.name.match(/^(.*?)-(\d+)$/);
  const termNo = data.termNo ?? (roleMatch ? Number(roleMatch[2]) : undefined);
  const termTitle = termNo != null ? `Terminal ${termNo}` : data.name;
  const roleLabel = termNo != null ? (roleMatch ? roleMatch[1] : data.name) : undefined;
  // Fausto's board language: state keeps a light colored outline, while the
  // CLI identity is carried only by the small icon and tinted badge. State
  // also lives in the bars glyph + label inside the header.
  const wired = data.delegating;
  const live = data.status === "working" || data.status === "waiting" || data.status === "blocked" || data.status === "paused";
  const border = live
    ? `1.5px solid color-mix(in srgb, ${statusColor} ${data.status === "working" ? 85 : 95}%, transparent)`
    : `1px solid color-mix(in srgb, ${statusColor} 35%, transparent)`;
  const glow = data.status === "waiting" || data.status === "blocked"
    ? `0 0 18px color-mix(in srgb, ${statusColor} 25%, transparent), var(--cv-card-shadow)`
    : wired
      ? "0 0 18px color-mix(in srgb, var(--cv-accent) 22%, transparent), var(--cv-card-shadow)"
      : undefined;
  // The header is a single-line titlebar at every card size. Identity, role,
  // status, model, and provider stay packed from the left as one compact group.
  // As the card
  // approaches its 320px minimum, secondary metadata drops before the state
  // or the window controls do — Deska keeps the status inline even when the
  // title collapses to "T…".
  // React Flow reports width=0 before the first measurement, and the
  // collapsed pill measures well below the card minimum. Both are sentinel
  // cases, not real card widths; valid expanded cards are >= minWidth 320.
  // Live geometry belongs to React Flow: while a resize gesture is in
  // flight (and at every rest state after it) the measured width IS the
  // card width — the persisted store size only matters before the first
  // measurement lands. Mid-resize store writes used to feed this layout;
  // they cascade-rendered the whole canvas per mousemove for no visual
  // benefit, since RF already reports live dimensions here.
  const nodeWidth = typeof width === "number" && width >= 300 ? width : undefined;
  const nodeHeight = typeof height === "number" && height >= 100 ? height : undefined;
  const cardWidth = nodeWidth ?? customSize?.w ?? 460;
  // Height stays natural (content-driven) until the user resizes the card;
  // mid-gesture the live measurement is the only correct height — the store
  // still holds the pre-resize value or nothing at all on the first resize.
  const explicitH = resizing ? (nodeHeight ?? customSize?.h) : customSize?.h;
  const tightHeader = cardWidth < 350;
  if (collapsed) {
    // Deska's collapsed terminal — glyph tile + number in a small pill.
    return (
      <div
        ref={cardRef}
        className="glass-panel"
        onClick={() => setCollapsed(false)}
        title={`${data.name} — click to expand`}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 8,
          padding: "7px 14px 7px 9px",
          background: "var(--cv-panel-bg)",
          borderRadius: 999,
          border,
          cursor: "pointer",
          fontSize: "var(--cv-text-sm)",
          fontWeight: 600,
        }}
      >
        <Handle type="target" position={Position.Left} />
        <span
          style={{
            width: 20,
            height: 20,
            borderRadius: 5,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            background: "var(--cv-glass-hi)",
            border: "1px solid var(--cv-glass-edge)",
            fontFamily: "var(--cv-font-mono)",
            fontWeight: 700,
            fontSize: "var(--cv-text-xxs)",
            color: "#8fb8ff",
            lineHeight: 1,
          }}
        >
          ›_
        </span>
        {data.termNo ? `Terminal ${data.termNo}` : data.name}
        <Handle type="source" position={Position.Right} />
      </div>
    );
  }
  return (
    <div
      ref={cardRef}
      data-near-viewport={nearViewport ? "true" : "false"}
      className={`glass-panel agent-card ${live && !selected ? "card-ring" : ""} ${data.status === "waiting" ? "node-waiting" : ""}${settling ? " cv-node-release" : ""}`}
      style={{
        position: "relative",
        width: cardWidth,
        height: explicitH,
        overflow: explicitH ? "hidden" : undefined,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        padding: 0,
        // Fausto's spec: a light trail orbits the border in the state color
        // (card-ring reads --cv-ring). Selection is a DIFFERENT accent outline,
        // independent of state.
        ["--cv-ring" as never]: live ? `color-mix(in srgb, ${statusColor} 90%, white 10%)` : undefined,
        // Selection owns the outline completely: the state border/orbit steps
        // aside while React Flow draws the single accent ring on the wrapper.
        border: selected ? "1px solid var(--cv-hairline)" : border,
        borderRadius: 12,
        // Deska's card is a near-opaque panel shell over the dark canvas.
        background: "var(--cv-panel-bg)",
        boxShadow: glow ?? "var(--cv-card-shadow)",
        cursor: "pointer",
      }}
    >
      <NodeResizer
        nodeId={id}
        onResizeStart={() => useBoard.getState().markAgentResizing(id, true)}
        isVisible={selected}
        minWidth={320}
        minHeight={120}
        shouldResize={chromeResizeGuard}
        handleClassName="cv-node-resize-handle"
        lineClassName="cv-node-resize-line"
        onResizeEnd={(_, p) => {
          useBoard.getState().resizeAgentCard(data.id ?? id, Math.round(p.width), Math.round(p.height), true, { x: p.x, y: p.y });
          useBoard.getState().markAgentResizing(id, false);
        }}
      />
      <Handle type="target" position={Position.Left} />
      {/* Deska titlebar: identity, live state, CLI identity and chrome all
          share ONE row. Narrow cards truncate/drop secondary text in-place;
          they never wrap into a second header line. */}
      <div
        data-testid="agent-card-header"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          minWidth: 0,
          padding: tightHeader ? "8px 10px 7px" : "9px 12px 8px",
          flex: "none",
        }}
      >
        <span
          title="Terminal"
          style={{
            flex: "none",
            width: tightHeader ? 20 : 22,
            height: tightHeader ? 20 : 22,
            borderRadius: 6,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            background: `color-mix(in srgb, ${meta.color} 14%, transparent)`,
            border: `1px solid color-mix(in srgb, ${meta.color} 30%, transparent)`,
          }}
        >
          <Icon name="terminal" size={tightHeader ? 12 : 13} color={meta.color} />
        </span>
        <div
          data-testid="agent-card-identity"
          style={{ display: "flex", alignItems: "center", gap: 8, flex: "0 1 auto", minWidth: 0, overflow: "hidden" }}
        >
          <div
            data-testid="agent-card-title"
            style={{ flex: "0 1 auto", fontSize: "var(--cv-text-sm)", fontWeight: 600, letterSpacing: -0.1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: 0, color: "var(--cv-text-main)" }}
            title={data.name}
          >
            {termTitle}
          </div>
          {roleLabel && roleLabel.toLowerCase() !== meta.label.toLowerCase() && roleLabel !== termTitle && (
            <span
              data-testid="agent-card-role"
              style={{
                fontSize: "var(--cv-text-xxs)",
                fontWeight: 500,
                color: "var(--cv-ink-dim)",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                maxWidth: tightHeader ? 64 : 92,
                minWidth: 18,
                flex: "0 1 auto",
                padding: "1px 6px",
                borderRadius: 999,
                background: "var(--cv-surface-1)",
                boxShadow: "inset 0 0 0 1px var(--cv-hairline)",
              }}
              title={data.name}
            >
              {roleLabel}
            </span>
          )}
        </div>
        <div
          data-testid="agent-card-meta"
          style={{ display: "inline-flex", alignItems: "center", gap: 8, flex: "0 1 auto", minWidth: 0, overflow: "hidden" }}
        >
          <span
            data-testid="agent-card-status"
            style={{ display: "inline-flex", alignItems: "center", gap: 5, flex: "none", fontSize: "var(--cv-text-sm)", fontWeight: 600, color: statusColor, whiteSpace: "nowrap" }}
          >
            <StatusBars color={statusColor} />
            <span title={data.statusSource === "heuristic" ? "Inferred from terminal output and timing; the CLI does not report this state." : data.statusSource === "stored" ? "Restored from saved status; it may be stale." : data.statusSource === "process" ? "Reported by the operating system process." : data.statusSource === "canvas" ? "Reported by Agent Canvas." : data.statusSource === "hook" ? "Reported by an agent lifecycle hook." : undefined}>
              {STATUS_LABEL[data.status]}{data.statusSource === "heuristic" || data.statusSource === "stored" ? " ~" : ""}
            </span>
          </span>
          {data.accountLabel && !tightHeader && (
            <span title="account" style={{ maxWidth: 104, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", borderLeft: "1px solid var(--cv-glass-edge)", paddingLeft: 7, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", flex: "0 1 auto", minWidth: 0 }}>
              @{data.accountLabel}
            </span>
          )}
          {!tightHeader && <AgentCardModel agentId={data.id} />}
          <span
            data-testid="agent-card-cli"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 3,
              minWidth: tightHeader ? 12 : 0,
              flex: "0 1 auto",
              marginLeft: 0,
              overflow: "hidden",
              fontSize: "var(--cv-text-xs)",
              fontWeight: 600,
              lineHeight: 1,
              whiteSpace: "nowrap",
              padding: tightHeader ? "2.5px 3px" : "2.5px 6px 2.5px 4px",
              borderRadius: 999,
              color: meta.color,
              background: `color-mix(in srgb, ${meta.color} 12%, transparent)`,
              boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${meta.color} 25%, transparent)`,
            }}
            title={meta.label}
            role="img"
            aria-label={meta.label}
          >
            <CliMark cli={data.cli} color={meta.color} size={11} />
            {!tightHeader && (
              <span data-testid="agent-card-cli-label" style={{ overflow: "hidden", textOverflow: "ellipsis", minWidth: 0 }}>{meta.label}</span>
            )}
          </span>
        </div>
        <CardChrome style={{ flex: "none", gap: tightHeader ? 1 : 4, marginLeft: "auto" }}>
          {previewUrl && (
            <CardChromeButton
              icon="open"
              title={`Open preview — ${previewUrl}`}
              className={tightHeader ? "compact" : ""}
              onClick={() => useBoard.getState().webNodeAdd(previewUrl)}
            />
          )}
          <CardChromeButton
            icon="terminal"
            title="Open terminal"
            className={tightHeader ? "compact" : ""}
            onClick={launchTerminal}
          />
          <CardChromeButton
            icon="collapse"
            title="collapse"
            className={tightHeader ? "compact" : ""}
            onClick={() => setCollapsed((c) => !c)}
          />
          <CardChromeButton
            icon="close"
            title="kill"
            className={tightHeader ? "compact" : ""}
            onClick={() => { if (data.id) useBoard.getState().kill(data.id); }}
          />
        </CardChrome>
      </div>
      {/* Full-width section separator — Deska splits header from body
          edge to edge, not inside the padding. */}
      <div style={{ height: 1, background: "var(--cv-glass-edge)", flex: "none" }} />

      {!collapsed && (
      <div
        data-testid="agent-card-body"
        style={{
          padding: "10px 13px 11px",
          flex: explicitH ? "1 1 auto" : undefined,
          minHeight: 0,
          overflowY: explicitH ? "auto" : undefined,
          overflowX: "hidden",
          scrollbarWidth: "thin",
          scrollbarColor: "var(--cv-glass-edge) transparent",
        }}
      >
      {/* Meta row — files / account / permission. */}
      {(data.files || data.permission || chatAvailable || hasReview) && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
            fontSize: "var(--cv-text-xxs)",
            color: "var(--cv-ink-faint)",
          }}
        >
          {linkedTask ? (
            <div className="cv-session-modes nodrag nopan">
              <button type="button" onClick={e => {
                e.stopPropagation();
                const s = useBoard.getState();
                if (s.panelNodes[s.activeBoard]?.[linkedTask]?.collapsed) s.collapsePanelNode(linkedTask, false);
                s.bringCardToFront(linkedTask);
                s.requestFocus(linkedTask);
              }}><Icon name="newtask" size={13} />Show task</button>
            </div>
          ) : chatAvailable && (
            <div className="cv-session-modes nodrag nopan" role="group" aria-label={`View for ${data.name}`}
              onClick={event => event.stopPropagation()}>
              <button type="button" aria-pressed={!chatOpen} onClick={e => chooseMode(e.currentTarget, false)}>
                <Icon name="terminal" size={13} />Terminal
              </button>
              <button type="button" aria-pressed={chatOpen} onClick={e => chooseMode(e.currentTarget, true)}>
                <Icon name="thread" size={13} />Chat
              </button>
            </div>
          )}
          {!hasReview && data.files != null && data.files > 0 && (
            <span title={data.paths?.length ? data.paths.join("\n") : "uncommitted changes in worktree"}>
              {data.files} file{data.files === 1 ? "" : "s"}
            </span>
          )}
          {data.permission && (
            <button
              className="glass-pill nodrag"
              style={{
                fontSize: "var(--cv-text-xxs)",
                padding: "1px 6px",
                color: data.permission === "supervised" ? "var(--cv-ink-faint)" : "var(--cv-perm)",
                cursor: "pointer",
                border: "none",
                marginLeft: "auto",
              }}
              title="Permission level — click to cycle: supervised → auto-accept → auto → full access"
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                if (!data.id) return;
                const order = ["supervised", "auto_accept", "auto", "full"];
                const next = order[(order.indexOf(data.permission ?? "supervised") + 1) % order.length];
                useBoard.getState().setPermission(data.id, next);
              }}
            >
              {PERMISSION_LABEL[data.permission] ?? data.permission}
            </button>
          )}
        </div>
      )}
      {chatOpen && data.id ? (
        <div className="cv-projects cv-canvas-thread nodrag nopan nokey nowheel"
          style={{ "--cv-thread-height": `${explicitH ? Math.max(84, explicitH - 230) : 112}px` } as React.CSSProperties}
          onClick={event => event.stopPropagation()}>
          <ProjectThread key={sessionKey} agent={{ id: data.id, name: data.name }} canvas={canvas}
            project={project} />
        </div>
      ) : <>
      {summaries && (data.task || data.id) && (
        <AgentTaskLine agentId={data.id} status={data.status} staticTask={data.task} />
      )}
      {summaries && data.id && <MiniTerm agentId={data.id} active={nearViewport} />}
      {data.id && (
        <form
          data-testid="agent-steering"
          className="nodrag"
          aria-label={`Send instruction to ${termTitle}`}
          onClick={(e) => e.stopPropagation()}
          onSubmit={async (e) => {
            e.preventDefault();
            // Read the submitted text from the form, not only from state:
            // under render pressure a controlled value can lag the DOM for a
            // frame and a fast type+Enter would otherwise submit an empty
            // (or stale) message and silently drop the input.
            const message = (new FormData(e.currentTarget).get("steering")?.toString() ?? steeringText).trim();
            if (!message || !canSteer || submitting.current) return;
            // Raw PTYs submit on CR. LF is Ctrl+J in raw mode and may only
            // insert a newline into interactive CLIs such as Codex.
            window.clearTimeout(steeringTimer.current);
            submitting.current = true;
            setSteeringState("sending");
            const receipt = await useBoard.getState().submitInstruction(data.id!, new TextEncoder().encode(message));
            submitting.current = false;
            if (receipt !== "written" && receipt !== "held") {
              setSteeringState("failed");
              return;
            }
            setSteeringText("");
            setSteeringState(receipt === "held" ? "held" : "sent");
            steeringTimer.current = window.setTimeout(() => setSteeringState("idle"), 1800);
          }}
          style={{
            display: "flex",
            alignItems: "stretch",
            gap: 6,
            marginTop: 9,
            padding: 5,
            borderRadius: 8,
            border: "1px solid var(--cv-hairline)",
            background: "var(--cv-surface-1)",
          }}
        >
          <textarea
            name="steering"
            aria-label={`Instruction for ${termTitle}`}
            data-testid="agent-steering-input"
            className="nodrag nowheel"
            rows={1}
            value={steeringText}
            disabled={ended}
            readOnly={observerReadOnly || steeringState === "sending"}
            placeholder={ended ? "Session ended" : observerReadOnly ? "Read-only observer" : reconnecting ? "Draft a direction…" : "Send a direction…"}
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation();
              const native = e.nativeEvent as KeyboardEvent;
              if (e.key === "Enter" && !e.shiftKey && !native.isComposing && native.keyCode !== 229) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            onChange={(e) => {
              setSteeringText(e.target.value);
              setSteeringState("idle");
              e.currentTarget.style.height = "auto";
              e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 88)}px`;
            }}
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 30,
              maxHeight: 88,
              resize: "none",
              border: 0,
              outline: 0,
              padding: "6px 7px",
              color: "var(--cv-text-main)",
              background: "transparent",
              font: "inherit",
              fontSize: "var(--cv-text-xs)",
              lineHeight: 1.4,
            }}
          />
          <button
            type="submit"
            aria-label={`Send instruction to ${termTitle}`}
            title={ended ? "Session ended" : observerReadOnly ? "Read-only observer" : reconnecting ? "Waiting for connection" : "Send instruction (Enter)"}
            disabled={!canSteer || steeringState === "sending" || !steeringText.trim()}
            onPointerDown={(e) => e.stopPropagation()}
            style={{
              alignSelf: "flex-end",
              minWidth: 30,
              height: 30,
              padding: "0 9px",
              border: steeringActive
                ? "1px solid color-mix(in srgb, var(--cv-accent) 42%, transparent)"
                : "1px solid var(--cv-hairline)",
              borderRadius: 8,
              color: steeringActive ? "var(--cv-accent)" : "var(--cv-ink-faint)",
              background: steeringActive ? "color-mix(in srgb, var(--cv-accent) 10%, transparent)" : "var(--cv-ink-fill-control)",
              fontSize: "var(--cv-text-xxs)",
              fontWeight: 600,
              cursor: steeringActive ? "pointer" : "default",
              opacity: steeringActive ? 1 : 0.62,
            }}
          >
            {steeringState === "sending" ? "Sending…" : steeringState === "failed" ? "Retry" : steeringState === "sent" ? "Sent" : steeringState === "held" ? "Held" : "Send"}
          </button>
        </form>
      )}
      {reconnecting && data.id && (
        <small role="status">Reconnecting… Drafts stay here until you send.</small>
      )}
      {steeringState === "failed" && (
        <small role="alert">Delivery rejected or unconfirmed. Check the terminal before retrying.</small>
      )}
      {steeringState === "held" && (
        <small role="status">Input held for approval. Review it in Inbox or on this card.</small>
      )}
      </>}
      {data.pendingApproval && (
        <div
          className="nodrag"
          onClick={(e) => e.stopPropagation()}
          style={{
            marginTop: 10,
            paddingTop: 9,
            borderTop: "1px solid var(--cv-hairline)",
          }}
        >
          <div
            style={{
              fontSize: "var(--cv-text-xxs)",
              color: "var(--cv-waiting)",
              fontWeight: 600,
              marginBottom: 5,
            }}
          >
            {acpRequest ? "tool permission?" : "approve command?"}
          </div>
          <div
            style={{
              fontSize: "var(--cv-text-xxs)",
              fontFamily: "var(--cv-font-mono)",
              color: "var(--cv-ink-dim)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              marginBottom: 7,
            }}
            title={acpRequest?.title ?? data.pendingApproval}
          >
            {acpRequest?.title ?? data.pendingApproval}
          </div>
          {acpRequest?.detail && (
            <details style={{ margin: "-2px 0 7px", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
              <summary style={{ cursor: "pointer" }}>permission details</summary>
              <code style={{ display: "block", marginTop: 4, whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--cv-ink-dim)" }}>
                {acpRequest.detail}
              </code>
            </details>
          )}
          {confirmAcpAlways && acpRequest ? (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
              <span style={{ flex: "1 1 100%", color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", overflowWrap: "anywhere" }}>
                grant “{acpRequest.options.find((option) => option.option_id === confirmAcpAlways.optionId)?.name ?? "selected option"}”?
              </span>
              <button
                type="button"
                className="glass-pill"
                style={{ fontSize: "var(--cv-text-xxs)", fontWeight: 600, padding: "3px 12px", cursor: "pointer" }}
                onClick={() => setConfirmAcpAlways(null)}
              >
                cancel
              </button>
              <button
                type="button"
                className="glass-pill"
                disabled={observerReadOnly || Boolean(acpDecision)}
                style={{ fontSize: "var(--cv-text-xxs)", fontWeight: 600, padding: "3px 12px", color: "var(--cv-done)", cursor: "pointer" }}
                onClick={() => {
                  if (!data.id) return;
                  const optionId = confirmAcpAlways.optionId;
                  setConfirmAcpAlways(null);
                  void useBoard.getState().decideAcpPermission(data.id, acpRequest.permission_id, optionId, "allow_always");
                }}
              >
                allow always
              </button>
            </div>
          ) : acpRequest ? (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {acpRequest.options.map((option) => (
                <button
                  key={option.option_id}
                  type="button"
                  className="glass-pill"
                  disabled={observerReadOnly || Boolean(acpDecision)}
                  title={`${option.kind.replaceAll("_", " ")} · ${option.option_id}`}
                  style={{
                    fontSize: "var(--cv-text-xxs)",
                    fontWeight: 600,
                    padding: "3px 12px",
                    color: option.kind === "allow_once" ? "var(--cv-done)" : option.kind.startsWith("reject") ? "var(--cv-blocked)" : "var(--cv-ink-dim)",
                    cursor: "pointer",
                    maxWidth: "100%",
                    minWidth: 0,
                    overflowWrap: "anywhere",
                    whiteSpace: "normal",
                  }}
                  onClick={() => {
                    if (!data.id) return;
                    if (option.kind === "allow_always") setConfirmAcpAlways({ optionId: option.option_id });
                    else void useBoard.getState().decideAcpPermission(data.id, acpRequest.permission_id, option.option_id, option.kind);
                  }}
                >
                  {acpDecision?.optionId === option.option_id ? "sending…" : option.name}
                </button>
              ))}
              <button
                type="button"
                className="glass-pill"
                disabled={observerReadOnly || Boolean(acpDecision)}
                title="cancel the whole provider turn instead of selecting an advertised option"
                style={{ fontSize: "var(--cv-text-xxs)", fontWeight: 600, padding: "3px 12px", color: "var(--cv-ink-dim)", cursor: "pointer" }}
                onClick={() => data.id && void useBoard.getState().cancelAcpPermission(data.id, acpRequest.permission_id)}
              >
                {acpDecision?.cancel ? "cancelling…" : "cancel turn"}
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className="glass-pill"
                style={{
                  fontSize: "var(--cv-text-xxs)",
                  fontWeight: 600,
                  padding: "3px 12px",
                  color: "var(--cv-done)",
                  cursor: "pointer",
                }}
                onClick={() => data.id && useBoard.getState().approveInput(data.id)}
              >
                allow
              </button>
              <button
                type="button"
                className="glass-pill"
                style={{
                  fontSize: "var(--cv-text-xxs)",
                  fontWeight: 600,
                  padding: "3px 12px",
                  color: "var(--cv-blocked)",
                  cursor: "pointer",
                }}
                onClick={() => data.id && useBoard.getState().denyInput(data.id)}
              >
                deny
              </button>
            </div>
          )}
        </div>
      )}
      {/* Deska footer: branch + accept-edits on the left, model on the right. */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          marginTop: 9,
          paddingTop: 8,
          borderTop: "1px solid var(--cv-hairline)",
          fontSize: "var(--cv-text-xxs)",
          color: "var(--cv-ink-faint)",
        }}
      >
          {hasReview && data.id && (
            <button className="cv-session-review nodrag nopan" type="button"
              aria-label={`Review changes for ${data.name}`}
              title={`Review ${data.branch ?? data.name}`}
              onClick={event => { event.stopPropagation(); useBoard.getState().openReview(data.id); }}>
              <Icon name="git" size={13} />Review{data.files ? ` · ${data.files}` : ""}
            </button>
          )}
        {data.permission === "auto_accept" && (
          <span style={{ color: "var(--cv-perm)", fontWeight: 600 }}>▸ accept edits on</span>
        )}
        {data.restored && (
          <span title="Session pre-dates this window — replayed by the daemon" style={{ color: "var(--cv-ink-faint)" }}>
            · restored
          </span>
        )}
        {data.branch && (
          <span
            style={{
              fontFamily: "var(--cv-font-mono)",
              overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0,
              marginLeft: data.permission === "auto_accept" ? 8 : 0,
            }}
            title="worktree branch"
          >
            {data.branch.replace(/^canvas\//, "")}
          </span>
        )}
        {data.status === "done" && data.id && (
          <button
            title="Handoff — spawn a successor briefed with this session's tail + files"
            onClick={(e) => {
              e.stopPropagation();
              useBoard.getState().handoff(data.id!);
            }}
            style={{
              marginLeft: 8,
              border: "1px solid color-mix(in srgb, var(--cv-accent) 40%, transparent)",
              borderRadius: 999,
              background: "color-mix(in srgb, var(--cv-accent) 8%, transparent)",
              color: "var(--cv-accent)",
              fontSize: "var(--cv-text-xxs)",
              fontWeight: 600,
              padding: "1px 8px",
              cursor: "pointer",
            }}
          >
            ⇄ handoff
          </button>
        )}
        <RespawnButton agentId={data.id} />
        <span style={{ marginLeft: "auto", fontFamily: "var(--cv-font-mono)", display: "inline-flex", alignItems: "center", gap: 4 }}>
          <FooterElapsed agentId={data.id} />
          <FooterUsage agentId={data.id} />
          <FooterSize agentId={data.id} />
        </span>
      </div>
      </div>
      )}
      <Handle type="source" position={Position.Right} />
    </div>
  );
});

/** Durable sessions: a dead agent whose worktree + command survived a
 * daemon/app restart gets a one-click resume — the daemon re-launches the
 * same command in the same worktree under the same id, scrollback intact. */
function RespawnButton({ agentId }: { agentId?: string }) {
  const resumable = useBoard((s) => (agentId ? s.agents[agentId]?.resumable : false));
  const exited = useBoard((s) => (agentId ? s.agents[agentId]?.status === "exited" : false));
  if (!agentId || !resumable || !exited) return null;
  return (
    <button
      title="Respawn — relaunch this agent in its worktree (same session, scrollback kept)"
      onClick={(e) => {
        e.stopPropagation();
        useBoard.getState().respawn(agentId);
      }}
      style={{
        marginLeft: 8,
        border: "1px solid color-mix(in srgb, var(--cv-accent) 40%, transparent)",
        borderRadius: 999,
        background: "color-mix(in srgb, var(--cv-accent) 8%, transparent)",
        color: "var(--cv-accent)",
        fontSize: "var(--cv-text-xxs)",
        fontWeight: 600,
        padding: "1px 8px",
        cursor: "pointer",
      }}
    >
      ↻ respawn
    </button>
  );
}

/** Live uptime for agents spawned this session (restored ones show nothing —
 * their real start predates the window). Ticks once a minute. */
function FooterElapsed({ agentId }: { agentId?: string }) {
  const [now, setNow] = useState(() => Date.now());
  const seenAt = useBoard((s) => (agentId ? s.agents[agentId]?.seenAt : undefined));
  const live = useBoard((s) => (agentId ? s.agents[agentId]?.status !== "exited" : false));
  useEffect(() => {
    if (!seenAt || !live) return;
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [seenAt, live]);
  if (!seenAt || !live) return null;
  const m = Math.max(0, Math.floor((now - seenAt) / 60000));
  const label = m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
  return <span title="running for">{label}&nbsp;&nbsp;</span>;
}

function FooterUsage({ agentId }: { agentId?: string }) {
  const usage = useBoard((s) => (agentId ? s.agents[agentId]?.usage : undefined));
  if (!usage) return null;
  const total = usage.input_tokens + usage.output_tokens;
  if (!total) return null;
  const label = total >= 1000 ? `${(total / 1000).toFixed(total >= 10000 ? 0 : 1)}k tok` : `${total} tok`;
  return <span title={`native CLI usage: ${usage.input_tokens.toLocaleString()} in / ${usage.output_tokens.toLocaleString()} out`} style={{ border: "1px solid var(--cv-glass-edge)", borderRadius: 999, padding: "1px 6px", whiteSpace: "nowrap" }}>{label}</span>;
}

function FooterSize({ agentId }: { agentId?: string }) {
  const size = useBoard((s) => (agentId ? s.ptySize[agentId] : undefined));
  const live = useBoard((s) => (agentId ? !!s.ptyBuffers[agentId]?.length : false));
  if (!live && !size) return null;
  const { cols, rows } = size ?? { cols: 80, rows: 24 };
  return <>{cols}×{rows}&nbsp;&nbsp;</>;
}

/** Reads the same pty buffer as MiniTerm and reports the model the CLI
 * announced, without reserving header space while the model is unknown. */
function AgentCardModel({ agentId }: { agentId?: string }) {
  const buf = useBoard((s) => (agentId ? s.ptyBuffers[agentId] : undefined));
  const model = useMemo(() => announcedModel(buf), [buf, agentId]);
  if (!model) return null;
  return (
    <span
      data-testid="agent-card-model"
      style={{ display: "inline-flex", alignItems: "center", flex: "0 1 auto", minWidth: 0, maxWidth: 112, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)" }}
      title="Model"
    >
      {model}
    </span>
  );
}

/**
 * The orchestrator card (Symvibe's "Dex"): wire consoles to it with
 * Connect — each pick draws an orange cable — then the composer sends one
 * command into every wired PTY at once.
 */
const EMPTY_WIRED: string[] = [];

export const OrchestratorNode = memo(function OrchestratorNode({
  data,
  id,
  selected,
}: NodeProps<Node<OrchestratorNodeData>>) {
  countRender("OrchestratorNode", id);
  const chromeResizeGuard = useChromeResizeGuard(id);
  const orchId = data.id ?? id;
  const agents = useBoard((s) => s.agents);
  const edges = useBoard((s) => s.edges);
  const wired = useBoard((s) => s.orchestrators[orchId]?.wired ?? EMPTY_WIRED);
  const wiring = useBoard((s) => s.wiringFrom === orchId);
  const setWiring = useBoard((s) => s.setWiring);
  const commandAgents = useBoard((s) => s.commandAgents);
  const [cmd, setCmd] = useState("");

  // Roster = hand-wired consoles ∪ agents this orchestrator spawned by
  // delegation — the cable to a spawned child is its delegation edge. The
  // offline demo keeps those cables only in React Flow fixtures, so union the
  // visible edge endpoints with the live store rather than trusting either
  // projection alone.
  const selectVisibleRoster = useCallback((state: ReactFlowState): VisibleRosterAgent[] => {
    const connected = new Set<string>();
    for (const edge of state.edges) {
      if (edge.type !== "delegation") continue;
      if (edge.source === orchId) connected.add(edge.target);
      else if (edge.target === orchId) connected.add(edge.source);
    }
    if (connected.size === 0) return [];
    return state.nodes.flatMap((node) => {
      if (!connected.has(node.id)) return [];
      const nodeData = node.data as BoardNodeData;
      return nodeData.kind === "agent"
        ? [{ id: node.id, name: nodeData.name, cli: nodeData.cli, status: nodeData.status }]
        : [];
    });
  }, [orchId]);
  const visibleRoster = useStore(selectVisibleRoster, visibleRosterEqual);
  const delegated = useMemo(
    () => Object.values(edges).filter((e) => e.from === orchId).map((e) => e.to),
    [edges, orchId],
  );
  const flowRoster = useMemo(() => visibleRoster.map((agent) => agent.id), [visibleRoster]);
  const roster = useMemo(
    () => [...new Set([...wired, ...delegated, ...flowRoster])],
    [wired, delegated, flowRoster],
  );
  const visibleRosterById = useMemo(
    () => new Map(visibleRoster.map((agent) => [agent.id, agent])),
    [visibleRoster],
  );

  const send = () => {
    if (!cmd.trim()) return;
    commandAgents(orchId, cmd);
    setCmd("");
  };

  const actBtn: React.CSSProperties = {
    width: 28,
    height: 28,
    display: "grid",
    placeItems: "center",
    borderRadius: 8,
    cursor: "pointer",
    flexShrink: 0,
  };

  return (
    <div
      className="glass-panel"
      style={{
        width: "100%",
        height: "100%",
        minWidth: 0,
        minHeight: 0,
        padding: 0,
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
        borderColor: wiring ? "var(--cv-accent)" : "var(--cv-glass-edge)",
        boxShadow: wiring
          ? "0 0 0 1px var(--cv-accent), 0 0 18px color-mix(in srgb, var(--cv-accent) 18%, transparent), var(--cv-card-shadow)"
          : "var(--cv-card-shadow)",
      }}
    >
      <NodeResizer
        isVisible={selected}
        minWidth={292}
        minHeight={190}
        shouldResize={chromeResizeGuard}
        handleClassName="cv-node-resize-handle"
        lineClassName="cv-node-resize-line"
        onResizeEnd={(_, p) =>
          useBoard.getState().resizeOrchestrator(data.id ?? id, Math.round(p.width), Math.round(p.height), true, undefined, { x: p.x, y: p.y })
        }
      />
      <Handle type="target" position={Position.Left} />
      {/* command-deck header: accent tile + name + spawn/connect */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 9,
          padding: "10px 12px",
          flex: "none",
          borderBottom: "1px solid var(--cv-glass-edge)",
          background:
            "linear-gradient(180deg, color-mix(in srgb, var(--cv-accent) 6%, transparent), transparent)",
        }}
      >
        <div
          style={{
            width: 30,
            height: 30,
            borderRadius: 9,
            background: "var(--cv-accent)",
            display: "grid",
            placeItems: "center",
            color: "var(--cv-accent-ink)",
            flexShrink: 0,
          }}
        >
          <Icon name="orchestrator" size={16} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div
            style={{
              fontSize: "var(--cv-text-sm)",
              fontWeight: 600,
              color: "var(--cv-text-main)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {data.name}
          </div>
          <div
            style={{
              fontSize: "var(--cv-text-xxs)",
              letterSpacing: 0.2,
              color: "color-mix(in srgb, var(--cv-accent) 75%, var(--cv-ink))",
              fontWeight: 500,
              fontFamily: "var(--cv-font-mono)",
            }}
          >
            orchestrator · {roster.length} wired
          </div>
        </div>
        <button
          className="nodrag"
          onClick={() => useBoard.getState().setSpawnOpen(true)}
          title="Spawn — pick a CLI agent to run on the canvas"
          style={{ ...actBtn, background: "color-mix(in srgb, var(--cv-accent) 12%, transparent)", border: "1px solid color-mix(in srgb, var(--cv-accent) 32%, transparent)", color: "var(--cv-accent)" }}
        >
          <Icon name="plus" size={14} />
        </button>
        <button
          className="nodrag"
          onClick={() => setWiring(wiring ? null : orchId)}
          title={wiring ? "Done wiring" : "Pick agent consoles on the canvas to wire them here"}
          style={{
            ...actBtn,
            background: wiring ? "color-mix(in srgb, var(--cv-accent) 14%, transparent)" : "none",
            border: "1px solid var(--cv-accent-dim)",
            color: wiring ? "var(--cv-accent)" : "var(--cv-ink-dim)",
            fontSize: "var(--cv-text-xxs)",
            fontWeight: 700,
            width: wiring ? 46 : 28,
          }}
        >
          {wiring ? "done" : <Icon name="link" size={12} color="currentColor" />}
        </button>
      </div>

      <div className="nowheel" style={{ padding: "9px 12px 12px", flex: 1, overflowY: "auto", minHeight: 0 }}>
        {wiring ? (
          <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-accent)", marginBottom: 8 }}>
            click agent cards to wire them — done when finished
          </div>
        ) : roster.length === 0 ? (
          <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", marginBottom: 8 }}>
            No agents wired — hit the link button to pick consoles
          </div>
        ) : (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 9 }}>
            {roster.map((aid) => {
              const a = agents[aid];
              const fixtureAgent = visibleRosterById.get(aid);
              if (!a && !fixtureAgent) return null;
              const cli = a ? (a.command ?? "bash").split(/\s+/)[0].toLowerCase() : fixtureAgent!.cli;
              const meta = cliMeta(cli);
              const name = a?.name ?? fixtureAgent!.name;
              const status = a ? (a.paused ? "paused" : a.status) : fixtureAgent!.status;
              return (
                <button
                  key={aid}
                  className="nodrag"
                  title={`${name} · ${meta.label} · ${status} — click to focus`}
                  onClick={() => useBoard.getState().requestFocus(aid)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    background: "var(--cv-glass-hi)",
                    border: "1px solid var(--cv-glass-edge)",
                    borderRadius: 999,
                    padding: "2.5px 8px 2.5px 5px",
                    fontSize: "var(--cv-text-xxs)",
                    color: "var(--cv-text-main)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  <CliMark cli={cli} color={meta.color} size={10} />
                  {name}
                  <span
                    style={{
                      width: 5,
                      height: 5,
                      borderRadius: 999,
                      background: status === "exited" || status === "done" || status === "idle" ? "var(--cv-idle)" : "var(--cv-working)",
                    }}
                  />
                </button>
              );
            })}
          </div>
        )}
        <div className="nodrag" style={{ display: "flex", gap: 6 }}>
          <input
            value={cmd}
            onChange={(e) => setCmd(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && send()}
            placeholder={
              roster.length
                ? `Command ${roster.length} agent${roster.length === 1 ? "" : "s"} · @ to direct…`
                : "Try 'parallel 2 codex review the change'…"
            }
            style={{
              flex: 1,
              background: "var(--cv-surface-1)",
              border: "1px solid var(--cv-hairline)",
              borderRadius: 8,
              color: "var(--cv-text-main)",
              fontSize: "var(--cv-text-xxs)",
              padding: "6px 9px",
              outline: "none",
            }}
          />
          <button
            onClick={send}
            disabled={!cmd.trim()}
            title="Command wired agents or delegate a task — e.g. 'parallel 2 codex review the change'"
            style={{
              background: "var(--cv-accent)",
              border: "none",
              borderRadius: 8,
              color: "#14110d",
              fontSize: "var(--cv-text-xxs)",
              fontWeight: 700,
              padding: "6px 12px",
              cursor: "pointer",
              opacity: cmd.trim() ? 1 : 0.45,
            }}
          >
            ▸
          </button>
        </div>
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
});

/**
 * A workspace: a container agents live inside. Several coexist on one
 * canvas — like Codex/Claude "projects", but spatial.
 */
/** Ordered CLI fallback chain editor — drag rows to reorder. Lives in the
 * workspace node pill; empty means the daemon auto-detects installed CLIs. */
function ChainEditor({ workspaceId }: { workspaceId: string }) {
  const chain = useBoard((s) => s.workspaces[workspaceId]?.agent_chain ?? null);
  const setAgentChain = useBoard((s) => s.setAgentChain);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string[] | null>(null);
  const items = draft ?? chain ?? [];
  const move = (from: number, to: number) => {
    const next = [...items];
    const [x] = next.splice(from, 1);
    next.splice(to, 0, x);
    setDraft(next);
  };
  return (
    <span style={{ position: "relative" }} onClick={(e) => e.stopPropagation()}>
      <button
        title="Fallback chain — order of CLIs tried when one fails at launch"
        style={{ background: "none", border: "none", color: "var(--cv-ink-faint)", cursor: "pointer", fontSize: "var(--cv-text-xxs)", padding: 0 }}
        onClick={() => { setOpen(!open); setDraft(chain ? [...chain] : []); }}
      >
        ⛓
      </button>
      {open && (
        <div
          className="glass nodrag"
          style={{ position: "absolute", top: 18, left: 0, zIndex: 40, padding: 8, borderRadius: 10, width: 190, fontSize: "var(--cv-text-xxs)" }}
        >
          <div style={{ color: "var(--cv-ink-faint)", marginBottom: 6, fontSize: "var(--cv-text-xxs)" }}>
            fallback chain — drag to reorder; empty = auto
          </div>
          {items.map((cli, i) => (
            <div
              key={cli}
              className="nodrag"
              draggable
              onDragStart={(e) => e.dataTransfer.setData("text/plain", String(i))}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); move(Number(e.dataTransfer.getData("text/plain")), i); }}
              style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 4px", cursor: "grab", borderRadius: 6, background: "var(--cv-ink-fill-subtle)", marginBottom: 3 }}
            >
              <span style={{ color: "var(--cv-ink-faint)" }}>⋮⋮</span>
              <CliMark cli={cli} color="#9a968e" size={12} />
              <span style={{ flex: 1 }}>{cli}</span>
              <button
                style={{ background: "none", border: "none", color: "var(--cv-ink-faint)", cursor: "pointer", fontSize: "var(--cv-text-xxs)" }}
                onClick={() => setDraft(items.filter((c) => c !== cli))}
              >
                ×
              </button>
            </div>
          ))}
          <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
            {["claude", "codex", "gemini"].filter((c) => !items.includes(c)).map((c) => (
              <button key={c} style={{ fontSize: "var(--cv-text-xxs)", cursor: "pointer" }} onClick={() => setDraft([...items, c])}>
                + {c}
              </button>
            ))}
          </div>
          <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
            <button
              style={{ fontSize: "var(--cv-text-xxs)", cursor: "pointer" }}
              onClick={() => { setAgentChain(workspaceId, draft ?? []); setOpen(false); }}
            >
              save
            </button>
            <button style={{ fontSize: "var(--cv-text-xxs)", cursor: "pointer" }} onClick={() => setOpen(false)}>
              cancel
            </button>
          </div>
        </div>
      )}
    </span>
  );
}

export const WorkspaceNode = memo(function WorkspaceNode({
  id,
  data,
  selected,
}: NodeProps<Node<WorkspaceNodeData>>) {
  countRender("WorkspaceNode", id);
  const chromeResizeGuard = useChromeResizeGuard(id);
  const rf = useReactFlow();
  const { fitView } = rf;
  return (
    <div
      onDoubleClick={(e) => {
        // The container is mostly transparent, so canvas double-clicks fall
        // through to the pane (spawn chooser) — catch them here and zoom to
        // the region, same gesture as group frames.
        e.stopPropagation();
        fitView({ nodes: [{ id }], padding: 0.15, duration: 300 });
      }}
      style={{
        width: "100%",
        height: "100%",
        borderRadius: 14,
        border: `1px solid ${selected ? "var(--cv-hairline-strong)" : "var(--cv-hairline)"}`,
        background: "color-mix(in srgb, var(--cv-ink) 2%, transparent)",
        position: "relative",
      }}
    >
      <NodeResizer
        isVisible={selected}
        minWidth={520}
        minHeight={320}
        shouldResize={chromeResizeGuard}
        handleClassName="cv-node-resize-handle"
        lineClassName="cv-node-resize-line"
        onResizeEnd={(_, p) => {
          useBoard.getState().resizeWorkspace(id, Math.round(p.width), Math.round(p.height), { x: p.x, y: p.y });
        }}
      />
      <div
        className="glass-pill"
        style={{
          position: "absolute",
          top: -14,
          left: 18,
          padding: "5px 14px",
          fontSize: "var(--cv-text-xs)",
          fontWeight: 600,
          letterSpacing: 0.2,
          display: "flex",
          alignItems: "center",
          gap: 8,
          zIndex: 10,
        }}
      >
        <span style={{ color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)" }}>◫</span>
        {data.name}
        <span style={{ color: "var(--cv-ink-faint)", fontWeight: 400 }}>
          {data.repo}
        </span>
        <ChainEditor workspaceId={id} />
      </div>
    </div>
  );
});

/** A live web page embedded in the canvas — e.g. a localhost dev server
 * preview that sits next to the agent building it. */
export const WebNode = memo(function WebNode({
  id,
  data,
  selected,
}: NodeProps<Node<WebNodeData>>) {
  countRender("WebNode", id);
  const chromeResizeGuard = useChromeResizeGuard(id);
  const webNodeRemove = useBoard((s) => s.webNodeRemove);
  const resizeWebNode = useBoard((s) => s.resizeWebNode);
  const sendAgentMessage = useBoard((s) => s.sendAgentMessage);
  const notify = useBoard((s) => s.notify);
  const activeBoard = useBoard((s) => s.activeBoard);
  const agents = useBoard((s) => s.agents);
  const [annotation, setAnnotation] = useState<PreviewAnnotation | null>(null);
  const [grab, setGrab] = useState<PreviewElementSelection | null>(null);
  const [drawing, setDrawing] = useState(false);
  const [grabbing, setGrabbing] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [controlledScreenshot, setControlledScreenshot] = useState<PreviewScreenshotCapture | null>(null);
  const [capturingScreenshot, setCapturingScreenshot] = useState(false);
  const [deliveryTarget, setDeliveryTarget] = useState<{ id: string; name: string; command?: string; status: string } | null>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (!pickerOpen) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !headerRef.current?.contains(event.target)) {
        setPickerOpen(false);
      }
    };
    const closeOnIframeFocus = () => setPickerOpen(false);
    document.addEventListener("pointerdown", closeOnOutsidePress, true);
    window.addEventListener("blur", closeOnIframeFocus);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePress, true);
      window.removeEventListener("blur", closeOnIframeFocus);
    };
  }, [pickerOpen]);
  const availableAgents = useMemo(() => Object.values(agents)
    .filter((agent) => (agent.board_id ?? "main") === activeBoard && agent.status !== "exited" && agent.status !== "done" && isChatAgentCommand(agent.command))
    .sort((a, b) => a.name.localeCompare(b.name)), [agents, activeBoard]);
  const captureControlledScreenshot = async () => {
    if (capturingScreenshot) return;
    const client = getDaemonClient();
    const frame = iframeRef.current;
    if (!client) {
      notify("Canvas is offline; controlled browser capture was not sent.");
      return;
    }
    if (!frame || frame.clientWidth < 320 || frame.clientHeight < 240) {
      notify("Resize the preview before capturing; the controlled browser viewport is too small.");
      return;
    }
    setCapturingScreenshot(true);
    try {
      const width = Math.round(frame.clientWidth);
      const height = Math.round(frame.clientHeight);
      const result = await client.captureWebPreview(activeBoard ?? undefined, data.url, width, height);
      if (!result.artifact_id || !result.path || !result.width || !result.height || !result.byte_len) {
        throw new Error("the daemon returned an incomplete capture result");
      }
      setControlledScreenshot({
        artifact_id: result.artifact_id,
        path: result.path,
        viewport: { width: result.width, height: result.height },
        byte_len: result.byte_len,
      });
      notify(`Captured this authorized preview in a controlled browser (${result.artifact_id}).`);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error));
    } finally {
      setCapturingScreenshot(false);
    }
  };
  const deliveryPrompt = deliveryTarget ? buildPreviewPrompt(data.url, annotation ?? undefined, grab ?? undefined, controlledScreenshot ?? undefined) : "";
  const deliveryIncluded = deliveryTarget ? previewDeliveryInclusions(data.url, annotation ?? undefined, grab ?? undefined, controlledScreenshot ?? undefined) : [];
  return (
    <div
      className="glass-panel"
      style={{
        width: "100%",
        height: "100%",
        borderRadius: 12,
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
        boxShadow: "var(--cv-card-shadow)",
      }}
    >
      <NodeResizer
        isVisible={selected}
        minWidth={320}
        minHeight={220}
        shouldResize={chromeResizeGuard}
        handleClassName="cv-node-resize-handle"
        lineClassName="cv-node-resize-line"
        onResizeEnd={(_, p) => resizeWebNode(id, Math.round(p.width), Math.round(p.height), true, undefined, { x: p.x, y: p.y })}
      />
      <div
        ref={headerRef}
        style={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "8px 12px",
          fontSize: "var(--cv-text-xxs)",
          letterSpacing: "0.01em",
          color: "var(--cv-ink-dim)",
          borderBottom: "1px solid var(--cv-hairline)",
          background: "var(--cv-surface-1)",
          flexShrink: 0,
        }}
      >
        <Icon name="web" size={13} color="#5fd9c4" />
        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--cv-text-main)" }}>
          {data.url}
        </span>
        <CardChrome>
          <CardChromeButton
            icon="annotate"
            title={drawing ? "cancel annotation" : annotation ? "replace region" : "annotate region"}
            onClick={() => { setPickerOpen(false); setGrabbing(false); setDrawing(!drawing); }}
          />
          <CardChromeButton
            icon="grab"
            title={grabbing ? "cancel grab element" : grab ? "replace grabbed element" : "grab element"}
            onClick={() => { setPickerOpen(false); setDrawing(false); setGrabbing(!grabbing); }}
          />
          <CardChromeButton
            icon="shot"
            className={capturingScreenshot ? "capture-busy" : ""}
            title={capturingScreenshot ? "capturing in controlled browser…" : controlledScreenshot ? "recapture authorized page in controlled browser" : "capture authorized page in controlled browser"}
            onClick={() => { setPickerOpen(false); void captureControlledScreenshot(); }}
          />
          {!drawing && !grabbing && <CardChromeButton
            icon="thread"
            title="send page to agent"
            onClick={() => setPickerOpen((open) => !open)}
          />}
          <CardChromeButton
            icon="open"
            title="open in browser"
            onClick={() => window.open(data.url, "_blank")}
          />
          <CardChromeButton
            icon="close"
            title="close"
            onClick={() => webNodeRemove(id)}
          />
        </CardChrome>
        {pickerOpen && (
          <div
            className="nodrag nokey"
            role="menu"
            aria-label="Send page to agent"
            style={{
              position: "absolute",
              top: "calc(100% + 6px)",
              right: 8,
              zIndex: 20,
              maxHeight: 150, overflowY: "auto",
              width: "min(280px, calc(100% - 16px))",
              padding: 6,
              borderRadius: 12,
              border: "1px solid var(--cv-glass-edge)",
              background: "var(--cv-panel-bg)",
              boxShadow: "var(--cv-card-shadow)",
              backdropFilter: "blur(18px)",
            }}
          >
            <div style={{ padding: "5px 8px 7px", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
              {grab ? "Send grabbed element for review" : annotation ? "Send annotated region for review" : "Send this page for review"}
            </div>
            {availableAgents.length === 0 ? (
              <div style={{ padding: "6px 8px 8px", fontSize: "var(--cv-text-xs)", color: "var(--cv-ink-dim)" }}>
                No running chat agents on this board
              </div>
            ) : availableAgents.map((agent) => (
              <button
                key={agent.id}
                type="button"
                role="menuitem"
                className="nodrag nokey"
                onClick={() => { setPickerOpen(false); setDeliveryTarget(agent); }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  width: "100%",
                  padding: "7px 8px",
                  border: "none",
                  borderRadius: 8,
                  background: "transparent",
                  color: "var(--cv-text-main)",
                  fontSize: "var(--cv-text-xs)",
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                <Icon name="terminal" size={12} color="var(--cv-ink-dim)" />
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{agent.name}</span>
                <span style={{ flex: "none", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>{agent.status}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="cv-preview-body">
        <iframe
          ref={iframeRef}
          src={data.url}
          title={data.url}
          className="nodrag nowheel"
          style={{ border: "none", background: "#fff" }}
          onLoad={() => { setAnnotation(null); setGrab(null); setDrawing(false); setGrabbing(false); setControlledScreenshot(null); }}
        />
        <PreviewRegion key={drawing ? "draw" : "saved"} drawing={drawing} saved={annotation}
          cancel={() => setDrawing(false)}
          commit={value => { setAnnotation(value); if (value) setGrab(null); setDrawing(false); }} />
        <PreviewGrab key={grabbing ? "grab" : "grabbed"} active={grabbing} saved={grab}
          inspect={(point, viewport) => inspectPreviewElement(iframeRef.current, point, viewport)}
          cancel={() => setGrabbing(false)}
          commit={value => { setGrab(value); if (value) setAnnotation(null); setGrabbing(false); }} />
      </div>
      {deliveryTarget ? (
        <DeliveryConfirmDialog
          kind="web preview"
          recipient={deliveryTarget.name}
          recipientDetail={`${deliveryTarget.status}${deliveryTarget.command ? ` · ${deliveryTarget.command}` : ""}`}
          origin={data.url}
          bytes={deliveryBytes(deliveryPrompt)}
          included={deliveryIncluded}
          excerpt={excerptDeliveryPayload(deliveryPrompt)}
          confirmLabel="Send preview"
          close={() => setDeliveryTarget(null)}
          confirm={() => sendAgentMessage(
            deliveryTarget.id,
            deliveryPrompt,
            (receipt) => notifyDeliveryReceipt(notify, "preview", deliveryTarget.name, receipt),
          )}
        />
      ) : null}
    </div>
  );
});
