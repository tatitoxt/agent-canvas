import type { ShapeDef } from "../board/types";

export type LayoutEntityKind = "node" | "panel" | "term" | "shape";
export type LayoutNodeKind = "agent" | "workspace" | "orchestrator" | "md" | "web";

export type LayoutEntityRef = {
  kind: LayoutEntityKind;
  id: string;
  board: string;
  nodeKind?: LayoutNodeKind;
};

export type LayoutRect = { x: number; y: number; w: number; h: number };

/** Geometry stored for one card entity. `w`/`h` are absent when the entity
 * still uses its default size rather than a persisted override. Panel and
 * terminal points also carry their collapse/maximize bookkeeping, so those
 * state transitions remain part of the same atomic geometry history. */
export type LayoutPoint = {
  x: number;
  y: number;
  w?: number;
  h?: number;
  collapsed?: boolean;
  expandH?: number;
  maximized?: boolean;
  prevRect?: LayoutRect;
};

export type LayoutOperation = {
  entity: LayoutEntityRef;
  before?: LayoutPoint;
  after?: LayoutPoint;
  /** Panel/terminal collapse and maximize operations own window-state fields;
   * ordinary move/resize operations deliberately leave them alone. */
  windowState?: boolean;
};

export type LayoutGatherMeta = {
  board: string;
  frameShape: ShapeDef;
  restoreFrame: boolean;
};

export type LayoutHistoryEntry = {
  id: string;
  kind: "move" | "resize" | "gather";
  label: string;
  ops: LayoutOperation[];
  gather?: LayoutGatherMeta;
};

type LayoutReadState = {
  positions: Record<string, { x: number; y: number }>;
  agentSizes: Record<string, { w: number; h?: number }>;
  workspaceSizes: Record<string, { w: number; h: number }>;
  orchSizes: Record<string, { w: number; h: number }>;
  mdNodeSizes: Record<string, { w: number; h: number }>;
  webNodeSizes: Record<string, { w: number; h: number }>;
  agents: Record<string, { board_id?: string | null }>;
  workspaces: Record<string, { board_id?: string | null }>;
  orchestrators: Record<string, { board: string }>;
  mdNodes: Record<string, Record<string, string>>;
  webNodes: Record<string, Record<string, string>>;
  panelNodes: Record<string, Record<string, { x: number; y: number; w: number; h: number; collapsed?: boolean; expandH?: number; maximized?: boolean; prevRect?: LayoutRect }>>;
  termNodes: Record<string, Record<string, { x: number; y: number; w: number; h: number; collapsed?: boolean; expandH?: number; maximized?: boolean; prevRect?: LayoutRect }>>;
  shapes: Record<string, Record<string, { x: number; y: number; w: number; h: number }>>;
};

function withSize(point: { x: number; y: number }, size: { w: number; h?: number } | undefined): LayoutPoint {
  return {
    x: point.x,
    y: point.y,
    ...(size?.w !== undefined ? { w: size.w } : {}),
    ...(size?.h !== undefined ? { h: size.h } : {}),
  };
}

function readNodeSize(state: LayoutReadState, entity: LayoutEntityRef) {
  const nodeKind = entity.nodeKind ?? layoutNodeKindForId(state, entity.id);
  if (nodeKind === "workspace") return state.workspaceSizes[entity.id];
  if (nodeKind === "orchestrator") return state.orchSizes[`${entity.board}:${entity.id}`];
  if (nodeKind === "md") return state.mdNodeSizes[`${entity.board}:${entity.id}`];
  if (nodeKind === "web") return state.webNodeSizes[`${entity.board}:${entity.id}`];
  return state.agentSizes[entity.id];
}


/** Whether the entity still belongs to the board its operation was recorded
 * on. Deleting a card or moving certain node kinds across boards is itself a
 * concurrent layout mutation, so stale geometry must never resurrect it. */
export function layoutEntityExists(state: LayoutReadState, entity: LayoutEntityRef): boolean {
  if (entity.kind === "panel") return !!state.panelNodes[entity.board]?.[entity.id];
  if (entity.kind === "term") return !!state.termNodes[entity.board]?.[entity.id];
  if (entity.kind === "shape") return !!state.shapes[entity.board]?.[entity.id];
  const nodeKind = entity.nodeKind ?? layoutNodeKindForId(state, entity.id);
  if (nodeKind === "workspace") {
    const workspace = state.workspaces[entity.id];
    return !!workspace && (workspace.board_id ?? "main") === entity.board;
  }
  if (nodeKind === "orchestrator") return state.orchestrators[entity.id]?.board === entity.board;
  if (nodeKind === "md") return !!state.mdNodes[entity.board]?.[entity.id];
  if (nodeKind === "web") return !!state.webNodes[entity.board]?.[entity.id];
  const agent = state.agents[entity.id];
  return !!agent && (agent.board_id ?? "main") === entity.board;
}

export function readLayoutPoint(state: LayoutReadState, entity: LayoutEntityRef): LayoutPoint | undefined {
  if (entity.kind === "panel" || entity.kind === "term") {
    const nodes = entity.kind === "panel" ? state.panelNodes : state.termNodes;
    const node = nodes[entity.board]?.[entity.id];
    return node ? {
      x: node.x,
      y: node.y,
      w: node.w,
      h: node.h,
      collapsed: !!node.collapsed,
      ...(node.expandH !== undefined ? { expandH: node.expandH } : {}),
      maximized: !!node.maximized,
      ...(node.prevRect ? { prevRect: { ...node.prevRect } } : {}),
    } : undefined;
  }
  if (entity.kind === "shape") {
    const shape = state.shapes[entity.board]?.[entity.id];
    return shape ? { x: shape.x, y: shape.y, w: shape.w, h: shape.h } : undefined;
  }
  const point = state.positions[entity.id];
  return point ? withSize(point, readNodeSize(state, entity)) : undefined;
}

function sameLayoutRect(a: LayoutRect | undefined, b: LayoutRect | undefined): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

export function sameLayoutPoint(a: LayoutPoint | undefined, b: LayoutPoint | undefined, includeWindowState = true, includeSize = true): boolean {
  if (!a || !b) return a === b;
  if (a.x !== b.x || a.y !== b.y) return false;
  if (includeSize && (a.w !== b.w || a.h !== b.h)) return false;
  if (!includeWindowState) return true;
  return !!a.collapsed === !!b.collapsed && a.expandH === b.expandH &&
    !!a.maximized === !!b.maximized && sameLayoutRect(a.prevRect, b.prevRect);
}

export function layoutEntityKindForId(id: string, nodeType?: string): LayoutEntityKind {
  if (nodeType === "shape" || id.startsWith("shape-") || id.startsWith("card-") || id.startsWith("artifact-")) return "shape";
  if (nodeType === "panel" || id.startsWith("panel-")) return "panel";
  if (nodeType === "term" || id.startsWith("term-")) return "term";
  return "node";
}

export function layoutNodeKindForId(state: Pick<LayoutReadState, "workspaces">, id: string): LayoutNodeKind {
  if (state.workspaces[id]) return "workspace";
  if (id.startsWith("orch-")) return "orchestrator";
  if (id.startsWith("md-")) return "md";
  if (id.startsWith("web-")) return "web";
  return "agent";
}

export function layoutEntityForId(state: Pick<LayoutReadState, "workspaces">, id: string, board: string, nodeType?: string): LayoutEntityRef {
  const kind = layoutEntityKindForId(id, nodeType);
  return {
    kind,
    id,
    board,
    ...(kind === "node" ? { nodeKind: layoutNodeKindForId(state, id) } : {}),
  };
}

export function sameShapeSnapshot(current: ShapeDef | undefined, snapshot: ShapeDef): boolean {
  return Boolean(
    current &&
    current.id === snapshot.id &&
    current.kind === snapshot.kind &&
    current.x === snapshot.x &&
    current.y === snapshot.y &&
    current.w === snapshot.w &&
    current.h === snapshot.h &&
    current.color === snapshot.color &&
    current.text === snapshot.text &&
    current.title === snapshot.title &&
    current.anchor === snapshot.anchor &&
    current.artifactId === snapshot.artifactId &&
    current.artifactKind === snapshot.artifactKind &&
    current.group === snapshot.group,
  );
}
