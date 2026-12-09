import { useStore, MiniMapNode, type ReactFlowState } from "@xyflow/react";

type MiniMapNodeProps = React.ComponentProps<typeof MiniMapNode>;
type Point = { x: number; y: number };
type EdgeLine = { id: string; x1: number; y1: number; x2: number; y2: number; state?: string };

type LookupNode = {
  id: string;
  hidden?: boolean;
  width?: number;
  height?: number;
  measured?: { width?: number; height?: number };
  internals?: {
    positionAbsolute?: Point;
    userNode?: { hidden?: boolean; width?: number; height?: number; measured?: { width?: number; height?: number } };
  };
};

const EMPTY_LINES: EdgeLine[] = [];
let edgeLineCache: { state: ReactFlowState; value: EdgeLine[] } | null = null;

function nodeCenter(node: LookupNode): Point | null {
  const position = node.internals?.positionAbsolute;
  if (!position) return null;
  const width = node.width ?? node.measured?.width ?? node.internals?.userNode?.measured?.width ?? node.internals?.userNode?.width ?? 180;
  const height = node.height ?? node.measured?.height ?? node.internals?.userNode?.measured?.height ?? node.internals?.userNode?.height ?? 120;
  return { x: position.x + width / 2, y: position.y + height / 2 };
}

function selectEdgeLines(state: ReactFlowState): EdgeLine[] {
  // Minimap node components all need the same edge overlay. Like the main
  // delegation edge geometry, the store object itself is a safe per-update
  // cache key and prevents each minimap node from doing the same lookup work.
  if (edgeLineCache?.state === state) return edgeLineCache.value;
  const lines = state.edges.flatMap((edge) => {
    if (edge.type !== "delegation") return [];
    const source = state.nodeLookup.get(edge.source) as unknown as LookupNode | undefined;
    const target = state.nodeLookup.get(edge.target) as unknown as LookupNode | undefined;
    if (!source || !target || source.hidden || target.hidden || source.internals?.userNode?.hidden || target.internals?.userNode?.hidden) return [];
    const a = nodeCenter(source);
    const b = nodeCenter(target);
    if (!a || !b) return [];
    return [{
      id: edge.id,
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      state: typeof edge.data?.state === "string" ? edge.data.state : undefined,
    }];
  });
  edgeLineCache = { state, value: lines };
  return lines;
}

function sameLines(a: EdgeLine[], b: EdgeLine[]): boolean {
  return a.length === b.length && a.every((line, i) => {
    const other = b[i];
    return line.id === other.id && line.x1 === other.x1 && line.y1 === other.y1 &&
      line.x2 === other.x2 && line.y2 === other.y2 && line.state === other.state;
  });
}

function edgeStroke(state?: string): string {
  if (state === "returned") return "color-mix(in srgb, var(--cv-done) 58%, transparent)";
  if (state === "failed") return "color-mix(in srgb, var(--cv-blocked) 58%, transparent)";
  return "color-mix(in srgb, var(--cv-accent) 52%, transparent)";
}

/** Minimap node plus a one-time SVG overlay of delegation relationships.
 * React Flow's MiniMap has no edge primitive, but its node component renders
 * directly in world coordinates inside the minimap SVG — the first
 * non-workspace node can therefore paint the shared edge layer above broad
 * workspace rects but below the endpoint cards. */
export function MiniMapNodeWithEdges(props: MiniMapNodeProps) {
  const edgeHostId = useStore((state) =>
    state.nodes.find((node) => node.type !== "workspace" && !node.hidden)?.id ?? state.nodes[0]?.id
  );
  const isFirst = props.id === edgeHostId;
  const lines = useStore(
    (state) => (isFirst ? selectEdgeLines(state) : EMPTY_LINES),
    sameLines,
  );
  return (
    <>
      {isFirst && lines.map((line) => (
        <line
          key={line.id}
          x1={line.x1}
          y1={line.y1}
          x2={line.x2}
          y2={line.y2}
          stroke={edgeStroke(line.state)}
          strokeWidth={1.35}
          vectorEffect="non-scaling-stroke"
          strokeLinecap="round"
          opacity={0.58}
          pointerEvents="none"
        />
      ))}
      <MiniMapNode {...props} />
    </>
  );
}
