import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  useStore,
  type Edge,
  type EdgeProps,
  type ReactFlowState,
} from "@xyflow/react";
import { memo } from "react";
import type { DelegationEdgeData } from "./types";
import { useBoard } from "../store/board";
import { countRender } from "../lib/renderProbe";

/**
 * Edges are quiet hairlines with a small glass label — the record of a
 * delegation (task down, result back), not decorative wires.
 */
const STATE_STYLE = {
  delegated: { stroke: "color-mix(in srgb, var(--cv-accent) 55%, transparent)", chip: "task" },
  returned: { stroke: "color-mix(in srgb, var(--cv-done) 55%, transparent)", chip: "result" },
  failed: { stroke: "color-mix(in srgb, var(--cv-blocked) 55%, transparent)", chip: "failed" },
} as const;

type Rect = { x: number; y: number; w: number; h: number };
type PositionNode = {
  id: string;
  parentId?: string;
  type?: string;
  position: Point;
  width?: unknown;
  height?: unknown;
  measured?: { width?: number; height?: number };
  internals?: { positionAbsolute?: Point };
};
type LayoutEdge = {
  id: string;
  source: string;
  target: string;
  type?: string;
  data?: DelegationEdgeData;
};

type DelegationGeometry = {
  nodes: PositionNode[];
  edges: LayoutEdge[];
};

function samePoint(a?: Point, b?: Point): boolean {
  return a?.x === b?.x && a?.y === b?.y;
}

function delegationGeometryEqual(a: DelegationGeometry, b: DelegationGeometry): boolean {
  if (a.nodes.length !== b.nodes.length || a.edges.length !== b.edges.length) return false;
  for (let i = 0; i < a.nodes.length; i++) {
    const x = a.nodes[i], y = b.nodes[i];
    if (
      x.id !== y.id
      || x.parentId !== y.parentId
      || x.type !== y.type
      || !samePoint(x.position, y.position)
      || !Object.is(x.width, y.width)
      || !Object.is(x.height, y.height)
      || x.measured?.width !== y.measured?.width
      || x.measured?.height !== y.measured?.height
      || !samePoint(x.internals?.positionAbsolute, y.internals?.positionAbsolute)
    ) return false;
  }
  for (let i = 0; i < a.edges.length; i++) {
    const x = a.edges[i], y = b.edges[i];
    if (
      x.id !== y.id
      || x.source !== y.source
      || x.target !== y.target
      || x.type !== y.type
      || x.data?.state !== y.data?.state
      || x.data?.task !== y.data?.task
      || x.data?.result !== y.data?.result
      || x.data?.files !== y.data?.files
    ) return false;
  }
  return true;
}

function delegationEdgePropsEqual(
  prev: EdgeProps<Edge<DelegationEdgeData>>,
  next: EdgeProps<Edge<DelegationEdgeData>>,
): boolean {
  return prev.id === next.id
    && prev.source === next.source
    && prev.target === next.target
    && prev.sourceX === next.sourceX
    && prev.sourceY === next.sourceY
    && prev.targetX === next.targetX
    && prev.targetY === next.targetY
    && prev.sourcePosition === next.sourcePosition
    && prev.targetPosition === next.targetPosition
    && prev.markerEnd === next.markerEnd
    && prev.data?.state === next.data?.state
    && prev.data?.task === next.data?.task
    && prev.data?.result === next.data?.result
    && prev.data?.files === next.data?.files;
}

let delegationGeometryCache: { state: ReactFlowState; value: DelegationGeometry } | null = null;
const delegationMeasuredSizeCache = new Map<string, { width?: number; height?: number }>();

function selectDelegationGeometry(state: ReactFlowState): DelegationGeometry {
  // Every delegation edge subscribes to the same geometry. React Flow store
  // updates create a fresh state object even when node internals were the
  // only mutated values, so the state reference is a safe per-update cache key.
  if (delegationGeometryCache?.state === state) return delegationGeometryCache.value;
  // Read measured geometry from the internal node lookup, not the user-node
  // array: controlled rebuilds omit `measured` there even when React Flow has
  // already measured the rendered card, which would look like a geometry change.
  const nodes = ([...state.nodeLookup.values()] as unknown as PositionNode[]).map((node) => {
    const cached = delegationMeasuredSizeCache.get(node.id);
    // Controlled node rebuilds briefly drop ResizeObserver measurements and
    // then restore the same values. Carry the last real measurement across
    // that transient hole; when an actual resize reports a new value below,
    // the cache updates and routing still reacts.
    const measured = node.measured || cached
      ? {
          width: node.measured?.width ?? cached?.width,
          height: node.measured?.height ?? cached?.height,
        }
      : undefined;
    if (measured?.width !== undefined || measured?.height !== undefined) {
      delegationMeasuredSizeCache.set(node.id, measured);
    }
    return {
      id: node.id,
      parentId: node.parentId,
      type: node.type,
      position: { x: node.position.x, y: node.position.y },
      width: node.width,
      height: node.height,
      measured,
      internals: node.internals?.positionAbsolute
        ? { positionAbsolute: { x: node.internals.positionAbsolute.x, y: node.internals.positionAbsolute.y } }
        : undefined,
    };
  });
  const alive = new Set(nodes.map((node) => node.id));
  for (const id of delegationMeasuredSizeCache.keys()) {
    if (!alive.has(id)) delegationMeasuredSizeCache.delete(id);
  }
  const edges = (state.edges as unknown as LayoutEdge[])
    .filter((edge) => edge.type === "delegation")
    .map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: edge.type,
      data: edge.data,
    }));
  // Sorting keeps the subscription stable when React Flow reorders its arrays
  // for selection/z-index bookkeeping; obstacle layout is order-independent.
  const value = {
    nodes: nodes.sort((a, b) => a.id.localeCompare(b.id)),
    edges: edges.sort((a, b) => a.id.localeCompare(b.id)),
  };
  delegationGeometryCache = { state, value };
  return value;
}

export function absoluteNodePosition(node: PositionNode, nodesById: Map<string, PositionNode>, seen = new Set<string>()): Point {
  const internal = node.internals?.positionAbsolute;
  if (internal) return internal;
  if (!node.parentId || seen.has(node.id)) return node.position;
  seen.add(node.id);
  const parent = nodesById.get(node.parentId);
  if (!parent) return node.position;
  const parentPosition = absoluteNodePosition(parent, nodesById, seen);
  return { x: parentPosition.x + node.position.x, y: parentPosition.y + node.position.y };
}

const pad = 14;
type Point = { x: number; y: number };

function segmentHitsRect(a: Point, b: Point, r: Rect): boolean {
  const left = r.x - pad, right = r.x + r.w + pad;
  const top = r.y - pad, bottom = r.y + r.h + pad;
  if (Math.abs(a.x - b.x) < 0.01) {
    return a.x >= left && a.x <= right && Math.max(Math.min(a.y, b.y), top) <= Math.min(Math.max(a.y, b.y), bottom);
  }
  if (Math.abs(a.y - b.y) < 0.01) {
    return a.y >= top && a.y <= bottom && Math.max(Math.min(a.x, b.x), left) <= Math.min(Math.max(a.x, b.x), right);
  }
  // Cubic clear-path check; sample at a density based on its length so a
  // narrow crossing cannot slip between fixed, widely spaced samples.
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  const steps = Math.max(24, Math.ceil(length / 8));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t;
    if (x >= left && x <= right && y >= top && y <= bottom) return true;
  }
  return false;
}

function pathClear(points: Point[], obstacles: Rect[]): boolean {
  for (let i = 1; i < points.length; i++) {
    if (obstacles.some((r) => segmentHitsRect(points[i - 1], points[i], r))) return false;
  }
  return true;
}

function pathLength(points: Point[]): number {
  return points.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - points[i].x, p.y - points[i].y), 0);
}

/** Route around every intervening card. Try compact horizontal and vertical
 * lanes first, then outer lanes around the complete obstacle bounds. */
export function detourPath(
  sx: number, sy: number, tx: number, ty: number, obstacles: Rect[], labelWidth = 0,
  labelObstacles: Rect[] = obstacles,
): { path: string; lx: number; ly: number } {
  const start = { x: sx, y: sy }, end = { x: tx, y: ty };
  const mx = (sx + tx) / 2, my = (sy + ty) / 2;
  const labelFits = (x: number, y: number) => {
    if (labelWidth <= 0) return true;
    const label = { x: x - labelWidth / 2, y: y - 13, w: labelWidth, h: 26 };
    return labelObstacles.every((r) =>
      label.x + label.w < r.x - 4 || label.x > r.x + r.w + 4 ||
      label.y + label.h < r.y - 4 || label.y > r.y + r.h + 4,
    );
  };
  const routeLabel = (points: Point[]) => {
    const choices = points.slice(1).flatMap((to, i) => {
      const from = points[i];
      const length = Math.hypot(to.x - from.x, to.y - from.y);
      const horizontal = Math.abs(to.y - from.y) < 0.01;
      const offsets = [0, -22, 22, -44, 44];
      return [0.1, 0.25, 0.5, 0.75, 0.9].flatMap((t) => offsets.map((offset) => ({
        x: from.x + (to.x - from.x) * t + (horizontal ? 0 : offset),
        y: from.y + (to.y - from.y) * t + (horizontal ? offset : 0),
        length,
        horizontal,
        rank: Number(horizontal) * 1000 + Math.min(length, Math.max(labelWidth, 1) * 2) * 2 -
          Math.abs(offset) * 3 - Math.abs(t - 0.5) * 20,
      })));
    }).filter((point) => labelFits(point.x, point.y));
    return choices.sort((a, b) => b.rank - a.rank)[0];
  };
  const cubicHit = obstacles.some((r) => {
    let prev = start;
    for (let i = 1; i <= 48; i++) {
      const t = i / 48, u = 1 - t;
      const p = {
        x: u ** 3 * sx + 3 * u ** 2 * t * mx + 3 * u * t ** 2 * mx + t ** 3 * tx,
        y: u ** 3 * sy + 3 * u ** 2 * t * sy + 3 * u * t ** 2 * ty + t ** 3 * ty,
      };
      if (segmentHitsRect(prev, p, r)) return true;
      prev = p;
    }
    return false;
  });
  if (!cubicHit) {
    if (labelWidth > 0) {
      const pointOnCubic = (t: number) => {
        const u = 1 - t;
        return {
          x: u ** 3 * sx + 3 * u ** 2 * t * mx + 3 * u * t ** 2 * mx + t ** 3 * tx,
          y: u ** 3 * sy + 3 * u ** 2 * t * sy + 3 * u * t ** 2 * ty + t ** 3 * ty,
        };
      };
      const tangentAt = (t: number) => {
        const u = 1 - t;
        const dx = 3 * u ** 2 * (mx - sx) + 3 * t ** 2 * (tx - mx);
        const dy = 6 * u * t * (ty - sy);
        const length = Math.hypot(dx, dy) || 1;
        return { x: dx / length, y: dy / length };
      };
      const overlaps = (x: number, y: number) => {
        const label = { x: x - labelWidth / 2, y: y - 13, w: labelWidth, h: 26 };
        return labelObstacles.filter((r) =>
          label.x < r.x + r.w + 4 && label.x + label.w > r.x - 4 &&
          label.y < r.y + r.h + 4 && label.y + label.h > r.y - 4,
        ).length;
      };
      const makeChoices = (normalOffsets: number[], tangentShifts: number[]) =>
        [0.5, 0.38, 0.62].flatMap((t) => {
          const point = pointOnCubic(t);
          const tangent = tangentAt(t);
          const normal = { x: -tangent.y, y: tangent.x };
          return normalOffsets.flatMap((offset) => tangentShifts.map((tangentShift) => ({
            x: point.x + normal.x * offset + tangent.x * tangentShift,
            y: point.y + normal.y * offset + tangent.y * tangentShift,
            t,
            offset,
            tangentShift,
            distance: Math.hypot(offset, tangentShift),
          })));
        });
      const nearChoices = makeChoices([0, -18, 18, -34, 34, -52, 52, -76, 76, -104, 104], [0]);
      const choices = nearChoices.some((p) => overlaps(p.x, p.y) === 0)
        ? nearChoices
        : [
            ...nearChoices,
            ...makeChoices([-136, 136, -168, 168, -208, 208], [0, -40, 40, -80, 80, -120, 120, -160, 160]),
          ];
      const point = choices.sort((a, b) =>
        overlaps(a.x, a.y) - overlaps(b.x, b.y) ||
        a.distance - b.distance ||
        Math.abs(a.t - 0.5) - Math.abs(b.t - 0.5),
      )[0];
      return { path: `M ${sx},${sy} C ${mx},${sy} ${mx},${ty} ${tx},${ty}`, lx: point.x, ly: point.y };
    }
    return { path: `M ${sx},${sy} C ${mx},${sy} ${mx},${ty} ${tx},${ty}`, lx: mx, ly: my };
  }

  const clearance = pad + 22;
  const minY = Math.min(sy, ty, ...obstacles.map((r) => r.y - clearance));
  const maxY = Math.max(sy, ty, ...obstacles.map((r) => r.y + r.h + clearance));
  const minX = Math.min(sx, tx, ...obstacles.map((r) => r.x - clearance));
  const maxX = Math.max(sx, tx, ...obstacles.map((r) => r.x + r.w + clearance));
  const yLanes = [...new Set([
    my, minY, maxY,
    ...obstacles.flatMap((r) => [r.y - clearance, r.y + r.h + clearance]),
  ])];
  const xLanes = [...new Set([
    mx, minX, maxX,
    ...obstacles.flatMap((r) => [r.x - clearance, r.x + r.w + clearance]),
  ])];
  const candidates: Point[][] = [];
  for (const y of yLanes) candidates.push([start, { x: sx, y }, { x: tx, y }, end]);
  for (const x of xLanes) candidates.push([start, { x, y: sy }, { x, y: ty }, end]);
  const routes = candidates
    .filter((points) => pathClear(points, obstacles))
    .map((points) => points.filter((p, i) => i === 0 || p.x !== points[i - 1].x || p.y !== points[i - 1].y))
    .sort((a, b) => pathLength(a) - pathLength(b));
  const route = routes.find((points) => routeLabel(points)) ?? routes[0];

  if (!route) {
    // A final broad lane encloses the whole obstacle field. In normal boards
    // one of the compact candidates above succeeds; this is a defensive path.
    const y = Math.abs(my - minY) < Math.abs(my - maxY) ? minY - clearance : maxY + clearance;
    return { path: `M ${sx},${sy} L ${sx},${y} L ${tx},${y} L ${tx},${ty}`, lx: mx, ly: y };
  }
  const path = route.map((p, i) => `${i ? "L" : "M"} ${p.x},${p.y}`).join(" ");
  const labelPoint = routeLabel(route);
  if (labelPoint) return { path, lx: labelPoint.x, ly: labelPoint.y };
  const horizontal = route.find((p, i) => i > 0 && Math.abs(p.y - route[i - 1].y) < 0.01 && Math.abs(p.x - route[i - 1].x) > 1);
  const labelIndex = horizontal ? route.indexOf(horizontal) : 1;
  const labelFrom = route[Math.max(0, labelIndex - 1)];
  const labelTo = route[Math.min(route.length - 1, labelIndex)];
  return { path, lx: (labelFrom.x + labelTo.x) / 2, ly: (labelFrom.y + labelTo.y) / 2 };
}

function delegationLabel(data?: DelegationEdgeData): string | undefined {
  return data?.state === "returned"
    ? `${data.result ?? ""}${data.files ? ` · ${data.files} file${data.files === 1 ? "" : "s"}` : ""}`
    : data?.task;
}

function delegationLabelWidth(label?: string): number {
  return Math.min(208, Math.max(96, (label?.length ?? 0) * 6.1 + 44));
}

function numericSize(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function measuredNodes(nodes: PositionNode[]) {
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  return nodes
    .filter((n) => n.type !== "workspace")
    .map((n) => {
      const p = absoluteNodePosition(n, nodesById);
      const w = n.measured?.width ?? numericSize(n.width) ?? 380;
      const h = n.measured?.height ?? numericSize(n.height) ?? 200;
      return { id: n.id, x: p.x, y: p.y, w, h };
    });
}

/** Compute label placement for the whole delegation layer in one deterministic
 * pass. Edge components render independently; without this shared pass their
 * labels can clear every card yet still land on top of another label. */
export function layoutDelegationLabels(nodes: PositionNode[], edges: LayoutEdge[]): Map<string, Point> {
  const measured = measuredNodes(nodes);
  const nodeById = new Map(measured.map((n) => [n.id, n]));
  const allNodeObstacles = measured.map((n) => ({ x: n.x - 8, y: n.y - 8, w: n.w + 16, h: n.h + 16 }));
  const placements = new Map<string, Point>();
  const placedLabels: Rect[] = [];

  for (const edge of edges.filter((e) => e.type === "delegation").sort((a, b) => a.id.localeCompare(b.id))) {
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    const label = delegationLabel(edge.data);
    if (!source || !target || !label) continue;
    const sx = source.x + source.w;
    const sy = source.y + source.h / 2;
    const tx = target.x;
    const ty = target.y + target.h / 2;
    const nodeObstacles = allNodeObstacles.filter((_, i) => measured[i].id !== edge.source && measured[i].id !== edge.target);
    const labelWidth = delegationLabelWidth(label);
    const routed = detourPath(sx, sy, tx, ty, nodeObstacles, labelWidth, [...allNodeObstacles, ...placedLabels]);
    placements.set(edge.id, { x: routed.lx, y: routed.ly });
    placedLabels.push({ x: routed.lx - labelWidth / 2, y: routed.ly - 13, w: labelWidth, h: 26 });
  }
  return placements;
}

let labelLayoutCache: { key: string; value: Map<string, Point> } | null = null;

function cachedLayoutDelegationLabels(nodes: PositionNode[], edges: LayoutEdge[]): Map<string, Point> {
  const key = JSON.stringify([
    nodes.map((n) => [n.id, n.parentId, n.type, n.position.x, n.position.y, n.width, n.height, n.measured?.width, n.measured?.height, n.internals?.positionAbsolute?.x, n.internals?.positionAbsolute?.y]),
    edges.map((e) => [e.id, e.source, e.target, e.type, e.data?.state, e.data?.task, e.data?.result, e.data?.files]),
  ]);
  if (labelLayoutCache?.key === key) return labelLayoutCache.value;
  const value = layoutDelegationLabels(nodes, edges);
  labelLayoutCache = { key, value };
  return value;
}

export const DelegationEdge = memo(function DelegationEdge({
  id,
  source,
  target,
  sourceX,
  sourceY,
  sourcePosition,
  targetX,
  targetY,
  targetPosition,
  data,
  markerEnd,
}: EdgeProps<Edge<DelegationEdgeData>>) {
  countRender("DelegationEdge");
  // Orthogonal routing with node avoidance from main, enhanced with the
  // recent detour router so paths can clear multiple intervening nodes.
  const geometry = useStore(selectDelegationGeometry, delegationGeometryEqual);
  const nodes = geometry.nodes;
  const edges = geometry.edges;
  const measured = measuredNodes(nodes);
  // React Flow's edge anchors are absolute even for children nested in a
  // workspace. Build both path and label obstacles from the same measured,
  // absolute node geometry; store coordinates are board-relative and drift
  // from anchors for nested demo/live nodes.
  const allNodeRects = measured.map((n) => ({ id: n.id, x: n.x - 8, y: n.y - 8, w: n.w + 16, h: n.h + 16 }));
  const nodeObstacles = allNodeRects
    .filter((n) => n.id !== source && n.id !== target)
    .map(({ x, y, w, h }) => ({ x, y, w, h }));
  // Labels must avoid endpoints too. Compute parent-relative workspace cards
  // in absolute flow coordinates so chips do not land on their own terminal.
  const labelObstacles = allNodeRects;
  const label = delegationLabel(data);
  const labelWidth = delegationLabelWidth(label);
  const routed = detourPath(
    sourceX, sourceY, targetX, targetY,
    nodeObstacles, labelWidth,
    labelObstacles,
  );
  const [bezierPath] = getBezierPath({
        sourceX,
        sourceY,
        sourcePosition,
        targetX,
        targetY,
        targetPosition,
      });
  const path = nodeObstacles.length ? routed.path : bezierPath;
  const layerPlacement = cachedLayoutDelegationLabels(nodes, edges).get(id);
  const labelX = layerPlacement?.x ?? routed.lx;
  const labelY = layerPlacement?.y ?? routed.ly;
  const style = STATE_STYLE[data?.state ?? "delegated"];

  return (
    <>
      <BaseEdge
        path={path}
        markerEnd={markerEnd}
        className={data?.state === "delegated" ? "edge-delegated" : undefined}
        style={{ stroke: style.stroke, strokeWidth: 1.25 }}
      />
      {label && (
        <EdgeLabelRenderer>
          <div
            className="glass-pill nodrag nopan pointer-events-auto absolute max-w-52 -translate-x-1/2 -translate-y-1/2 cursor-pointer px-2.5 py-1 text-[12px] leading-snug font-medium"
            style={{ left: labelX, top: labelY, zIndex: 10 }}
            title="Open this delegation's full record"
            onClick={() => useBoard.getState().setEdgeDetail(id)}
          >
            <span className="mr-1.5" style={{ color: style.stroke }}>
              {style.chip}
            </span>
            <span style={{ color: "var(--cv-ink-dim)" }}>{label}</span>
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}, delegationEdgePropsEqual);
