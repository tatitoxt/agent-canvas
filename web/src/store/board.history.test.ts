import { beforeEach, describe, expect, it } from "vitest";
import { useBoard } from "./board";

function resetHistoryState() {
  localStorage.clear();
  useBoard.setState({
    activeBoard: "main",
    boards: { main: { id: "main", name: "Main" } as never },
    canvasId: "test-canvas",
    positions: {},
    agentSizes: {},
    workspaceSizes: {},
    orchSizes: {},
    mdNodeSizes: {},
    webNodeSizes: {},
    workspaces: {},
    orchestrators: {},
    mdNodes: {},
    webNodes: {},
    panelNodes: {},
    termNodes: {},
    shapes: {},
    agents: {
      "agent-1": { id: "agent-1", board_id: "main" } as never,
      "agent-2": { id: "agent-2", board_id: "main" } as never,
    },
    moveHistory: [],
    redoHistory: [],
  });
}

describe("entity layout undo/redo", () => {
  beforeEach(resetHistoryState);

  it("undoes and redoes a manual card move", () => {
    useBoard.setState({ positions: { "agent-1": { x: 100, y: 100 } } });
    useBoard.getState().moveNode("agent-1", 240, 180);

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 100, y: 100 });
    expect(useBoard.getState().redoHistory).toHaveLength(1);

    expect(useBoard.getState().redoMove()).toBe(true);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 240, y: 180 });
    expect(useBoard.getState().moveHistory).toHaveLength(1);
    expect(useBoard.getState().redoHistory).toHaveLength(0);
  });

  it("does not overwrite a concurrent agent/daemon write during undo", () => {
    useBoard.setState({ positions: { "agent-1": { x: 100, y: 100 } } });
    useBoard.getState().moveNode("agent-1", 240, 180);
    useBoard.getState().moveNode("agent-1", 500, 420, false);

    expect(useBoard.getState().undoMove()).toBe(false);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 500, y: 420 });
    expect(useBoard.getState().moveHistory).toHaveLength(0);
    expect(useBoard.getState().redoHistory).toHaveLength(0);
  });

  it("does not overwrite a concurrent write during redo", () => {
    useBoard.setState({ positions: { "agent-1": { x: 100, y: 100 } } });
    useBoard.getState().moveNode("agent-1", 240, 180);
    expect(useBoard.getState().undoMove()).toBe(true);
    useBoard.getState().moveNode("agent-1", 320, 260, false);

    expect(useBoard.getState().redoMove()).toBe(false);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 320, y: 260 });
    expect(useBoard.getState().redoHistory).toHaveLength(0);
  });

  it("clears redo when the user makes a new layout move", () => {
    useBoard.setState({ positions: { "agent-1": { x: 100, y: 100 } } });
    useBoard.getState().moveNode("agent-1", 240, 180);
    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().redoHistory).toHaveLength(1);

    useBoard.getState().moveNode("agent-1", 260, 200);
    expect(useBoard.getState().redoHistory).toHaveLength(0);
  });

  it("restores only conflict-free entities in a multi-card transaction", () => {
    useBoard.setState({
      positions: {
        "agent-1": { x: 100, y: 100 },
        "agent-2": { x: 300, y: 100 },
      },
    });
    useBoard.getState().recordLayoutTransaction("move", "multi-card move", [
      { entity: { kind: "node", id: "agent-1", board: "main" }, before: { x: 100, y: 100 }, after: { x: 160, y: 160 } },
      { entity: { kind: "node", id: "agent-2", board: "main" }, before: { x: 300, y: 100 }, after: { x: 360, y: 160 } },
    ]);
    useBoard.getState().moveNode("agent-1", 160, 160, false);
    useBoard.getState().moveNode("agent-2", 360, 160, false);
    useBoard.getState().moveNode("agent-2", 700, 500, false);

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 100, y: 100 });
    expect(useBoard.getState().positions["agent-2"]).toEqual({ x: 700, y: 500 });
    expect(useBoard.getState().redoHistory).toHaveLength(1);
    expect(useBoard.getState().redoHistory[0].ops).toHaveLength(1);
  });

  it("tracks panel moves in the same entity history", () => {
    useBoard.setState({
      panelNodes: {
        main: {
          "panel-inbox": { panel: "inbox", x: 100, y: 120, w: 320, h: 420 },
        },
      },
    });
    useBoard.getState().movePanelNode("panel-inbox", 300, 260);
    expect(useBoard.getState().moveHistory).toHaveLength(1);

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({ x: 100, y: 120 });
    expect(useBoard.getState().redoMove()).toBe(true);
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({ x: 300, y: 260 });
  });

  it("undoes and redoes an agent resize, including removal of the first size override", () => {
    useBoard.setState({ positions: { "agent-1": { x: 100, y: 100 } } });
    useBoard.getState().resizeAgentCard("agent-1", 520, 320, true, { x: 140, y: 130 });
    expect(useBoard.getState().agentSizes["agent-1"]).toEqual({ w: 520, h: 320 });
    expect(useBoard.getState().moveHistory.at(-1)?.kind).toBe("resize");

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 100, y: 100 });
    expect(useBoard.getState().agentSizes["agent-1"]).toBeUndefined();

    expect(useBoard.getState().redoMove()).toBe(true);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 140, y: 130 });
    expect(useBoard.getState().agentSizes["agent-1"]).toEqual({ w: 520, h: 320 });
  });

  it("undoes panel resize geometry as one entity operation", () => {
    useBoard.setState({
      panelNodes: {
        main: {
          "panel-inbox": { panel: "inbox", x: 100, y: 120, w: 320, h: 420 },
        },
      },
    });
    useBoard.getState().resizePanelNode("panel-inbox", 520, 500, { x: 80, y: 90 });

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({ x: 100, y: 120, w: 320, h: 420 });
    expect(useBoard.getState().redoMove()).toBe(true);
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({ x: 80, y: 90, w: 520, h: 500 });
  });

  it("undoes shape resize geometry without touching text", () => {
    useBoard.setState({
      shapes: {
        main: {
          "shape-1": { id: "shape-1", kind: "rect", x: 100, y: 120, w: 220, h: 160, color: "#fff", text: "keep me" } as never,
        },
      },
    });
    useBoard.getState().updateShape("shape-1", { x: 80, y: 90, w: 340, h: 240 });

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().shapes.main["shape-1"]).toMatchObject({ x: 100, y: 120, w: 220, h: 160, text: "keep me" });
    expect(useBoard.getState().redoMove()).toBe(true);
    expect(useBoard.getState().shapes.main["shape-1"]).toMatchObject({ x: 80, y: 90, w: 340, h: 240, text: "keep me" });
  });

  it("does not overwrite a concurrent move when undoing a resize", () => {
    useBoard.setState({ positions: { "agent-1": { x: 100, y: 100 } } });
    useBoard.getState().resizeAgentCard("agent-1", 520, 320, true, { x: 140, y: 130 });
    useBoard.getState().moveNode("agent-1", 600, 500, false);

    expect(useBoard.getState().undoMove()).toBe(false);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 600, y: 500 });
    expect(useBoard.getState().agentSizes["agent-1"]).toEqual({ w: 520, h: 320 });
  });

  it("does not resurrect an agent deleted after the recorded move", () => {
    useBoard.setState({ positions: { "agent-1": { x: 100, y: 100 } } });
    useBoard.getState().moveNode("agent-1", 240, 180);
    const agents = { ...useBoard.getState().agents };
    delete agents["agent-1"];
    useBoard.setState({ agents: agents as never });

    expect(useBoard.getState().undoMove()).toBe(false);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 240, y: 180 });
  });

  it("does not move an agent back inside its old board after a board transfer", () => {
    useBoard.setState({ positions: { "agent-1": { x: 100, y: 100 } } });
    useBoard.getState().moveNode("agent-1", 240, 180);
    useBoard.setState({
      agents: { "agent-1": { id: "agent-1", board_id: "qa" } as never },
    });

    expect(useBoard.getState().undoMove()).toBe(false);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 240, y: 180 });
  });

  it("undoes and redoes board-keyed web and orchestrator resize overrides", () => {
    useBoard.setState({
      positions: { "web-1": { x: 100, y: 100 }, "orch-1": { x: 300, y: 100 } },
      webNodes: { main: { "web-1": "http://localhost:3000" } },
      orchestrators: { "orch-1": { name: "Orchestrator", board: "main", wired: [] } },
    });
    useBoard.getState().resizeWebNode("web-1", 500, 380, true, "main", { x: 120, y: 130 });
    useBoard.getState().resizeOrchestrator("orch-1", 420, 260, true, "main", { x: 320, y: 130 });

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().positions["orch-1"]).toEqual({ x: 300, y: 100 });
    expect(useBoard.getState().orchSizes["main:orch-1"]).toBeUndefined();
    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().positions["web-1"]).toEqual({ x: 100, y: 100 });
    expect(useBoard.getState().webNodeSizes["main:web-1"]).toBeUndefined();

    expect(useBoard.getState().redoMove()).toBe(true);
    expect(useBoard.getState().webNodeSizes["main:web-1"]).toEqual({ w: 500, h: 380 });
    expect(useBoard.getState().redoMove()).toBe(true);
    expect(useBoard.getState().orchSizes["main:orch-1"]).toEqual({ w: 420, h: 260 });
  });

  it("undoes and redoes panel collapse geometry and state", () => {
    useBoard.setState({
      panelNodes: {
        main: {
          "panel-inbox": { panel: "inbox", x: 100, y: 120, w: 320, h: 420 },
        },
      },
    });
    useBoard.getState().collapsePanelNode("panel-inbox");
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({ collapsed: true, h: 38, expandH: 420 });

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({ x: 100, y: 120, w: 320, h: 420 });
    expect(useBoard.getState().panelNodes.main["panel-inbox"].collapsed).toBeUndefined();

    expect(useBoard.getState().redoMove()).toBe(true);
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({ collapsed: true, h: 38, expandH: 420 });
  });

  it("undoes and redoes panel maximize geometry and state", () => {
    useBoard.setState({
      panelNodes: {
        main: {
          "panel-inbox": { panel: "inbox", x: 100, y: 120, w: 320, h: 420 },
        },
      },
    });
    useBoard.getState().maximizePanelNode("panel-inbox", { x: 20, y: 30, w: 900, h: 700 });
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({
      x: 20,
      y: 30,
      w: 900,
      h: 700,
      maximized: true,
      prevRect: { x: 100, y: 120, w: 320, h: 420 },
    });

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({ x: 100, y: 120, w: 320, h: 420 });
    expect(useBoard.getState().panelNodes.main["panel-inbox"].maximized).toBeUndefined();
    expect(useBoard.getState().panelNodes.main["panel-inbox"].prevRect).toBeUndefined();

    expect(useBoard.getState().redoMove()).toBe(true);
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({
      x: 20,
      y: 30,
      w: 900,
      h: 700,
      maximized: true,
      prevRect: { x: 100, y: 120, w: 320, h: 420 },
    });
  });

  it("undoing a move preserves a later unrecorded panel expansion", () => {
    useBoard.setState({
      panelNodes: {
        main: {
          "panel-inbox": { panel: "inbox", x: 100, y: 120, w: 320, h: 38, collapsed: true, expandH: 420 },
        },
      },
    });
    useBoard.getState().movePanelNode("panel-inbox", 300, 260);
    useBoard.getState().collapsePanelNode("panel-inbox", false);

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({
      x: 100,
      y: 120,
      h: 420,
      collapsed: false,
    });
  });
});
