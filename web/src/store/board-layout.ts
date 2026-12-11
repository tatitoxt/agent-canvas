/* Gather/preset layout logic + canvas card sizing. Extracted from board.ts;
 * behavior identical, state composed into the same useBoard store. */
import { initialNodes } from "../board/mockData";
import { planGatherLayout, type GatherRect } from "./gatherLayout";
import { persistCanvasValue } from "./board-persist";
import { AGENT_CARD_GAP, DEFAULT_AGENT_CARD_SIZE, getAgentSpawnPositions } from "./spawnLayout";
import { getDaemonClient } from "./board-connect";
import type { BoardState } from "./board";

type SliceSet = (partial: Partial<BoardState> | ((state: BoardState) => Partial<BoardState>)) => void;
type SliceGet = () => BoardState;

const daemon = {
  get client() {
    return getDaemonClient();
  },
};

export function createLayoutSlice(set: SliceSet, get: SliceGet): Pick<BoardState, "agentSizes" | "resizingAgents" | "markAgentResizing" | "resizeAgentCard" | "workspaceSizes" | "resizeWorkspace" | "viewportRect" | "lastGather" | "gatherMotion" | "leavingShapes" | "presets" | "savePreset" | "applyPreset" | "deletePreset" | "gatherLoose" | "undoGather" | "frameNodes"> {
  return {
  agentSizes: {},
  resizingAgents: {},
  markAgentResizing: (id, resizing) => set((s) => {
    if (resizing) return { resizingAgents: { ...s.resizingAgents, [id]: true } };
    const next = { ...s.resizingAgents };
    delete next[id];
    return { resizingAgents: next };
  }),
  resizeAgentCard: (id, w, h, persist = true, pos) => {
    const next = { ...get().agentSizes, [id]: { w, h } };
    if (persist) persistCanvasValue("cv-agentsizes", get().canvasId, next);
    set({ agentSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (persist && pos) daemon.client?.moveNode(id, pos.x, pos.y);
  },
  workspaceSizes: {},
  resizeWorkspace: (id, w, h, pos) => {
    const next = { ...get().workspaceSizes, [id]: { w: Math.max(520, w), h: Math.max(320, h) } };
    persistCanvasValue("cv-workspacesizes", get().canvasId, next);
    set({ workspaceSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (pos) daemon.client?.moveNode(id, pos.x, pos.y);
  },
  viewportRect: null,
  lastGather: null,
  gatherMotion: null,
  leavingShapes: {},
  presets: {},

  savePreset: (name) => {
    const { activeBoard, positions, agents, presets } = get();
    const roster = Object.values(agents)
      .filter((a) => a.board_id === activeBoard)
      .map((a) => ({
        name: a.name,
        command: a.command ?? "",
        x: positions[a.id]?.x ?? 200,
        y: positions[a.id]?.y ?? 120,
      }));
    const boardPresets = { ...(presets[activeBoard] ?? {}) };
    boardPresets[name] = { agents: roster };
    const next = { ...presets, [activeBoard]: boardPresets };
    persistCanvasValue("cv-presets", get().canvasId, next);
    set({ presets: next, notice: `preset "${name}" saved` });
  },

  applyPreset: (name) => {
    const { activeBoard, presets } = get();
    const preset = presets[activeBoard]?.[name];
    if (!preset) return { found: false, requested: 0, sent: 0 };
    const reposition = () => {
      for (const a of Object.values(get().agents)) {
        if (a.board_id !== activeBoard) continue;
        const r = preset.agents.find((m) => m.name === a.name);
        if (!r) continue;
        set((s) => ({ positions: { ...s.positions, [a.id]: { x: r.x, y: r.y } } }));
        daemon.client?.moveNode(a.id, r.x, r.y);
      }
    };
    const live = Object.values(get().agents).filter((a) => a.board_id === activeBoard);
    const missing = preset.agents.filter((r) => !live.some((a) => a.name === r.name));
    let sent = 0;
    for (const m of missing) if (get().spawn(m.name, m.command)) sent++;
    reposition();
    if (missing.length) setTimeout(reposition, 2500); // once spawned ids land
    get().notify(`preset "${name}" applied${missing.length ? ` (${sent}/${missing.length} spawn requests sent)` : ""}`);
    return { found: true, requested: missing.length, sent };
  },

  deletePreset: (name) => {
    const { activeBoard, presets } = get();
    const boardPresets = { ...(presets[activeBoard] ?? {}) };
    delete boardPresets[name];
    const next = { ...presets, [activeBoard]: boardPresets };
    persistCanvasValue("cv-presets", get().canvasId, next);
    set({ presets: next });
  },
  gatherLoose: () => {
    const {
      agents,
      edges,
      positions,
      agentSizes,
      activeBoard,
      shapes,
      panelNodes,
      termNodes,
      mdNodes,
      webNodes,
      viewportRect,
      connected,
      workspaces,
      workspaceSizes,
      orchestrators,
      orchSizes,
    } = get();
    const wired = new Set(Object.values(edges).flatMap((e) => [e.from, e.to]));
    // A card is "loose" when its center isn't already inside a group frame.
    const rects = Object.values(shapes[activeBoard] ?? {}).filter(
      (s) => s.kind === "rect" && s.w != null && s.h != null,
    );
    const inside = (x: number, y: number) =>
      rects.some((r) => x >= r.x && x <= r.x + r.w! && y >= r.y && y <= r.y + r.h!);
    const loose: Array<{ id: string; x: number; y: number; w: number; h: number; move: (id: string, x: number, y: number) => void }> = [];

    // React Flow scales the viewport with a CSS transform, so offsetWidth/
    // offsetHeight remain untransformed flow units. Measuring the live node
    // is the difference between a tight terminal grid and huge phantom gaps
    // (agent cards are auto-height; 240px was only a rough guess).
    const measureNode = (id: string, fallbackW: number, fallbackH: number) => {
      if (typeof document === "undefined") return { w: fallbackW, h: fallbackH };
      const el = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
      const xy = el?.style.transform.match(/translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/);
      return {
        x: xy ? Number(xy[1]) : undefined,
        y: xy ? Number(xy[2]) : undefined,
        w: el?.offsetWidth && el.offsetWidth > 40 ? el.offsetWidth : fallbackW,
        h: el?.offsetHeight && el.offsetHeight > 24 ? el.offsetHeight : fallbackH,
      };
    };

    // Agents never dragged have no positions entry — snapshot the same
    // visible fallback layout used by the canvas instead of an offscreen grid.
    const boardAgents = Object.values(agents)
      .filter((a) => (a.board_id ?? "main") === activeBoard)
      .map((agent, index) => ({ agent, index }))
      .sort((a, b) => (a.agent.seenAt ?? 0) - (b.agent.seenAt ?? 0) || a.index - b.index)
      .map(({ agent }) => agent);
    const fallbackPos = new Map<string, { x: number; y: number }>();
    const looseAgents = boardAgents.filter((a) => !a.workspace_id);
    const explicitLoose = looseAgents.filter((a) => positions[a.id]);
    const missingLoose = looseAgents.filter((a) => !positions[a.id]);
    const fallbackLoose = getAgentSpawnPositions(
      missingLoose.length,
      viewportRect,
      explicitLoose.map((a) => ({ ...positions[a.id], w: agentSizes[a.id]?.w ?? DEFAULT_AGENT_CARD_SIZE.w, h: agentSizes[a.id]?.h ?? DEFAULT_AGENT_CARD_SIZE.h })),
    );
    const fallbackById = new Map(missingLoose.map((a, index) => [a.id, fallbackLoose[index]]));
    // Workspace children use positions RELATIVE to their parent. Replicate
    // the canvas's per-workspace fallback stack; absolute conversion happens
    // below when those stationary cards become obstacles.
    const workspaceOffsets = new Map<string, number>();
    for (const a of boardAgents) {
      if (a.workspace_id) {
        const offset = workspaceOffsets.get(a.workspace_id) ?? 0;
        workspaceOffsets.set(a.workspace_id, offset + 1);
        fallbackPos.set(a.id, positions[a.id] ?? { x: 24, y: 64 + offset * (DEFAULT_AGENT_CARD_SIZE.h + AGENT_CARD_GAP) });
      } else if (positions[a.id]) {
        fallbackPos.set(a.id, positions[a.id]);
      } else {
        fallbackPos.set(a.id, fallbackById.get(a.id) ?? { x: 24, y: 64 });
      }
    }

    for (const a of boardAgents) {
      const p = positions[a.id] ?? fallbackPos.get(a.id);
      if (!p || a.status === "exited" || a.workspace_id || wired.has(a.id)) continue;
      const size = agentSizes[a.id];
      const measured = measureNode(a.id, size?.w ?? 460, size?.h ?? 220);
      const cx = p.x + measured.w / 2;
      const cy = p.y + measured.h / 2;
      if (!inside(cx, cy)) {
        loose.push({ id: a.id, x: p.x, y: p.y, w: measured.w, h: measured.h, move: (id, x, y) => get().moveNode(id, x, y, false) });
      }
    }
    for (const [id, n] of Object.entries(panelNodes[activeBoard] ?? {})) {
      // Position lock and maximize are explicit user states. Gather respects
      // them; the card remains in place and becomes an obstacle for the layout.
      if (!n.locked && !n.maximized && !inside(n.x + (n.w ?? 320) / 2, n.y + (n.h ?? 420) / 2))
        loose.push({ id, x: n.x, y: n.y, w: n.w ?? 320, h: n.h ?? 420, move: (i, x, y) => get().movePanelNode(i, x, y) });
    }
    for (const [id, n] of Object.entries(termNodes[activeBoard] ?? {})) {
      if (!n.locked && !n.maximized && !inside(n.x + (n.w ?? 560) / 2, n.y + (n.h ?? 320) / 2))
        loose.push({ id, x: n.x, y: n.y, w: n.w ?? 560, h: n.h ?? 320, move: (i, x, y) => get().moveTermNode(i, x, y) });
    }
    for (const [id] of Object.entries(mdNodes[activeBoard] ?? {})) {
      const p = positions[id] ?? { x: 640, y: 160 };
      const measured = measureNode(id, 340, 260);
      if (!inside(p.x + measured.w / 2, p.y + measured.h / 2))
        loose.push({ id, ...p, w: measured.w, h: measured.h, move: (i, x, y) => get().moveNode(i, x, y, false) });
    }
    for (const [id] of Object.entries(webNodes[activeBoard] ?? {})) {
      const p = positions[id] ?? { x: 600, y: 120 };
      const measured = measureNode(id, 520, 360);
      if (!inside(p.x + measured.w / 2, p.y + measured.h / 2))
        loose.push({ id, ...p, w: measured.w, h: measured.h, move: (i, x, y) => get().moveNode(i, x, y, false) });
    }
    if (!loose.length) {
      get().notify("gather — no loose windows");
      return 0;
    }

    // Snapshot every loose position before moving a single card — undo
    // grouping puts them all back (Deska "put windows back").
    const snapshotItems = loose.map((l) => ({
      id: l.id,
      kind: (l.id.startsWith("panel-") ? "panel" : l.id.startsWith("term-") ? "term" : l.id.startsWith("md-") ? "md" : l.id.startsWith("web-") ? "web" : "agent") as "agent" | "panel" | "term" | "md" | "web",
      x: l.x,
      y: l.y,
    }));

    // Stationary content is sacred: group frames, workspaces, wired/parented
    // agents, orchestrators, locked cards and already-grouped cards all shape
    // the placement search. The old gather only avoided other shape rects,
    // so a fresh frame could swallow an entire workspace visually.
    const looseIds = new Set(loose.map((l) => l.id));
    const obstacles: GatherRect[] = [];
    const addObstacle = (x: number, y: number, w: number, h: number) => {
      if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) obstacles.push({ x, y, w, h });
    };
    for (const s of Object.values(shapes[activeBoard] ?? {})) addObstacle(s.x, s.y, s.w, s.h);
    for (const w of Object.values(workspaces)) {
      if ((w.board_id ?? "main") !== activeBoard) continue;
      const p = positions[w.id] ?? { x: 60, y: 60 };
      const sz = workspaceSizes[w.id] ?? { w: 900, h: 540 };
      addObstacle(p.x, p.y, sz.w, sz.h);
    }
    // Demo mode renders fixture workspaces outside the store. Treat those
    // visible fixtures as obstacles too; otherwise gather passes its offline
    // visual smoke test geometrically while visibly swallowing the mock board.
    if (!connected && Object.keys(agents).length === 0) {
      for (const n of initialNodes) {
        if (n.parentId) continue; // parent fixtures already cover their children
        const fallbackW = n.type === "workspace" ? 900 : n.type === "orchestrator" ? 292 : 460;
        const fallbackH = n.type === "workspace" ? 540 : n.type === "orchestrator" ? 190 : 220;
        const styleW = typeof n.style?.width === "number" ? n.style.width : undefined;
        const styleH = typeof n.style?.height === "number" ? n.style.height : undefined;
        const measured = measureNode(n.id, styleW ?? fallbackW, styleH ?? fallbackH);
        addObstacle(measured.x ?? n.position.x, measured.y ?? n.position.y, measured.w, measured.h);
      }
    }
    for (const a of boardAgents) {
      if (looseIds.has(a.id)) continue;
      const rel = positions[a.id] ?? fallbackPos.get(a.id) ?? { x: 24, y: 64 };
      const ws = a.workspace_id ? workspaces[a.workspace_id] : undefined;
      const base = ws ? (positions[ws.id] ?? { x: 60, y: 60 }) : { x: 0, y: 0 };
      const size = agentSizes[a.id];
      const measured = measureNode(a.id, size?.w ?? 460, size?.h ?? 220);
      addObstacle(base.x + rel.x, base.y + rel.y, measured.w, measured.h);
    }
    for (const [id, o] of Object.entries(orchestrators)) {
      if (o.board !== activeBoard) continue;
      const p = positions[id] ?? { x: 420, y: 80 };
      const size = orchSizes[`${activeBoard}:${id}`];
      const measured = measureNode(id, size?.w ?? 292, size?.h ?? 190);
      addObstacle(p.x, p.y, measured.w, measured.h);
    }
    for (const [id, n] of Object.entries(panelNodes[activeBoard] ?? {})) {
      if (!looseIds.has(id)) addObstacle(n.x, n.y, n.w ?? 320, n.h ?? 420);
    }
    for (const [id, n] of Object.entries(termNodes[activeBoard] ?? {})) {
      if (!looseIds.has(id)) addObstacle(n.x, n.y, n.w ?? 560, n.h ?? 320);
    }
    for (const [id] of Object.entries(mdNodes[activeBoard] ?? {})) {
      if (looseIds.has(id)) continue;
      const p = positions[id] ?? { x: 640, y: 160 };
      const measured = measureNode(id, 340, 260);
      addObstacle(p.x, p.y, measured.w, measured.h);
    }
    for (const [id] of Object.entries(webNodes[activeBoard] ?? {})) {
      if (looseIds.has(id)) continue;
      const p = positions[id] ?? { x: 600, y: 120 };
      const measured = measureNode(id, 520, 360);
      addObstacle(p.x, p.y, measured.w, measured.h);
    }

    // viewportRect is in flow units, but rails/topbar/dock occupy SCREEN px.
    // Recover the zoom from the viewport width and convert those margins so
    // the group never slides underneath floating chrome at low zoom (or wastes
    // excessive space at high zoom).
    const zoomGuess = viewportRect && typeof window !== "undefined"
      ? Math.min(2, Math.max(0.2, window.innerWidth / Math.max(1, viewportRect.right - viewportRect.left)))
      : 1;
    const px = (screenPx: number) => screenPx / zoomGuess;
    const plan = planGatherLayout(loose, viewportRect, obstacles, {
      left: px(64),
      top: px(84),
      right: px(56),
      bottom: px(76),
    });
    if (!plan) {
      get().notify("gather — couldn't find room for the loose windows");
      return null;
    }

    const token = Date.now() + Math.random();
    set({ gatherMotion: { ids: loose.map((l) => l.id), token } });
    const movers = new Map(loose.map((l) => [l.id, l.move]));
    for (const p of plan.placements) movers.get(p.id)?.(p.id, p.x, p.y);

    // The frame needs its id for undo — frameNodes returns the label, so
    // capture the newest frame id from the shapes map right after.
    const beforeIds = new Set(Object.keys(get().shapes[activeBoard] ?? {}));
    const n = get().frameNodes(plan.frame.x, plan.frame.y, plan.frame.w, plan.frame.h);
    const frameId = Object.keys(get().shapes[activeBoard] ?? {}).find((k) => !beforeIds.has(k)) ?? "";
    set({ lastGather: { board: activeBoard, items: snapshotItems, frameId } });
    get().notify(`gathered ${loose.length} window${loose.length === 1 ? "" : "s"} into ${n}`);

    // Choreography: windows and camera travel together. The focus effect's
    // first retry naturally starts a frame after the node mount, so the region
    // materializes for one beat before the camera settles on it.
    if (frameId) get().requestFocus(frameId);
    setTimeout(() => {
      if (get().gatherMotion?.token === token) set({ gatherMotion: null });
    }, 330);
    return loose.length;
  },
  undoGather: () => {
    const g = get().lastGather;
    if (!g) {
      get().notify("nothing to undo — no recent gather");
      return;
    }
    // The movers write to the ACTIVE board — jump back to the board the
    // gather happened on so positions land where the cards actually are.
    // If that board was deleted there is nothing to restore into: drop
    // the snapshot instead of resurrecting a board the user closed.
    if (!get().boards[g.board]) {
      set({ lastGather: null });
      get().notify("gather undo expired — that board is gone");
      return;
    }
    if (get().activeBoard !== g.board) {
      const switched = get().setActiveBoard(g.board);
      if (typeof switched !== "boolean") {
        void switched.then((ok) => {
          if (ok && get().activeBoard === g.board && get().lastGather === g) get().undoGather();
        });
        return;
      }
      if (!switched) return;
    }
    const token = Date.now() + Math.random();
    set({ gatherMotion: { ids: g.items.map((item) => item.id), token } });
    for (const item of g.items) {
      if (item.kind === "panel") get().movePanelNode(item.id, item.x, item.y);
      else if (item.kind === "term") get().moveTermNode(item.id, item.x, item.y);
      else get().moveNode(item.id, item.x, item.y, false);
    }
    // Let the outgoing region dissolve while the windows fly back; deleting
    // it in the same frame made undo feel like a hard cut.
    if (g.frameId) {
      set((s) => ({ leavingShapes: { ...s.leavingShapes, [g.frameId]: true } }));
      setTimeout(() => {
        const boardShapes = { ...(get().shapes[g.board] ?? {}) };
        delete boardShapes[g.frameId];
        const next = { ...get().shapes, [g.board]: boardShapes };
        persistCanvasValue("cv-shapes", get().canvasId, next);
        set((s) => {
          const leavingShapes = { ...s.leavingShapes };
          delete leavingShapes[g.frameId];
          return { shapes: next, leavingShapes };
        });
      }, 180);
    }
    set({ lastGather: null });
    get().notify("gather undone — windows back where they were");
    // Join the reverse flight immediately. App-level fitView ignores the
    // dissolving frame, so the camera can follow the windows home instead of
    // waiting for the region to vanish and missing half the motion.
    setTimeout(() => get().requestView(), 20);
    setTimeout(() => {
      if (get().gatherMotion?.token === token) set({ gatherMotion: null });
    }, 330);
  },
  /** Drop a translucent "Group N" rect behind a region of the board —
   * shared by gatherLoose and the selection pill. Returns the label. */
  frameNodes: (x, y, w, h) => {
    const { activeBoard, shapes } = get();
    const n = Object.keys(shapes[activeBoard] ?? {}).filter(
      (k) => shapes[activeBoard][k].text?.startsWith("Group")).length + 1;
    const id = `shape-${Math.random().toString(36).slice(2, 10)}`;
    const def = { id, kind: "rect" as const, x, y, w, h, color: "#e8b25a", text: `Group ${n}`, group: true };
    const next = { ...shapes, [activeBoard]: { ...(shapes[activeBoard] ?? {}), [id]: def } };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
    return `Group ${n}`;
  },
  };
}
