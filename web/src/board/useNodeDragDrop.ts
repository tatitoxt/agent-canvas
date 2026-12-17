import { useState } from "react";
import { useReactFlow, type OnNodeDrag } from "@xyflow/react";
import { useBoard } from "../store/board";
import { layoutEntityForId, readLayoutPoint, sameLayoutPoint } from "../store/layout-history";

/** Node drag wiring: drop-to-place ghost, drag lifecycle tracking, drop on
 * board tabs to move cards across boards, and the opt-in alignment snap. */
export function useNodeDragDrop(activeDrags: React.RefObject<Set<string>>) {
  const agents = useBoard((s) => s.agents);
  const workspaces = useBoard((s) => s.workspaces);
  const moveNode = useBoard((s) => s.moveNode);
  const moveShape = useBoard((s) => s.moveShape);
  const { getNodes } = useReactFlow();
  /** Deska "drop to place" ghost — dashed rect at the drop position
   * while a card is being dragged. */
  const [dragGhost, setDragGhost] = useState<{ x: number; y: number; w: number; h: number } | null>(null);

  // Alignment snap (opt-in, invisible): when the snapAlign mode is on, a
  // dropped card magnetically aligns to another visible card's edge/center
  // within 4px — weak on purpose, so any placement further away lands
  // exactly where the pointer lets go. No guide lines are ever drawn.
  const SNAP = 4;
  const snapFor = (node: { id: string; position: { x: number; y: number }; measured?: { width?: number; height?: number } }) => {
    const w = node.measured?.width ?? 240;
    const h = node.measured?.height ?? 120;
    const selfX = [node.position.x, node.position.x + w / 2, node.position.x + w];
    const selfY = [node.position.y, node.position.y + h / 2, node.position.y + h];
    let dx = 0, dy = 0, bestX = SNAP + 1, bestY = SNAP + 1;
    for (const o of getNodes()) {
      if (o.id === node.id) continue;
      const ow = o.measured?.width ?? 240;
      const oh = o.measured?.height ?? 120;
      for (const tx of [o.position.x, o.position.x + ow / 2, o.position.x + ow]) {
        for (const sx of selfX) {
          const d = Math.abs(tx - sx);
          if (d <= SNAP && d < bestX) { bestX = d; dx = tx - sx; }
        }
      }
      for (const ty of [o.position.y, o.position.y + oh / 2, o.position.y + oh]) {
        for (const sy of selfY) {
          const d = Math.abs(ty - sy);
          if (d <= SNAP && d < bestY) { bestY = d; dy = ty - sy; }
        }
      }
    }
    return { dx: bestX <= SNAP ? dx : 0, dy: bestY <= SNAP ? dy : 0 };
  };
  const onNodeDrag: OnNodeDrag = (_, node) => {
    setDragGhost({
      x: node.position.x,
      y: node.position.y,
      w: node.measured?.width ?? 200,
      h: node.measured?.height ?? 90,
    });
  };

  const onNodeDragStart: OnNodeDrag = (event, node, nodes) => {
    const draggedNodes = nodes?.length ? nodes : [node];
    const preserveOrder = draggedNodes.length > 1 || ("shiftKey" in event && event.shiftKey);
    if (!preserveOrder && ["agent", "orchestrator", "shape", "panel", "term", "web", "md"].includes(node.type ?? "")) {
      useBoard.getState().bringCardToFront(node.id);
    }
    // Multi-select drags move every selected card — track them all, or a
    // blur rescue (and the sync effect's in-flight trust) covers only the
    // primary card and the rest snap back mid-drag.
    for (const n of draggedNodes) activeDrags.current.add(n.id);
  };

  const onNodeDragStop: OnNodeDrag = (event, node, nodes) => {
    const dragged = nodes?.length ? nodes : [node];
    // A drag the blur rescue already committed must not write back when
    // React Flow's zombie drag completes on the next mouseup — it would
    // overwrite the rescued position with wherever the pointer happened
    // to be.
    const tracked = activeDrags.current.has(node.id);
    for (const n of dragged) activeDrags.current.delete(n.id);
    if (!tracked) {
      setDragGhost(null);
      return;
    }
    // Deska-style: dropping a card on a board tab moves it there.
    setDragGhost(null);
    const pt =
      "changedTouches" in event && event.changedTouches.length
        ? event.changedTouches[0]
        : (event as MouseEvent);
    // The dragged card itself is under the cursor at drop time — walk the
    // stack past every .react-flow__node until something else is hit.
    const target = document
      .elementsFromPoint(pt.clientX, pt.clientY)
      .filter((el) => !el.closest(".react-flow__node"))
      .map((el) => el.closest("[data-board-tab]")?.getAttribute("data-board-tab"))
      .find(Boolean);
    if (target) {
      // A group drop moves every dragged card to the tab — moving only
      // the grabbed one splits the group across boards.
      let movedAny = false;
      // moveCardToBoard switches the active board as a side effect —
      // capture it once or every local card after the first fails the
      // check and stays behind.
      const srcBoard = useBoard.getState().activeBoard;
      for (const n of dragged) {
        const a = agents[n.id] ?? workspaces[n.id];
        if (a) {
          if (target !== (a.board_id ?? "main")) {
            useBoard.getState().moveToBoard(n.id, target);
            movedAny = true;
          }
        } else if (/^(term|panel|shape|md|web|orch)-/.test(n.id)) {
          if (target !== srcBoard) {
            useBoard.getState().moveCardToBoard(n.id, target);
            movedAny = true;
          }
        }
      }
      if (movedAny) return;
    }
    // Snap is opt-in (settings → alignment snap, default off): when off
    // the drop lands exactly where the pointer lets go.
    const s0 = useBoard.getState().snapAlign ? snapFor(node) : { dx: 0, dy: 0 };
    // Every card in a multi-select drag lands with the same snap delta —
    // writing back only the primary used to lose the others' positions.
    const st = useBoard.getState();
    const ops = [];
    for (const n of dragged) {
      const x = n.position.x + s0.dx;
      const y = n.position.y + s0.dy;
      const entity = layoutEntityForId(st, n.id, st.activeBoard, n.type);
      const before = readLayoutPoint(st, entity);
      const after = before ? { ...before, x, y } : { x, y };
      const movable = n.id.startsWith("shape-") || n.type === "shape" || n.id.startsWith("panel-") || n.id.startsWith("term-") || agents[n.id] || workspaces[n.id] || n.id.startsWith("web-") || n.id.startsWith("orch-") || n.id.startsWith("md-");
      if (movable && !sameLayoutPoint(before, after)) ops.push({ entity, before, after });
      if (n.id.startsWith("shape-") || n.type === "shape") {
        moveShape(n.id, x, y, false);
      } else if (n.id.startsWith("panel-")) {
        st.movePanelNode(n.id, x, y, false);
      } else if (n.id.startsWith("term-")) {
        st.moveTermNode(n.id, x, y, false);
      } else if (agents[n.id] || workspaces[n.id] || n.id.startsWith("web-") || n.id.startsWith("orch-") || n.id.startsWith("md-")) {
        moveNode(n.id, x, y, false);
      }
    }
    st.recordLayoutTransaction("move", dragged.length > 1 ? "multi-card move" : "card move", ops);
  };

  return { dragGhost, onNodeDrag, onNodeDragStart, onNodeDragStop };
}
