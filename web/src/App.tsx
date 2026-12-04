import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MiniMap,
  ReactFlow,
  ViewportPortal,
  ReactFlowProvider,
  getNodesBounds,
  getViewportForBounds,
  useReactFlow,
  type FinalConnectionState,
  type Node,
  type NodeMouseHandler,
} from "@xyflow/react";
import { AgentNode, OrchestratorNode, WebNode, WorkspaceNode } from "./board/nodes";
import { ShapeNode } from "./components/ShapeNode";
import { MdNode } from "./components/MdNode";
import { DelegationEdge } from "./board/edges";
import { initialEdges } from "./board/mockData";
import { NavRail, RightRail, BottomDock } from "./components/NavRail";
import { Icon } from "./components/icons";
import { CanvasEmptyState } from "./components/CanvasEmptyState";
import { SpawnBar } from "./components/SpawnBar";
import { PanelNode } from "./board/PanelNode";
import { PANEL_DEFS } from "./components/panelRegistry";
import { PanelActionsCtx } from "./components/panelCtx";
import { NoticePill } from "./components/NoticePill";
import { AnchorCables } from "./components/AnchorCables";
import { ViewportTracker } from "./components/ViewportTracker";
import { PencilOverlay } from "./components/PencilOverlay";
import { RegionShotOverlay } from "./components/RegionShotOverlay";
import { useCanvasShortcuts } from "./lib/useCanvasShortcuts";
import { useBaseNodes } from "./board/useBaseNodes";
import { useRfNodeSync } from "./board/useRfNodeSync";
import { useNodeDragDrop } from "./board/useNodeDragDrop";

import { Topbar } from "./components/Topbar";
import { isTauri } from "./daemon/tauriClient";
import { registerLiveAgentCloseGuard } from "./daemon/liveAgentCloseGuard";
import { TermNode } from "./board/TermNode";
import { useBoard } from "./store/board";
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

function Board() {
  countRender("Board");
  const agents = useBoard((s) => s.agents);
  const liveEdges = useBoard((s) => s.edges);
  const workspaces = useBoard((s) => s.workspaces);
  const connected = useBoard((s) => s.connected);
  const activeBoard = useBoard((s) => s.activeBoard);
  const orchestrators = useBoard((s) => s.orchestrators);
  const shapes = useBoard((s) => s.shapes);
  const memoryCards = useBoard((s) => s.memoryCards);
  const termNodes = useBoard((s) => s.termNodes);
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
  useCanvasShortcuts({
    pencil,
    shotMode,
    setPalette,
    setSearch,
    setShotMode,
    setPencil,
    setDrawing,
    shotCanvas,
    selRef,
    openTerm,
  });

  const baseNodes = useBaseNodes();

  // First-run canvas: connected to the daemon and not a single card on this
  // board — no agents, workspaces, panels, notes or shapes. Offline/demo never
  // qualifies (the mock board fills it), and a transient disconnect keeps
  // whatever the board already had.
  const boardEmpty = connected === true && baseNodes.length === 0;

  const { rfNodes, onNodesChange, activeDrags } = useRfNodeSync(baseNodes);
  const { dragGhost, onNodeDrag, onNodeDragStart, onNodeDragStop } = useNodeDragDrop(activeDrags);

  const onNodeClick: NodeMouseHandler = (e, node) => {
    // Shift+click is multi-select — don't change the visual stacking order.
    if (e.shiftKey) return;
    // Keep the active window above its siblings and floating rails. Every
    // canvas window shares one persistent z-order regardless of its content.
    if (["shape", "panel", "term", "web", "md"].includes(node.type ?? "")) {
      useBoard.getState().bringCardToFront(node.id);
    }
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
        <PencilOverlay
          strokes={strokes}
          setStrokes={setStrokes}
          drawing={drawing}
          setDrawing={setDrawing}
          pencilColor={pencilColor}
          setPencilColor={setPencilColor}
          onDone={() => setPencil(false)}
        />
      )}
      {shotMode && (
        <RegionShotOverlay
          marquee={marquee}
          setMarquee={setMarquee}
          onCapture={(r) => void shotRegion(r)}
          onExit={() => setShotMode(false)}
        />
      )}
      {!chromeHidden && <SpawnBar />}
      <ReactFlow
        nodes={rfNodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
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
