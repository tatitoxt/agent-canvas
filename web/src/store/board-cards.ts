/* Panel/terminal/web card actions — the floating windows living on the
 * canvas. Extracted from board.ts; behavior identical, state composed into
 * the same useBoard store. */
import { PANEL_META } from "../components/panelMeta";
import {
  hasDirtyVaultPins,
  saveVaultDraftEditors,
  saveVaultDraftsBeforeUnmount,
  vaultDraftSavers,
} from "../board/vaultDraftRegistry";
import { persistCanvasValue, persistOrchestrators } from "./board-persist";
import { getDaemonClient } from "./board-connect";
import type { BoardState } from "./board";

type SliceSet = (partial: Partial<BoardState> | ((state: BoardState) => Partial<BoardState>)) => void;
type SliceGet = () => BoardState;

// Collapsed cards still need the full 24px chrome row: 6px padding on both
// sides plus the header border. Anything shorter clips the expand control.
const COLLAPSED_CARD_HEIGHT = 38;

const daemon = {
  get client() {
    return getDaemonClient();
  },
};

export function createCardsSlice(set: SliceSet, get: SliceGet): Pick<BoardState, "webNodes" | "webNodeSizes" | "resizeWebNode" | "explorerDir" | "explorerRequestSequence" | "explorerRequest" | "openExplorer" | "acknowledgeExplorerRequest" | "webNodeAdd" | "webNodeRemove" | "panelNodes" | "openPanelNode" | "closePanelNode" | "movePanelNode" | "resizePanelNode" | "collapsePanelNode" | "maximizePanelNode" | "termNodes" | "pendingTermPositions" | "spawnTerminalAt" | "openTermNode" | "closeTermNode" | "moveTermNode" | "resizeTermNode" | "collapseTermNode" | "maximizeTermNode" | "splitPanelCard" | "cardZ" | "toggleCardLock" | "bringCardToFront" | "sendCardToBack" | "closeAllCards" | "moveCardToBoard"> {
  return {
  webNodes: {},
  webNodeSizes: {},
  resizeWebNode: (id, w, h, persist = true, boardId = get().activeBoard, pos) => {
    const next = { ...get().webNodeSizes, [`${boardId}:${id}`]: { w: Math.max(320, w), h: Math.max(220, h) } };
    if (persist) persistCanvasValue("cv-webnodesizes", get().canvasId, next);
    set({ webNodeSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (persist && pos) daemon.client?.moveNode(id, pos.x, pos.y);
  },
  explorerDir: null,
  explorerRequestSequence: 0,
  explorerRequest: null,
  openExplorer: (dir) => {
    const requestId = get().explorerRequestSequence + 1;
    set({
      explorerRequestSequence: requestId,
      ...(dir ? { explorerDir: dir } : {}),
      explorerRequest: { id: requestId, dir: dir ?? null },
    });
    const board = get().activeBoard;
    const exists = get().panelNodes[board]?.["panel-explorer"];
    if (exists) get().requestFocus("panel-explorer");
    else get().openPanelNode("explorer");
  },
  acknowledgeExplorerRequest: (id) => set((state) =>
    state.explorerRequest?.id === id ? { explorerRequest: null } : {},
  ),
  webNodeAdd: (url) => {
    const board = get().activeBoard;
    const id = `web-${Math.random().toString(16).slice(2, 10)}`;
    set((st) => ({
      webNodes: { ...st.webNodes, [board]: { ...(st.webNodes[board] ?? {}), [id]: url } },
    }));
    const next = get().webNodes;
    persistCanvasValue("cv-webnodes", get().canvasId, next);
    daemon.client?.moveNode(id, 300 + Math.random() * 200, 140 + Math.random() * 160);
    get().requestFocus(id);
  },
  webNodeRemove: (id) => {
    const board = get().activeBoard;
    set((st) => {
      const m = { ...(st.webNodes[board] ?? {}) };
      delete m[id];
      return { webNodes: { ...st.webNodes, [board]: m } };
    });
    persistCanvasValue("cv-webnodes", get().canvasId, get().webNodes);
    const sizeKey = `${board}:${id}`;
    const sizes = { ...get().webNodeSizes };
    delete sizes[sizeKey];
    persistCanvasValue("cv-webnodesizes", get().canvasId, sizes);
    set({ webNodeSizes: sizes });
  },
  panelNodes: {},
  openPanelNode: (panel, pos, size) => {
    const board = get().activeBoard;
    const id = `panel-${panel}`;
    const existing = get().panelNodes[board]?.[id];
    if (existing) { get().requestFocus(id); return; }
    const meta = PANEL_META[panel];
    const def = size ?? { w: meta?.w ?? 340, h: meta?.h ?? 440 };
    const m = { ...(get().panelNodes[board] ?? {}), [id]: { panel, x: pos?.x ?? 380 + Math.random() * 120, y: pos?.y ?? 140 + Math.random() * 80, ...def } };
    const next = { ...get().panelNodes, [board]: m };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
    get().bringCardToFront(id);
  },
  closePanelNode: (id, draftsSaved = false) => {
    const { activeBoard: board, canvasId } = get();
    const panel = get().panelNodes[board]?.[id]?.panel;
    if (panel === "vault" && !draftsSaved) {
      void saveVaultDraftsBeforeUnmount(id).then((release) => {
        if (!release) return;
        try {
          if (get().canvasId !== canvasId || get().activeBoard !== board) return;
          const panels = { ...get().panelNodes[board] };
          delete panels[id];
          const next = { ...get().panelNodes, [board]: panels };
          persistCanvasValue("cv-panelnodes", canvasId, next);
          set({ panelNodes: next });
        } finally {
          release();
        }
      });
      return;
    }
    const m = { ...(get().panelNodes[board] ?? {}) };
    delete m[id];
    const next = { ...get().panelNodes, [board]: m };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
  },
  movePanelNode: (id, x, y) => {
    const board = get().activeBoard;
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: { ...n, x, y } } };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
  },
  resizePanelNode: (id, w, h, pos) => {
    const board = get().activeBoard;
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    // PANEL_META minimums are a hard floor — a card smaller than its content
    // minimum renders a broken, unusable panel.
    const meta = PANEL_META[n.panel];
    const cw = Math.max(w, meta?.minW ?? 0);
    const ch = Math.max(h, meta?.minH ?? 0);
    const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: { ...n, ...(pos ?? {}), w: cw, h: ch } } };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
  },
  collapsePanelNode: (id) => {
    const { activeBoard: board, canvasId } = get();
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    if (!n.collapsed && n.panel === "vault") {
      void saveVaultDraftsBeforeUnmount(id).then((release) => {
        if (!release) return;
        try {
          if (get().canvasId !== canvasId || get().activeBoard !== board) return;
          const current = get().panelNodes[board]?.[id];
          if (!current || current.collapsed) return;
          const collapsed = { ...current, collapsed: true, expandH: current.h, h: COLLAPSED_CARD_HEIGHT };
          const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: collapsed } };
          persistCanvasValue("cv-panelnodes", canvasId, next);
          set({ panelNodes: next });
        } finally {
          release();
        }
      });
      return;
    }
    // Collapse to the title bar, remembering the expanded height to restore.
    const m = n.collapsed
      ? { ...n, collapsed: false, h: n.expandH ?? n.h }
      : { ...n, collapsed: true, expandH: n.h, h: COLLAPSED_CARD_HEIGHT };
    const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: m } };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
  },
  maximizePanelNode: (id, viewRect) => {
    const board = get().activeBoard;
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    // Deska's maximize: fill the viewport; click again and the card goes
    // back to exactly the rect it floated at before.
    const m = n.maximized
      ? { ...n, maximized: false, ...(n.prevRect ?? {}) }
      : {
          ...n,
          maximized: true,
          collapsed: false,
          // Restore to the expanded height — a collapsed card stores only
          // its 34px title bar in h, the real height lives in expandH.
          prevRect: { x: n.x, y: n.y, w: n.w, h: n.collapsed ? n.expandH ?? n.h : n.h },
          ...(viewRect ?? {}),
        };
    const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: m } };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
  },
  termNodes: {},
  pendingTermPositions: {},
  spawnTerminalAt: (position) => {
    const now = Date.now();
    const pendingTermPositions = Object.fromEntries(
      Object.entries(get().pendingTermPositions).filter(([, pending]) => pending.expiresAt > now),
    );
    const occupied = new Set([
      ...Object.values(get().agents).map((agent) => agent.name.toLowerCase()),
      ...Object.keys(pendingTermPositions).map((name) => name.toLowerCase()),
    ]);
    let name = "terminal";
    let suffix = 2;
    while (occupied.has(name.toLowerCase())) name = `terminal ${suffix++}`;

    pendingTermPositions[name] = { ...position, expiresAt: now + 120_000 };
    set({ pendingTermPositions });
    if (get().spawn(name, "bash")) return true;

    const remaining = { ...get().pendingTermPositions };
    delete remaining[name];
    set({ pendingTermPositions: remaining });
    return false;
  },
  openTermNode: (agentId, pos) => {
    const board = get().activeBoard;
    const id = `term-${agentId}`;
    const existing = get().termNodes[board]?.[id];
    if (existing) { get().requestFocus(id); return; }
    // Default spot: just right of the agent's own card so the popped-out
    // terminal lands next to what it belongs to.
    const ap = get().positions[agentId];
    let fx = pos?.x ?? (ap ? ap.x + 360 : 420 + Math.random() * 140);
    let fy = pos?.y ?? (ap ? ap.y : 160 + Math.random() * 90);
    // Pop-out must stay visible: an agent parked near the right edge would
    // otherwise push its 560px terminal card offscreen. Flip left of the
    // card first, then clamp into the visible rect.
    const vp = get().viewportRect;
    if (vp && !pos) {
      if (fx + 560 > vp.right - 16 && ap) fx = ap.x - 560 - 24;
      fx = Math.min(Math.max(fx, vp.left + 16), Math.max(vp.left + 16, vp.right - 560 - 16));
      fy = Math.min(Math.max(fy, vp.top + 16), Math.max(vp.top + 16, vp.bottom - 320 - 16));
    }
    const m = { ...(get().termNodes[board] ?? {}), [id]: { x: fx, y: fy, w: 560, h: 320 } };
    const next = { ...get().termNodes, [board]: m };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
    get().bringCardToFront(id);
  },
  closeTermNode: (id) => {
    const board = get().activeBoard;
    const m = { ...(get().termNodes[board] ?? {}) };
    delete m[id];
    const next = { ...get().termNodes, [board]: m };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
  },
  moveTermNode: (id, x, y) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const next = { ...get().termNodes, [board]: { ...get().termNodes[board], [id]: { ...n, x, y } } };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
  },
  resizeTermNode: (id, w, h, pos) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const next = { ...get().termNodes, [board]: { ...get().termNodes[board], [id]: { ...n, ...(pos ?? {}), w, h } } };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
  },
  collapseTermNode: (id) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const m = n.collapsed
      ? { ...n, collapsed: false, h: n.expandH ?? n.h }
      : { ...n, collapsed: true, expandH: n.h, h: COLLAPSED_CARD_HEIGHT };
    const next = { ...get().termNodes, [board]: { ...get().termNodes[board], [id]: m } };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
  },
  maximizeTermNode: (id, viewRect) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const m = n.maximized
      ? { ...n, maximized: false, ...(n.prevRect ?? {}) }
      : {
          ...n,
          maximized: true,
          collapsed: false,
          prevRect: { x: n.x, y: n.y, w: n.w, h: n.collapsed ? n.expandH ?? n.h : n.h },
          ...(viewRect ?? {}),
        };
    const next = { ...get().termNodes, [board]: { ...get().termNodes[board], [id]: m } };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
  },
  splitPanelCard: (id, dir) => {
    const board = get().activeBoard;
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    let i = 2;
    let newId = `${id}-${i}`;
    while (get().panelNodes[board]?.[newId]) newId = `${id}-${++i}`;
    const off = dir === "right" ? { x: n.x + n.w + 16, y: n.y } : { x: n.x, y: n.y + n.h + 16 };
    // Never clone the maximize bookkeeping: two cards sharing one
    // prevRect would restore onto the exact same spot.
    const { maximized: _mx, prevRect: _pr, ...rest } = n;
    const m = { ...(get().panelNodes[board] ?? {}), [newId]: { ...rest, ...off } };
    const next = { ...get().panelNodes, [board]: m };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
    get().requestFocus(newId);
  },
  cardZ: {},
  toggleCardLock: (id) => {
    const board = get().activeBoard;
    const map = id.startsWith("panel-") ? "panelNodes" : id.startsWith("term-") ? "termNodes" : null;
    if (!map) return;
    const n = (get() as never as Record<string, Record<string, Record<string, { locked?: boolean }>>>)[map][board]?.[id];
    if (!n) return;
    const next = { ...(get() as never as Record<string, Record<string, Record<string, { locked?: boolean }>>>)[map],
      [board]: { ...(get() as never as Record<string, Record<string, Record<string, { locked?: boolean }>>>)[map][board], [id]: { ...n, locked: !n.locked } } };
    persistCanvasValue(map === "panelNodes" ? "cv-panelnodes" : "cv-termnodes", get().canvasId, next);
    set({ [map]: next } as Partial<BoardState>);
    get().notify(n.locked ? "card unlocked" : "card locked in place");
  },
  bringCardToFront: (id) => {
    // React Flow reserves z=1 for an ordinary child above its workspace
    // parent, so the first explicit front-order must start above that floor.
    const z = Math.max(1, ...Object.values(get().cardZ)) + 1;
    const next = { ...get().cardZ, [id]: z };
    persistCanvasValue("cv-cardz", get().canvasId, next);
    set({ cardZ: next });
  },
  sendCardToBack: (id) => {
    const z = Math.min(0, ...Object.values(get().cardZ)) - 1;
    const next = { ...get().cardZ, [id]: z };
    persistCanvasValue("cv-cardz", get().canvasId, next);
    set({ cardZ: next });
  },
  closeAllCards: async () => {
    const { activeBoard: board, canvasId, panelNodes, termNodes } = get();
    const initialPanels = panelNodes[board] ?? {};
    const initialTerminals = termNodes[board] ?? {};
    const vaultPanelIds = new Set(Object.keys(initialPanels).filter((id) => initialPanels[id].panel === "vault"));
    const editors = new Set([...vaultDraftSavers.values()].filter((editor) => vaultPanelIds.has(editor.panelId)));
    const release = editors.size ? await saveVaultDraftEditors([...editors]) : undefined;
    if (release === null) {
      get().notify("Cards left open because a Vault draft could not be saved.");
      return false;
    }
    try {
      const current = get();
      if (current.activeBoard !== board || current.canvasId !== canvasId) return false;
      const currentPanels = current.panelNodes[board] ?? {};
      if (Object.keys(currentPanels).some((id) => !Object.hasOwn(initialPanels, id)) ||
          Object.keys(current.termNodes[board] ?? {}).some((id) => !Object.hasOwn(initialTerminals, id)) ||
          [...vaultDraftSavers.values()].some((editor) => currentPanels[editor.panelId]?.panel === "vault" && !editors.has(editor))) {
        current.notify("Cards left open because a card or Vault editor opened during the close.");
        return false;
      }
      const panels = { ...current.panelNodes, [board]: {} };
      const terminals = { ...current.termNodes, [board]: {} };
      persistCanvasValue("cv-panelnodes", canvasId, panels);
      persistCanvasValue("cv-termnodes", canvasId, terminals);
      set({ panelNodes: panels, termNodes: terminals });
      return true;
    } finally {
      release?.();
    }
  },
  /** Move a client-side card (term- / panel- / shape- / md- / web- / orch-)
   * to another board: relocate its entry in the per-board map and switch
   * to that board so the drop is visible. */
  moveCardToBoard: (id, boardId, draftsSaved = false) => {
    const { activeBoard: board, canvasId } = get();
    if (board !== boardId && hasDirtyVaultPins(canvasId, board)) {
      get().notify("Card left in place. Save or cancel the pinned Vault note's draft before switching boards.");
      return;
    }
    const prefix = id.slice(0, id.indexOf("-") + 1);
    const panel = prefix === "panel-" ? get().panelNodes[board]?.[id]?.panel : undefined;
    if (panel === "vault" && !draftsSaved) {
      void saveVaultDraftsBeforeUnmount(id).then((release) => {
        if (!release) return;
        try {
          if (get().activeBoard === board) get().moveCardToBoard(id, boardId, true);
        } finally {
          release();
        }
      });
      return;
    }
    const move = <T,>(all: Record<string, Record<string, T>>, key: string) => {
      const item = all[board]?.[id];
      if (!item) return all;
      const src = { ...(all[board] ?? {}) };
      delete src[id];
      // Singleton cards (panels, terms) may already exist on the destination
      // board with their own carefully-arranged layout — dropping a second
      // copy must not clobber it. Keep the destination card; the source
      // copy simply closes.
      const dst = all[boardId]?.[id]
        ? (all[boardId] ?? {})
        : { ...(all[boardId] ?? {}), [id]: item };
      const next = { ...all, [board]: src, [boardId]: dst };
      persistCanvasValue(key, get().canvasId, next);
      return next;
    };
    // Canvas window sizes key on `${board}:${id}` — a card crossing boards
    // must carry its dimensions or the destination shows the default size.
    const migrateSize = (field: "webNodeSizes" | "orchSizes", key: string) => {
      const all = { ...get()[field] };
      const srcKey = `${board}:${id}`;
      if (!(srcKey in all)) return;
      const dstKey = `${boardId}:${id}`;
      if (!(dstKey in all)) all[dstKey] = all[srcKey];
      delete all[srcKey];
      localStorage.setItem(key, JSON.stringify(all));
      set({ [field]: all } as Partial<BoardState>);
    };
    if (prefix === "term-") set({ termNodes: move(get().termNodes, "cv-termnodes") });
    else if (prefix === "panel-") set({ panelNodes: move(get().panelNodes, "cv-panelnodes") });
    else if (prefix === "shape-") set({ shapes: move(get().shapes, "cv-shapes") });
    else if (prefix === "md-") set({ mdNodes: move(get().mdNodes, "cv-mdnodes") });
    else if (prefix === "web-") {
      set({ webNodes: move(get().webNodes, "cv-webnodes") });
      migrateSize("webNodeSizes", "cv-webnodesizes");
    }
    else if (prefix === "orch-") {
      const orch = get().orchestrators[id];
      if (!orch) return;
      const orchestrators = { ...get().orchestrators, [id]: { ...orch, board: boardId } };
      persistOrchestrators(get().canvasId, orchestrators);
      set({ orchestrators });
      migrateSize("orchSizes", "cv-orchsizes");
    }
    else return;
    get().setActiveBoard(boardId);
    get().requestFocus(id);
  },
  };
}
