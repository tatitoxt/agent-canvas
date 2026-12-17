import { beforeEach, describe, expect, it } from "vitest";
import { useBoard } from "./board";

function resetGatherState() {
  localStorage.clear();
  useBoard.setState({
    activeBoard: "main",
    boards: { main: { id: "main", name: "Main" } as never },
    agents: {},
    edges: {},
    positions: {},
    agentSizes: {},
    shapes: {},
    panelNodes: {},
    termNodes: {},
    mdNodes: {},
    webNodes: {},
    workspaces: {},
    workspaceSizes: {},
    orchestrators: {},
    viewportRect: { left: 0, top: 0, right: 1600, bottom: 1000 },
    moveHistory: [],
    redoHistory: [],
    gatherMotion: null,
    leavingShapes: {},
    connected: true,
  });
}

describe("gatherLoose", () => {
  beforeEach(resetGatherState);

  it("keeps gather atomic in move history and restores it before older moves", () => {
    useBoard.setState({
      agents: {
        "agent-1": { id: "agent-1", name: "builder", status: "working", board_id: "main" },
      },
      positions: { "agent-1": { x: 800, y: 100 } },
    });
    useBoard.getState().moveNode("agent-1", 900, 120);
    expect(useBoard.getState().moveHistory).toHaveLength(1);

    useBoard.getState().gatherLoose();
    expect(useBoard.getState().moveHistory).toHaveLength(2);
    expect(useBoard.getState().moveHistory.at(-1)?.kind).toBe("gather");
    const gathered = useBoard.getState().positions["agent-1"];
    expect(gathered).not.toEqual({ x: 900, y: 120 });
    const gatherEntry = useBoard.getState().moveHistory.at(-1);
    expect(gatherEntry?.ops.find((op) => op.entity.id === "agent-1")?.before).toMatchObject({ x: 900, y: 120 });
    const frameId = gatherEntry?.gather?.frameShape.id;
    expect(frameId).toBeTruthy();
    expect(useBoard.getState().shapes.main[frameId!]).toBeTruthy();

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 900, y: 120 });
    expect(useBoard.getState().moveHistory).toHaveLength(1);
    expect(useBoard.getState().redoHistory).toHaveLength(1);
    expect(useBoard.getState().shapes.main[frameId!]).toBeUndefined();

    expect(useBoard.getState().redoMove()).toBe(true);
    expect(useBoard.getState().positions["agent-1"]).toEqual(gathered);
    expect(useBoard.getState().shapes.main[frameId!]).toBeTruthy();
    expect(useBoard.getState().moveHistory).toHaveLength(2);

    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().undoMove()).toBe(true);
    expect(useBoard.getState().positions["agent-1"]).toEqual({ x: 800, y: 100 });
  });

  it("respects locked and maximized panels instead of moving them into the group", () => {
    useBoard.setState({
      panelNodes: {
        main: {
          "panel-inbox": { panel: "inbox", x: 900, y: 100, w: 320, h: 440, locked: true },
          "panel-vault": { panel: "vault", x: 100, y: 500, w: 460, h: 520 },
          "panel-settings": { panel: "settings", x: 1200, y: 500, w: 360, h: 480, maximized: true },
        },
      },
    });
    useBoard.getState().gatherLoose();
    expect(useBoard.getState().panelNodes.main["panel-inbox"]).toMatchObject({ x: 900, y: 100 });
    expect(useBoard.getState().panelNodes.main["panel-vault"].x).not.toBe(100);
    expect(useBoard.getState().panelNodes.main["panel-settings"]).toMatchObject({ x: 1200, y: 500 });
  });
});
