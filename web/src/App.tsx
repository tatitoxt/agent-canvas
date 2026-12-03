import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  MiniMap,
  ReactFlow,
  ViewportPortal,
  ReactFlowProvider,
  getNodesBounds,
  getViewportForBounds,
  useReactFlow,
  useViewport,
  applyNodeChanges,
  useNodesState,
  type FinalConnectionState,
  type Node,
  type NodeChange,
  type NodeMouseHandler,
  type OnNodeDrag,
} from "@xyflow/react";
import { AgentNode, OrchestratorNode, WebNode, WorkspaceNode } from "./board/nodes";
import { ShapeNode } from "./components/ShapeNode";
import { edgePoint, obstacleRects, segmentHitsRect, type Rect } from "./components/anchorGeom";
import { MdNode } from "./components/MdNode";
import { DelegationEdge } from "./board/edges";
import { initialEdges, initialNodes } from "./board/mockData";
import { shouldShowOfflineDemo } from "./board/demoMode";
import { NavRail, RightRail, BottomDock } from "./components/NavRail";
import { Icon } from "./components/icons";
import { CanvasEmptyState } from "./components/CanvasEmptyState";
import { SpawnBar } from "./components/SpawnBar";
import { PanelNode } from "./board/PanelNode";
import { PANEL_DEFS } from "./components/panelRegistry";
import { PanelActionsCtx } from "./components/panelCtx";
import { NoticePill } from "./components/NoticePill";

import { Topbar } from "./components/Topbar";
import { isTauri } from "./daemon/tauriClient";
import { registerLiveAgentCloseGuard } from "./daemon/liveAgentCloseGuard";
import { TermNode } from "./board/TermNode";
import { AGENT_CARD_GAP, DEFAULT_AGENT_CARD_SIZE, getAgentSpawnPositions, orderedAgents, useBoard } from "./store/board";
import { minimapNodeColor } from "./board/minimap";
import { countRender } from "./lib/renderProbe";
import { hasDirtyWindowVaultDrafts, saveVaultDraftsBeforeUnmount, saveWindowVaultDrafts, vaultPinDraft, type ReleaseVaultDrafts } from "./board/vaultDraftRegistry";
import type { BoardNodeData } from "./board/types";

/** On-demand overlays: each ships in its own chunk and loads the first time
 * the user actually opens it. All of them are absolutely-positioned floating
 * UI, so a couple of empty frames (fallback null) is invisible — there is no
 * layout to shift. */
const TerminalPanel = lazy(() => import("./components/TerminalPanel").then((m) => ({ default: m.TerminalPanel })));
const DelegationPanel = lazy(() => import("./components/DelegationPanel").then((m) => ({ default: m.DelegationPanel })));
const SearchPanel = lazy(() => import("./components/SearchPanel").then((m) => ({ default: m.SearchPanel })));
const CommandPalette = lazy(() => import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })));
const DelegateDialog = lazy(() => import("./components/DelegateDialog").then((m) => ({ default: m.DelegateDialog })));
const ContextMenu = lazy(() => import("./components/ContextMenu").then((m) => ({ default: m.ContextMenu })));
const CardMenu = lazy(() => import("./components/CardMenu").then((m) => ({ default: m.CardMenu })));
const PaneMenu = lazy(() => import("./components/PaneMenu").then((m) => ({ default: m.PaneMenu })));
const DigestPanel = lazy(() => import("./components/DigestPanel").then((m) => ({ default: m.DigestPanel })));
const StudioPanel = lazy(() => import("./components/StudioPanel").then((m) => ({ default: m.StudioPanel })));

/** One boundary per overlay: a first-open chunk fetch must never blank the
 * rest of the canvas chrome, so each lazy overlay suspends alone. */
function Overlay({ children }: { children: React.ReactNode }) {
  return <Suspense fallback={null}>{children}</Suspense>;
}

const nodeTypes = {
  agent: AgentNode,
  orchestrator: OrchestratorNode,
  workspace: WorkspaceNode,
  web: WebNode,
  shape: ShapeNode,
  md: MdNode,
  panel: PanelNode,
  term: TermNode,
};
const edgeTypes = { delegation: DelegationEdge };

/** Keeps the zoom % readout fresh — Deska's bottom-right zoom %. */

/** Dashed cables tying pinned cards / obsidian notes to the panel they
 * were pinned from — border to border, only drawn when the straight line
 * crosses no other node or panel (Deska anchor notes, collision-aware). */
function AnchorCables({ nav }: { nav: string }) {
  const { flowToScreenPosition } = useReactFlow();
  useViewport();
  const anchors = useBoard((s) => s.anchors);
  const shapes = useBoard((s) => s.shapes);
  const positions = useBoard((s) => s.positions);
  const activeBoard = useBoard((s) => s.activeBoard);
  const lines: { x1: number; y1: number; x2: number; y2: number }[] = [];
  for (const [id, key] of Object.entries(anchors[activeBoard] ?? {})) {
    // Two anchor kinds: a panel key (draw only while that panel is open) or
    // `agent:<id>` — a note pinned next to an agent card, always drawn.
    let target: Rect | null = null;
    let skipSel = "";
    if (key.startsWith("agent:")) {
      const agentId = key.slice(6);
      const p = positions[agentId];
      if (!p) continue;
      const tl = flowToScreenPosition({ x: p.x, y: p.y });
      const br = flowToScreenPosition({ x: p.x + 340, y: p.y + 260 });
      target = { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y };
      skipSel = `[data-id="${agentId}"]`;
    } else {
      if (key !== nav) continue;
      const el = document.querySelector(`[data-panel="${key}"]`);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      target = { x: r.left, y: r.top, w: r.width, h: r.height };
      skipSel = `[data-panel="${key}"]`;
    }
    const sh = (shapes[activeBoard] ?? {})[id];
    let card: Rect | null = null;
    if (sh) {
      const tl = flowToScreenPosition({ x: sh.x, y: sh.y });
      const br = flowToScreenPosition({ x: sh.x + sh.w, y: sh.y + sh.h });
      card = { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y };
    } else if (positions[id]) {
      const tl = flowToScreenPosition({ x: positions[id].x, y: positions[id].y });
      const br = flowToScreenPosition({ x: positions[id].x + 340, y: positions[id].y + 260 });
      card = { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y };
    }
    if (!card) continue;
    const targetC = { x: target.x + target.w / 2, y: target.y + target.h / 2 };
    const cardC = { x: card.x + card.w / 2, y: card.y + card.h / 2 };
    const a = edgePoint(card, targetC);
    const b = edgePoint(target, cardC);
    // Draw only through free space — never across another node or panel.
    const obstacles = obstacleRects([`[data-id="${id}"]`, skipSel]);
    if (obstacles.some((o) => segmentHitsRect(a, b, o))) continue;
    lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }
  if (!lines.length) return null;
  return (
    <svg style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none", zIndex: 18 }}>
      {lines.map((l, i) => (
        <line key={i} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2}
          stroke="var(--cv-accent)" strokeWidth={1.5} strokeDasharray="6 5" opacity={0.8} strokeLinecap="round" />
      ))}
    </svg>
  );
}

function ViewportTracker() {
  const { zoom, x: vpX, y: vpY } = useViewport();
  const [winSize, setWinSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const onResize = () => setWinSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    // Spawn layout must use the actual canvas viewport. The window also
    // contains the fixed topbar/rails; treating those as canvas space placed
    // fresh cards underneath chrome and made them hard to select.
    const canvas = document.querySelector<HTMLElement>(".react-flow");
    const canvasBounds = canvas?.getBoundingClientRect() ?? { left: 0, top: 0, right: winSize.w, bottom: winSize.h };
    // React Flow intentionally spans behind the chrome. Reserve the topbar
    // strip so the first candidate row starts where cards can receive clicks.
    const topbarBottom = document.querySelector<HTMLElement>(".cv-topbar-fuse")?.getBoundingClientRect().bottom;
    const bounds = {
      left: canvasBounds.left,
      top: Math.max(canvasBounds.top, (topbarBottom ?? canvasBounds.top) + 24),
      right: canvasBounds.right,
      bottom: canvasBounds.bottom,
    };
    const viewportRect = {
      left: (bounds.left - vpX) / zoom,
      top: (bounds.top - vpY) / zoom,
      right: (bounds.right - vpX) / zoom,
      bottom: (bounds.bottom - vpY) / zoom,
    };
    useBoard.setState({ viewportRect });
  }, [vpX, vpY, zoom, winSize]);
  useEffect(() => {
    useBoard.setState({ zoomPct: Math.round(zoom * 100) });
  }, [zoom]);
  return null;
}

function Board() {
  countRender("Board");
  const agents = useBoard((s) => s.agents);
  const agentTasks = useBoard((s) => s.agentTasks);
  const liveEdges = useBoard((s) => s.edges);
  const workspaces = useBoard((s) => s.workspaces);
  const workspaceSizes = useBoard((s) => s.workspaceSizes);
  const agentSizes = useBoard((s) => s.agentSizes);
  const resizingAgents = useBoard((s) => s.resizingAgents);
  const positions = useBoard((s) => s.positions);
  const gatherMotion = useBoard((s) => s.gatherMotion);
  const moveNode = useBoard((s) => s.moveNode);
  const connected = useBoard((s) => s.connected);
  const canvasId = useBoard((s) => s.canvasId);
  const activeBoard = useBoard((s) => s.activeBoard);
  const approvals = useBoard((s) => s.approvals);
  const attention = useBoard((s) => s.attention);
  const webNodes = useBoard((s) => s.webNodes);
  const webNodeSizes = useBoard((s) => s.webNodeSizes);
  const orchSizes = useBoard((s) => s.orchSizes);
  const orchestrators = useBoard((s) => s.orchestrators);
  const shapes = useBoard((s) => s.shapes);
  const memoryCards = useBoard((s) => s.memoryCards);
  const moveShape = useBoard((s) => s.moveShape);
  const mdNodes = useBoard((s) => s.mdNodes);
  const mdNodeVaults = useBoard((s) => s.mdNodeVaults);
  const mdNodeSizes = useBoard((s) => s.mdNodeSizes);
  const panelNodes = useBoard((s) => s.panelNodes);
  const termNodes = useBoard((s) => s.termNodes);
  const cardZ = useBoard((s) => s.cardZ);
  const wiringFrom = useBoard((s) => s.wiringFrom);
  const digestOpen = useBoard((s) => s.digest != null);
  const studioOpen = useBoard((s) => s.studioDoc != null);
  const toggleWire = useBoard((s) => s.toggleWire);
  const setWiring = useBoard((s) => s.setWiring);
  const { screenToFlowPosition, fitView, getNodes, getZoom, zoomTo, setNodes, setCenter } = useReactFlow();

  // Full-canvas PNG export: render every node fitted into a fixed-size
  // bitmap — the "screenshot button" on the board.
  // Markup pencil — freehand strokes drawn over the canvas (screen coords),
  // baked into the PNG when a shot exports.
  const [pencil, setPencil] = useState(false);
  const [pencilColor, setPencilColor] = useState("#e8b25a");
  const pencilColors = [
    { name: "Gold", value: "#e8b25a" },
    { name: "Coral", value: "#ff7048" },
    { name: "Mint", value: "#58d6bd" },
    { name: "Blue", value: "#6ea8ff" },
    { name: "White", value: "#f4f1eb" },
  ];
  const [strokes, setStrokes] = useState<Array<Array<{ x: number; y: number }>>>([]);
  const [drawing, setDrawing] = useState<Array<{ x: number; y: number }> | null>(null);

  const composeShot = useCallback(
    async (dataUrl: string, viewport: { x: number; y: number; zoom: number }, name: string) => {
      const img = new Image();
      img.src = dataUrl;
      await img.decode();
      const cv = document.createElement("canvas");
      cv.width = img.width; cv.height = img.height;
      const ctx = cv.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      ctx.strokeStyle = pencilColor;
      ctx.lineWidth = 3;
      ctx.lineJoin = ctx.lineCap = "round";
      for (const st of strokes) {
        if (st.length < 2) continue;
        ctx.beginPath();
        const first = screenToFlowPosition({ x: st[0].x, y: st[0].y });
        ctx.moveTo(first.x * viewport.zoom + viewport.x, first.y * viewport.zoom + viewport.y);
        for (const p of st.slice(1)) {
          const flow = screenToFlowPosition({ x: p.x, y: p.y });
          ctx.lineTo(flow.x * viewport.zoom + viewport.x, flow.y * viewport.zoom + viewport.y);
        }
        ctx.stroke();
      }
      const a = document.createElement("a");
      a.download = name;
      a.href = cv.toDataURL("image/png");
      a.click();
    }, [strokes, pencilColor, screenToFlowPosition]);
  const shotCanvas = useCallback(async () => {
    const ns = getNodes();
    const bounds = getNodesBounds(ns);
    const w = Math.min(2400, Math.max(800, Math.ceil(bounds.width) + 240));
    const h = Math.min(2400, Math.max(600, Math.ceil(bounds.height) + 240));
    const vp = getViewportForBounds(bounds, w, h, 0.2, 2, 0.12);
    const el = document.querySelector<HTMLElement>(".react-flow__viewport");
    if (!el) return;
    const { toPng } = await import("html-to-image");
    const dataUrl = await toPng(el, {
      backgroundColor: "#0e0e10",
      width: w,
      height: h,
      style: {
        width: `${w}px`,
        height: `${h}px`,
        transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})`,
      },
    });
    void composeShot(dataUrl, vp, `canvas-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
  }, [getNodes, composeShot]);
  const viewCmdN = useBoard((s) => s.viewCmdN);
  useEffect(() => {
    if (viewCmdN > 0) {
      // Undo-gather keeps its outgoing region mounted for a short dissolve.
      // It is visual debris, not layout content — never let it participate
      // in the overview bounds or the camera zooms out to empty canvas.
      const leaving = useBoard.getState().leavingShapes;
      const nodes = getNodes().filter((n) => !leaving[n.id]);
      fitView({ ...(nodes.length ? { nodes } : {}), padding: 0.18, maxZoom: 1.1, duration: 180 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- getNodes reads the current RF store when the command fires
  }, [viewCmdN, fitView]);

  const zoomN = useBoard((s) => s.zoomN);
  useEffect(() => {
    if (zoomN.n > 0) zoomTo(getZoom() * (zoomN.dir > 0 ? 1.3 : 0.77), { duration: 160 });
  }, [zoomN, getZoom, zoomTo]);
  const chromeHidden = useBoard((s) => s.chromeHidden);
  const navRequest = useBoard((s) => s.navRequest);
  useEffect(() => {
    if (navRequest) setNav(navRequest.key);
  }, [navRequest]);
  const [openTerms, setOpenTerms] = useState<Array<{ id: string; name: string }>>([]);
  // Re-opening an already-open terminal raises it to the front instead of
  // doing nothing (later entries render on top).
  const openTerm = useCallback((t: { id: string; name: string }) =>
    setOpenTerms((ts) => {
      const rest = ts.filter((x) => x.id !== t.id);
      return rest.length === ts.length ? [...ts, t] : [...rest, t];
    }), []);
  const closeTerm = useCallback((id: string) => setOpenTerms((ts) => ts.filter((x) => x.id !== id)), []);
  const termRequest = useBoard((s) => s.termRequest);
  useEffect(() => {
    if (termRequest) openTerm({ id: termRequest.id, name: termRequest.name });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [termRequest]);
  const focusNode = useBoard((s) => s.focusNode);
  useEffect(() => {
    if (focusNode) {
      // Retry a few frames: a just-created panel node may take a tick to
      // register, and fitView on a missing node falls back to fitting all.
      let tries = 8;
      const attempt = () => {
        const n = getNodes().find((x) => x.id === focusNode.id);
        if (n) fitView({ nodes: [n], padding: 0.25, maxZoom: 1.2, duration: 300 });
        else if (--tries > 0) setTimeout(attempt, 40);
      };
      const t = setTimeout(attempt, 40);
      return () => clearTimeout(t);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNode]);
  const [delegateFrom, setDelegateFrom] = useState<{ from: string; at: { x: number; y: number } } | null>(null);
  const [nav, setNav] = useState("canvas");
  // Tool panels live on the canvas as nodes (Deska "Add to board"):
  // clicking a rail/topbar icon opens or focuses its card; re-clicking
  // closes it. Non-panel keys (canvas) behave as before.
  const navToggle = useCallback((k: string) => {
    // The zustand writes must NOT live inside a setNav updater: React runs
    // state updaters during Board's render (and twice in StrictMode), so a
    // store write there notifies subscribers — BottomDock among them — in
    // the middle of the render pass ("Cannot update a component while
    // rendering a different component"). navToggle is memoized for render
    // cost but keyed on `nav`, so event handlers still see the current value.
    if (nav === k) {
      useBoard.getState().closePanelNode(`panel-${k}`);
      setNav("canvas");
      return;
    }
    if (PANEL_DEFS[k]) {
      // openPanelNode focuses the card only when it already exists — a new
      // card keeps the placement we give it (inbox docks right, Deska-style).
      const b = useBoard.getState();
      if (!b.panelNodes[b.activeBoard]?.[`panel-${k}`]) {
        const def = PANEL_DEFS[k];
        const sx = k === "inbox" ? window.innerWidth - def.w - 24 : window.innerWidth * 0.42;
        const p = screenToFlowPosition({ x: sx, y: window.innerHeight * 0.1 });
        b.openPanelNode(k, p, { w: def.w, h: def.h });
      } else {
        b.requestFocus(`panel-${k}`);
      }
    }
    setNav(k);
  }, [nav, screenToFlowPosition]);
  const openFiles = useCallback(() => {
    const board = useBoard.getState();
    const id = "panel-files";
    if (board.panelNodes[board.activeBoard]?.[id]) {
      board.requestFocus(id);
    } else {
      const def = PANEL_DEFS.files;
      const x = Math.max(16, (window.innerWidth - def.w) / 2);
      const y = Math.max(96, Math.min(160, window.innerHeight * 0.18));
      board.openPanelNode("files", screenToFlowPosition({ x, y }), { w: def.w, h: def.h });
    }
    // Files is an open/focus action, never the rail's close-on-second-click toggle.
  }, [screenToFlowPosition]);
  const addPanelToBoard = useCallback((key: string) => {
    if (!PANEL_DEFS[key]) return;
    const def = PANEL_DEFS[key];
    const p = screenToFlowPosition({ x: Math.max(24, window.innerWidth * 0.38), y: Math.max(72, window.innerHeight * 0.22) });
    useBoard.getState().openPanelNode(key, p, { w: def.w, h: def.h });
    setNav("canvas");
  }, [screenToFlowPosition]);
  const [palette, setPalette] = useState(false);
  const edgeDetail = useBoard((s) => s.edgeDetail);
  const setEdgeDetail = useBoard((s) => s.setEdgeDetail);
  const [search, setSearch] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [cardMenu, setCardMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [paneMenu, setPaneMenu] = useState<{ x: number; y: number } | null>(null);
  const [shapeMenu, setShapeMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [mmSize, setMmSize] = useState(() => {
    try { return JSON.parse(localStorage.getItem("cv-minimap-size") ?? "null") ?? { w: 148, h: 96 }; }
    catch { return { w: 148, h: 96 }; }
  });
  const [sel, setSel] = useState<Array<{ id: string; x: number; y: number; w: number; h: number }>>([]);
  const approvedDeletes = useRef(new WeakMap<object, { board: string; canvasId: string | null; vaultDir: string; release: ReleaseVaultDrafts }>());
  const selRef = useRef(sel);
  selRef.current = sel;
  // React Flow can publish selection after internal node updates. Preserve the
  // selection array when its values did not change, or each callback rerenders
  // Board and re-triggers React Flow's selection effect indefinitely.
  const onSelectionChange = useCallback(({ nodes }: { nodes: Node<BoardNodeData>[] }) => {
    const next = nodes.map((n) => ({
      id: n.id,
      x: n.position.x,
      y: n.position.y,
      w: n.measured?.width ?? 460,
      h: n.measured?.height ?? 220,
    }));
    setSel((previous) =>
      previous.length === next.length && previous.every((item, i) => {
        const candidate = next[i];
        return item.id === candidate.id && item.x === candidate.x && item.y === candidate.y &&
          item.w === candidate.w && item.h === candidate.h;
      }) ? previous : next,
    );
  }, []);
  /** Deska "drop to place" ghost — dashed rect at the drop position
   * while a card is being dragged. */
  const [dragGhost, setDragGhost] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  // Region shot: marquee-select part of the canvas → PNG of just that area.
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [shotMode, setShotMode] = useState(false);
  const shotRegion = useCallback(async (r: { x1: number; y1: number; x2: number; y2: number }) => {
    const ns = getNodes();
    const vp = document.querySelector<HTMLElement>(".react-flow__viewport");
    if (!vp) return;
    // Intersect each node's rendered box with the marquee to capture it.
    const picked = ns.filter((n) => {
      const el = document.querySelector(`[data-id="${n.id}"]`);
      if (!el) return false;
      const b = el.getBoundingClientRect();
      return b.left < r.x2 && b.right > r.x1 && b.top < r.y2 && b.bottom > r.y1;
    });
    if (picked.length === 0) {
      useBoard.getState().notify("region shot — no nodes in the selected area");
      return;
    }
    const bounds = getNodesBounds(picked);
    const w = Math.min(2400, Math.max(400, Math.ceil(bounds.width) + 160));
    const h = Math.min(2400, Math.max(300, Math.ceil(bounds.height) + 160));
    const v = getViewportForBounds(bounds, w, h, 0.2, 2, 0.12);
    const { toPng } = await import("html-to-image");
    const dataUrl = await toPng(vp, {
      backgroundColor: "#0e0e10",
      width: w,
      height: h,
      style: { width: `${w}px`, height: `${h}px`, transform: `translate(${v.x}px, ${v.y}px) scale(${v.zoom})` },
    });
    void composeShot(dataUrl, v, `canvas-region-${Date.now()}.png`);
    useBoard.getState().notify(`region shot — ${picked.length} node(s)`);
  }, [getNodes, composeShot]);
  // Connect on load when a token is present — no manual "connect" click.
  useEffect(() => {
    useBoard.getState().connect("");
    const t = localStorage.getItem("cv-theme") ?? "obsidian";
    document.documentElement.dataset.theme = t;
  }, []);
  const reportedCanvas = useRef<string | null>(null);
  useEffect(() => {
    // The native snapshot has reached the mounted board by this commit.
    if (!isTauri() || !connected || !canvasId || reportedCanvas.current === canvasId) return;
    reportedCanvas.current = canvasId;
    void invoke("workspace_view_ready", { canvasId }).catch((error) => {
      console.error("Could not confirm that the workspace opened:", error);
    });
  }, [canvasId, connected]);
  useEffect(() => {
    if (!isTauri()) return;
    let mounted = true;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
      if (!mounted) return;
      const currentWindow = getCurrentWindow();
      return registerLiveAgentCloseGuard({
        subscribe: (handler) => currentWindow.onCloseRequested(handler),
        getAgentStatuses: () => Object.values(useBoard.getState().agents).map((agent) => agent.status),
        confirmClose: async (activeCount) => {
          const { confirm } = await import("@tauri-apps/plugin-dialog");
          return confirm(
            `You have ${activeCount} active agent terminal${activeCount === 1 ? "" : "s"}. Live sessions cannot be restored after Canvas restarts; transcripts and workspace files remain on disk. Close Canvas anyway?`,
            { title: "Active agent sessions", kind: "warning", okLabel: "Close Canvas", cancelLabel: "Keep open" },
          );
        },
        close: () => currentWindow.close(),
        drafts: {
          isDirty: hasDirtyWindowVaultDrafts,
          save: saveWindowVaultDrafts,
          onSaveFailed: () => useBoard.getState().notify("Window left open. Save or cancel your Vault drafts before closing."),
        },
      });
    }).then((stop) => {
      if (typeof stop !== "function") return;
      if (mounted) unlisten = stop;
      else stop();
    }).catch((error) => console.error("Could not install the active-agent close warning:", error));
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasDirtyWindowVaultDrafts()) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inCodeEditor = !!target?.closest?.(".cm-editor");
      if (inCodeEditor && (e.metaKey || e.ctrlKey) && (
        e.key.toLowerCase() === "f" || (e.shiftKey && e.key.toLowerCase() === "k")
      )) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setSearch((s) => !s);
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void shotCanvas();
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "a") {
        e.preventDefault();
        setShotMode((m) => !m);
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setPencil((m) => !m);
      } else if (e.key === "Escape" && pencil) {
        setDrawing(null);
        setPencil(false);
      } else if (e.key === "Escape" && shotMode) {
        setShotMode(false);
      } else if ((e.metaKey || e.ctrlKey) && e.key === "`") {
        // Pop the selected agent's terminal out as a canvas card, or put an
        // existing card back into the drawer — one keystroke both ways.
        e.preventDefault();
        const st = useBoard.getState();
        const boardId = st.activeBoard ?? "main";
        const selIds = selRef.current.map((s) => s.id);
        const agentId =
          selIds.find((id) => st.agents[id]) ??
          selIds.find((id) => id.startsWith("term-"))?.slice(5);
        if (agentId) {
          const termId = `term-${agentId}`;
          if (st.termNodes[boardId]?.[termId]) {
            st.closeTermNode(termId);
            const a = st.agents[agentId];
            openTerm({ id: agentId, name: a?.name ?? "terminal" });
          } else {
            st.openTermNode(agentId);
          }
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
        // Duplicate the selected agent — same CLI, offset +60/+60.
        e.preventDefault();
        const st = useBoard.getState();
        const agentId = selRef.current.map((s) => s.id).find((id) => st.agents[id]);
        if (agentId) {
          const a = st.agents[agentId];
          const p = st.positions[agentId];
          if (p) st.setPendingSpawnPos({ x: p.x + 60, y: p.y + 60 });
          st.spawn(a.name, a.command ?? "bash", a.workspace_id ?? undefined, a.permission);
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        const t = e.target as HTMLElement;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
        e.preventDefault();
        const st = useBoard.getState();
        // Gather is one atomic layout operation even though it moves many
        // cards. Cmd+Z should reverse the grouping first, not minesweep the
        // user's older one-card move history.
        if (st.lastGather) st.undoGather();
        else st.undoMove();
      } else if ((e.metaKey || e.ctrlKey) && /^[1-9]$/.test(e.key)) {
        e.preventDefault();
        const st = useBoard.getState();
        const id = Object.keys(st.boards)[Number(e.key) - 1];
        if (id) st.setActiveBoard(id);
      } else if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        const t = e.target as HTMLElement;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
        if (e.key === "f") {
          e.preventDefault();
          fitView({ padding: 0.2, duration: 300 });
        } else if (e.key === "?") {
          e.preventDefault();
          setPalette(true);
        } else if (e.key === "1") {
          e.preventDefault();
          zoomTo(1, { duration: 300 });
        } else if (e.key === "t") {
          e.preventDefault();
          useBoard.getState().gatherLoose();
        } else if (e.key === "Backspace" || e.key === "Delete") {
          // Close selected tool/terminal cards. Agents are excluded — they
          // need the explicit kill confirm, never a bare Delete.
          const b = useBoard.getState();
          for (const s of selRef.current) {
            if (s.id.startsWith("panel-")) {
              if (b.panelNodes[b.activeBoard]?.[s.id]?.panel === "vault") continue;
              b.closePanelNode(s.id);
            }
            else if (s.id.startsWith("term-")) b.closeTermNode(s.id);
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pencil, shotMode]);

  const motionClassFor = (id: string) => gatherMotion?.ids.includes(id) ? " cv-gather-motion" : "";
  const baseNodes = useMemo<Node<BoardNodeData>[]>(() => {
    countRender("baseNodesCompute");
    const fallbackWorkspaceAgents = Object.values(agents).filter((a) => (a.board_id ?? "main") === activeBoard && a.workspace_id && !positions[a.id]);
    const wsFallbackCount = new Map<string, number>();
    for (const a of fallbackWorkspaceAgents) wsFallbackCount.set(a.workspace_id!, (wsFallbackCount.get(a.workspace_id!) ?? 0) + 1);
    const wsNodes: Node<BoardNodeData>[] = Object.values(workspaces)
      .filter((w) => (w.board_id ?? "main") === activeBoard)
      .map((w) => ({
      id: w.id,
      type: "workspace" as const,
      deletable: false,
      position: positions[w.id] ?? { x: 60, y: 60 },
      style: {
        width: workspaceSizes[w.id]?.w ?? 900,
        height: Math.max(workspaceSizes[w.id]?.h ?? 540, 100 + (wsFallbackCount.get(w.id) ?? 0) * (DEFAULT_AGENT_CARD_SIZE.h + AGENT_CARD_GAP)),
      },
      className: "cv-workspace-node",
      data: { kind: "workspace" as const, name: w.name, repo: w.repo },
    }));
    // Nodes taking part in an in-flight delegation glow orange — the
    // "talking to the orchestrator" cue.
    const inFlight = new Set(
      Object.values(liveEdges)
        .filter((e) => e.state === "delegated")
        .flatMap((e) => [e.from, e.to]),
    );
    // Delegation edges survive reconnects and carry the original assignment,
    // so agent cards can show the task even before the first PTY activity line.
    const delegatedTaskByAgent = new Map<string, { task: string; createdAt: string }>();
    for (const edge of Object.values(liveEdges)) {
      if (!edge.task.trim()) continue;
      const current = delegatedTaskByAgent.get(edge.to);
      const createdAt = edge.created_at ?? "";
      if (!current || createdAt >= current.createdAt) {
        delegatedTaskByAgent.set(edge.to, { task: edge.task, createdAt });
      }
    }
    const boardAgents = orderedAgents(
      Object.values(agents).filter((a) => (a.board_id ?? "main") === activeBoard),
    );
    const looseAgents = boardAgents.filter((a) => !a.workspace_id);
    const explicitLoose = looseAgents.filter((a) => positions[a.id]);
    const missingLoose = looseAgents.filter((a) => !positions[a.id]);
    const looseFallbacks = getAgentSpawnPositions(
      missingLoose.length,
      useBoard.getState().viewportRect,
      explicitLoose.map((a) => ({ ...positions[a.id], w: agentSizes[a.id]?.w ?? DEFAULT_AGENT_CARD_SIZE.w, h: agentSizes[a.id]?.h ?? DEFAULT_AGENT_CARD_SIZE.h })),
    );
    const looseFallbackById = new Map(missingLoose.map((a, index) => [a.id, looseFallbacks[index]]));
    const workspaceFallbackById = new Map<string, { x: number; y: number }>();
    const workspaceOffsets = new Map<string, number>();
    for (const a of boardAgents) {
      if (!a.workspace_id || positions[a.id]) continue;
      const offset = workspaceOffsets.get(a.workspace_id) ?? 0;
      workspaceFallbackById.set(a.id, { x: 24, y: 64 + offset * (DEFAULT_AGENT_CARD_SIZE.h + AGENT_CARD_GAP) });
      workspaceOffsets.set(a.workspace_id, offset + 1);
    }
    let i = 0;
    const live = boardAgents
      .map((a) => {
      const ws = a.workspace_id ? workspaces[a.workspace_id] : undefined;
      const position = positions[a.id] ??
        (ws
          ? (workspaceFallbackById.get(a.id) ?? { x: 24, y: 64 })
          : (positions[a.id] ?? looseFallbackById.get(a.id) ?? { x: 24, y: 64 }));
      i += 1;
      const csz = agentSizes[a.id];
      return {
        id: a.id,
        type: "agent" as const,
      deletable: false,
        position,
        ...(csz ? { style: { width: csz.w, ...(csz.h ? { height: csz.h } : {}) } } : {}),
        ...(ws ? { parentId: ws.id, extent: "parent" as const } : {}),
        zIndex: cardZ[a.id] ?? 0,
        className: motionClassFor(a.id).trim() || undefined,
        data: {
          kind: "agent" as const,
          runtime_connection: a.runtime_connection,
          id: a.id,
          name: a.name,
          termNo: i,
          cli: (a.command ?? "bash").split(/\s+/)[0].toLowerCase(),
          permission: a.permission,
          task: delegatedTaskByAgent.get(a.id)?.task ?? agentTasks[a.id],
          accountLabel: a.account_label ?? undefined,
          delegating: inFlight.has(a.id),
          files: a.files,
          paths: a.paths,
          status: a.runtime_connection === "unavailable" ? ("idle" as const) : a.status === "exited"
            ? ("done" as const)
            : a.paused
              ? ("paused" as const)
            : attention[a.id]
              ? ("blocked" as const)
              : a.status,
          statusSource: a.status === "exited" || a.paused
            ? "process"
            : attention[a.id] || a.status === "blocked" || a.status === "done"
              ? "canvas"
              : a.statusSource,
          pendingApproval: approvals[a.id],
          branch: a.branch,
          restored: a.restored,
        },
      };
    });
    // Mock board only renders in offline/demo mode — with a daemon the
    // canvas shows reality, not fixtures.
    const webNs: Node<BoardNodeData>[] = Object.entries(webNodes[activeBoard] ?? {}).map(
      ([id, url]) => ({
        id,
        type: "web" as const,
        deletable: true,
        position: positions[id] ?? { x: 600, y: 120 },
        style: { width: webNodeSizes[`${activeBoard}:${id}`]?.w ?? 520, height: webNodeSizes[`${activeBoard}:${id}`]?.h ?? 340 },
        zIndex: cardZ[id] ?? 0,
        className: motionClassFor(id).trim() || undefined,
        data: { kind: "web" as const, url },
      }),
    );
    // Orchestrator cards live in the store (client-side, per board).
    const orchNs: Node<BoardNodeData>[] = Object.entries(orchestrators)
      .filter(([, o]) => o.board === activeBoard)
      .map(([id, o]) => ({
        id,
        type: "orchestrator" as const,
      deletable: false,
        position: positions[id] ?? { x: 420, y: 80 },
        style: { width: orchSizes[`${activeBoard}:${id}`]?.w ?? 292, height: orchSizes[`${activeBoard}:${id}`]?.h ?? 190 },
        zIndex: cardZ[id] ?? 0,
        className: motionClassFor(id).trim() || undefined,
        data: {
          kind: "orchestrator" as const,
          id,
          name: o.name,
          delegations:
            o.wired.length +
            Object.values(liveEdges).filter((e) => e.from === id).length,
        },
      }));
    const shapeNs: Node<BoardNodeData>[] = Object.values(shapes[activeBoard] ?? {}).map((s) => ({
      id: s.id,
      type: "shape" as const,
      deletable: true,
      position: { x: s.x, y: s.y },
      style: { width: s.w, height: s.h },
      zIndex: cardZ[s.id] ?? 0,
      data: { kind: "shape" as const, shape: s },
    }));
    const mdNs: Node<BoardNodeData>[] = Object.entries(mdNodes[activeBoard] ?? {}).map(
      ([id, path]) => ({
        id,
        type: "md" as const,
        deletable: true,
        position: positions[id] ?? { x: 640, y: 160 },
        style: { width: (mdNodeSizes[`${activeBoard}:${id}`] ?? mdNodeSizes[id])?.w ?? 340, height: (mdNodeSizes[`${activeBoard}:${id}`] ?? mdNodeSizes[id])?.h ?? 260 },
        zIndex: cardZ[id] ?? 0,
        className: motionClassFor(id).trim() || undefined,
        data: { kind: "md" as const, id, path, vaultDir: mdNodeVaults[activeBoard]?.[id] },
      }),
    );
    const panelNs: Node<BoardNodeData>[] = Object.entries(panelNodes[activeBoard] ?? {}).map(
      ([id, n]) => ({
        id,
        type: "panel" as const,
        deletable: true,
        position: { x: n.x, y: n.y },
        style: { width: n.w, height: n.h },
        draggable: !n.locked,
        zIndex: cardZ[id] ?? 0,
        className: motionClassFor(id).trim() || undefined,
        data: { kind: "panel" as const, id },
      }),
    );
    const termNs: Node<BoardNodeData>[] = Object.entries(termNodes[activeBoard] ?? {}).map(
      ([id, n]) => ({
        id,
        type: "term" as const,
        position: { x: n.x, y: n.y },
        style: { width: n.w, height: n.h },
        draggable: !n.locked,
        zIndex: cardZ[id] ?? 0,
        className: motionClassFor(id).trim() || undefined,
        data: { kind: "term" as const, id },
      }),
    );
    // Demo mock only when the daemon was never connected AND there's no
    // persisted state — a transient disconnect keeps the real board.
    const useMock = shouldShowOfflineDemo(isTauri(), connected, Object.keys(agents).length);
    // The demo fixture orchestrator is a resizable canvas window like any
    // other — without this the resize writes sizes nothing reads and the
    // card snaps back on release.
    const demoNs = initialNodes.map((n) =>
      n.type === "orchestrator"
        ? {
            ...n,
            // A left/top-edge resize moves the origin too — positions holds
            // it, the fixture's static x/y would snap the dragged edge back.
            position: positions[n.id] ?? n.position,
            style: { width: orchSizes[`${activeBoard}:${n.id}`]?.w ?? 292, height: orchSizes[`${activeBoard}:${n.id}`]?.h ?? 190 },
          }
        : n,
    );
    return useMock
      ? [...demoNs, ...shapeNs, ...mdNs, ...webNs, ...live, ...orchNs, ...panelNs, ...termNs]
      : [...wsNodes, ...shapeNs, ...mdNs, ...webNs, ...live, ...orchNs, ...panelNs, ...termNs];
  }, [agents, agentTasks, positions, connected, workspaces, workspaceSizes, approvals, attention, activeBoard, webNodes, webNodeSizes, orchSizes, orchestrators, liveEdges, shapes, mdNodes, mdNodeVaults, mdNodeSizes, panelNodes, termNodes, cardZ, agentSizes, gatherMotion]);

  // First-run canvas: connected to the daemon and not a single card on this
  // board — no agents, workspaces, panels, notes or shapes. Offline/demo never
  // qualifies (the mock board fills it), and a transient disconnect keeps
  // whatever the board already had.
  const boardEmpty = connected === true && baseNodes.length === 0;

  // Controlled React Flow needs change application for selection and drag to
  // stick. rfNodes is the rendered array: baseNodes is re-derived from the
  // store, then merged over rfNodes so each node's `selected`/`dragging` flags
  // (and in-flight drag position) survive every store re-render.
  const [rfNodes, setRfNodes] = useNodesState<Node<BoardNodeData>>(baseNodes);
  // Node identity cache: baseNodes rebuilds every node object on each store
  // write (activity flushes every 400ms while agents output), which made
  // React Flow re-render the whole canvas. Reuse the previous object when
  // the node's defining inputs are unchanged so unchanged cards don't
  // re-render. React Flow also adds runtime fields (`measured`, selection and
  // drag flags); strip those before comparing input signatures.
  const nodeInputSig = (n: Node<BoardNodeData>) => {
    const { selected: _selected, dragging: _dragging, measured: _measured, ...input } = n;
    return JSON.stringify(input);
  };
  const nodeSigCache = useRef(new Map<string, { sig: string; node: Node<BoardNodeData> }>());
  useEffect(() => {
    setRfNodes((prev) => {
      const byId = new Map(prev.map((n) => [n.id, n]));
      const out = baseNodes.map((b) => {
        const sig = nodeInputSig(b);
        const cached = nodeSigCache.current.get(b.id);
        let base = b;
        if (cached?.sig === sig) base = cached.node;
        else nodeSigCache.current.set(b.id, { sig, node: b });
        const p = byId.get(b.id);
        if (!p) return base;
        if (p.dragging && activeDrags.current.has(b.id)) {
          return { ...base, selected: p.selected, dragging: true, position: p.position };
        }
        // Reuse the previous node only while its geometry still matches the
        // store-derived node. A maximize/restore can update the store before
        // React Flow has flushed its measured position and size; blindly
        // reusing that stale object leaves restored cards at viewport size.
        const hasControlledCardGeometry = /^(panel|term)-/.test(b.id) || (b.type === "agent" && !resizingAgents[b.id]);
        const geometryMatches = !hasControlledCardGeometry || (
          p.position.x === base.position.x &&
          p.position.y === base.position.y &&
          p.style?.width === base.style?.width &&
          p.style?.height === base.style?.height
        );
        // A sig match alone is not enough: React can run this functional
        // update twice before the first result commits (StrictMode/batched
        // store writes), with `p` still being the previous render's node.
        // Verify the previous node's own inputs too, otherwise class-only
        // updates (gather motion cleanup) can be swallowed indefinitely.
        if (cached?.sig === sig && geometryMatches && nodeInputSig(p) === sig) {
          countRender("nodeSyncReused");
          return p;
        }
        countRender("nodeSyncRebuilt");
        return { ...base, selected: p.selected, dragging: p.dragging };
      });
      const alive = new Set(baseNodes.map((n) => n.id));
      for (const k of nodeSigCache.current.keys()) {
        if (!alive.has(k)) nodeSigCache.current.delete(k);
      }
      return out;
    });
  }, [baseNodes, resizingAgents, setRfNodes]);
  // Drag lifecycle we track ourselves: React Flow's `dragging` flag can
  // get stuck when the window loses focus mid-drag (alt-tab, mouse
  // released outside the window) — the mouseup never reaches it and the
  // flag never clears, after which the store→RF sync above would ignore
  // every store position for that node forever (dock, gather, undo and
  // spawn placement silently no-op on it). The sync trusts in-flight
  // positions only for ids in this set; a blur rescue commits whatever
  // position the card is at and clears both the set and the flags.
  const activeDrags = useRef(new Set<string>());
  useEffect(() => {
    const rescue = () => {
      if (!activeDrags.current.size) return;
      const ids = new Set(activeDrags.current);
      activeDrags.current.clear();
      // Store writes stay OUT of the setRfNodes updater — updaters execute
      // during Board's render pass, and a zustand write there mid-render is
      // exactly the pattern React warns about. Positions are read
      // imperatively instead; only the flag cleanup stays in the updater,
      // and it is pure.
      const st = useBoard.getState();
      for (const n of getNodes()) {
        if (!ids.has(n.id)) continue;
        const { x, y } = n.position;
        if (n.id.startsWith("shape-")) st.moveShape(n.id, x, y);
        else if (n.id.startsWith("panel-")) st.movePanelNode(n.id, x, y);
        else if (n.id.startsWith("term-")) st.moveTermNode(n.id, x, y);
        else st.moveNode(n.id, x, y);
      }
      setRfNodes((ns) => ns.map((n) => (ids.has(n.id) ? { ...n, dragging: false } : n)));
    };
    window.addEventListener("blur", rescue);
    return () => window.removeEventListener("blur", rescue);
  }, [setRfNodes, getNodes]);

  const onNodesChange = useCallback(
    (changes: NodeChange<Node<BoardNodeData>>[]) =>
      setRfNodes((ns) => applyNodeChanges(changes, ns)),
    [setRfNodes],
  );

  const raiseWindow = (node: Node, preserveOrder = false) => {
    // Keep the active window above its siblings and floating rails. Every
    // canvas window shares one persistent z-order regardless of its content.
    if (!preserveOrder && ["agent", "orchestrator", "shape", "panel", "term", "web", "md"].includes(node.type ?? "")) {
      useBoard.getState().bringCardToFront(node.id);
    }
  };

  const onNodeClick: NodeMouseHandler = (e, node) => {
    // Shift+click is multi-select — don't change the visual stacking order.
    if (e.shiftKey) return;
    raiseWindow(node);
    // In Connect mode a click on an agent card wires/unwires it to the
    // orchestrator. Otherwise React Flow keeps the click as pure selection.
    if (wiringFrom && agents[node.id]) {
      toggleWire(wiringFrom, node.id);
      return;
    }
    // Click selects the card — nothing more. Opening a terminal is
    // double-click (expands in place) or the card's own buttons; the
    // bottom-right drawer never appears as a confusing duplicate.
  };

  // Double-click opens an agent's terminal; single click remains selection.
  // A pinned card's double-click also reopens the panel it was pinned from.
  const onNodeDoubleClick: NodeMouseHandler = (_, node) => {
    const sh = shapes[activeBoard ?? "main"]?.[node.id];
    if (sh?.kind === "pin" && sh.anchor) {
      useBoard.getState().requestNav(sh.anchor);
    }
    // Double-click an agent card expands its terminal IN PLACE — popped out
    // as a full canvas card instead of the bottom-right drawer duplicate.
    const termId = `term-${node.id}`;
    const termExists = !!useBoard.getState().termNodes[activeBoard ?? "main"]?.[termId];
    if (agents[node.id]) {
      if (termExists) {
        // Already expanded — focus THAT card instead of zooming the agent
        // and leaving the terminal offscreen.
        useBoard.getState().requestFocus(termId);
        return;
      }
      useBoard.getState().openTermNode(node.id);
      // Close the drawer copy — the canvas card replaces it, same as the
      // drawer's own pop-out button does.
      setOpenTerms((ts) => ts.filter((t) => t.id !== node.id));
    }
    fitView({ nodes: [{ id: node.id }], padding: 0.9, maxZoom: 1.4, duration: 300 });
  };

  const onNodeContextMenu: NodeMouseHandler = (ev, node) => {
    ev.preventDefault();
    // Deska-style window menu on canvas cards (panels + popped-out terms).
    if (/^(panel|term)-/.test(node.id)) {
      setCardMenu({ x: ev.clientX, y: ev.clientY, id: node.id });
      return;
    }
    if (node.id.startsWith("shape-")) {
      setShapeMenu({ x: ev.clientX, y: ev.clientY, id: node.id });
      return;
    }
    const id = node.id;
    if (!agents[id] && !workspaces[id]) return;
    setMenu({ x: ev.clientX, y: ev.clientY, id });
  };

  // Alignment snap (opt-in, invisible): when the snapAlign mode is on, a
  // dropped card magnetically aligns to another visible card's edge/center
  // within 4px — weak on purpose, so any placement further away lands
  // exactly where the pointer lets go. No guide lines are ever drawn.
  const SNAP = 4;
  const snapFor = (node: { id: string; position: { x: number; y: number }; measured?: { width?: number; height?: number } }) => {
    const w = node.measured?.width ?? 240;
    const h = node.measured?.height ?? 120;
    const selfX = [node.position.x, node.position.x + w / 2, node.position.x + w];
    const selfY = [node.position.y, node.position.y + h / 2, node.position.y + h];
    let dx = 0, dy = 0, bestX = SNAP + 1, bestY = SNAP + 1;
    for (const o of getNodes()) {
      if (o.id === node.id) continue;
      const ow = o.measured?.width ?? 240;
      const oh = o.measured?.height ?? 120;
      for (const tx of [o.position.x, o.position.x + ow / 2, o.position.x + ow]) {
        for (const sx of selfX) {
          const d = Math.abs(tx - sx);
          if (d <= SNAP && d < bestX) { bestX = d; dx = tx - sx; }
        }
      }
      for (const ty of [o.position.y, o.position.y + oh / 2, o.position.y + oh]) {
        for (const sy of selfY) {
          const d = Math.abs(ty - sy);
          if (d <= SNAP && d < bestY) { bestY = d; dy = ty - sy; }
        }
      }
    }
    return { dx: bestX <= SNAP ? dx : 0, dy: bestY <= SNAP ? dy : 0 };
  };
  const onNodeDrag: OnNodeDrag = (_, node) => {
    setDragGhost({
      x: node.position.x,
      y: node.position.y,
      w: node.measured?.width ?? 200,
      h: node.measured?.height ?? 90,
    });
  };

  // OS drag & drop — a file dropped on the canvas becomes a markdown card:
  // .md keeps its text, images embed as data URLs, anything else is a
  // name + size stub. Written into the vault and pinned at the drop point.
  const onCanvasDrop = useCallback(async (e: React.DragEvent) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    const { vaultDir: dir, canvasId, activeBoard } = useBoard.getState();
    if (!dir) {
      useBoard.getState().notify("drop needs a mounted vault — open the Obsidian panel first");
      return;
    }
    const dropDestination = () => {
      const state = useBoard.getState();
      if (state.vaultDir === dir && state.canvasId === canvasId && state.activeBoard === activeBoard) return state;
      state.notify("Drop stopped: the vault, canvas, or board changed.");
      return null;
    };
    const pt = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const fmtSize = (b: number) =>
      b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`;
    const read = (f: File, as: "text" | "data") =>
      new Promise<string>((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(r.result as string);
        r.onerror = () => rej(r.error);
        if (as === "text") r.readAsText(f); else r.readAsDataURL(f);
      });
    const files = Array.from(e.dataTransfer.files);
    const createdPaths = new Set<string>();
    for (const [fi, f] of files.entries()) {
      const safe = f.name.replace(/[\\:*?"<>|\[\]]/g, "-").replace(/\.md$/i, "");
      let body: string;
      try {
        if (f.name.toLowerCase().endsWith(".md") || f.type === "text/markdown") {
          body = await read(f, "text");
        } else if (f.type.startsWith("image/") && f.size <= 3 * 1024 * 1024) {
          body = `# ${f.name}\n\n![${safe}](${await read(f, "data")})\n`;
        } else {
          body = `# ${f.name}\n\nDropped file — ${fmtSize(f.size)}${f.type ? `, ${f.type}` : ""}.\n`;
        }
      } catch {
        body = `# ${f.name}\n\nDropped file — contents could not be read.\n`;
      }
      const destination = dropDestination();
      if (!destination) return;
      let path = `${safe}.md`;
      const existing = new Set([...createdPaths, ...destination.vaultEntries.map((e) => e.toLowerCase())]);
      for (let n = 2; existing.has(path.toLowerCase()); n++) path = `${safe}-${n}.md`;
      const confirmed = await destination.vaultWrite(path, body, undefined, true, dir);
      const current = dropDestination();
      if (!current) return;
      if (confirmed) {
        createdPaths.add(path.toLowerCase());
        current.mdNodeAdd(path, undefined, { x: pt.x + fi * 28, y: pt.y + fi * 28 });
      }
    }
  }, [screenToFlowPosition]);


  const onNodeDragStart: OnNodeDrag = (event, node, nodes) => {
    // Dragging a window activates it just like clicking. Keep the relative
    // order of a group intact, including Shift-initiated selection drags.
    raiseWindow(node, nodes.length > 1 || ("shiftKey" in event && event.shiftKey));
    // Multi-select drags move every selected card — track them all, or a
    // blur rescue (and the sync effect's in-flight trust) covers only the
    // primary card and the rest snap back mid-drag.
    for (const n of nodes?.length ? nodes : [node]) activeDrags.current.add(n.id);
  };

  const onNodeDragStop: OnNodeDrag = (event, node, nodes) => {
    const dragged = nodes?.length ? nodes : [node];
    // A drag the blur rescue already committed must not write back when
    // React Flow's zombie drag completes on the next mouseup — it would
    // overwrite the rescued position with wherever the pointer happened
    // to be.
    const tracked = activeDrags.current.has(node.id);
    for (const n of dragged) activeDrags.current.delete(n.id);
    if (!tracked) {
      setDragGhost(null);
      return;
    }
    // Deska-style: dropping a card on a board tab moves it there.
    setDragGhost(null);
    const pt =
      "changedTouches" in event && event.changedTouches.length
        ? event.changedTouches[0]
        : (event as MouseEvent);
    // The dragged card itself is under the cursor at drop time — walk the
    // stack past every .react-flow__node until something else is hit.
    const target = document
      .elementsFromPoint(pt.clientX, pt.clientY)
      .filter((el) => !el.closest(".react-flow__node"))
      .map((el) => el.closest("[data-board-tab]")?.getAttribute("data-board-tab"))
      .find(Boolean);
    if (target) {
      // A group drop moves every dragged card to the tab — moving only
      // the grabbed one splits the group across boards.
      let movedAny = false;
      // moveCardToBoard switches the active board as a side effect —
      // capture it once or every local card after the first fails the
      // check and stays behind.
      const srcBoard = useBoard.getState().activeBoard;
      for (const n of dragged) {
        const a = agents[n.id] ?? workspaces[n.id];
        if (a) {
          if (target !== (a.board_id ?? "main")) {
            useBoard.getState().moveToBoard(n.id, target);
            movedAny = true;
          }
        } else if (/^(term|panel|shape|md|web|orch)-/.test(n.id)) {
          if (target !== srcBoard) {
            useBoard.getState().moveCardToBoard(n.id, target);
            movedAny = true;
          }
        }
      }
      if (movedAny) return;
    }
    // Snap is opt-in (settings → alignment snap, default off): when off
    // the drop lands exactly where the pointer lets go.
    const s0 = useBoard.getState().snapAlign ? snapFor(node) : { dx: 0, dy: 0 };
    // Every card in a multi-select drag lands with the same snap delta —
    // writing back only the primary used to lose the others' positions.
    for (const n of dragged) {
      const x = n.position.x + s0.dx;
      const y = n.position.y + s0.dy;
      if (n.id.startsWith("shape-")) {
        moveShape(n.id, x, y);
      } else if (n.id.startsWith("panel-")) {
        useBoard.getState().movePanelNode(n.id, x, y);
      } else if (n.id.startsWith("term-")) {
        useBoard.getState().moveTermNode(n.id, x, y);
      } else if (agents[n.id] || workspaces[n.id] || n.id.startsWith("web-") || n.id.startsWith("orch-") || n.id.startsWith("md-")) {
        moveNode(n.id, x, y);
      }
    }
  };

  // Drag a source handle onto empty canvas → delegate dialog. Dropping on
  // a node is reserved (incomplete connections are simply discarded).
  const onConnectEnd = (event: MouseEvent | TouchEvent, connectionState: FinalConnectionState) => {
    const from = connectionState.fromNode?.id;
    if (!from || !agents[from]) return;
    if (connectionState.isValid || connectionState.toNode) return;
    const { clientX, clientY } = "changedTouches" in event ? event.changedTouches[0] : event;
    setDelegateFrom({ from, at: screenToFlowPosition({ x: clientX, y: clientY }) });
  };

  const edges = useMemo(() => {
    if (!connected && Object.keys(agents).length === 0) return initialEdges;
    // An edge is visible when its delegating node is on this board.
    const delegEdges = Object.values(liveEdges)
      .filter(
        (e) =>
          (agents[e.from]?.board_id ??
            orchestrators[e.from]?.board ??
            agents[e.to]?.board_id ??
            "main") === activeBoard,
      )
      .map((e) => ({
      id: e.id,
      source: e.from,
      target: e.to,
      type: "delegation" as const,
      data: { state: e.state, task: e.task, result: e.result, files: e.files },
    }));
    // Orchestrator wiring: an orange bezier from each wired console into
    // the card — same cable look as a delegation in flight.
    const wireEdges = Object.entries(orchestrators)
      .filter(([, o]) => o.board === activeBoard)
      .flatMap(([oid, o]) =>
        o.wired
          .filter((aid) => agents[aid])
          .map((aid) => ({
            id: `wire-${oid}-${aid}`,
            source: aid,
            target: oid,
            type: "delegation" as const,
            data: { state: "delegated" as const },
          })),
      );
    // A thin dashed thread from each agent card to its popped-out
    // terminal card — shows ownership at a glance.
    const termOwnEdges = Object.keys(termNodes[activeBoard] ?? {})
      .filter((id) => agents[id.slice(5)])
      .map((id) => ({
        id: `own-${id}`,
        source: id.slice(5),
        target: id,
        type: "default" as const,
        style: { stroke: "var(--cv-accent)", strokeDasharray: "4 6", strokeWidth: 1.5, opacity: 0.85 },
        animated: false,
        selectable: false,
      }));
    // Memory pins keep a stable scope/card anchor. Their cables are derived
    // from the card's explicit console targets, separately from delegation
    // edges so changing memory scope can never start or route an agent task.
    const memoryEdges = Object.values(shapes[activeBoard] ?? {}).flatMap((shape) => {
      const parts = shape.anchor?.split(":") ?? [];
      if (parts[0] !== "memory" || parts.length < 3) return [];
      const scope = parts[1];
      const cardId = parts.slice(2).join(":");
      const card = memoryCards[scope]?.find((item) => item.card_id === cardId);
      if (!card) return [];
      return card.targets
        .map((targetId) => {
          const isGroup = targetId.startsWith("group:");
          const targetNodeId = isGroup ? targetId.slice("group:".length) : agents[targetId] ? targetId : `term-${targetId}`;
          return { targetId, targetNodeId, isGroup };
        })
        .filter(({ targetNodeId, isGroup }) => isGroup
          ? orchestrators[targetNodeId]?.board === activeBoard
          : agents[targetNodeId] || termNodes[activeBoard]?.[targetNodeId])
        .map(({ targetId, targetNodeId }) => ({
          id: `memory-${shape.id}-${targetId}`,
          source: shape.id,
          sourceHandle: "memory-out",
          target: targetNodeId,
          type: "default" as const,
          style: { stroke: "#a98af0", strokeDasharray: "3 5", strokeWidth: 1.7, opacity: 0.9 },
          selectable: false,
          animated: false,
        }));
    });
    return [...delegEdges, ...wireEdges, ...termOwnEdges, ...memoryEdges];
  }, [connected, liveEdges, agents, activeBoard, orchestrators, termNodes, shapes, memoryCards]);

  const panelActions = useMemo(() => ({ openTerm, openEdgeDetail: setEdgeDetail }), [openTerm, setEdgeDetail]);
  const topbarTools = useMemo(() => ({
    onDigest: () => useBoard.getState().digestNow(),
    onShot: () => void shotCanvas(),
    onStudio: () => useBoard.getState().studioDocNow(),
    onDraw: () => setPencil((m) => !m),
    onRegion: () => setShotMode((m) => !m),
    onAddToBoard: addPanelToBoard,
    drawOn: pencil,
    regionOn: shotMode,
  }), [shotCanvas, addPanelToBoard, pencil, shotMode]);

  return (
    <PanelActionsCtx.Provider value={panelActions}>
    <div className="relative h-full w-full">
      {!chromeHidden && (
        <>
          <NavRail
            active={nav}
            onSelect={navToggle}
          />
          <RightRail />
          <BottomDock
            active={nav}
            onSelect={navToggle}
            onOpenFiles={openFiles}
          />
          <Topbar
            nav={nav}
            onNav={navToggle}
            tools={topbarTools}
          />
        </>
      )}
      {chromeHidden && (
        <button
          className="glass-pill"
          onClick={() => useBoard.getState().toggleChrome()}
          title="Show panels and menus"
          style={{
            position: "absolute",
            left: 14,
            // Clear the overlay-titlebar traffic lights on macOS/Tauri.
            top: isTauri() ? 52 : 14,
            zIndex: 20,
            width: 36,
            height: 36,
            display: "grid",
            placeItems: "center",
            cursor: "pointer",
          }}
        >
          <Icon name="eye" size={16} color="var(--cv-ink-dim)" />
        </button>
      )}
      {pencil && (
        <div
          data-testid="pencil-overlay"
          /* The overlay must capture the pointer at all times — the old
             `drawing ? auto : none` trick made it impossible to ever START a
             stroke (mousedown always fell through to the canvas), so the mode
             looked dead and felt like a trap. Modal draw surface: while the
             pencil is on, the canvas below is intentionally not interactive. */
          style={{ position: "absolute", inset: 0, zIndex: 29, cursor: "crosshair", pointerEvents: "auto" }}
          onMouseDown={(e) => { if (e.button === 0) setDrawing([{ x: e.clientX, y: e.clientY }]); }}
          onMouseMove={(e) => {
            if (!drawing) return;
            // Mouse released outside the window and re-entered — end the stroke.
            if (e.buttons === 0) {
              if (drawing.length > 1) setStrokes((st) => [...st, drawing]);
              setDrawing(null);
              return;
            }
            setDrawing([...drawing, { x: e.clientX, y: e.clientY }]);
          }}
          onMouseUp={() => { if (drawing && drawing.length > 1) setStrokes((st) => [...st, drawing]); setDrawing(null); }}
          onMouseLeave={() => { if (drawing && drawing.length > 1) setStrokes((st) => [...st, drawing]); setDrawing(null); }}
        >
          <svg style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}>
            {[...strokes, ...(drawing ? [drawing] : [])].map((st, i) => (
              <polyline
                key={i}
                points={st.map((p) => `${p.x},${p.y}`).join(" ")}
                fill="none"
                stroke={pencilColor}
                strokeWidth={3}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ))}
          </svg>
          {/* Mode indicator + exits — without this there was no visible sign
             the pencil was on or how to leave it. */}
          <div
            className="glass-pill"
            onMouseDown={(e) => e.stopPropagation()}
            onMouseUp={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              top: 62,
              left: "50%",
              transform: "translateX(-50%)",
              zIndex: 1,
              display: "flex",
              alignItems: "center",
              gap: 9,
              padding: "5px 6px 5px 13px",
              cursor: "default",
              pointerEvents: "auto",
            }}
          >
            <Icon name="draw" size={13} color="var(--cv-accent)" />
            <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600, color: "var(--cv-ink)" }}>Pencil</span>
            <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", fontWeight: 500 }}>drag to mark up the canvas</span>
            <span style={{ width: 1, height: 16, background: "var(--cv-glass-edge)" }} />
            <div role="group" aria-label="Pencil color" style={{ display: "flex", alignItems: "center", gap: 5 }}>
              {pencilColors.map((color) => (
                <button
                  key={color.value}
                  type="button"
                  aria-label={`${color.name} pencil color`}
                  aria-pressed={pencilColor === color.value}
                  title={`${color.name} pencil color`}
                  onClick={(e) => { e.stopPropagation(); setPencilColor(color.value); }}
                  style={{
                    width: 17,
                    height: 17,
                    padding: 0,
                    borderRadius: "50%",
                    border: pencilColor === color.value ? "2px solid var(--cv-ink)" : "1px solid var(--cv-glass-edge)",
                    background: color.value,
                    boxShadow: pencilColor === color.value ? "0 0 0 2px var(--cv-accent)" : "none",
                    cursor: "pointer",
                  }}
                />
              ))}
            </div>
            <span style={{ width: 1, height: 16, background: "var(--cv-glass-edge)" }} />
            <button
              title="Clear every stroke"
              style={{ border: "none", background: "transparent", fontSize: "var(--cv-text-xxs)", padding: "4px 9px", cursor: "pointer", color: strokes.length ? "var(--cv-ink-dim)" : "var(--cv-ink-faint)", borderRadius: 999, fontWeight: 500 }}
              onClick={(e) => { e.stopPropagation(); setStrokes([]); }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--cv-glass-hi)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
            >
              clear
            </button>
            <button
              title="Turn off pencil — same as Esc or the Pencil item in Tools"
              aria-label="Turn off pencil"
              style={{
                border: "none",
                background: "var(--cv-accent-dim)",
                fontSize: "var(--cv-text-xxs)",
                padding: "4px 10px",
                cursor: "pointer",
                color: "var(--cv-accent)",
                borderRadius: 999,
                fontWeight: 600,
                display: "flex",
                alignItems: "center",
                gap: 6,
              }}
              onClick={(e) => { e.stopPropagation(); setDrawing(null); setPencil(false); }}
            >
              done
              <kbd style={{ fontSize: "var(--cv-text-xxs)", fontFamily: "inherit", opacity: 0.75, border: "1px solid color-mix(in srgb, var(--cv-accent) 45%, transparent)", borderRadius: 4, padding: "0 4px" }}>esc</kbd>
            </button>
          </div>
        </div>
      )}
      {shotMode && (
        <div
          data-testid="region-shot-overlay"
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 30,
            cursor: "crosshair",
            background: "rgba(14,14,16,0.15)",
          }}
          onMouseDown={(e) => setMarquee({ x1: e.clientX, y1: e.clientY, x2: e.clientX, y2: e.clientY })}
          onMouseMove={(e) => { if (marquee) setMarquee({ ...marquee, x2: e.clientX, y2: e.clientY }); }}
          onMouseUp={(e) => {
            if (marquee) {
              const r = {
                x1: Math.min(marquee.x1, e.clientX), x2: Math.max(marquee.x1, e.clientX),
                y1: Math.min(marquee.y1, e.clientY), y2: Math.max(marquee.y1, e.clientY),
              };
              setMarquee(null);
              setShotMode(false);
              if (r.x2 - r.x1 > 20 && r.y2 - r.y1 > 20) void shotRegion(r);
            } else setShotMode(false);
          }}
        >
          {marquee && (
            <div
              style={{
                position: "absolute",
                left: Math.min(marquee.x1, marquee.x2),
                top: Math.min(marquee.y1, marquee.y2),
                width: Math.abs(marquee.x2 - marquee.x1),
                height: Math.abs(marquee.y2 - marquee.y1),
                border: "1.5px solid var(--cv-accent)",
                background: "color-mix(in srgb, var(--cv-accent) 8%, transparent)",
                borderRadius: 8,
              }}
            />
          )}
        </div>
      )}
      {!chromeHidden && <SpawnBar />}
      <ReactFlow
        nodes={rfNodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        // Persistent cardZ is the window order; selection must not add an
        // implicit +1000 that hides newly opened panels behind agent cards.
        elevateNodesOnSelect={false}
        onNodesChange={onNodesChange}
        onNodeClick={onNodeClick}
        onNodeDoubleClick={onNodeDoubleClick}
        onNodeDragStart={onNodeDragStart}
        onNodeDrag={onNodeDrag}
        onNodeDragStop={onNodeDragStop}
        onDrop={onCanvasDrop}
        onDragOver={(e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); }}
        onConnectEnd={onConnectEnd}
        onEdgeClick={(_, edge) => setEdgeDetail(edge.id)}
        onNodeContextMenu={onNodeContextMenu}
        onPaneContextMenu={(e) => {
          e.preventDefault();
          setPaneMenu({ x: e.clientX, y: e.clientY });
        }}
        onPaneClick={() => {
          setEdgeDetail(null);
          setWiring(null);
        }}
        zoomOnDoubleClick={false}
        onDoubleClick={(e) => {
          // Deska-style: double-click empty canvas spawns an agent there.
          const t = e.target as HTMLElement;
          if (!t.classList.contains("react-flow__pane")) return;
          const st = useBoard.getState();
          st.setPendingSpawnPos(screenToFlowPosition({ x: e.clientX, y: e.clientY }));
          st.setSpawnOpen(true);
        }}
        onInit={(rf) => rf.fitView({ padding: 0.18, maxZoom: 1.1 })}
        minZoom={0.15}
        maxZoom={2}
        selectionOnDrag
        panOnDrag={[1, 2]}
        panOnScroll
        zoomOnScroll={false}
        // Keep nodes mounted across panning. Terminal cards in particular are
        // expensive to recreate (xterm measure/open/replay); visibility-aware
        // write gates inside the cards pause their offscreen work instead.
        onlyRenderVisibleElements={false}
        selectionKeyCode={null}
        multiSelectionKeyCode="Shift"
        deleteKeyCode={["Backspace", "Delete"]}
        onBeforeDelete={async ({ nodes, edges }) => {
          const { activeBoard: board, canvasId, vaultDir, panelNodes } = useBoard.getState();
          const panels = panelNodes[board] ?? {};
          const vaultIds = nodes.filter((node) => panels[node.id]?.panel === "vault").map((node) => node.id);
          const release = await saveVaultDraftsBeforeUnmount(vaultIds);
          if (!release) return false;
          const isCurrent = () => {
            const state = useBoard.getState();
            return state.activeBoard === board && state.canvasId === canvasId;
          };
          if (!isCurrent()) {
            release();
            return false;
          }
          const pins = nodes.filter((node) => node.type === "md");
          const kept = new Set<string>();
          const sameVault = () => isCurrent() && useBoard.getState().vaultDir === vaultDir;
          for (const pin of pins) {
            if (!sameVault()) break;
            if (!(await useBoard.getState().prepareMdNodeRemoval(pin.id))) kept.add(pin.id);
          }
          if (!isCurrent()) {
            release();
            return false;
          }
          for (const pin of pins) {
            if (!sameVault() || vaultPinDraft(canvasId, board, pin.id)?.isDirty()) {
              if (!kept.has(pin.id)) useBoard.getState().notify("Pin left on the board. Save or cancel its Vault draft before removing it.");
              kept.add(pin.id);
            }
          }
          const approved = kept.size ? nodes.filter((node) => !kept.has(node.id)) : nodes;
          if (approved.length) approvedDeletes.current.set(approved, { board, canvasId, vaultDir, release });
          else release();
          if (!kept.size) return { nodes, edges };
          const removed = new Set(approved.map((node) => node.id));
          return {
            nodes: approved,
            edges: edges.filter(({ source, target }) => removed.has(source) || removed.has(target) || (!kept.has(source) && !kept.has(target))),
          };
        }}
        onNodesDelete={(deleted) => {
          const st = useBoard.getState();
          const approval = approvedDeletes.current.get(deleted);
          approvedDeletes.current.delete(deleted);
          if (!approval) return;
          try {
            if (st.activeBoard !== approval.board || st.canvasId !== approval.canvasId) return;
            for (const n of deleted) {
              if (n.type === "shape") st.deleteShape(n.id);
              else if (n.type === "md") {
                if (st.vaultDir === approval.vaultDir) st.mdNodeRemove(n.id);
              }
              else if (n.type === "web") st.webNodeRemove(n.id);
              else if (n.type === "panel") st.closePanelNode(n.id, true);
            }
          } finally {
            approval.release();
          }
        }}
        onSelectionChange={onSelectionChange}
        proOptions={{ hideAttribution: true }}
      >
        {/* resize grip at the minimap's top-left corner — drag to resize */}
        <div
          title="Resize minimap"
          style={{
            position: "absolute",
            right: 10 + 84 + mmSize.w - 5,
            bottom: 10 + mmSize.h - 5,
            width: 10,
            height: 10,
            cursor: "nwse-resize",
            zIndex: 10,
            borderRadius: 2,
          }}
          onPointerDown={(e) => {
            e.preventDefault();
            const sx = e.clientX;
            const sy = e.clientY;
            const sw = mmSize.w;
            const sh = mmSize.h;
            const move = (ev: PointerEvent) => {
              const next = {
                w: Math.min(320, Math.max(96, sw + (sx - ev.clientX))),
                h: Math.min(220, Math.max(64, sh + (sy - ev.clientY))),
              };
              setMmSize(next);
              localStorage.setItem("cv-minimap-size", JSON.stringify(next));
            };
            const up = () => {
              window.removeEventListener("pointermove", move);
              window.removeEventListener("pointerup", up);
            };
            window.addEventListener("pointermove", move);
            window.addEventListener("pointerup", up);
          }}
        />
        <MiniMap
          position="bottom-right"
          pannable
          zoomable
          style={{
            width: mmSize.w,
            height: mmSize.h,
            marginRight: 184,
            "--xy-minimap-mask-background-color": "var(--cv-minimap-mask)",
            "--xy-minimap-mask-stroke-color": "var(--cv-accent)",
            "--xy-minimap-node-stroke-color": "var(--cv-minimap-node-stroke)",
          } as React.CSSProperties}
          className="!bg-[var(--cv-base)]"
          maskStrokeWidth={1.5}
          nodeStrokeWidth={1}
          nodeColor={minimapNodeColor}
          onClick={(_e, pos) => setCenter(pos.x, pos.y, { zoom: getZoom(), duration: 250 })}
          onNodeClick={(_e, node) =>
            setCenter(node.position.x + (node.measured?.width ?? 0) / 2, node.position.y + (node.measured?.height ?? 0) / 2, { zoom: Math.max(getZoom(), 0.9), duration: 250 })
          }
        />
        <ViewportTracker />
        <AnchorCables nav={nav} />
        {dragGhost && (
          <ViewportPortal>
            <div
              style={{
                position: "absolute",
                transform: `translate(${dragGhost.x}px, ${dragGhost.y}px)`,
                width: dragGhost.w,
                height: dragGhost.h,
                border: "1.5px dashed var(--cv-accent)",
                borderRadius: 14,
                background: "color-mix(in srgb, var(--cv-accent) 10%, transparent)",
                pointerEvents: "none",
              }}
            />
          </ViewportPortal>
        )}
      </ReactFlow>
      {boardEmpty && !chromeHidden && <CanvasEmptyState />}
      {connected === false && null}
      {digestOpen && <Overlay><DigestPanel /></Overlay>}
      {studioOpen && <Overlay><StudioPanel /></Overlay>}
      <NoticePill />
      {sel.length >= 2 && !chromeHidden && (
        <button
          data-testid="group-windows"
          className="glass"
          style={{
            position: "absolute",
            left: "50%",
            transform: "translateX(-50%)",
            bottom: "var(--cv-control-clearance, 64px)",
            zIndex: 21,
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "8px 16px",
            borderRadius: 999,
            border: "none",
            cursor: "pointer",
            color: "var(--cv-ink)",
            fontSize: "var(--cv-text-xs)",
            fontWeight: 600,
          }}
          onClick={() => {
            const x0 = Math.min(...sel.map((n) => n.x));
            const y0 = Math.min(...sel.map((n) => n.y));
            const x1 = Math.max(...sel.map((n) => n.x + n.w));
            const y1 = Math.max(...sel.map((n) => n.y + n.h));
            const label = useBoard.getState().frameNodes(x0 - 26, y0 - 46, x1 - x0 + 52, y1 - y0 + 56);
            useBoard.getState().notify(`${label} created — ${sel.length} windows`);
            setNodes((ns) => ns.map((n) => ({ ...n, selected: false })));
          }}
        >
          Group {sel.length} windows
        </button>
      )}
      {paneMenu && (
        <Overlay><PaneMenu x={paneMenu.x} y={paneMenu.y} onClose={() => setPaneMenu(null)} /></Overlay>
      )}
      {cardMenu && (
        <Overlay><CardMenu
          x={cardMenu.x}
          y={cardMenu.y}
          nodeId={cardMenu.id}
          onAgentMenu={
            cardMenu.id.startsWith("term-")
              ? () => setMenu({ x: cardMenu.x, y: cardMenu.y, id: cardMenu.id.slice(5) })
              : undefined
          }
          onClose={() => setCardMenu(null)}
        /></Overlay>
      )}
      {shapeMenu && (
        <div
          className="glass"
          style={{
            position: "fixed",
            left: shapeMenu.x,
            top: shapeMenu.y,
            zIndex: 60,
            minWidth: 170,
            padding: 6,
            borderRadius: 12,
          }}
          onMouseLeave={() => setShapeMenu(null)}
        >
          {[
            { icon: "draw", label: "Rename region", fn: () => useBoard.getState().requestFocus(shapeMenu.id) },
            { icon: "x", label: "Dissolve region", fn: () => useBoard.getState().deleteShape(shapeMenu.id) },
          ].map((r) => (
            <button
              key={r.label}
              onClick={() => { r.fn(); setShapeMenu(null); }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--cv-glass-hi)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
              style={{
                display: "flex", alignItems: "center", gap: 9, width: "100%",
                textAlign: "left", border: "none", background: "transparent",
                color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xs)", padding: "6px 10px",
                borderRadius: 8, cursor: "pointer", whiteSpace: "nowrap",
              }}
            >
              <Icon name={r.icon} size={13} color="var(--cv-ink-faint)" />
              {r.label}
            </button>
          ))}
        </div>
      )}
      {menu && (
        <Overlay><ContextMenu
          x={menu.x}
          y={menu.y}
          nodeId={menu.id}
          isAgent={!!agents[menu.id]}
          multi={sel.map((s) => s.id).filter((id) => !!agents[id])}
          onOpenTerminal={() => {
            const a = agents[menu.id];
            if (a) openTerm({ id: a.id, name: a.name });
          }}
          onClose={() => setMenu(null)}
        /></Overlay>
      )}

      {edgeDetail && liveEdges[edgeDetail] && (
        <Overlay><DelegationPanel
          edgeId={edgeDetail}
          onClose={() => setEdgeDetail(null)}
          onOpenAgent={(id, name) => openTerm({ id, name })}
        /></Overlay>
      )}
      {openTerms.map((t, i) => (
        <Overlay key={t.id}>
          <TerminalPanel
            agentId={t.id}
            name={t.name}
            index={i}
            onClose={closeTerm}
          />
        </Overlay>
      ))}
      {search && (
        <Overlay><SearchPanel
          onClose={() => setSearch(false)}
          onOpenAgent={(id, name) => {
            openTerm({ id, name });
            setSearch(false);
          }}
        /></Overlay>
      )}
      {palette && (
        <Overlay><CommandPalette
          onClose={() => setPalette(false)}
          onNav={(k) => {
            // Palette commands are explicit open/focus actions. Keep rail
            // clicks as toggles, but never let a search result close its panel.
            if (PANEL_DEFS[k]) {
              const b = useBoard.getState();
              if (b.panelNodes[b.activeBoard]?.[`panel-${k}`]) b.requestFocus(`panel-${k}`);
              else {
                const def = PANEL_DEFS[k];
                const sx = k === "inbox" ? window.innerWidth - def.w - 24 : window.innerWidth * 0.42;
                b.openPanelNode(k, screenToFlowPosition({ x: sx, y: window.innerHeight * 0.1 }), { w: def.w, h: def.h });
              }
            }
            setNav(k);
            setPalette(false);
          }}
          onOpenAgent={(id, name) => {
            openTerm({ id, name });
            setPalette(false);
          }}
        /></Overlay>
      )}
      {delegateFrom && (
        <Overlay><DelegateDialog from={delegateFrom.from} at={delegateFrom.at} onClose={() => setDelegateFrom(null)} /></Overlay>
      )}
    </div>
    </PanelActionsCtx.Provider>
  );
}

export function App() {
  return (
    <ReactFlowProvider>
      {/* Excalidraw-style sloppiness for whiteboard shapes */}
      <svg width="0" height="0" style={{ position: "absolute" }}>
        <filter id="cv-sloppy">
          <feTurbulence type="turbulence" baseFrequency="0.015" numOctaves="2" result="n" seed="3" />
          <feDisplacementMap in="SourceGraphic" in2="n" scale="4" />
        </filter>
      </svg>
      <Board />
    </ReactFlowProvider>
  );
}
