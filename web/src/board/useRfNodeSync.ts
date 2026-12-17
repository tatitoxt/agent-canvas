import { useCallback, useEffect, useRef } from "react";
import { applyNodeChanges, useNodesState, useReactFlow, type Node, type NodeChange } from "@xyflow/react";
import { useBoard } from "../store/board";
import { layoutEntityForId, readLayoutPoint, sameLayoutPoint } from "../store/layout-history";
import { countRender } from "../lib/renderProbe";
import type { BoardNodeData } from "./types";

/** Controlled React Flow node sync: baseNodes is re-derived from the store,
 * then merged over rfNodes so each node's `selected`/`dragging` flags,
 * measured geometry and in-flight drag position survive every store
 * re-render. Also owns the
 * drag-lifecycle tracking and the window-blur rescue. */
export function useRfNodeSync(baseNodes: Node<BoardNodeData>[]) {
  const resizingAgents = useBoard((s) => s.resizingAgents);
  const { getNodes } = useReactFlow();
  const [rfNodes, setRfNodes] = useNodesState<Node<BoardNodeData>>(baseNodes);
  // Node identity cache: baseNodes rebuilds every node object on each store
  // write (activity flushes every 400ms while agents output), which made
  // React Flow re-render the whole canvas. Reuse the previous object when
  // the node's defining inputs are unchanged so unchanged cards don't
  // re-render. React Flow also adds runtime fields (`measured`, selection and
  // drag flags); strip those before comparing input signatures.
  const nodeInputSig = (n: Node<BoardNodeData>) => {
    // React Flow writes width/height/resizing back into controlled nodes during
    // a resize gesture. They are runtime geometry, not store inputs: if they
    // participate in the signature, the first resize frame invalidates the node
    // cache and the sync rebuilds the card back at its pre-drag size until mouseup.
    // Workspace frames are the exception: their model still uses width/height as
    // inputs rather than style, so those values remain part of their signature.
    const {
      selected: _selected,
      dragging: _dragging,
      measured: _measured,
      width: runtimeWidth,
      height: runtimeHeight,
      resizing: _resizing,
      ...input
    } = n;
    return JSON.stringify({
      ...input,
      ...(n.type === "workspace" ? { width: runtimeWidth, height: runtimeHeight } : {}),
    });
  };
  const nodeSigCache = useRef(new Map<string, { sig: string; node: Node<BoardNodeData> }>());
  useEffect(() => {
    setRfNodes((prev) => {
      const byId = new Map(prev.map((n) => [n.id, n]));
      const out = baseNodes.map((b) => {
        const sig = nodeInputSig(b);
        const cached = nodeSigCache.current.get(b.id);
        let base = b;
        if (cached?.sig === sig) base = cached.node;
        else nodeSigCache.current.set(b.id, { sig, node: b });
        const p = byId.get(b.id);
        if (!p) return base;
        if (p.dragging && activeDrags.current.has(b.id)) {
          return { ...base, selected: p.selected, dragging: true, position: p.position, measured: p.measured };
        }
        // Reuse the previous node only while its geometry still matches the
        // store-derived node. A maximize/restore can update the store before
        // React Flow has flushed its measured position and size; blindly
        // reusing that stale object leaves restored cards at viewport size.
        const hasControlledCardGeometry = /^(panel|term)-/.test(b.id) || (b.type === "agent" && !resizingAgents[b.id]);
        const geometryMatches = !hasControlledCardGeometry || (
          p.position.x === base.position.x &&
          p.position.y === base.position.y &&
          p.style?.width === base.style?.width &&
          p.style?.height === base.style?.height
        );
        // A sig match alone is not enough: React can run this functional
        // update twice before the first result commits (StrictMode/batched
        // store writes), with `p` still being the previous render's node.
        // Verify the previous node's own inputs too, otherwise class-only
        // updates (gather motion cleanup) can be swallowed indefinitely.
        if (cached?.sig === sig && geometryMatches && nodeInputSig(p) === sig) {
          countRender("nodeSyncReused");
          return p;
        }
        countRender("nodeSyncRebuilt");
        return { ...base, selected: p.selected, dragging: p.dragging, measured: p.measured };
      });
      const alive = new Set(baseNodes.map((n) => n.id));
      for (const k of nodeSigCache.current.keys()) {
        if (!alive.has(k)) nodeSigCache.current.delete(k);
      }
      return out;
    });
  }, [baseNodes, resizingAgents, setRfNodes]);
  // Drag lifecycle we track ourselves: React Flow's `dragging` flag can
  // get stuck when the window loses focus mid-drag (alt-tab, mouse
  // released outside the window) — the mouseup never reaches it and the
  // flag never clears, after which the store→RF sync above would ignore
  // every store position for that node forever (dock, gather, undo and
  // spawn placement silently no-op on it). The sync trusts in-flight
  // positions only for ids in this set; a blur rescue commits whatever
  // position the card is at and clears both the set and the flags.
  const activeDrags = useRef(new Set<string>());
  useEffect(() => {
    const rescue = () => {
      if (!activeDrags.current.size) return;
      const ids = new Set(activeDrags.current);
      activeDrags.current.clear();
      // Store writes stay OUT of the setRfNodes updater — updaters execute
      // during Board's render pass, and a zustand write there mid-render is
      // exactly the pattern React warns about. Positions are read
      // imperatively instead; only the flag cleanup stays in the updater,
      // and it is pure.
      const st = useBoard.getState();
      const ops = [];
      for (const n of getNodes()) {
        if (!ids.has(n.id)) continue;
        const { x, y } = n.position;
        const entity = layoutEntityForId(st, n.id, st.activeBoard, n.type);
        const before = readLayoutPoint(st, entity);
        const after = before ? { ...before, x, y } : { x, y };
        if (!sameLayoutPoint(before, after)) ops.push({ entity, before, after });
        if (n.id.startsWith("shape-") || n.type === "shape") st.moveShape(n.id, x, y, false);
        else if (n.id.startsWith("panel-")) st.movePanelNode(n.id, x, y, false);
        else if (n.id.startsWith("term-")) st.moveTermNode(n.id, x, y, false);
        else st.moveNode(n.id, x, y, false);
      }
      st.recordLayoutTransaction("move", ids.size > 1 ? "multi-card move" : "card move", ops);
      setRfNodes((ns) => ns.map((n) => (ids.has(n.id) ? { ...n, dragging: false } : n)));
    };
    window.addEventListener("blur", rescue);
    return () => window.removeEventListener("blur", rescue);
  }, [setRfNodes, getNodes]);

  const onNodesChange = useCallback(
    (changes: NodeChange<Node<BoardNodeData>>[]) =>
      setRfNodes((ns) => applyNodeChanges(changes, ns)),
    [setRfNodes],
  );

  return { rfNodes, setRfNodes, onNodesChange, activeDrags };
}
