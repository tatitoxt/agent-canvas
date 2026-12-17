import { persistCanvasValue } from "./board-persist";
import { getDaemonClient } from "./board-connect";
import type { BoardState } from "./board";
import {
  layoutEntityExists,
  layoutNodeKindForId,
  readLayoutPoint,
  sameLayoutPoint,
  sameShapeSnapshot,
  type LayoutEntityRef,
  type LayoutGatherMeta,
  type LayoutHistoryEntry,
  type LayoutOperation,
  type LayoutPoint,
} from "./layout-history";

type SliceSet = (partial: Partial<BoardState> | ((state: BoardState) => Partial<BoardState>)) => void;
type SliceGet = () => BoardState;

const HISTORY_LIMIT = 50;

function capped(entries: LayoutHistoryEntry[]) {
  return entries.slice(-HISTORY_LIMIT);
}


type LayoutWindowNode = {
  x: number;
  y: number;
  w: number;
  h: number;
  collapsed?: boolean;
  expandH?: number;
  maximized?: boolean;
  prevRect?: { x: number; y: number; w: number; h: number };
};

function applyWindowState<T extends LayoutWindowNode>(node: T, point: LayoutPoint, includeWindowState: boolean, includeSize: boolean): T {
  const hasWindowState = includeWindowState && ("collapsed" in point || "maximized" in point || point.expandH !== undefined || point.prevRect !== undefined);
  const next: T = {
    ...node,
    x: point.x,
    y: point.y,
    ...(includeSize && point.w !== undefined ? { w: point.w } : {}),
    ...(includeSize && point.h !== undefined ? { h: point.h } : {}),
    ...(hasWindowState ? { collapsed: !!point.collapsed, maximized: !!point.maximized } : {}),
  };
  if (hasWindowState) {
    if (point.collapsed) next.collapsed = true;
    else delete next.collapsed;
    if (point.maximized) next.maximized = true;
    else delete next.maximized;
    if (point.expandH !== undefined) next.expandH = point.expandH;
    else delete next.expandH;
    if (point.prevRect) next.prevRect = { ...point.prevRect };
    else delete next.prevRect;
  }
  return next;
}

function writeEntityPoint(set: SliceSet, get: SliceGet, entity: LayoutEntityRef, point: LayoutPoint | undefined, includeWindowState: boolean, includeSize: boolean) {
  if (!layoutEntityExists(get(), entity)) return false;
  if (entity.kind === "panel") {
    const node = get().panelNodes[entity.board]?.[entity.id];
    if (!node || !point) return false;
    const next = {
      ...get().panelNodes,
      [entity.board]: {
        ...get().panelNodes[entity.board],
        [entity.id]: applyWindowState(node, point, includeWindowState, includeSize),
      },
    };
    persistCanvasValue("cv-panelnodes", get().canvasId, next);
    set({ panelNodes: next });
    return true;
  }
  if (entity.kind === "term") {
    const node = get().termNodes[entity.board]?.[entity.id];
    if (!node || !point) return false;
    const next = {
      ...get().termNodes,
      [entity.board]: {
        ...get().termNodes[entity.board],
        [entity.id]: applyWindowState(node, point, includeWindowState, includeSize),
      },
    };
    persistCanvasValue("cv-termnodes", get().canvasId, next);
    set({ termNodes: next });
    return true;
  }
  if (entity.kind === "shape") {
    const shape = get().shapes[entity.board]?.[entity.id];
    if (!shape || !point) return false;
    const next = {
      ...get().shapes,
      [entity.board]: {
        ...get().shapes[entity.board],
        [entity.id]: {
          ...shape,
          x: point.x,
          y: point.y,
          ...(includeSize && point.w !== undefined ? { w: point.w } : {}),
          ...(includeSize && point.h !== undefined ? { h: point.h } : {}),
        },
      },
    };
    persistCanvasValue("cv-shapes", get().canvasId, next);
    set({ shapes: next });
    return true;
  }

  const positions = { ...get().positions };
  if (point) positions[entity.id] = { x: point.x, y: point.y };
  else {
    if (!positions[entity.id]) return false;
    delete positions[entity.id];
  }

  const nodeKind = entity.nodeKind ?? layoutNodeKindForId(get(), entity.id);
  const sizeKey = `${entity.board}:${entity.id}`;
  const patch: Partial<BoardState> = { positions };
  const writeSize = <T extends { w: number; h?: number }>(current: Record<string, T>, key: string, persistKey: string) => {
    const next = { ...current };
    if (point?.w !== undefined) {
      next[key] = { w: point.w, ...(point.h !== undefined ? { h: point.h } : {}) } as T;
    } else {
      delete next[key];
    }
    persistCanvasValue(persistKey, get().canvasId, next);
    return next;
  };
  if (includeSize) {
    if (nodeKind === "workspace") patch.workspaceSizes = writeSize(get().workspaceSizes, entity.id, "cv-workspacesizes");
    else if (nodeKind === "orchestrator") {
      const next = { ...get().orchSizes };
      if (point?.w !== undefined) next[sizeKey] = { w: point.w, h: point.h ?? 190 };
      else delete next[sizeKey];
      localStorage.setItem("cv-orchsizes", JSON.stringify(next));
      patch.orchSizes = next;
    }
    else if (nodeKind === "md") patch.mdNodeSizes = writeSize(get().mdNodeSizes, sizeKey, "cv-mdnodesizes");
    else if (nodeKind === "web") patch.webNodeSizes = writeSize(get().webNodeSizes, sizeKey, "cv-webnodesizes");
    else patch.agentSizes = writeSize(get().agentSizes, entity.id, "cv-agentsizes");
  }

  set(patch);
  if (point) getDaemonClient()?.moveNode(entity.id, point.x, point.y);
  return true;
}

function writeGatherFrame(set: SliceSet, get: SliceGet, gather: LayoutGatherMeta, present: boolean) {
  const shapesForBoard = { ...(get().shapes[gather.board] ?? {}) };
  if (present) shapesForBoard[gather.frameShape.id] = { ...gather.frameShape };
  else delete shapesForBoard[gather.frameShape.id];
  const shapes = { ...get().shapes, [gather.board]: shapesForBoard };
  persistCanvasValue("cv-shapes", get().canvasId, shapes);
  set({ shapes });
}

function operationCount(operations: LayoutOperation[]) {
  return operations.length === 1 ? "1 card" : `${operations.length} cards`;
}

export function createHistorySlice(set: SliceSet, get: SliceGet): Pick<BoardState, "moveHistory" | "redoHistory" | "recordLayoutTransaction" | "undoMove" | "redoMove" | "undoGather"> {
  const applyEntry = (direction: "undo" | "redo"): boolean => {
    const undoing = direction === "undo";
    const source = undoing ? get().moveHistory : get().redoHistory;
    const entry = source[source.length - 1];
    if (!entry) return false;

    const applied: LayoutOperation[] = [];
    const includeSize = entry.kind === "resize";
    let skipped = 0;
    for (const op of entry.ops) {
      const current = readLayoutPoint(get(), op.entity);
      const expected = undoing ? op.after : op.before;
      const target = undoing ? op.before : op.after;
      if (!sameLayoutPoint(current, expected, !!op.windowState, includeSize)) {
        skipped++;
        continue;
      }
      if (!target && op.entity.kind !== "node") {
        skipped++;
        continue;
      }
      if (writeEntityPoint(set, get, op.entity, target, !!op.windowState, includeSize)) applied.push(op);
      else skipped++;
    }

    let gatherMeta = entry.gather ? { ...entry.gather } : undefined;
    let frameChanged = false;
    if (entry.gather) {
      const gather = entry.gather;
      const currentFrame = get().shapes[gather.board]?.[gather.frameShape.id];
      if (undoing) {
        let restoreFrame = false;
        if (sameShapeSnapshot(currentFrame, gather.frameShape)) {
          writeGatherFrame(set, get, gather, false);
          restoreFrame = true;
          frameChanged = true;
        } else if (currentFrame) {
          skipped++;
        }
        gatherMeta = { ...gather, restoreFrame };
      } else if (gather.restoreFrame) {
        if (!currentFrame) {
          writeGatherFrame(set, get, gather, true);
          frameChanged = true;
        } else if (!sameShapeSnapshot(currentFrame, gather.frameShape)) {
          skipped++;
        }
      }
    }

    const remainingSource = source.slice(0, -1);
    if (!applied.length && !frameChanged) {
      if (undoing) set({ moveHistory: remainingSource });
      else set({ redoHistory: remainingSource });
      get().notify(`${entry.label} not ${undoing ? "undone" : "redone"} — concurrent canvas changes own the card now`);
      return false;
    }

    const inverse: LayoutHistoryEntry = {
      ...entry,
      ops: applied,
      ...(gatherMeta ? { gather: gatherMeta } : {}),
    };
    if (undoing) {
      set({
        moveHistory: remainingSource,
        redoHistory: capped([...get().redoHistory, inverse]),
      });
    } else {
      set({
        redoHistory: remainingSource,
        moveHistory: capped([...get().moveHistory, inverse]),
      });
    }
    if (entry.kind === "gather" && applied.length) {
      const token = Date.now() + Math.random();
      set({ gatherMotion: { ids: applied.map((op) => op.entity.id), token } });
      setTimeout(() => {
        if (get().gatherMotion?.token === token) set({ gatherMotion: null });
      }, 330);
      setTimeout(() => get().requestView(), 20);
    }
    if (skipped) {
      get().notify(`${entry.label} ${undoing ? "undone" : "redone"} partially — ${operationCount(applied)} restored, ${skipped} conflicting item${skipped === 1 ? "" : "s"} left untouched`);
    }
    return true;
  };

  return {
    moveHistory: [],
    redoHistory: [],
    recordLayoutTransaction: (kind, label, ops, gather) => {
      const cleanOps = ops.filter((op) => layoutEntityExists(get(), op.entity) && !sameLayoutPoint(op.before, op.after));
      if (!cleanOps.length && !gather) return;
      const entry: LayoutHistoryEntry = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        kind,
        label,
        ops: cleanOps,
        ...(gather ? { gather } : {}),
      };
      set((state) => ({
        moveHistory: capped([...state.moveHistory, entry]),
        redoHistory: [],
      }));
    },
    undoMove: () => applyEntry("undo"),
    redoMove: () => applyEntry("redo"),
    undoGather: () => {
      get().undoMove();
    },
  };
}
