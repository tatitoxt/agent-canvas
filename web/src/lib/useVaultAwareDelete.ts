/* Vault-aware React Flow deletion — Backspace/Delete on canvas cards first
 * saves or protects dirty Vault drafts (panel editors and pinned notes),
 * then routes each approved deletion to its store action. Extracted from
 * App.tsx; behavior identical. */
import { useRef } from "react";
import type { Edge, Node } from "@xyflow/react";
import type { BoardNodeData } from "../board/types";
import {
  saveVaultDraftsBeforeUnmount,
  vaultPinDraft,
  type ReleaseVaultDrafts,
} from "../board/vaultDraftRegistry";
import { useBoard } from "../store/board";

export function useVaultAwareDelete() {
  const approvedDeletes = useRef(new WeakMap<object, { board: string; canvasId: string | null; vaultDir: string; release: ReleaseVaultDrafts }>());

  const onBeforeDelete = async ({ nodes, edges }: { nodes: Node<BoardNodeData>[]; edges: Edge[] }) => {
    const { activeBoard: board, canvasId, vaultDir, panelNodes } = useBoard.getState();
    const panels = panelNodes[board] ?? {};
    const vaultIds = nodes.filter((node) => panels[node.id]?.panel === "vault").map((node) => node.id);
    const release = await saveVaultDraftsBeforeUnmount(vaultIds);
    if (!release) return false;
    const isCurrent = () => {
      const state = useBoard.getState();
      return state.activeBoard === board && state.canvasId === canvasId;
    };
    if (!isCurrent()) {
      release();
      return false;
    }
    const pins = nodes.filter((node) => node.type === "md");
    const kept = new Set<string>();
    const sameVault = () => isCurrent() && useBoard.getState().vaultDir === vaultDir;
    for (const pin of pins) {
      if (!sameVault()) break;
      if (!(await useBoard.getState().prepareMdNodeRemoval(pin.id))) kept.add(pin.id);
    }
    if (!isCurrent()) {
      release();
      return false;
    }
    for (const pin of pins) {
      if (!sameVault() || vaultPinDraft(canvasId, board, pin.id)?.isDirty()) {
        if (!kept.has(pin.id)) useBoard.getState().notify("Pin left on the board. Save or cancel its Vault draft before removing it.");
        kept.add(pin.id);
      }
    }
    const approved = kept.size ? nodes.filter((node) => !kept.has(node.id)) : nodes;
    if (approved.length) approvedDeletes.current.set(approved, { board, canvasId, vaultDir, release });
    else release();
    if (!kept.size) return { nodes, edges };
    const removed = new Set(approved.map((node) => node.id));
    return {
      nodes: approved,
      edges: edges.filter(({ source, target }) => removed.has(source) || removed.has(target) || (!kept.has(source) && !kept.has(target))),
    };
  };

  const onNodesDelete = (deleted: Node<BoardNodeData>[]) => {
    const st = useBoard.getState();
    const approval = approvedDeletes.current.get(deleted);
    approvedDeletes.current.delete(deleted);
    if (!approval) return;
    try {
      if (st.activeBoard !== approval.board || st.canvasId !== approval.canvasId) return;
      for (const n of deleted) {
        if (n.type === "shape") st.deleteShape(n.id);
        else if (n.type === "md") {
          if (st.vaultDir === approval.vaultDir) st.mdNodeRemove(n.id);
        }
        else if (n.type === "web") st.webNodeRemove(n.id);
        else if (n.type === "panel") st.closePanelNode(n.id, true);
      }
    } finally {
      approval.release();
    }
  };

  return { onBeforeDelete, onNodesDelete };
}
