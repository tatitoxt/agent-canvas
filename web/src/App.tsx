import { useBotReminders } from "./store/botReminders";
import { useBotRuns } from "./store/botRuns";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MiniMap,
  ReactFlow,
  ViewportPortal,
  ReactFlowProvider,
  useReactFlow,
  type FinalConnectionState,
  type Node,
  type NodeMouseHandler,
} from "@xyflow/react";
import { AgentNode, OrchestratorNode, WebNode, WorkspaceNode } from "./board/nodes";
import { ShapeNode } from "./components/ShapeNode";
import { MdNode } from "./components/MdNode";
import { DelegationEdge } from "./board/edges";
import { initialEdges, initialNodes } from "./board/mockData";
import { NavRail, RightRail, BottomDock } from "./components/NavRail";
import { Icon } from "./components/icons";
import { CanvasEmptyState } from "./components/CanvasEmptyState";
import { OnboardingHint } from "./components/OnboardingHint";
import { OnboardingOverlay } from "./components/OnboardingOverlay";
import { SpawnBar } from "./components/SpawnBar";
import { ApprovalBar } from "./components/ApprovalBar";
import { PanelNode } from "./board/PanelNode";
import { PANEL_DEFS } from "./components/panelRegistry";
import { PanelActionsCtx } from "./components/panelCtx";
import { NoticePill } from "./components/NoticePill";
import { AnchorCables } from "./components/AnchorCables";
import { ViewportTracker } from "./components/ViewportTracker";
import { PencilOverlay } from "./components/PencilOverlay";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { retryableLazy } from "./lib/retryableLazy";
import { RegionShotOverlay } from "./components/RegionShotOverlay";
import { useCanvasShortcuts } from "./lib/useCanvasShortcuts";
import { useCanvasShot } from "./lib/useCanvasShot";
import { useCanvasFileDrop } from "./lib/useCanvasFileDrop";
import { useNavPanels } from "./lib/useNavPanels";
import { useVaultAwareDelete } from "./lib/useVaultAwareDelete";
import { useBaseNodes } from "./board/useBaseNodes";
import { useRfNodeSync } from "./board/useRfNodeSync";
import { useNodeDragDrop } from "./board/useNodeDragDrop";

import { Topbar } from "./components/Topbar";
import { isTauri } from "./daemon/tauriClient";
import { checkForUpdatesOnLaunch } from "./lib/updater";
import { registerLiveAgentCloseGuard } from "./daemon/liveAgentCloseGuard";
import { TermNode } from "./board/TermNode";
import { useBoard } from "./store/board";
import { TOKEN } from "./store/board-connect";
import { minimapNodeClassName, minimapNodeColor } from "./board/minimap";
import { MiniMapNodeWithEdges } from "./board/MinimapNodeWithEdges";
import {
  bottomLayout,
  MINIMAP_BOTTOM_GAP,
  MINIMAP_MAX_HEIGHT,
  MINIMAP_MAX_WIDTH,
  MINIMAP_MIN_HEIGHT,
  MINIMAP_MIN_WIDTH,
  MINIMAP_RESIZE_HIT,
  MINIMAP_RIGHT_GAP,
  readMinimapSize,
} from "./board/minimapLayout";
import { countRender } from "./lib/renderProbe";
import { hasDirtyWindowVaultDrafts, saveWindowVaultDrafts } from "./board/vaultDraftRegistry";
import type { BoardNodeData } from "./board/types";

/** On-demand overlays: each ships in its own chunk and loads the first time
 * the user actually opens it. All of them are absolutely-positioned floating
 * UI, so a couple of empty frames (fallback null) is invisible — there is no
 * layout to shift. */
const TerminalPanel = retryableLazy(() => import("./components/TerminalPanel").then((m) => ({ default: m.TerminalPanel })));
const DelegationPanel = retryableLazy(() => import("./components/DelegationPanel").then((m) => ({ default: m.DelegationPanel })));
const SearchPanel = retryableLazy(() => import("./components/SearchPanel").then((m) => ({ default: m.SearchPanel })));
const CommandPalette = retryableLazy(() => import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })));
const DelegateDialog = retryableLazy(() => import("./components/DelegateDialog").then((m) => ({ default: m.DelegateDialog })));
const ContextMenu = retryableLazy(() => import("./components/ContextMenu").then((m) => ({ default: m.ContextMenu })));
const CardMenu = retryableLazy(() => import("./components/CardMenu").then((m) => ({ default: m.CardMenu })));
const PaneMenu = retryableLazy(() => import("./components/PaneMenu").then((m) => ({ default: m.PaneMenu })));
const DigestPanel = retryableLazy(() => import("./components/DigestPanel").then((m) => ({ default: m.DigestPanel })));
const StudioPanel = retryableLazy(() => import("./components/StudioPanel").then((m) => ({ default: m.StudioPanel })));
const CommandDock = retryableLazy(() => import("./components/CommandDock").then((m) => ({ default: m.CommandDock })));
const MobileTriage = retryableLazy(() => import("./components/MobileTriage").then((m) => ({ default: m.MobileTriage })));
const MOBILE_TRIAGE_MODE = new URLSearchParams(window.location.search).get("triage") === "1";

/** One boundary per overlay: a first-open chunk fetch must never blank the
 * rest of the canvas chrome, so each lazy overlay suspends alone. */
function Overlay({ children, onClose }: { children: React.ReactNode; onClose?: () => void }) {
  return (
    <ErrorBoundary source="overlay" variant="overlay" onClose={onClose}>
      <Suspense fallback={null}>{children}</Suspense>
    </ErrorBoundary>
  );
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
const DEMO_NODE_IDS = new Set(initialNodes.map((n) => n.id));

function Board() {
  countRender("Board");
  const agents = useBoard((s) => s.agents);
  const liveEdges = useBoard((s) => s.edges);
  const workspaces = useBoard((s) => s.workspaces);
  const connected = useBoard((s) => s.connected);
  const canvasId = useBoard((s) => s.canvasId);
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
  const { screenToFlowPosition, fitView, getNodes, getZoom, zoomTo, setNodes, setCenter, getViewport, setViewport } = useReactFlow();

  const reportedWorkspaceCanvas = useRef<string | null>(null);
  useEffect(() => {
    if (!isTauri() || !connected || !canvasId || reportedWorkspaceCanvas.current === canvasId) return;
    reportedWorkspaceCanvas.current = canvasId;
    void import("@tauri-apps/api/core").then(({ invoke }) => invoke("workspace_view_ready", { canvasId })).catch((error) => {
      console.error("Could not confirm that the workspace opened:", error);
    });
  }, [canvasId, connected]);

  // Desktop auto-updater: check once per launch, surface only through the
  // topbar pill / Settings — the user decides when to install and restart.
  useEffect(() => {
    checkForUpdatesOnLaunch((version) =>
      useBoard.getState().notify(`update v${version} available — open settings to install`),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Full-canvas PNG export: render every node fitted into a fixed-size
  // bitmap — the "screenshot button" on the board.
  // Markup pencil — freehand strokes drawn over the canvas (screen coords),
  // baked into the PNG when a shot exports.
  const [pencil, setPencil] = useState(false);
  const [pencilColor, setPencilColor] = useState("#e8b25a");
  const [strokes, setStrokes] = useState<Array<Array<{ x: number; y: number }>>>([]);
  const [drawing, setDrawing] = useState<Array<{ x: number; y: number }> | null>(null);

  const { shotCanvas, shotRegion } = useCanvasShot({ strokes, pencilColor });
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
  const commandDockOpen = useBoard((s) => s.commandDockOpen);
  const rightRailLane = useBoard((s) => s.rightRailLane);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const dockedCommandCenter = commandDockOpen && !chromeHidden && windowWidth >= 900;
  const commandDockLane = dockedCommandCenter ? 320 + rightRailLane : 0;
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
  const { navToggle, openFiles, addPanelToBoard } = useNavPanels(nav, setNav);
  const [palette, setPalette] = useState(false);
  const edgeDetail = useBoard((s) => s.edgeDetail);
  const setEdgeDetail = useBoard((s) => s.setEdgeDetail);
  const [search, setSearch] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [cardMenu, setCardMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [paneMenu, setPaneMenu] = useState<{ x: number; y: number } | null>(null);
  const [shapeMenu, setShapeMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [mmSize, setMmSize] = useState(readMinimapSize);
  const minimapVisible = useBoard((s) => s.minimapVisible);
  const zoomOnScroll = useBoard((s) => s.zoomOnScroll);
  const leftDragAction = useBoard((s) => s.leftDragAction);
  const bottom = minimapVisible
    ? bottomLayout(windowWidth, mmSize.w, commandDockLane,
      commandDockOpen && !chromeHidden && !dockedCommandCenter ? 320 + rightRailLane : 0)
    : { right: MINIMAP_RIGHT_GAP, shift: 0, lift: 0 };
  const [sel, setSel] = useState<Array<{ id: string; x: number; y: number; w: number; h: number }>>([]);
  const { onBeforeDelete, onNodesDelete } = useVaultAwareDelete();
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
  const onboardingOpen = useBoard((s) => !s.onboardingWelcomeDismissed) || new URLSearchParams(location.search).has("e2e-onboarding");

  const { rfNodes, onNodesChange, activeDrags } = useRfNodeSync(baseNodes);
  const { dragGhost, onNodeDrag, onNodeDragStart, onNodeDragStop } = useNodeDragDrop(activeDrags);

  const onNodeClick: NodeMouseHandler = (e, node) => {
    // Shift+click is multi-select — don't change the visual stacking order.
    if (e.shiftKey) return;
    // Keep the active window above its siblings and floating rails. Every
    // canvas window shares one persistent z-order regardless of its content.
    if (["agent", "orchestrator", "shape", "panel", "term", "web", "md"].includes(node.type ?? "")) {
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
  const onCanvasDrop = useCanvasFileDrop();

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
    <div className="relative h-full w-full" style={{
      "--cv-minimap-right-gap": `${bottom.right}px`,
      "--cv-map-lift": `${bottom.lift}px`,
      "--cv-composer-shift": `${bottom.shift}px`,
    } as React.CSSProperties}>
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
            onSearch={() => setSearch((open) => !open)}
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
      <ApprovalBar
        rightLane={commandDockLane}
        suspended={chromeHidden || pencil || shotMode || palette || search || Boolean(delegateFrom) || digestOpen || studioOpen}
      />
      <div style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: commandDockLane, zIndex: 0 }}>
      <ReactFlow
        className={boardEmpty ? "cv-board-empty" : undefined}
        nodes={rfNodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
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
        onInit={(rf) => {
          // The offline fixture disappears as soon as the daemon connects.
          // Never fit it: React Flow may apply that fit only once the first
          // real card appears, yanking the camera away from its placement.
          const nodes = rf.getNodes();
          const realNodes = nodes.filter((n) => !DEMO_NODE_IDS.has(n.id));
          // With no daemon to replace it, the offline fixture is the product
          // preview and still deserves the overview fit.
          const expectsDaemon = isTauri() || Boolean(TOKEN);
          const fitNodes = realNodes.length ? realNodes : expectsDaemon ? [] : nodes;
          if (fitNodes.length) rf.fitView({ nodes: fitNodes, padding: 0.18, maxZoom: 1.1 });
        }}
        minZoom={0.15}
        maxZoom={2}
        selectionOnDrag={leftDragAction === "select"}
        panOnDrag={leftDragAction === "select" ? [1, 2] : [0, 1, 2]}
        panOnScroll={!zoomOnScroll}
        zoomOnScroll={zoomOnScroll}
        // Keep nodes mounted across panning. Terminal cards in particular are
        // expensive to recreate (xterm measure/open/replay); visibility-aware
        // write gates inside the cards pause their offscreen work instead.
        onlyRenderVisibleElements={false}
        selectionKeyCode={null}
        multiSelectionKeyCode="Shift"
        deleteKeyCode={["Backspace", "Delete"]}
        onBeforeDelete={onBeforeDelete}
        onNodesDelete={onNodesDelete}
        onSelectionChange={onSelectionChange}
        proOptions={{ hideAttribution: true }}
      >
        {/* resize grip at the minimap's top-left corner — drag to resize */}
        <button
          type="button"
          title="Resize minimap — drag or use arrow keys"
          aria-label="Resize minimap"
          className="cv-minimap-resize"
          style={{
            position: "absolute",
            right: `calc(var(--cv-minimap-right-gap) + ${mmSize.w - MINIMAP_RESIZE_HIT - 4}px)`,
            width: MINIMAP_RESIZE_HIT,
            "--cv-minimap-grip-bottom": `${MINIMAP_BOTTOM_GAP + mmSize.h - MINIMAP_RESIZE_HIT - 4}px`,
            height: MINIMAP_RESIZE_HIT,
            cursor: "nwse-resize",
            zIndex: 10,
            display: minimapVisible ? "grid" : "none",
          } as React.CSSProperties}
          onKeyDown={(e) => {
            const dw = e.key === "ArrowLeft" ? 8 : e.key === "ArrowRight" ? -8 : 0;
            const dh = e.key === "ArrowUp" ? 8 : e.key === "ArrowDown" ? -8 : 0;
            if (!dw && !dh) return;
            e.preventDefault();
            const next = {
              w: Math.min(MINIMAP_MAX_WIDTH, Math.max(MINIMAP_MIN_WIDTH, mmSize.w + dw)),
              h: Math.min(MINIMAP_MAX_HEIGHT, Math.max(MINIMAP_MIN_HEIGHT, mmSize.h + dh)),
            };
            setMmSize(next);
            localStorage.setItem("cv-minimap-size", JSON.stringify(next));
          }}
          onPointerDown={(e) => {
            e.preventDefault();
            const sx = e.clientX;
            const sy = e.clientY;
            const sw = mmSize.w;
            const sh = mmSize.h;
            let latest = { w: sw, h: sh };
            const move = (ev: PointerEvent) => {
              latest = {
                w: Math.min(MINIMAP_MAX_WIDTH, Math.max(MINIMAP_MIN_WIDTH, sw + (sx - ev.clientX))),
                h: Math.min(MINIMAP_MAX_HEIGHT, Math.max(MINIMAP_MIN_HEIGHT, sh + (sy - ev.clientY))),
              };
              setMmSize(latest);
            };
            const up = () => {
              localStorage.setItem("cv-minimap-size", JSON.stringify(latest));
              window.removeEventListener("pointermove", move);
              window.removeEventListener("pointerup", up);
              window.removeEventListener("pointercancel", up);
            };
            window.addEventListener("pointermove", move);
            window.addEventListener("pointerup", up);
            window.addEventListener("pointercancel", up);
          }}
        >
          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
            <path d="M4 14 L14 4 M7.5 14 L14 7.5 M4 10.5 L10.5 4" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
          </svg>
        </button>
        <div
          role="group"
          aria-label="Minimap navigation"
          aria-description="Arrow keys pan. Shift moves farther. Plus and minus zoom. Zero fits the canvas."
          aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight Plus - 0"
          tabIndex={0}
          className="cv-map-keys nokey"
          style={minimapVisible ? undefined : { display: "none" }}
          onKeyDown={event => {
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            const { x, y, zoom } = getViewport();
            const step = event.shiftKey ? 240 : 64;
            const dx = event.key === "ArrowRight" ? -step : event.key === "ArrowLeft" ? step : 0;
            const dy = event.key === "ArrowDown" ? -step : event.key === "ArrowUp" ? step : 0;
            if (dx || dy) void setViewport({ x: x + dx, y: y + dy, zoom });
            else if (event.key === "+" || event.key === "=") void zoomTo(zoom * 1.2);
            else if (event.key === "-") void zoomTo(zoom / 1.2);
            else if (event.key === "0") useBoard.getState().requestView();
            else return;
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <MiniMap
            position="bottom-right"
            pannable
            zoomable
            style={{
              width: mmSize.w,
              height: mmSize.h,
              marginRight: "var(--cv-minimap-right-gap)",
              "--xy-minimap-mask-background-color": "var(--cv-minimap-mask)",
              "--xy-minimap-mask-stroke-color": "var(--cv-accent)",
              "--xy-minimap-node-stroke-color": "var(--cv-minimap-node-stroke)",
            } as React.CSSProperties}
            className="cv-minimap-shell"
            maskStrokeWidth={1.5}
            nodeStrokeWidth={1}
            nodeColor={minimapNodeColor}
            nodeClassName={minimapNodeClassName}
            nodeComponent={MiniMapNodeWithEdges}
            onClick={(_e, pos) => setCenter(pos.x, pos.y, { zoom: getZoom(), duration: 250 })}
            onNodeClick={(_e, node) =>
              setCenter(node.position.x + (node.measured?.width ?? 0) / 2, node.position.y + (node.measured?.height ?? 0) / 2, { zoom: Math.max(getZoom(), 0.9), duration: 250 })
            }
          />
        </div>
        {boardEmpty && minimapVisible && (
          <div
            className="cv-minimap-empty"
            aria-hidden="true"
            style={{
              width: mmSize.w,
              height: mmSize.h,
              right: "var(--cv-minimap-right-gap)",
              "--cv-minimap-empty-bottom": `${MINIMAP_BOTTOM_GAP}px`,
            } as React.CSSProperties}
          >
            <Icon name="plus" size={12} />
            <span>Empty space</span>
          </div>
        )}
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
      </div>
      {commandDockOpen && !chromeHidden && (
        <Overlay onClose={() => useBoard.getState().setCommandDockOpen(false)}><CommandDock docked={dockedCommandCenter} railLane={rightRailLane} /></Overlay>
      )}
      {boardEmpty && !chromeHidden && !onboardingOpen && <CanvasEmptyState />}
      {connected === false && null}
      <OnboardingHint />
      <OnboardingOverlay />
      {digestOpen && <Overlay onClose={() => useBoard.getState().closeDigest()}><DigestPanel /></Overlay>}
      {studioOpen && <Overlay onClose={() => useBoard.getState().closeStudioDoc()}><StudioPanel /></Overlay>}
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
        <Overlay onClose={() => setPaneMenu(null)}><PaneMenu x={paneMenu.x} y={paneMenu.y} onClose={() => setPaneMenu(null)} /></Overlay>
      )}
      {cardMenu && (
        <Overlay onClose={() => setCardMenu(null)}><CardMenu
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
        <Overlay onClose={() => setMenu(null)}><ContextMenu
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
        <Overlay onClose={() => setEdgeDetail(null)}><DelegationPanel
          edgeId={edgeDetail}
          onClose={() => setEdgeDetail(null)}
          onOpenAgent={(id, name) => openTerm({ id, name })}
        /></Overlay>
      )}
      {openTerms.map((t, i) => (
        <Overlay key={t.id} onClose={() => closeTerm(t.id)}>
          <TerminalPanel
            agentId={t.id}
            name={t.name}
            index={i}
            onClose={closeTerm}
          />
        </Overlay>
      ))}
      {search && (
        <Overlay onClose={() => setSearch(false)}><SearchPanel
          onClose={() => setSearch(false)}
          onOpenAgent={(id, name) => {
            openTerm({ id, name });
            setSearch(false);
          }}
        /></Overlay>
      )}
      {palette && (
        <Overlay onClose={() => setPalette(false)}><CommandPalette
          onClose={() => setPalette(false)}
          onNav={(k) => {
            // Palette commands are explicit open/focus actions. Keep rail
            // clicks as toggles, but never let a search result close its panel.
            if (PANEL_DEFS[k]) {
              const b = useBoard.getState();
              if (b.panelNodes[b.activeBoard]?.[`panel-${k}`]) b.requestFocus(`panel-${k}`);
              else {
                b.openPanelNode(k);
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
        <Overlay onClose={() => setDelegateFrom(null)}><DelegateDialog from={delegateFrom.from} at={delegateFrom.at} onClose={() => setDelegateFrom(null)} /></Overlay>
      )}
    </div>
    </PanelActionsCtx.Provider>
  );
}

export function App() {
  useBotReminders(true);
  useBotRuns(true);
  return (
    <ReactFlowProvider>
      {/* Excalidraw-style sloppiness for whiteboard shapes */}
      <svg width="0" height="0" style={{ position: "absolute" }}>
        <filter id="cv-sloppy">
          <feTurbulence type="turbulence" baseFrequency="0.015" numOctaves="2" result="n" seed="3" />
          <feDisplacementMap in="SourceGraphic" in2="n" scale="4" />
        </filter>
      </svg>
      {MOBILE_TRIAGE_MODE ? (
        <Suspense fallback={<div style={{ color: "var(--cv-ink-faint)", padding: 24 }}>Loading triage…</div>}>
          <MobileTriage />
        </Suspense>
      ) : <Board />}
    </ReactFlowProvider>
  );
}
