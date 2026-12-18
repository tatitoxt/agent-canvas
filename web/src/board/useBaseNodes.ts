import { useMemo } from "react";
import type { Node } from "@xyflow/react";
import { initialNodes } from "./mockData";
import { AGENT_CARD_GAP, DEFAULT_AGENT_CARD_SIZE, getAgentSpawnPositions, orderedAgents, useBoard } from "../store/board";
import { countRender } from "../lib/renderProbe";
import type { BoardNodeData } from "./types";

/** Derives the React Flow node array from board store state: workspaces,
 * agents, web/orchestrator/shape/md/panel/term cards, plus the offline
 * demo fixture. Pure projection — every input is a `useBoard` slice. */
export function useBaseNodes() {
  const agents = useBoard((s) => s.agents);
  const liveEdges = useBoard((s) => s.edges);
  const workspaces = useBoard((s) => s.workspaces);
  const workspaceSizes = useBoard((s) => s.workspaceSizes);
  const agentSizes = useBoard((s) => s.agentSizes);
  const positions = useBoard((s) => s.positions);
  const gatherMotion = useBoard((s) => s.gatherMotion);
  const connected = useBoard((s) => s.connected);
  const activeBoard = useBoard((s) => s.activeBoard);
  const approvals = useBoard((s) => s.approvals);
  const acpApprovals = useBoard((s) => s.acpApprovals);
  const attention = useBoard((s) => s.attention);
  const webNodes = useBoard((s) => s.webNodes);
  const webNodeSizes = useBoard((s) => s.webNodeSizes);
  const orchSizes = useBoard((s) => s.orchSizes);
  const orchestrators = useBoard((s) => s.orchestrators);
  const shapes = useBoard((s) => s.shapes);
  const mdNodes = useBoard((s) => s.mdNodes);
  const mdNodeVaults = useBoard((s) => s.mdNodeVaults);
  const mdNodeSizes = useBoard((s) => s.mdNodeSizes);
  const panelNodes = useBoard((s) => s.panelNodes);
  const termNodes = useBoard((s) => s.termNodes);
  const cardZ = useBoard((s) => s.cardZ);

  const motionClassFor = (id: string) => gatherMotion?.ids.includes(id) ? " cv-gather-motion" : "";
  return useMemo<Node<BoardNodeData>[]>(() => {
    countRender("baseNodesCompute");
    const fallbackWorkspaceAgents = Object.values(agents).filter((a) => (a.board_id ?? "main") === activeBoard && a.workspace_id && !positions[a.id]);
    const wsFallbackCount = new Map<string, number>();
    for (const a of fallbackWorkspaceAgents) wsFallbackCount.set(a.workspace_id!, (wsFallbackCount.get(a.workspace_id!) ?? 0) + 1);
    const workspaceViewport = useBoard.getState().viewportRect;
    const workspaceFallback = workspaceViewport
      ? { x: workspaceViewport.left + 12, y: workspaceViewport.top + 12 }
      : { x: 60, y: 60 };
    const wsNodes: Node<BoardNodeData>[] = Object.values(workspaces)
      .filter((w) => (w.board_id ?? "main") === activeBoard)
      .map((w) => ({
      id: w.id,
      type: "workspace" as const,
      deletable: false,
      position: positions[w.id] ?? workspaceFallback,
      style: {
        width: workspaceSizes[w.id]?.w ?? 900,
        height: Math.max(workspaceSizes[w.id]?.h ?? 540, 100 + (wsFallbackCount.get(w.id) ?? 0) * (DEFAULT_AGENT_CARD_SIZE.h + AGENT_CARD_GAP)),
      },
      className: "cv-workspace-node",
      data: { kind: "workspace" as const, name: w.name, repo: w.repo },
    }));
    // Nodes taking part in an in-flight delegation glow orange — the
    // "talking to the orchestrator" cue.
    const inFlight = new Set(
      Object.values(liveEdges)
        .filter((e) => e.state === "delegated")
        .flatMap((e) => [e.from, e.to]),
    );
    // Delegation edges survive reconnects and carry the original assignment,
    // so agent cards can show the task even before the first PTY activity line.
    const delegatedTaskByAgent = new Map<string, { task: string; createdAt: string }>();
    for (const edge of Object.values(liveEdges)) {
      if (!edge.task.trim()) continue;
      const current = delegatedTaskByAgent.get(edge.to);
      const createdAt = edge.created_at ?? "";
      if (!current || createdAt >= current.createdAt) {
        delegatedTaskByAgent.set(edge.to, { task: edge.task, createdAt });
      }
    }
    const boardAgents = orderedAgents(
      Object.values(agents).filter((a) => (a.board_id ?? "main") === activeBoard),
    );
    const looseAgents = boardAgents.filter((a) => !a.workspace_id);
    const explicitLoose = looseAgents.filter((a) => positions[a.id]);
    const missingLoose = looseAgents.filter((a) => !positions[a.id]);
    const looseFallbacks = getAgentSpawnPositions(
      missingLoose.length,
      useBoard.getState().viewportRect,
      explicitLoose.map((a) => ({ ...positions[a.id], w: agentSizes[a.id]?.w ?? DEFAULT_AGENT_CARD_SIZE.w, h: agentSizes[a.id]?.h ?? DEFAULT_AGENT_CARD_SIZE.h })),
    );
    const looseFallbackById = new Map(missingLoose.map((a, index) => [a.id, looseFallbacks[index]]));
    const workspaceFallbackById = new Map<string, { x: number; y: number }>();
    const workspaceOffsets = new Map<string, number>();
    for (const a of boardAgents) {
      if (!a.workspace_id) continue;
      const offset = workspaceOffsets.get(a.workspace_id) ?? 0;
      workspaceOffsets.set(a.workspace_id, offset + 1);
      if (positions[a.id]) continue;
      workspaceFallbackById.set(a.id, { x: 24, y: 64 + offset * (DEFAULT_AGENT_CARD_SIZE.h + AGENT_CARD_GAP) });
    }
    let i = 0;
    const live = boardAgents
      .map((a) => {
      const ws = a.workspace_id ? workspaces[a.workspace_id] : undefined;
      const position = positions[a.id] ??
        (ws
          ? (workspaceFallbackById.get(a.id) ?? { x: 24, y: 64 })
          : (positions[a.id] ?? looseFallbackById.get(a.id) ?? { x: 24, y: 64 }));
      i += 1;
      const csz = agentSizes[a.id];
      return {
        id: a.id,
        type: "agent" as const,
      deletable: false,
        position,
        ...(csz ? { style: { width: csz.w, ...(csz.h ? { height: csz.h } : {}) } } : {}),
        ...(ws ? { parentId: ws.id, extent: "parent" as const } : {}),
        zIndex: cardZ[a.id] ?? 0,
        className: motionClassFor(a.id).trim() || undefined,
        data: {
          kind: "agent" as const,
          id: a.id,
          name: a.name,
          termNo: i,
          cli: (a.command ?? "bash").split(/\s+/)[0].toLowerCase(),
          permission: a.permission,
          task: delegatedTaskByAgent.get(a.id)?.task,
          accountLabel: a.account_label ?? undefined,
          delegating: inFlight.has(a.id),
          files: a.files,
          paths: a.paths,
          status: a.status === "exited"
            ? ("done" as const)
            : a.paused
              ? ("paused" as const)
            : attention[a.id]
              ? ("blocked" as const)
              : a.status,
          statusSource: a.status === "exited" || a.paused
            ? "process"
            : attention[a.id] || a.status === "blocked" || a.status === "done"
              ? "canvas"
              : a.statusSource,
          pendingApproval: approvals[a.id],
          pendingAcpPermission: acpApprovals[a.id]?.[0],
          branch: a.branch,
          restored: a.restored,
        },
      };
    });
    // Mock board only renders in offline/demo mode — with a daemon the
    // canvas shows reality, not fixtures.
    const webNs: Node<BoardNodeData>[] = Object.entries(webNodes[activeBoard] ?? {}).map(
      ([id, url]) => ({
        id,
        type: "web" as const,
        deletable: true,
        position: positions[id] ?? { x: 600, y: 120 },
        style: { width: webNodeSizes[`${activeBoard}:${id}`]?.w ?? 520, height: webNodeSizes[`${activeBoard}:${id}`]?.h ?? 340 },
        zIndex: cardZ[id] ?? 0,
        className: motionClassFor(id).trim() || undefined,
        data: { kind: "web" as const, url },
      }),
    );
    // Orchestrator cards live in the store (client-side, per board).
    const orchNs: Node<BoardNodeData>[] = Object.entries(orchestrators)
      .filter(([, o]) => o.board === activeBoard)
      .map(([id, o]) => ({
        id,
        type: "orchestrator" as const,
      deletable: false,
        position: positions[id] ?? { x: 420, y: 80 },
        style: { width: orchSizes[`${activeBoard}:${id}`]?.w ?? 292, height: orchSizes[`${activeBoard}:${id}`]?.h ?? 190 },
        zIndex: cardZ[id] ?? 0,
        className: motionClassFor(id).trim() || undefined,
        data: {
          kind: "orchestrator" as const,
          id,
          name: o.name,
          delegations:
            o.wired.length +
            Object.values(liveEdges).filter((e) => e.from === id).length,
        },
      }));
    const shapeNs: Node<BoardNodeData>[] = Object.values(shapes[activeBoard] ?? {}).map((s) => ({
      id: s.id,
      type: "shape" as const,
      deletable: true,
      position: { x: s.x, y: s.y },
      style: { width: s.w, height: s.h },
      zIndex: cardZ[s.id] ?? 0,
      data: { kind: "shape" as const, shape: s },
    }));
    const mdNs: Node<BoardNodeData>[] = Object.entries(mdNodes[activeBoard] ?? {}).map(
      ([id, path]) => ({
        id,
        type: "md" as const,
        deletable: true,
        position: positions[id] ?? { x: 640, y: 160 },
        style: { width: (mdNodeSizes[`${activeBoard}:${id}`] ?? mdNodeSizes[id])?.w ?? 340, height: (mdNodeSizes[`${activeBoard}:${id}`] ?? mdNodeSizes[id])?.h ?? 260 },
        zIndex: cardZ[id] ?? 0,
        className: motionClassFor(id).trim() || undefined,
        data: { kind: "md" as const, id, path, vaultDir: mdNodeVaults[activeBoard]?.[id] },
      }),
    );
    const panelNs: Node<BoardNodeData>[] = Object.entries(panelNodes[activeBoard] ?? {}).map(
      ([id, n]) => ({
        id,
        type: "panel" as const,
        deletable: true,
        position: { x: n.x, y: n.y },
        style: { width: n.w, height: n.h },
        draggable: !n.locked,
        zIndex: cardZ[id] ?? 0,
        className: [n.locked ? "nopan" : "", motionClassFor(id).trim()].filter(Boolean).join(" ") || undefined,
        data: { kind: "panel" as const, id },
      }),
    );
    const termNs: Node<BoardNodeData>[] = Object.entries(termNodes[activeBoard] ?? {}).map(
      ([id, n]) => ({
        id,
        type: "term" as const,
        position: { x: n.x, y: n.y },
        style: { width: n.w, height: n.h },
        draggable: !n.locked,
        zIndex: cardZ[id] ?? 0,
        className: [n.locked ? "nopan" : "", motionClassFor(id).trim()].filter(Boolean).join(" ") || undefined,
        data: { kind: "term" as const, id },
      }),
    );
    // Demo mock only when the daemon was never connected AND there's no
    // persisted state — a transient disconnect keeps the real board.
    const useMock = !connected && Object.keys(agents).length === 0;
    // Demo fixture cards are canvas windows too: positions and z-order come
    // from the same persisted store fields as live cards, or a drag/click in
    // the offline demo snaps back instead of behaving like the product.
    const demoNs = initialNodes.map((n) => ({
      ...n,
      position: positions[n.id] ?? n.position,
      ...(n.type !== "workspace" ? { zIndex: cardZ[n.id] ?? 0 } : {}),
      ...(n.type === "orchestrator"
        ? {
            style: { width: orchSizes[`${activeBoard}:${n.id}`]?.w ?? 292, height: orchSizes[`${activeBoard}:${n.id}`]?.h ?? 190 },
          }
        : {}),
    }));
    return useMock
      ? [...demoNs, ...shapeNs, ...mdNs, ...webNs, ...live, ...orchNs, ...panelNs, ...termNs]
      : [...wsNodes, ...shapeNs, ...mdNs, ...webNs, ...live, ...orchNs, ...panelNs, ...termNs];
  }, [agents, positions, connected, workspaces, workspaceSizes, approvals, acpApprovals, attention, activeBoard, webNodes, webNodeSizes, orchSizes, orchestrators, liveEdges, shapes, mdNodes, mdNodeVaults, mdNodeSizes, panelNodes, termNodes, cardZ, agentSizes, gatherMotion]);
}
