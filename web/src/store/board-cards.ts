import { uuidV4 } from "../lib/uuid";
/* Panel/terminal/web card actions — the floating windows living on the
 * canvas. Extracted from board.ts; behavior identical, state composed into
 * the same useBoard store. */
import { PANEL_META } from "../components/panelMeta";
import { MINIMAP_BOTTOM_GAP, MINIMAP_RESIZE_HIT, bottomLayout, minimapHiddenForWidth, readMinimapSize } from "../board/minimapLayout";
import { readSafeCanvasLeft, readSafeCanvasTop } from "../board/viewportChrome";
import {
  hasDirtyVaultPins,
  saveVaultDraftEditors,
  saveVaultDraftsBeforeUnmount,
  vaultDraftSavers,
} from "../board/vaultDraftRegistry";
import { persistCanvasValue, persistOrchestrators } from "./board-persist";
import { movePlanUiSnapshotForCard } from "./planUi";
import { AGENT_CARD_GAP, DEFAULT_AGENT_CARD_SIZE } from "./spawnLayout";
import { getDaemonClient } from "./board-connect";
import type { BoardState } from "./board";
import { readLayoutPoint } from "./layout-history";

type SliceSet = (partial: Partial<BoardState> | ((state: BoardState) => Partial<BoardState>)) => void;
type SliceGet = () => BoardState;

function collapseExpandedLibrary() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("cv:collapse-library"));
}

function minimapLayoutAtWidth(get: SliceGet, width: number, dockOpenOverride?: boolean) {
  const lane = 320 + get().rightRailLane;
  const dockOpen = (dockOpenOverride ?? get().commandDockOpen) && !get().chromeHidden;
  const docked = dockOpen && width >= 900;
  return bottomLayout(
    width,
    readMinimapSize().w,
    docked ? lane : 0,
    dockOpen && !docked ? lane : 0,
  );
}

function flowScale(measuredZoom: number, zoomPct: number) {
  const zoom = Math.min(2, Math.max(0.2, measuredZoom || (zoomPct || 100) / 100));
  return (screenPx: number) => screenPx / zoom;
}

/** The bottom-right minimap only blocks a corner of the canvas. Placement
 * treats it as an obstacle instead of reserving its whole column, so panels
 * can still use the visible space above it. */
function minimapObstacleRect(
  get: SliceGet,
  viewport: ViewportRect,
  measuredZoom: number,
  zoomPct: number,
  widthOverride?: number,
  dockOpenOverride?: boolean,
): CardRect | null {
  if (typeof window === "undefined") return null;
  const width = widthOverride ?? window.innerWidth;
  if (!get().minimapVisible || minimapHiddenForWidth(width)) return null;
  const size = readMinimapSize();
  const layout = minimapLayoutAtWidth(get, width, dockOpenOverride);
  const px = flowScale(measuredZoom, zoomPct);
  const grip = MINIMAP_RESIZE_HIT / 2;
  return {
    x: viewport.right - px(layout.right + size.w + grip),
    y: viewport.bottom - px(MINIMAP_BOTTOM_GAP + layout.lift + size.h + grip),
    w: px(size.w + grip),
    h: px(size.h + grip),
  };
}

/** Scan the viewport band bounded by the chrome that actually overlaps the
 * canvas. The minimap is passed as a concrete obstacle, so this can use space
 * above it while still avoiding the right-side navigation rail. */
function panelScanViewport(
  get: SliceGet,
  viewport: ViewportRect,
  safe: { left: number; top: number; right: number; bottom: number },
  measuredZoom: number,
  zoomPct: number,
  widthOverride?: number,
  dockOpenOverride?: boolean,
) {
  const px = flowScale(measuredZoom, zoomPct);
  const width = widthOverride ?? (typeof window === "undefined" ? 0 : window.innerWidth);
  const dockOpen = (dockOpenOverride ?? get().commandDockOpen) && !get().chromeHidden;
  const docked = dockOpen && width >= 900;
  // A docked Command Center is already outside the React Flow container. In
  // overlay mode it still occupies the whole right lane, while a closed dock
  // leaves only the Spaces rail over the canvas.
  const rightChrome = docked ? 0 : dockOpen ? 320 + (get().rightRailLane || 0) : (get().rightRailLane || 0);
  const railRight = viewport.right - px(rightChrome + 16);
  return { ...safe, right: railRight };
}

/** Width available to a panel once the bottom-corner minimap is treated as a
 * rectangle rather than a full-column reservation. A panel that can remain
 * wholly above the map may use the whole scan width; otherwise it must fit in
 * whichever side lane is wider. */
function horizontalScanWidth(
  safe: { left: number; top: number; right: number },
  obstacle: CardRect | null,
  panelHeight: number,
  chromeGap: number,
) {
  const scanWidth = safe.right - safe.left;
  if (!obstacle) return scanWidth;
  if (obstacle.y - panelHeight >= safe.top - 0.5) return scanWidth;
  const leftLane = obstacle.x - safe.left - chromeGap;
  const rightLane = safe.right - (obstacle.x + obstacle.w) - chromeGap;
  return Math.max(0, leftLane, rightLane);
}

// Collapsed cards still need the full 24px chrome row: 6px padding on both
// sides plus the header border. Anything shorter clips the expand control.
const COLLAPSED_CARD_HEIGHT = 38;

const daemon = {
  get client() {
    return getDaemonClient();
  },
};

// ViewportTracker publishes viewportRect asynchronously and can lag during an
// animated pan/zoom. Placement must use the transform already applied in the
// DOM when it exists, then fall back to the last tracked viewport.
function readLiveViewport(): { rect: { left: number; top: number; right: number; bottom: number }; zoom: number } | null {
  if (typeof document === "undefined" || typeof window === "undefined") return null;
  const canvas = document.querySelector<HTMLElement>(".react-flow");
  const flowViewport = document.querySelector<HTMLElement>(".react-flow__viewport");
  if (!canvas || !flowViewport) return null;
  const transform = flowViewport.style.transform || "";
  let vpX = 0;
  let vpY = 0;
  let zoom = 1;
  const translated = transform.match(/translate\(\s*(-?[\d.]+)px\s*,\s*(-?[\d.]+)px\s*\)\s*scale\(\s*([\d.]+)\s*\)/);
  const matrix = transform.match(/matrix\(\s*([\d.]+)\s*,\s*[-\d.]+\s*,\s*[-\d.]+\s*,\s*([\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/);
  if (translated) {
    vpX = Number(translated[1]);
    vpY = Number(translated[2]);
    zoom = Number(translated[3]);
  } else if (matrix) {
    zoom = Number(matrix[1]);
    vpX = Number(matrix[3]);
    vpY = Number(matrix[4]);
  } else if (!transform) {
    return null;
  }
  if (!Number.isFinite(zoom) || zoom <= 0) return null;
  const canvasBounds = canvas.getBoundingClientRect();
  const bounds = {
    left: readSafeCanvasLeft(canvasBounds),
    top: readSafeCanvasTop(canvasBounds),
    right: canvasBounds.right,
    bottom: canvasBounds.bottom,
  };
  return {
    rect: {
      left: (bounds.left - vpX) / zoom,
      top: (bounds.top - vpY) / zoom,
      right: (bounds.right - vpX) / zoom,
      bottom: (bounds.bottom - vpY) / zoom,
    },
    zoom,
  };
}

type CardRect = { x: number; y: number; w: number; h: number };
type ViewportRect = { left: number; top: number; right: number; bottom: number };

function overlapArea(a: CardRect, b: CardRect, gap = 0) {
  const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w + gap) - Math.max(a.x, b.x - gap));
  const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h + gap) - Math.max(a.y, b.y - gap));
  return x * y;
}

function panelSafeViewport(viewport: ViewportRect, measuredZoom: number, zoomPct: number) {
  const zoom = Math.min(2, Math.max(0.2, measuredZoom || (zoomPct || 100) / 100));
  const px = (screenPx: number) => screenPx / zoom;
  const sidePad = px(16);
  return {
    left: viewport.left + sidePad,
    top: viewport.top + px(8),
    right: viewport.right - sidePad,
    bottom: viewport.bottom - px(72),
  };
}

function rectInside(rect: CardRect, safe: { left: number; top: number; right: number; bottom: number }, chromeObstacles: CardRect[] = []) {
  const eps = 0.5;
  return rect.x >= safe.left - eps &&
    rect.y >= safe.top - eps &&
    rect.x + rect.w <= safe.right + eps &&
    rect.y + rect.h <= safe.bottom + eps &&
    chromeObstacles.every((obstacle) => overlapArea(rect, obstacle) <= eps);
}

function sameRect(a: CardRect, b: CardRect) {
  const eps = 0.5;
  return Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps && Math.abs(a.w - b.w) <= eps && Math.abs(a.h - b.h) <= eps;
}

/** Visible floating cards a new panel should not open on top of. Coordinates
 * are already React Flow units, same as panelNodes. Workspace frames are
 * obstacles too, but member cards still count independently: when a large
 * workspace leaves no clear slot, the panel can at least avoid the agents
 * inside it. */
function occupiedCardRects(state: BoardState, board: string): CardRect[] {
  const rects: CardRect[] = [];
  for (const agent of Object.values(state.agents)) {
    if ((agent.board_id ?? "main") !== board) continue;
    const pos = state.positions[agent.id];
    if (!pos) continue;
    rects.push({
      x: pos.x,
      y: pos.y,
      w: state.agentSizes[agent.id]?.w ?? DEFAULT_AGENT_CARD_SIZE.w,
      h: state.agentSizes[agent.id]?.h ?? DEFAULT_AGENT_CARD_SIZE.h,
    });
  }
  for (const workspace of Object.values(state.workspaces)) {
    if ((workspace.board_id ?? "main") !== board) continue;
    const pos = state.positions[workspace.id];
    if (!pos) continue;
    const fallbackMembers = Object.values(state.agents).filter((agent) => agent.workspace_id === workspace.id && !state.positions[agent.id]).length;
    const size = state.workspaceSizes[workspace.id] ?? { w: 900, h: 540 };
    rects.push({
      x: pos.x,
      y: pos.y,
      w: size.w,
      h: Math.max(size.h, 100 + fallbackMembers * (DEFAULT_AGENT_CARD_SIZE.h + AGENT_CARD_GAP)),
    });
  }
  for (const n of Object.values(state.panelNodes[board] ?? {})) rects.push({ x: n.x, y: n.y, w: n.w, h: n.h });
  for (const n of Object.values(state.termNodes[board] ?? {})) rects.push({ x: n.x, y: n.y, w: n.w ?? 560, h: n.h ?? 320 });
  for (const id of Object.keys(state.webNodes[board] ?? {})) {
    const pos = state.positions[id];
    if (!pos) continue;
    const size = state.webNodeSizes[`${board}:${id}`] ?? { w: 520, h: 340 };
    rects.push({ x: pos.x, y: pos.y, w: size.w, h: size.h });
  }
  return rects;
}

function scanPlacementFrame(
  safe: { left: number; top: number; right: number; bottom: number },
  w: number,
  h: number,
  measuredZoom: number,
  zoomPct: number,
) {
  const px = flowScale(measuredZoom, zoomPct);
  const minX = safe.left;
  const maxX = Math.max(minX, safe.right - w);
  const minY = safe.top;
  const maxY = Math.max(minY, safe.bottom - h);
  return {
    px,
    minX,
    maxX,
    minY,
    maxY,
    clampX: (v: number) => Math.min(Math.max(v, minX), maxX),
    clampY: (v: number) => Math.min(Math.max(v, minY), maxY),
  };
}

/** Choose a visible slot with no overlap when possible, or the least-bad
 * slot when the viewport is crowded. Shared by tool panels and web previews. */
function scanClearPositionDetailed(
  state: BoardState,
  board: string,
  safe: { left: number; top: number; right: number; bottom: number },
  w: number,
  h: number,
  preferredX: number,
  preferredY: number,
  measuredZoom: number,
  zoomPct: number,
  extraObstacles: CardRect[] = [],
) {
  const { px, minX, maxX, minY, maxY, clampX, clampY } = scanPlacementFrame(safe, w, h, measuredZoom, zoomPct);
  const occupied = occupiedCardRects(state, board);
  const preferred = { x: clampX(preferredX), y: clampY(preferredY) };
  if (!occupied.length && !extraObstacles.length) return { ...preferred, chromeOverlap: 0, hardOverlap: 0, softOverlap: 0, distance: 0 };
  const preferredRect = { x: preferred.x, y: preferred.y, w, h };
  const preferredChromeOverlap = extraObstacles.reduce((sum, other) => sum + overlapArea(preferredRect, other), 0);
  const preferredHardOverlap = occupied.reduce((sum, other) => sum + overlapArea(preferredRect, other), 0);
  // Padding is only a tie-breaker. A requested or cascaded slot that is
  // already clear should stay put instead of jumping merely because it is
  // closer than the ideal gap to another card.
  if (preferredChromeOverlap <= 0.5 && preferredHardOverlap <= 0.5) return { ...preferred, chromeOverlap: 0, hardOverlap: 0, softOverlap: 0, distance: 0 };
  const step = Math.max(px(16), 16);
  const gap = px(12);
  const xs = new Set<number>([clampX(preferredX), minX, maxX]);
  const ys = new Set<number>([clampY(preferredY), minY, maxY]);
  const softOccupied = [...occupied, ...extraObstacles];
  for (const other of softOccupied) {
    // Exact contact is overlap-free. Keep these candidates alongside the
    // padded versions, or narrow gaps whose usable width is precisely the
    // panel width become invisible to the scan.
    xs.add(clampX(other.x - w));
    xs.add(clampX(other.x + other.w));
    ys.add(clampY(other.y - h));
    ys.add(clampY(other.y + other.h));
    xs.add(clampX(other.x - w - gap));
    xs.add(clampX(other.x + other.w + gap));
    ys.add(clampY(other.y - h - gap));
    ys.add(clampY(other.y + other.h + gap));
  }
  for (let cx = minX; cx < maxX; cx += step) xs.add(cx);
  for (let cy = minY; cy < maxY; cy += step) ys.add(cy);
  let best = {
    x: clampX(preferredX),
    y: clampY(preferredY),
    chromeOverlap: Number.POSITIVE_INFINITY,
    hardOverlap: Number.POSITIVE_INFINITY,
    softOverlap: Number.POSITIVE_INFINITY,
    distance: Number.POSITIVE_INFINITY,
  };
  for (const cx of xs) {
    for (const cy of ys) {
      const rect = { x: cx, y: cy, w, h };
      // Fixed chrome is not a soft preference: any candidate that keeps the
      // minimap visible beats one that slides underneath it, even when the
      // board is crowded. Card overlap remains the next ordering signal.
      const chromeOverlap = extraObstacles.reduce((sum, other) => sum + overlapArea(rect, other), 0);
      const hardOverlap = occupied.reduce((sum, other) => sum + overlapArea(rect, other), 0);
      const softOverlap = softOccupied.reduce((sum, other) => sum + overlapArea(rect, other, gap), 0);
      const distance = Math.abs(cx - preferredX) + Math.abs(cy - preferredY);
      if (
        chromeOverlap < best.chromeOverlap - 0.5 ||
        (Math.abs(chromeOverlap - best.chromeOverlap) <= 0.5 && hardOverlap < best.hardOverlap - 0.5) ||
        (Math.abs(chromeOverlap - best.chromeOverlap) <= 0.5 && Math.abs(hardOverlap - best.hardOverlap) <= 0.5 && softOverlap < best.softOverlap - 0.5) ||
        (Math.abs(chromeOverlap - best.chromeOverlap) <= 0.5 && Math.abs(hardOverlap - best.hardOverlap) <= 0.5 && Math.abs(softOverlap - best.softOverlap) <= 0.5 && distance < best.distance)
      ) {
        best = { x: cx, y: cy, chromeOverlap, hardOverlap, softOverlap, distance };
      }
    }
  }
  return best;
}

function scanClearPosition(
  state: BoardState,
  board: string,
  safe: { left: number; top: number; right: number; bottom: number },
  w: number,
  h: number,
  preferredX: number,
  preferredY: number,
  measuredZoom: number,
  zoomPct: number,
  extraObstacles: CardRect[] = [],
) {
  const clear = scanClearPositionDetailed(state, board, safe, w, h, preferredX, preferredY, measuredZoom, zoomPct, extraObstacles);
  return { x: clear.x, y: clear.y };
}

function shrinkingDimensionValues(base: number, min: number) {
  const values: number[] = [];
  for (let value = base; value > min + 0.5; value -= 20) values.push(value);
  values.push(min);
  return [...new Set(values)];
}

/** Exact edge-aligned feasibility probe for adaptive sizing. At least one
 * overlap-free placement can always be slid until it touches the viewport or
 * an obstacle edge, so these candidates are enough without another dense grid
 * scan for every candidate size. */
function scanZeroOverlapPosition(
  state: BoardState,
  board: string,
  safe: { left: number; top: number; right: number; bottom: number },
  w: number,
  h: number,
  preferredX: number,
  preferredY: number,
  measuredZoom: number,
  zoomPct: number,
  extraObstacles: CardRect[] = [],
) {
  if (w > safe.right - safe.left + 0.5 || h > safe.bottom - safe.top + 0.5) return null;
  const { minX, maxX, minY, maxY, clampX, clampY } = scanPlacementFrame(safe, w, h, measuredZoom, zoomPct);
  const preferred = { x: clampX(preferredX), y: clampY(preferredY) };
  const obstacles = [...occupiedCardRects(state, board), ...extraObstacles];
  if (!obstacles.length) return { ...preferred, chromeOverlap: 0, hardOverlap: 0, softOverlap: 0, distance: 0 };
  const xs = new Set<number>([preferred.x, minX, maxX]);
  const ys = new Set<number>([preferred.y, minY, maxY]);
  for (const other of obstacles) {
    xs.add(clampX(other.x - w));
    xs.add(clampX(other.x + other.w));
    ys.add(clampY(other.y - h));
    ys.add(clampY(other.y + other.h));
  }
  let best: { x: number; y: number; distance: number } | null = null;
  for (const cx of xs) {
    for (const cy of ys) {
      const rect = { x: cx, y: cy, w, h };
      if (obstacles.some((other) => overlapArea(rect, other) > 0.5)) continue;
      const distance = Math.abs(cx - preferredX) + Math.abs(cy - preferredY);
      if (!best || distance < best.distance) best = { x: cx, y: cy, distance };
    }
  }
  return best ? { ...best, chromeOverlap: 0, hardOverlap: 0, softOverlap: 0 } : null;
}

/** Find the least-shrunk panel size that can be placed without overlap.
 * Feasibility is monotonic in width for each height, so binary-searching the
 * width values avoids rescanning every width×height pair in impossible or
 * nearly impossible workspaces. */
function findAdaptivePanelSize(
  state: BoardState,
  board: string,
  safe: { left: number; top: number; right: number; bottom: number },
  baseW: number,
  baseH: number,
  minW: number,
  minH: number,
  preferredX: number,
  preferredY: number,
  measuredZoom: number,
  zoomPct: number,
  extraObstacles: CardRect[] = [],
) {
  const widths = shrinkingDimensionValues(baseW, minW);
  const heights = shrinkingDimensionValues(baseH, minH);
  const fits = (w: number, h: number) => scanZeroOverlapPosition(state, board, safe, w, h, preferredX, preferredY, measuredZoom, zoomPct, extraObstacles) !== null;
  if (!fits(widths[widths.length - 1], heights[heights.length - 1])) return null;
  let best: { w: number; h: number; shrink: number; area: number } | null = null;
  for (const ch of heights) {
    const heightShrink = baseH - ch;
    if (best && heightShrink >= best.shrink) break;
    let lo = 0;
    let hi = widths.length - 1;
    let fitIndex = -1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (fits(widths[mid], ch)) {
        fitIndex = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (fitIndex < 0) continue;
    const cw = widths[fitIndex];
    const candidate = { w: cw, h: ch, shrink: (baseW - cw) + heightShrink, area: cw * ch };
    if (!best || candidate.shrink < best.shrink || (candidate.shrink === best.shrink && candidate.area > best.area)) best = candidate;
  }
  return best;
}

export function createCardsSlice(set: SliceSet, get: SliceGet): Pick<BoardState, "webNodes" | "webNodeSizes" | "resizeWebNode" | "explorerDir" | "explorerRequestSequence" | "explorerRequest" | "openExplorer" | "acknowledgeExplorerRequest" | "webNodeAdd" | "webNodeRemove" | "panelNodes" | "updateCanvasTask" | "openPanelNode" | "closePanelNode" | "movePanelNode" | "resizePanelNode" | "fitPanelsToViewport" | "collapsePanelNode" | "maximizePanelNode" | "termNodes" | "pendingTermPositions" | "spawnTerminalAt" | "openTermNode" | "closeTermNode" | "moveTermNode" | "resizeTermNode" | "collapseTermNode" | "maximizeTermNode" | "splitPanelCard" | "cardZ" | "toggleCardLock" | "bringCardToFront" | "sendCardToBack" | "closeAllCards" | "moveCardToBoard"> {
  return {
  webNodes: {},
  webNodeSizes: {},
  resizeWebNode: (id, w, h, persist = true, boardId = get().activeBoard, pos, recordHistory = true) => {
    const entity = { kind: "node" as const, id, board: boardId, nodeKind: "web" as const };
    const before = readLayoutPoint(get(), entity);
    const next = { ...get().webNodeSizes, [`${boardId}:${id}`]: { w: Math.max(320, w), h: Math.max(220, h) } };
    if (persist) persistCanvasValue("cv-webnodesizes", get().canvasId, next);
    set({ webNodeSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (persist && pos) daemon.client?.moveNode(id, pos.x, pos.y);
    if (recordHistory) {
      get().recordLayoutTransaction("resize", "preview resize", [{
        entity,
        before,
        after: readLayoutPoint(get(), entity),
      }]);
    }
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
    const existingId = Object.entries(get().webNodes[board] ?? {}).find(([, existingUrl]) => existingUrl === url)?.[0];
    if (existingId) {
      get().bringCardToFront(existingId);
      get().requestFocus(existingId);
      return;
    }
    const id = `web-${Math.random().toString(16).slice(2, 10)}`;
    let x = 300 + Math.random() * 200;
    let y = 140 + Math.random() * 160;
    let w = 520;
    let h = 340;
    const liveViewport = readLiveViewport();
    const viewport = liveViewport?.rect ?? get().viewportRect ?? null;
    if (viewport) {
      const measuredZoom = liveViewport?.zoom ?? get().viewportZoom;
      const safe = panelSafeViewport(viewport, measuredZoom, get().zoomPct);
      const availableW = safe.right - safe.left;
      const availableH = safe.bottom - safe.top;
      w = Math.max(320, Math.min(w, availableW));
      h = Math.max(220, Math.min(h, availableH));
      const minX = safe.left;
      const maxX = safe.right - w;
      const minY = safe.top;
      const maxY = safe.bottom - h;
      const preferredX = minX + Math.max(0, maxX - minX) / 2;
      const preferredY = minY + Math.max(0, maxY - minY) * 0.12;
      // The canvas is infinite and every newly opened preview receives focus,
      // so do not force it into the currently visible rectangle. Dense boards
      // often cannot fit an agent card and a preview inside one viewport; scan
      // the surrounding canvas as well and let focus pan to the clear slot.
      const spanX = viewport.right - viewport.left;
      const spanY = viewport.bottom - viewport.top;
      const scanSafe = {
        left: Math.min(safe.left, viewport.left - spanX),
        top: Math.min(safe.top, viewport.top - spanY * 0.75),
        right: Math.max(safe.right, viewport.right + spanX),
        bottom: Math.max(safe.bottom, viewport.bottom + spanY),
      };
      const obstacle = minimapObstacleRect(get, viewport, measuredZoom, get().zoomPct);
      const clear = scanClearPosition(get(), board, scanSafe, w, h, preferredX, preferredY, measuredZoom, get().zoomPct, obstacle ? [obstacle] : []);
      x = clear.x;
      y = clear.y;
    }
    const sizeKey = `${board}:${id}`;
    set((st) => ({
      webNodes: { ...st.webNodes, [board]: { ...(st.webNodes[board] ?? {}), [id]: url } },
      webNodeSizes: { ...st.webNodeSizes, [sizeKey]: { w, h } },
      positions: { ...st.positions, [id]: { x, y } },
    }));
    persistCanvasValue("cv-webnodes", get().canvasId, get().webNodes);
    persistCanvasValue("cv-webnodesizes", get().canvasId, get().webNodeSizes);
    daemon.client?.moveNode(id, x, y);
    get().bringCardToFront(id);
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
  updateCanvasTask: (id, task) => {
    const { activeBoard, canvasId, panelNodes } = get();
    const panels = panelNodes[activeBoard];
    if (panels?.[id]?.panel !== "task") return false;
    const next = { ...panelNodes, [activeBoard]: { ...panels, [id]: { ...panels[id], task } } };
    set({ panelNodes: next });
    return persistCanvasValue("cv-panelnodes", canvasId, next);
  },
  openPanelNode: (panel, pos, size, task) => {
    const board = get().activeBoard;
    const id = panel === "task" ? `panel-task-${uuidV4()}` : `panel-${panel}`;
    const existing = get().panelNodes[board]?.[id];
    if (existing) {
      get().bringCardToFront(id);
      get().requestFocus(id);
      return;
    }
    const meta = PANEL_META[panel];
    const def = size ?? { w: meta?.w ?? 340, h: meta?.h ?? 440 };
    let { w, h } = def;
    let adaptiveMinW: number | null = null;
    let adaptiveMinH: number | null = null;
    let x = pos?.x ?? 380 + Math.random() * 120;
    let y = pos?.y ?? 140 + Math.random() * 80;
    const liveViewport = readLiveViewport();
    const viewport = liveViewport?.rect ?? get().viewportRect ?? null;
    if (viewport) {
      // Screen chrome (minimap/dock) is fixed in px while panel geometry is
      // stored in flow units. viewportZoom is written atomically with
      // viewportRect; the live transform covers the first interaction frame.
      const measuredZoom = liveViewport?.zoom ?? get().viewportZoom;
      const safe = panelSafeViewport(viewport, measuredZoom, get().zoomPct);
      const scanSafe = panelScanViewport(get, viewport, safe, measuredZoom, get().zoomPct);
      const obstacle = minimapObstacleRect(get, viewport, measuredZoom, get().zoomPct);
      if (!size) {
        const availableH = safe.bottom - safe.top;
        const minH = meta?.minH ?? Math.min(180, Math.max(1, availableH));
        adaptiveMinH = minH;
        h = Math.max(minH, Math.min(h, availableH));
        // Size against the actual free width around the minimap. When the
        // panel can sit above it, that is wider than the conservative column
        // reservation; when it cannot, the side-lane width still prevents
        // horizontal overlap.
        const chromeGap = flowScale(measuredZoom, get().zoomPct)(12);
        const availableW = Math.max(1, Math.min(scanSafe.right - scanSafe.left, horizontalScanWidth(scanSafe, obstacle, h, chromeGap)));
        const minW = meta?.minW ?? Math.min(240, availableW);
        adaptiveMinW = minW;
        w = Math.max(minW, Math.min(w, availableW));
      }
      // The scan boundary is the hard rail/dock edge. Use it for explicit
      // openings too; scanClearPosition preserves the requested point when it
      // is already clear, but can still keep fixed chrome and existing cards
      // from being covered.
      const placementSafe = scanSafe;
      const minX = scanSafe.left;
      const maxX = scanSafe.right - w;
      const minY = scanSafe.top;
      const maxY = scanSafe.bottom - h;
      const openCount = Object.keys(get().panelNodes[board] ?? {}).length;
      const cascade = (openCount % 4) * 24;
      const centeredX = minX + (maxX - minX) / 2;
      const defaultX = panel === "inbox" ? maxX : centeredX + cascade;
      const defaultY = minY + (maxY - minY) * 0.12 + cascade;
      let clear = scanClearPositionDetailed(get(), board, scanSafe, w, h, pos ? x : defaultX, pos ? y : defaultY, measuredZoom, get().zoomPct, obstacle ? [obstacle] : []);
      if (!size && adaptiveMinW !== null && adaptiveMinH !== null && (clear.chromeOverlap > 0.5 || clear.hardOverlap > 0.5)) {
        const adapted = findAdaptivePanelSize(get(), board, scanSafe, w, h, adaptiveMinW, adaptiveMinH, pos ? x : defaultX, pos ? y : defaultY, measuredZoom, get().zoomPct, obstacle ? [obstacle] : []);
        if (adapted && (adapted.w !== w || adapted.h !== h)) {
          w = adapted.w;
          h = adapted.h;
          clear = scanClearPositionDetailed(get(), board, scanSafe, w, h, pos ? x : defaultX, pos ? y : defaultY, measuredZoom, get().zoomPct, obstacle ? [obstacle] : []);
          if (clear.chromeOverlap > 0.5 || clear.hardOverlap > 0.5) {
            clear = scanZeroOverlapPosition(get(), board, scanSafe, w, h, pos ? x : defaultX, pos ? y : defaultY, measuredZoom, get().zoomPct, obstacle ? [obstacle] : []) ?? clear;
          }
        }
      }
      x = clear.x;
      y = clear.y;
      const placeMaxX = placementSafe.right - w;
      const placeMaxY = placementSafe.bottom - h;
      x = placeMaxX >= placementSafe.left ? Math.min(Math.max(x, placementSafe.left), placeMaxX) : placementSafe.left;
      y = placeMaxY >= placementSafe.top ? Math.min(Math.max(y, placementSafe.top), placeMaxY) : placementSafe.top;
    }
    const m = { ...(get().panelNodes[board] ?? {}), [id]: { panel, x, y, w, h, ...(task && { task }) } };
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
  movePanelNode: (id, x, y, recordHistory = true) => {
    const board = get().activeBoard;
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    const entity = { kind: "panel" as const, id, board };
    const before = readLayoutPoint(get(), entity);
    const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: { ...n, x, y } } };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
    if (recordHistory) {
      get().recordLayoutTransaction("move", "panel move", [{
        entity,
        before,
        after: before ? { ...before, x, y } : { x, y },
      }]);
    }
  },
  resizePanelNode: (id, w, h, pos, recordHistory = true) => {
    const board = get().activeBoard;
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    const entity = { kind: "panel" as const, id, board };
    const before = readLayoutPoint(get(), entity);
    // PANEL_META minimums are a hard floor — a card smaller than its content
    // minimum renders a broken, unusable panel.
    const meta = PANEL_META[n.panel];
    const cw = Math.max(w, meta?.minW ?? 0);
    const ch = Math.max(h, meta?.minH ?? 0);
    const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: { ...n, ...(pos ?? {}), w: cw, h: ch } } };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
    if (recordHistory) {
      get().recordLayoutTransaction("resize", "panel resize", [{
        entity,
        before,
        after: readLayoutPoint(get(), entity),
      }]);
    }
  },
  fitPanelsToViewport: (previousViewport = null, previousWidth?, previousDockOpen?) => {
    const viewport = get().viewportRect;
    if (!viewport) return;
    const board = get().activeBoard;
    const currentNodes = get().panelNodes[board] ?? {};
    const ids = Object.keys(currentNodes);
    if (!ids.length) return;
    const currentWidth = typeof window === "undefined" ? 0 : window.innerWidth;
    const conservativeSafe = panelSafeViewport(viewport, get().viewportZoom, get().zoomPct);
    const scanSafe = panelScanViewport(get, viewport, conservativeSafe, get().viewportZoom, get().zoomPct, currentWidth);
    const currentObstacle = minimapObstacleRect(get, viewport, get().viewportZoom, get().zoomPct, currentWidth);
    const chromeObstacles = currentObstacle ? [currentObstacle] : [];
    const previousWidthValue = previousWidth ?? currentWidth;
    const previousConservativeSafe = previousViewport ? panelSafeViewport(
      previousViewport,
      get().viewportZoom,
      get().zoomPct,
    ) : null;
    const previousScanSafe = previousViewport && previousConservativeSafe ? panelScanViewport(
      get,
      previousViewport,
      previousConservativeSafe,
      get().viewportZoom,
      get().zoomPct,
      previousWidthValue,
      previousDockOpen,
    ) : null;
    const previousObstacle = previousViewport ? minimapObstacleRect(get, previousViewport, get().viewportZoom, get().zoomPct, previousWidthValue, previousDockOpen) : null;
    const previousChromeObstacles = previousObstacle ? [previousObstacle] : [];
    const chromeGap = flowScale(get().viewportZoom, get().zoomPct)(12);
    const horizontalFitWidth = (h: number) => horizontalScanWidth(scanSafe, currentObstacle, h, chromeGap);
    let changed = false;
    const fitted = { ...currentNodes };
    for (const id of ids) {
      let n = fitted[id];
      const current = { x: n.x, y: n.y, w: n.w, h: n.h };

      // A temporary fit is reversible only while the user has not manually
      // moved or resized the auto-fitted card. Once they touch it, their rect
      // becomes the source of truth and the backup is obsolete.
      if (n.viewportFit && !sameRect(current, n.viewportFit.applied)) {
        const { viewportFit: _viewportFit, ...withoutFit } = n;
        n = withoutFit;
        fitted[id] = n;
        changed = true;
      } else if (n.viewportFit && rectInside(n.viewportFit.original, scanSafe, chromeObstacles)) {
        const { viewportFit: _viewportFit, ...withoutFit } = n;
        n = { ...withoutFit, ...n.viewportFit.original };
        fitted[id] = n;
        changed = true;
        continue;
      }

      // Window resizing must not teleport cards the operator had already
      // parked partly or wholly outside the visible canvas. Only cards that
      // were fully visible just before the resize are candidates.
      if (!previousScanSafe || !rectInside(current, previousScanSafe, previousChromeObstacles) || rectInside(current, scanSafe, chromeObstacles)) continue;

      const meta = PANEL_META[n.panel];
      const availableH = Math.max(1, scanSafe.bottom - scanSafe.top);
      let h = n.collapsed ? current.h : Math.min(current.h, availableH);
      if (!n.collapsed) h = Math.max(h, meta?.minH ?? Math.min(180, Math.max(1, scanSafe.bottom - scanSafe.top)));
      const safe = scanSafe;
      const availableW = Math.max(1, Math.min(scanSafe.right - scanSafe.left, horizontalFitWidth(h)));
      let w = Math.min(current.w, availableW);
      w = Math.max(w, meta?.minW ?? Math.min(240, availableW));
      let x = Math.min(Math.max(current.x, safe.left), Math.max(safe.left, safe.right - w));
      let y = Math.min(Math.max(current.y, safe.top), Math.max(safe.top, safe.bottom - h));
      if (chromeObstacles.some((obstacle) => overlapArea({ x, y, w, h }, obstacle) > 0.5)) {
        // Clamping only uses the rectangular viewport bounds. When that still
        // intersects fixed chrome, scan for a real clear slot while ignoring
        // this panel's previous position as an obstacle to itself.
        const scanPanels = { ...fitted };
        delete scanPanels[id];
        const scanState = {
          ...get(),
          panelNodes: { ...get().panelNodes, [board]: scanPanels },
        };
        const clear = scanClearPosition(scanState, board, safe, w, h, x, y, get().viewportZoom, get().zoomPct, chromeObstacles);
        x = clear.x;
        y = clear.y;
      }
      const applied = { x, y, w, h };
      if (sameRect(applied, current)) continue;
      const original = n.viewportFit?.original ?? current;
      fitted[id] = {
        ...n,
        ...applied,
        viewportFit: sameRect(applied, original) ? undefined : { original, applied },
      };
      changed = true;
    }
    if (!changed) return;
    const next = { ...get().panelNodes, [board]: fitted };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
  },
  collapsePanelNode: (id, recordHistory = true) => {
    const { activeBoard: board, canvasId } = get();
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    const entity = { kind: "panel" as const, id, board };
    const writeCollapsed = (current: typeof n) => {
      const before = readLayoutPoint(get(), entity);
      const collapsed = { ...current, collapsed: true, expandH: current.h, h: COLLAPSED_CARD_HEIGHT };
      const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: collapsed } };
      persistCanvasValue("cv-panelnodes", get().canvasId, next);
      set({ panelNodes: next });
      if (recordHistory) {
        get().recordLayoutTransaction("resize", "panel collapse", [{
          entity,
          before,
          after: readLayoutPoint(get(), entity),
          windowState: true,
        }]);
      }
    };
    if (!n.collapsed && n.panel === "vault") {
      void saveVaultDraftsBeforeUnmount(id).then((release) => {
        if (!release) return;
        try {
          if (get().canvasId !== canvasId || get().activeBoard !== board) return;
          const current = get().panelNodes[board]?.[id];
          if (!current || current.collapsed) return;
          writeCollapsed(current);
        } finally {
          release();
        }
      });
      return;
    }
    // Collapse to the title bar, remembering the expanded height to restore.
    if (!n.collapsed) {
      writeCollapsed(n);
      return;
    }
    const before = readLayoutPoint(get(), entity);
    const m = { ...n, collapsed: false, h: n.expandH ?? n.h };
    const next = { ...get().panelNodes, [board]: { ...get().panelNodes[board], [id]: m } };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
    if (recordHistory) {
      get().recordLayoutTransaction("resize", "panel expand", [{
        entity,
        before,
        after: readLayoutPoint(get(), entity),
        windowState: true,
      }]);
    }
  },
  maximizePanelNode: (id, viewRect, recordHistory = true) => {
    const board = get().activeBoard;
    const n = get().panelNodes[board]?.[id];
    if (!n) return;
    const entity = { kind: "panel" as const, id, board };
    const before = readLayoutPoint(get(), entity);
    // Deska's maximize: fill the viewport; click again and the card goes
    // back to exactly the rect it floated at before.
    if (!n.maximized) collapseExpandedLibrary();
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
    if (recordHistory) {
      get().recordLayoutTransaction("resize", n.maximized ? "restore panel size" : "maximize panel", [{
        entity,
        before,
        after: readLayoutPoint(get(), entity),
        windowState: true,
      }]);
    }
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
  moveTermNode: (id, x, y, recordHistory = true) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const entity = { kind: "term" as const, id, board };
    const before = readLayoutPoint(get(), entity);
    const next = { ...get().termNodes, [board]: { ...get().termNodes[board], [id]: { ...n, x, y } } };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
    if (recordHistory) {
      get().recordLayoutTransaction("move", "terminal move", [{
        entity,
        before,
        after: before ? { ...before, x, y } : { x, y },
      }]);
    }
  },
  resizeTermNode: (id, w, h, pos, recordHistory = true) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const entity = { kind: "term" as const, id, board };
    const before = readLayoutPoint(get(), entity);
    const next = { ...get().termNodes, [board]: { ...get().termNodes[board], [id]: { ...n, ...(pos ?? {}), w, h } } };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
    if (recordHistory) {
      get().recordLayoutTransaction("resize", "terminal resize", [{
        entity,
        before,
        after: readLayoutPoint(get(), entity),
      }]);
    }
  },
  collapseTermNode: (id, recordHistory = true) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const entity = { kind: "term" as const, id, board };
    const before = readLayoutPoint(get(), entity);
    const m = n.collapsed
      ? { ...n, collapsed: false, h: n.expandH ?? n.h }
      : { ...n, collapsed: true, expandH: n.h, h: COLLAPSED_CARD_HEIGHT };
    const next = { ...get().termNodes, [board]: { ...get().termNodes[board], [id]: m } };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
    if (recordHistory) {
      get().recordLayoutTransaction("resize", n.collapsed ? "terminal expand" : "terminal collapse", [{
        entity,
        before,
        after: readLayoutPoint(get(), entity),
        windowState: true,
      }]);
    }
  },
  maximizeTermNode: (id, viewRect, recordHistory = true) => {
    const board = get().activeBoard;
    const n = get().termNodes[board]?.[id];
    if (!n) return;
    const entity = { kind: "term" as const, id, board };
    const before = readLayoutPoint(get(), entity);
    if (!n.maximized) collapseExpandedLibrary();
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
    if (recordHistory) {
      get().recordLayoutTransaction("resize", n.maximized ? "restore terminal size" : "maximize terminal", [{
        entity,
        before,
        after: readLayoutPoint(get(), entity),
        windowState: true,
      }]);
    }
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
    const collision = [
      get().termNodes,
      get().panelNodes,
      get().shapes,
      get().mdNodes,
      get().webNodes,
    ].some((collection) => collection[boardId]?.[id] !== undefined) ||
      (prefix === "orch-" && get().orchestrators[id]?.board === boardId);
    if (collision) {
      get().notify("That board already has this card. Move or close the existing copy first.");
      return;
    }
    const move = <T,>(all: Record<string, Record<string, T>>, key: string) => {
      const item = all[board]?.[id];
      if (!item) return all;
      const src = { ...(all[board] ?? {}) };
      delete src[id];
      const dst = { ...(all[boardId] ?? {}), [id]: item };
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
    else if (prefix === "panel-") {
      const movingPanel = get().panelNodes[board]?.[id];
      if (movingPanel?.panel === "plan") movePlanUiSnapshotForCard(canvasId, id, board, boardId);
      set({ panelNodes: move(get().panelNodes, "cv-panelnodes") });
    }
    else if (prefix === "shape-" || prefix === "card-") set({ shapes: move(get().shapes, "cv-shapes") });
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
