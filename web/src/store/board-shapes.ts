/* Whiteboard shapes, pinned cards and orchestrator wiring. Extracted from
 * board.ts; behavior identical, state composed into the same useBoard store. */
import { persistCanvasValue, persistOrchestrators } from "./board-persist";
import { getDaemonClient } from "./board-connect";
import type { BoardState } from "./board";
import { readLayoutPoint } from "./layout-history";

type SliceSet = (partial: Partial<BoardState> | ((state: BoardState) => Partial<BoardState>)) => void;
type SliceGet = () => BoardState;

const daemon = {
  get client() {
    return getDaemonClient();
  },
};

export function createShapesSlice(set: SliceSet, get: SliceGet): Pick<BoardState, "orchSizes" | "resizeOrchestrator" | "anchors" | "shapes" | "addShape" | "pinCard" | "pinArtifact" | "moveShape" | "updateShape" | "deleteShape" | "orchestrators" | "wiringFrom" | "spawnOrchestrator" | "setWiring" | "toggleWire"> {
  return {
  orchSizes: (() => {
    try { return JSON.parse(localStorage.getItem("cv-orchsizes") ?? "{}"); } catch { return {}; }
  })(),
  resizeOrchestrator: (id, w, h, persist = true, boardId = get().activeBoard, pos, recordHistory = true) => {
    const entity = { kind: "node" as const, id, board: boardId, nodeKind: "orchestrator" as const };
    const before = readLayoutPoint(get(), entity);
    const next = { ...get().orchSizes, [`${boardId}:${id}`]: { w: Math.max(292, w), h: Math.max(190, h) } };
    if (persist) localStorage.setItem("cv-orchsizes", JSON.stringify(next));
    set({ orchSizes: next, ...(pos ? { positions: { ...get().positions, [id]: pos } } : {}) });
    if (persist && pos) daemon.client?.moveNode(id, pos.x, pos.y);
    if (recordHistory) {
      get().recordLayoutTransaction("resize", "orchestrator resize", [{
        entity,
        before,
        after: readLayoutPoint(get(), entity),
      }]);
    }
  },
  anchors: (() => {
    try { return JSON.parse(localStorage.getItem("cv-anchors") ?? "{}"); } catch { return {}; }
  })(),
  shapes: {},

  addShape: (kind) => {
    const { activeBoard, shapes, viewportRect } = get();
    const id = `shape-${Math.random().toString(36).slice(2, 10)}`;
    const w = kind === "sticky" ? 170 : 190;
    const h = kind === "sticky" ? 150 : 120;
    const x = viewportRect
      ? Math.max(viewportRect.left, Math.min((viewportRect.left + viewportRect.right - w) / 2, viewportRect.right - w))
      : 300 + Math.random() * 200;
    const y = viewportRect
      ? Math.max(viewportRect.top, Math.min((viewportRect.top + viewportRect.bottom - h) / 2, viewportRect.bottom - h))
      : 200 + Math.random() * 140;
    const def = {
      id,
      kind,
      x,
      y,
      w,
      h,
      color: kind === "sticky" ? "#e0c04a" : "#e8e6e3",
      text: "",
    };
    const next = { ...shapes, [activeBoard]: { ...(shapes[activeBoard] ?? {}), [id]: def } };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
  },

  pinCard: (title, body, color, anchor, pos) => {
    const { activeBoard, shapes } = get();
    const id = `card-${Math.random().toString(36).slice(2, 10)}`;
    const def = {
      id,
      kind: "pin" as const,
      x: pos?.x ?? 320 + Math.random() * 240,
      y: pos?.y ?? 220 + Math.random() * 160,
      w: 380,
      h: 240,
      color: color ?? "#f5a524",
      title,
      text: body ?? "",
      anchor,
    };
    const next = { ...shapes, [activeBoard]: { ...(shapes[activeBoard] ?? {}), [id]: def } };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    if (anchor) {
      const a = { ...get().anchors, [activeBoard]: { ...(get().anchors[activeBoard] ?? {}), [id]: anchor } };
      persistCanvasValue("cv-anchors", get().canvasId, a);
      set({ shapes: next, anchors: a });
    } else {
      set({ shapes: next });
    }
    // A pin is an explicit "put this in front of me" action — surface the
    // card above whatever is already on the board, same as panel/term cards.
    get().bringCardToFront(id);
  },

  pinArtifact: (artifact, pos) => {
    const { activeBoard, shapes } = get();
    const existing = Object.values(shapes[activeBoard] ?? {}).find((shape) => shape.artifactId === artifact.artifact_id);
    if (existing) {
      get().requestFocus(existing.id);
      return;
    }
    const id = `artifact-${artifact.artifact_id}`;
    const def = {
      id,
      kind: "artifact" as const,
      x: pos?.x ?? 320 + Math.random() * 240,
      y: pos?.y ?? 220 + Math.random() * 160,
      w: 440,
      h: 320,
      color: "#7ba3cf",
      title: artifact.title,
      text: artifact.text ?? artifact.path ?? "",
      artifactId: artifact.artifact_id,
      artifactKind: artifact.kind,
      anchor: "artifacts",
    };
    const next = { ...shapes, [activeBoard]: { ...(shapes[activeBoard] ?? {}), [id]: def } };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
    get().bringCardToFront(id);
  },

  moveShape: (id, x, y, recordHistory = true) => {
    const { activeBoard, shapes } = get();
    const s = shapes[activeBoard]?.[id];
    if (!s) return;
    const entity = { kind: "shape" as const, id, board: activeBoard };
    const before = readLayoutPoint(get(), entity);
    const next = { ...shapes, [activeBoard]: { ...shapes[activeBoard], [id]: { ...s, x, y } } };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
    if (recordHistory) {
      get().recordLayoutTransaction("move", "shape move", [{
        entity,
        before,
        after: before ? { ...before, x, y } : { x, y },
      }]);
    }
  },

  updateShape: (id, patch, persist = true) => {
    const { activeBoard, shapes } = get();
    const s = shapes[activeBoard]?.[id];
    if (!s) return;
    const geometryTouched = ["x", "y", "w", "h"].some((key) => key in patch);
    const entity = { kind: "shape" as const, id, board: activeBoard };
    const before = geometryTouched ? readLayoutPoint(get(), entity) : undefined;
    const next = { ...shapes, [activeBoard]: { ...shapes[activeBoard], [id]: { ...s, ...patch } } };
    if (persist) persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
    if (geometryTouched) {
      get().recordLayoutTransaction("resize", "shape resize", [{
        entity,
        before,
        after: readLayoutPoint(get(), entity),
      }]);
    }
  },

  deleteShape: (id) => {
    const { activeBoard, shapes } = get();
    const boardShapes = { ...(shapes[activeBoard] ?? {}) };
    delete boardShapes[id];
    const next = { ...shapes, [activeBoard]: boardShapes };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
  },

  orchestrators: {},
  wiringFrom: null,

  spawnOrchestrator: () => {
    const id = `orch-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const orchestrators = {
      ...get().orchestrators,
      [id]: { name: "Orchestrator", board: get().activeBoard, wired: [] as string[] },
    };
    try {
      persistOrchestrators(get().canvasId, orchestrators);
    } catch { /* private mode — wiring lives in memory only */ }
    set({ orchestrators });
    get().moveNode(id, 420, 80, false);
  },

  setWiring: (orchId) => set({ wiringFrom: orchId }),

  toggleWire: (orchId, agentId) => {
    const all = get().orchestrators;
    const cur = all[orchId];
    if (!cur) return;
    const wired = cur.wired.includes(agentId)
      ? cur.wired.filter((x) => x !== agentId)
      : [...cur.wired, agentId];
    const orchestrators = { ...all, [orchId]: { ...cur, wired } };
    try {
      persistOrchestrators(get().canvasId, orchestrators);
    } catch { /* see spawnOrchestrator */ }
    set({ orchestrators });
  },
  };
}
