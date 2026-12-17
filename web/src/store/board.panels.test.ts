import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBoard } from "./board";
import { PANEL_META } from "../components/panelMeta";
import { MINIMAP_BOTTOM_CHROME_LIFT, readMinimapRightGap, readMinimapSize } from "../board/minimapLayout";
import { createVaultDraftLock, vaultDraftSavers } from "../board/vaultDraftRegistry";

const reset = () => {
  localStorage.clear();
  document.body.innerHTML = "";
  useBoard.setState({ panelNodes: {}, termNodes: {}, workspaceSizes: {}, mdNodeSizes: {}, webNodes: {}, webNodeSizes: {}, positions: {}, agents: {}, workspaces: {}, agentSizes: {}, activeBoard: "main", canvasId: "test-canvas", viewportRect: null, viewportZoom: 1, zoomPct: 100 });
};

const node = (id: string, board = "main") => useBoard.getState().panelNodes[board]?.[id];

describe("panel nodes", () => {
  beforeEach(reset);

  it("openPanelNode creates a card sized from PANEL_META", () => {
    useBoard.getState().openPanelNode("inbox", { x: 100, y: 200 });
    const n = node("panel-inbox");
    expect(n).toBeTruthy();
    expect(n!.x).toBe(100);
    expect(n!.y).toBe(200);
    expect(n!.w).toBe(PANEL_META.inbox.w);
    expect(n!.h).toBe(PANEL_META.inbox.h);
  });

  it("reopening an existing panel brings it back to the front", () => {
    useBoard.getState().openPanelNode("inbox", { x: 100, y: 200 });
    useBoard.getState().openPanelNode("settings", { x: 140, y: 220 });
    useBoard.setState({ cardZ: { "panel-inbox": 1, "panel-settings": 10 } });
    useBoard.getState().openPanelNode("inbox");
    expect(useBoard.getState().cardZ["panel-inbox"]).toBeGreaterThan(useBoard.getState().cardZ["panel-settings"]);
  });

  it("clamps default placement inside a narrow viewport clear of the minimap", () => {
    useBoard.setState({ viewportRect: { left: 0, top: 72, right: 892, bottom: 463 }, zoomPct: 100 });
    useBoard.getState().openPanelNode("usage");
    const n = node("panel-usage")!;
    expect(n.x).toBeGreaterThanOrEqual(16);
    expect(n.y).toBe(80);
    expect(n.w).toBe(420);
    expect(n.h).toBe(311);
    expect(n.x + n.w).toBeLessThanOrEqual(892 - (readMinimapRightGap() + readMinimapSize().w + 16));
    expect(n.y + n.h).toBeLessThanOrEqual(463 - 72);
  });

  it("keeps explicit opening positions inside the safe viewport", () => {
    useBoard.setState({ viewportRect: { left: 0, top: 72, right: 892, bottom: 463 }, zoomPct: 100 });
    useBoard.getState().openPanelNode("inbox", { x: 700, y: 400 });
    const n = node("panel-inbox")!;
    expect(n.x).toBeGreaterThanOrEqual(16);
    expect(n.x + n.w).toBeLessThanOrEqual(740);
    expect(n.y).toBe(80);
    expect(n.h).toBe(311);
  });

  it("uses the live React Flow transform when the tracked viewport is stale", () => {
    document.body.innerHTML = `<div class="react-flow"><div class="react-flow__viewport" style="transform: translate(500px, 300px) scale(1)"></div></div>`;
    const canvas = document.querySelector<HTMLElement>(".react-flow")!;
    Object.defineProperty(canvas, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, toJSON: () => ({}) }),
    });
    // A camera animation can leave this store value one or more frames behind.
    useBoard.setState({ viewportRect: { left: 1000, top: 900, right: 1300, bottom: 1200 }, viewportZoom: 1, zoomPct: 100 });
    useBoard.getState().openPanelNode("inbox");
    const n = node("panel-inbox")!;
    expect(n.x).toBeLessThan(100);
    expect(n.x + n.w).toBeLessThanOrEqual(500);
  });

  it("moves a default panel opening clear of an occupied agent card", () => {
    useBoard.setState({
      viewportRect: { left: 0, top: 84, right: 1440, bottom: 900 },
      viewportZoom: 1,
      agents: {
        a1: { id: "a1", name: "terminal", command: "bash", status: "waiting", board_id: "main" } as never,
      },
      positions: { a1: { x: 560, y: 484 } },
      agentSizes: { a1: { w: 460, h: 425.6 } },
    });
    useBoard.getState().openPanelNode("inbox");
    const n = node("panel-inbox")!;
    const gap = 12;
    const clearHorizontally = n.x + n.w <= 560 - gap || n.x >= 560 + 460 + gap;
    const clearVertically = n.y + n.h <= 484 - gap || n.y >= 484 + 425.6 + gap;
    expect(clearHorizontally || clearVertically).toBe(true);
  });

  it("moves a default panel opening clear of a workspace frame", () => {
    useBoard.setState({
      viewportRect: { left: 0, top: 84, right: 1600, bottom: 1000 },
      viewportZoom: 1,
      workspaces: {
        "workspace-1": { id: "workspace-1", name: "project", repo: "/repo", board_id: "main" } as never,
      },
      agents: {
        child: { id: "child", name: "child", command: "bash", status: "waiting", board_id: "main", workspace_id: "workspace-1" } as never,
      },
      positions: { "workspace-1": { x: 600, y: 300 } },
      workspaceSizes: { "workspace-1": { w: 520, h: 320 } },
    });
    useBoard.getState().openPanelNode("command");
    const n = node("panel-command")!;
    const overlapX = Math.max(0, Math.min(n.x + n.w, 1120) - Math.max(n.x, 600));
    const overlapY = Math.max(0, Math.min(n.y + n.h, 620) - Math.max(n.y, 300));
    expect(overlapX * overlapY).toBe(0);
  });

  it("avoids workspace member cards even when the workspace fills the viewport", () => {
    useBoard.setState({
      viewportRect: { left: 0, top: 84, right: 1280, bottom: 841 },
      viewportZoom: 1,
      workspaces: {
        "workspace-1": { id: "workspace-1", name: "project", repo: "/repo", board_id: "main" } as never,
      },
      agents: {
        child: { id: "child", name: "child", command: "bash", status: "waiting", board_id: "main", workspace_id: "workspace-1" } as never,
      },
      positions: { "workspace-1": { x: 0, y: 84 }, child: { x: 500, y: 220 } },
      workspaceSizes: { "workspace-1": { w: 1280, h: 757 } },
      agentSizes: { child: { w: 460, h: 425.6 } },
    });
    useBoard.getState().openPanelNode("command");
    const n = node("panel-command")!;
    const overlapX = Math.max(0, Math.min(n.x + n.w, 960) - Math.max(n.x, 500));
    const overlapY = Math.max(0, Math.min(n.y + n.h, 645.6) - Math.max(n.y, 220));
    expect(overlapX * overlapY).toBe(0);
  });

  it("scans dense safe-viewport slots instead of only fixed placement presets", () => {
    useBoard.setState({
      viewportRect: { left: 0, top: 80, right: 1280, bottom: 800 },
      viewportZoom: 1,
      agents: {
        left: { id: "left", name: "left", command: "bash", status: "waiting", board_id: "main" } as never,
        right: { id: "right", name: "right", command: "bash", status: "waiting", board_id: "main" } as never,
      },
      positions: { left: { x: 16, y: 80 }, right: { x: 650, y: 80 } },
      agentSizes: { left: { w: 240, h: 648 }, right: { w: 200, h: 648 } },
    });
    useBoard.getState().openPanelNode("settings");
    const n = node("panel-settings")!;
    const overlaps = (rect: { x: number; y: number; w: number; h: number }) =>
      Math.max(0, Math.min(n.x + n.w, rect.x + rect.w) - Math.max(n.x, rect.x)) *
      Math.max(0, Math.min(n.y + n.h, rect.y + rect.h) - Math.max(n.y, rect.y));
    expect(n.w).toBeLessThan(PANEL_META.settings.w);
    expect(overlaps({ x: 16, y: 80, w: 240, h: 648 })).toBe(0);
    expect(overlaps({ x: 650, y: 80, w: 200, h: 648 })).toBe(0);
  });

  it("re-opening the same panel focuses instead of duplicating", () => {
    useBoard.getState().openPanelNode("inbox", { x: 1, y: 1 });
    useBoard.getState().openPanelNode("inbox", { x: 999, y: 999 });
    expect(Object.keys(useBoard.getState().panelNodes.main)).toHaveLength(1);
    // position untouched — no jump out from under the user
    expect(node("panel-inbox")!.x).toBe(1);
  });

  it("closePanelNode removes only that card", () => {
    useBoard.getState().openPanelNode("inbox", { x: 0, y: 0 });
    useBoard.getState().openPanelNode("loops", { x: 10, y: 10 });
    useBoard.getState().closePanelNode("panel-inbox");
    expect(node("panel-inbox")).toBeUndefined();
    expect(node("panel-loops")).toBeTruthy();
  });

  it("movePanelNode commits x/y and persists to localStorage", () => {
    useBoard.getState().openPanelNode("inbox", { x: 0, y: 0 });
    useBoard.getState().movePanelNode("panel-inbox", 420, 240);
    expect(node("panel-inbox")!.x).toBe(420);
    const saved = JSON.parse(localStorage.getItem("cv-panelnodes:test-canvas")!);
    expect(saved.main["panel-inbox"].x).toBe(420);
  });

  it("resizePanelNode never shrinks a card below PANEL_META minW/minH", () => {
    // vault is the panel that declares explicit minimums
    const meta = PANEL_META.vault;
    expect(meta.minW).toBeTruthy();
    useBoard.getState().openPanelNode("vault", { x: 0, y: 0 });
    useBoard.getState().resizePanelNode("panel-vault", 40, 30);
    const n = node("panel-vault")!;
    expect(n.w).toBeGreaterThanOrEqual(meta.minW!);
    expect(n.h).toBeGreaterThanOrEqual(meta.minH!);
  });

  it("preserves the origin reported by a top/left panel resize", () => {
    useBoard.getState().openPanelNode("vault", { x: 200, y: 160 });
    useBoard.getState().resizePanelNode("panel-vault", 560, 620, { x: 120, y: 96 });
    const n = node("panel-vault")!;
    expect({ x: n.x, y: n.y, w: n.w, h: n.h }).toEqual({ x: 120, y: 96, w: 560, h: 620 });
    const saved = JSON.parse(localStorage.getItem("cv-panelnodes:test-canvas")!);
    expect(saved.main["panel-vault"].x).toBe(120);
    expect(saved.main["panel-vault"].y).toBe(96);
  });

  it("shrinks a visible panel when the window viewport becomes short and narrow", () => {
    const before = { left: 0, top: 72, right: 1280, bottom: 841 };
    const after = { left: 0, top: 72, right: 884, bottom: 459 };
    useBoard.getState().openPanelNode("vault", { x: 169, y: 110 });
    useBoard.setState({ viewportRect: after, viewportZoom: 1, zoomPct: 100 });
    useBoard.getState().fitPanelsToViewport(before);
    const n = node("panel-vault")!;
    expect(n.h).toBeLessThan(520);
    const minimapLeft = after.right - (readMinimapRightGap() + readMinimapSize().w + 9);
    const minimapTop = after.bottom - (15 + MINIMAP_BOTTOM_CHROME_LIFT + readMinimapSize().h + 9);
    const clearHorizontally = n.x + n.w <= minimapLeft + 0.5;
    const clearVertically = n.y + n.h <= minimapTop + 0.5;
    expect(clearHorizontally || clearVertically).toBe(true);
    expect(n.y + n.h).toBeLessThanOrEqual(after.bottom - 72 + 0.5);
    expect(n.viewportFit?.original).toEqual({ x: 169, y: 110, w: 680, h: 520 });
  });

  it("keeps crowded default panels out of the minimap when a card-overlap slot is safer", () => {
    const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    const originalWidth = window.innerWidth;
    try {
      setWidth(1600);
      useBoard.setState({
        viewportRect: { left: 0, top: 80, right: 1600, bottom: 1000 },
        viewportZoom: 1,
        zoomPct: 100,
        agents: {
          filler: { id: "filler", name: "filler", command: "bash", status: "waiting", board_id: "main" } as never,
        },
        positions: { filler: { x: 16, y: 88 } },
        agentSizes: { filler: { w: 1250, h: 801 } },
      });
      useBoard.getState().openPanelNode("inbox");
      const n = node("panel-inbox")!;
      const minimap = { x: 976, y: 889, w: 148, h: 96 };
      const overlapX = Math.max(0, Math.min(n.x + n.w, minimap.x + minimap.w) - Math.max(n.x, minimap.x));
      const overlapY = Math.max(0, Math.min(n.y + n.h, minimap.y + minimap.h) - Math.max(n.y, minimap.y));
      expect(overlapX * overlapY).toBe(0);
    } finally {
      setWidth(originalWidth);
    }
  });

  it("fits panels that were visibly opened above the minimap column", () => {
    const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    const originalWidth = window.innerWidth;
    try {
      setWidth(1600);
      const before = { left: 0, top: 72, right: 1600, bottom: 1000 };
      useBoard.setState({ viewportRect: before, viewportZoom: 1, zoomPct: 100, rightRailLane: 0, commandDockOpen: false });
      useBoard.getState().openPanelNode("inbox", { x: 1200, y: 100 });
      const after = { left: 0, top: 72, right: 892, bottom: 841 };
      setWidth(892);
      useBoard.setState({ viewportRect: after });
      useBoard.getState().fitPanelsToViewport(before, 1600);
      const n = node("panel-inbox")!;
      expect(n.x).toBeLessThan(1200);
      expect(n.x + n.w).toBeLessThanOrEqual(876);
      expect(n.y + n.h).toBeLessThanOrEqual(656);
    } finally {
      setWidth(originalWidth);
    }
  });

  it("does not force a right-lane panel left when only the height changes", () => {
    const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    const originalWidth = window.innerWidth;
    try {
      setWidth(1600);
      const before = { left: 0, top: 72, right: 1600, bottom: 1000 };
      const after = { left: 0, top: 72, right: 1600, bottom: 500 };
      useBoard.setState({
        viewportRect: after,
        viewportZoom: 1,
        zoomPct: 100,
        rightRailLane: 0,
        commandDockOpen: false,
        panelNodes: { main: { "panel-inbox": { panel: "inbox", x: 1200, y: 100, w: 320, h: 440 } } },
      });
      useBoard.getState().fitPanelsToViewport(before, 1600);
      const n = node("panel-inbox")!;
      expect(n.x).toBeGreaterThanOrEqual(1124);
      expect(n.x + n.w).toBeLessThanOrEqual(1568);
    } finally {
      setWidth(originalWidth);
    }
  });

  it("does not treat minimap-covered panels as visible when resizing hides the minimap", () => {
    const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    const originalWidth = window.innerWidth;
    try {
      setWidth(1600);
      const before = { left: 0, top: 72, right: 1600, bottom: 1000 };
      const after = { left: 0, top: 72, right: 640, bottom: 841 };
      useBoard.setState({
        viewportRect: after,
        viewportZoom: 1,
        zoomPct: 100,
        rightRailLane: 0,
        commandDockOpen: false,
        panelNodes: { main: { "panel-inbox": { panel: "inbox", x: 1264, y: 500, w: 320, h: 420 } } },
      });
      setWidth(640);
      useBoard.getState().fitPanelsToViewport(before, 1600);
      expect(node("panel-inbox")).toMatchObject({ x: 1264, y: 500, w: 320, h: 420 });
    } finally {
      setWidth(originalWidth);
    }
  });

  it("fits a compact panel in the lane left of an overlay Command Center", () => {
    const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    const originalWidth = window.innerWidth;
    try {
      setWidth(640);
      useBoard.setState({
        viewportRect: { left: 56, top: 72, right: 640, bottom: 800 },
        viewportZoom: 1,
        zoomPct: 100,
        rightRailLane: 64,
        commandDockOpen: true,
        chromeHidden: false,
      });
      useBoard.getState().openPanelNode("inbox");
      const n = node("panel-inbox")!;
      expect(n.x).toBeGreaterThanOrEqual(72);
      expect(n.x + n.w).toBeLessThanOrEqual(240);
      expect(n.w).toBeLessThan(240);
    } finally {
      setWidth(originalWidth);
      useBoard.setState({ commandDockOpen: false });
    }
  });

  it("keeps an explicit opening that is clear even within the preferred gap", () => {
    useBoard.setState({
      viewportRect: { left: 0, top: 72, right: 1600, bottom: 1000 },
      viewportZoom: 1,
      zoomPct: 100,
      panelNodes: {
        main: {
          "panel-notes": { panel: "notes", x: 100, y: 100, w: 100, h: 100 },
        },
      },
    });
    useBoard.getState().openPanelNode("inbox", { x: 210, y: 100 });
    expect(node("panel-inbox")!.x).toBe(210);
    expect(node("panel-inbox")!.y).toBe(100);
  });

  it("stacks oversized task drafts vertically instead of hiding the previous draft", () => {
    const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    const originalWidth = window.innerWidth;
    try {
      setWidth(640);
      useBoard.setState({
        viewportRect: { left: 56, top: 72, right: 640, bottom: 1000 },
        viewportZoom: 1,
        zoomPct: 100,
        rightRailLane: 64,
        commandDockOpen: true,
        chromeHidden: false,
      });
      useBoard.getState().openPanelNode("task");
      useBoard.getState().openPanelNode("task");
      const tasks = Object.values(useBoard.getState().panelNodes.main).filter((n) => n.panel === "task");
      expect(tasks).toHaveLength(2);
      const [a, b] = tasks;
      const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      expect(overlapX > 0 && overlapY > 0).toBe(false);
    } finally {
      setWidth(originalWidth);
      useBoard.setState({ commandDockOpen: false });
    }
  });

  it("keeps a minimum-width editor against the rail boundary when height cannot fit", () => {
    const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    const originalWidth = window.innerWidth;
    try {
      setWidth(800);
      useBoard.setState({
        viewportRect: { left: 56, top: 72, right: 800, bottom: 400 },
        viewportZoom: 1,
        zoomPct: 100,
        rightRailLane: 250,
        commandDockOpen: false,
        chromeHidden: false,
      });
      useBoard.getState().openPanelNode("explorer");
      const n = node("panel-explorer")!;
      expect(n.x).toBe(72);
      expect(n.x + n.w).toBeLessThanOrEqual(534);
    } finally {
      setWidth(originalWidth);
    }
  });

  it("scans widened panels clear of occupied space outside the minimap column", () => {
    const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    const originalWidth = window.innerWidth;
    try {
      setWidth(800);
      useBoard.setState({
        viewportRect: { left: 56, top: 72, right: 800, bottom: 1000 },
        viewportZoom: 1,
        zoomPct: 100,
        rightRailLane: 64,
        commandDockOpen: true,
        chromeHidden: false,
        panelNodes: {
          main: {
            "panel-notes": { panel: "notes", x: 72, y: 110, w: 96, h: 96 },
          },
        },
      });
      useBoard.getState().openPanelNode("inbox");
      const n = node("panel-inbox")!;
      const other = node("panel-notes")!;
      const overlapX = Math.min(n.x + n.w, other.x + other.w) - Math.max(n.x, other.x);
      const overlapY = Math.min(n.y + n.h, other.y + other.h) - Math.max(n.y, other.y);
      expect(overlapX > 0 && overlapY > 0).toBe(false);
      expect(n.x + n.w).toBeLessThanOrEqual(400);
    } finally {
      setWidth(originalWidth);
      useBoard.setState({ commandDockOpen: false });
    }
  });

  it("uses width above the minimap when opening beside an overlay Command Center", () => {
    const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    const originalWidth = window.innerWidth;
    try {
      setWidth(800);
      useBoard.setState({
        viewportRect: { left: 56, top: 72, right: 800, bottom: 800 },
        viewportZoom: 1,
        zoomPct: 100,
        rightRailLane: 64,
        commandDockOpen: true,
        chromeHidden: false,
      });
      useBoard.getState().openPanelNode("inbox");
      const n = node("panel-inbox")!;
      expect(n.w).toBe(320);
      expect(n.x + n.w).toBeLessThanOrEqual(400);
    } finally {
      setWidth(originalWidth);
      useBoard.setState({ commandDockOpen: false });
    }
  });

  it("uses exact edge-to-edge gaps too narrow for padded candidates", () => {
    useBoard.setState({
      viewportRect: { left: 0, top: 72, right: 1000, bottom: 913 },
      viewportZoom: 1,
      zoomPct: 100,
      rightRailLane: 0,
      commandDockOpen: false,
      chromeHidden: false,
      agents: {
        left: { id: "left", name: "left", command: "bash", status: "waiting", board_id: "main" } as never,
        right: { id: "right", name: "right", command: "bash", status: "waiting", board_id: "main" } as never,
      },
      positions: {
        left: { x: 16, y: 72 },
        right: { x: 610, y: 72 },
      },
      agentSizes: {
        left: { w: 174, h: 770 },
        right: { w: 300, h: 770 },
      },
    });
    useBoard.getState().openPanelNode("files");
    const files = node("panel-files")!;
    expect(files.w).toBe(PANEL_META.files.w);
    expect(files.h).toBe(PANEL_META.files.h);
    expect(files.x).toBe(190);
  });

  it("shrinks a crowded default panel into a clear lower lane", () => {
    useBoard.setState({
      viewportRect: { left: 0, top: 72, right: 1280, bottom: 913 },
      viewportZoom: 1,
      zoomPct: 100,
      rightRailLane: 0,
      commandDockOpen: false,
      chromeHidden: false,
      agents: {
        left: { id: "left", name: "left", command: "bash", status: "waiting", board_id: "main" } as never,
        right: { id: "right", name: "right", command: "bash", status: "waiting", board_id: "main" } as never,
      },
      positions: {
        left: { x: 98, y: 96 },
        right: { x: 646, y: 96 },
      },
      agentSizes: {
        left: { w: 460, h: 299 },
        right: { w: 460, h: 319 },
      },
      panelNodes: {
        main: {
          "panel-sc": { panel: "sc", x: 451, y: 347, w: 340, h: 440 },
        },
      },
    });
    useBoard.getState().openPanelNode("files");
    const files = node("panel-files")!;
    expect(files.w < PANEL_META.files.w || files.h < PANEL_META.files.h).toBe(true);
    const obstacles = [
      { x: 98, y: 96, w: 460, h: 299 },
      { x: 646, y: 96, w: 460, h: 319 },
      { x: 451, y: 347, w: 340, h: 440 },
    ];
    for (const other of obstacles) {
      const overlapX = Math.max(0, Math.min(files.x + files.w, other.x + other.w) - Math.max(files.x, other.x));
      const overlapY = Math.max(0, Math.min(files.y + files.h, other.y + other.h) - Math.max(files.y, other.y));
      expect(overlapX * overlapY).toBe(0);
    }
  });

  it("refits a visible panel when the compact command center opens", () => {
    const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    const originalWidth = window.innerWidth;
    try {
      setWidth(792);
      useBoard.setState({
        viewportRect: { left: 0, top: 72, right: 792, bottom: 800 },
        viewportZoom: 1,
        zoomPct: 100,
        rightRailLane: 64,
        commandDockOpen: false,
        chromeHidden: false,
      });
      useBoard.getState().openPanelNode("files", { x: 104, y: 289 });
      expect(node("panel-files")!.x).toBe(104);
      useBoard.getState().setCommandDockOpen(true);
      const n = node("panel-files")!;
      expect(n.w).toBeLessThanOrEqual(376);
      expect(n.x + n.w).toBeLessThanOrEqual(392);
      // The compact minimap moves left of the overlay dock. The refit must
      // also clear that concrete obstacle instead of only the dock boundary.
      const minimapTop = 800 - (15 + MINIMAP_BOTTOM_CHROME_LIFT + readMinimapSize().h + 9);
      expect(n.y + n.h).toBeLessThanOrEqual(minimapTop);
    } finally {
      setWidth(originalWidth);
      useBoard.setState({ commandDockOpen: false });
    }
  });

  it("uses the pre-resize dock geometry when deciding whether a panel was visible", () => {
    const setWidth = (width: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    const originalWidth = window.innerWidth;
    try {
      setWidth(892);
      const before = { left: 0, top: 72, right: 896, bottom: 841 };
      const after = { left: 0, top: 72, right: 892, bottom: 841 };
      useBoard.setState({ commandDockOpen: true, chromeHidden: false, rightRailLane: 64 });
      useBoard.getState().openPanelNode("inbox", { x: 320, y: 100 });
      useBoard.setState({ viewportRect: after, viewportZoom: 1, zoomPct: 100 });
      useBoard.getState().fitPanelsToViewport(before, 1280);
      const n = node("panel-inbox")!;
      expect(n.w).toBe(320);
      expect(n.x).toBe(172);
    } finally {
      setWidth(originalWidth);
      useBoard.setState({ commandDockOpen: false });
    }
  });

  it("restores the original panel rect when the viewport grows again", () => {
    const before = { left: 0, top: 72, right: 1280, bottom: 841 };
    const after = { left: 0, top: 72, right: 884, bottom: 459 };
    useBoard.getState().openPanelNode("vault", { x: 169, y: 110 });
    useBoard.setState({ viewportRect: after, viewportZoom: 1, zoomPct: 100 });
    useBoard.getState().fitPanelsToViewport(before);
    useBoard.setState({ viewportRect: before, viewportZoom: 1, zoomPct: 100 });
    useBoard.getState().fitPanelsToViewport(after);
    const n = node("panel-vault")!;
    expect({ x: n.x, y: n.y, w: n.w, h: n.h }).toEqual({ x: 169, y: 110, w: 680, h: 520 });
    expect(n.viewportFit).toBeUndefined();
  });

  it("does not teleport a panel that was already outside the viewport before resizing", () => {
    const before = { left: 0, top: 72, right: 1280, bottom: 841 };
    const after = { left: 0, top: 72, right: 884, bottom: 459 };
    useBoard.getState().openPanelNode("vault", { x: 1100, y: 110 });
    useBoard.setState({ viewportRect: after, viewportZoom: 1, zoomPct: 100 });
    useBoard.getState().fitPanelsToViewport(before);
    const n = node("panel-vault")!;
    expect({ x: n.x, y: n.y, w: n.w, h: n.h }).toEqual({ x: 1100, y: 110, w: 680, h: 520 });
  });

  it("every panel card respects its PANEL_META minimums after any resize", () => {
    for (const [key, meta] of Object.entries(PANEL_META)) {
      reset();
      useBoard.getState().openPanelNode(key, { x: 0, y: 0 });
      const [id] = Object.keys(useBoard.getState().panelNodes.main);
      useBoard.getState().resizePanelNode(id, 1, 1);
      const n = node(id)!;
      if (meta.minW) expect(n.w, `${key}.w`).toBeGreaterThanOrEqual(meta.minW);
      if (meta.minH) expect(n.h, `${key}.h`).toBeGreaterThanOrEqual(meta.minH);
    }
  });

  it("collapse remembers the expanded height and restores it", () => {
    useBoard.getState().openPanelNode("inbox", { x: 0, y: 0 });
    const h0 = node("panel-inbox")!.h;
    useBoard.getState().collapsePanelNode("panel-inbox");
    expect(node("panel-inbox")!.h).toBe(38);
    expect(node("panel-inbox")!.collapsed).toBe(true);
    useBoard.getState().collapsePanelNode("panel-inbox");
    expect(node("panel-inbox")!.h).toBe(h0);
    expect(node("panel-inbox")!.collapsed).toBe(false);
  });

  it.each([
    ["collapsePanelNode", true],
    ["collapsePanelNode", false],
    ["closePanelNode", true],
    ["closePanelNode", false],
  ] as const)("%s waits for a dirty Vault draft (save succeeds: %s)", async (transition, saved) => {
    const board = useBoard.getState();
    board.openPanelNode("vault");
    const draft = registerDirtyVaultDraft();
    try {
      board[transition]("panel-vault");
      expect(draft.save).toHaveBeenCalledOnce();
      expect(draft.locked).toHaveBeenLastCalledWith(true);
      expect(node("panel-vault")?.collapsed).toBeUndefined();
      expect(node("panel-vault")).toBeDefined();

      draft.finish(saved);
      await vi.waitFor(() => expect(draft.locked).toHaveBeenLastCalledWith(false));
      if (saved && transition === "closePanelNode") {
        expect(node("panel-vault")).toBeUndefined();
      } else {
        expect(node("panel-vault")).toBeDefined();
        expect(Boolean(node("panel-vault")?.collapsed)).toBe(saved);
      }
      expect(draft.read()).toBe(saved ? null : "unsaved edit");
    } finally {
      draft.dispose();
    }
  });

  it.each([
    ["closePanelNode", "canvas"],
    ["collapsePanelNode", "canvas"],
    ["closePanelNode", "board"],
    ["collapsePanelNode", "board"],
  ] as const)("%s cancels a pending Vault transition after switching %s", async (transition, scope) => {
    const board = useBoard.getState();
    board.openPanelNode("vault", { x: 10, y: 20 });
    const draft = registerDirtyVaultDraft();
    try {
      board[transition]("panel-vault");
      expect(draft.locked).toHaveBeenLastCalledWith(true);

      if (scope === "canvas") {
        useBoard.setState({ canvasId: "other-canvas", panelNodes: {} });
      } else {
        useBoard.setState({ activeBoard: "other-board" });
      }
      board.openPanelNode("vault", { x: 50, y: 60 });
      const active = useBoard.getState();
      const storageKey = `cv-panelnodes:${active.canvasId}`;
      const panels = JSON.parse(localStorage.getItem(storageKey)!);

      draft.finish(true);
      await vi.waitFor(() => expect(draft.locked.mock.calls).toEqual([[true], [false]]));
      expect(useBoard.getState().panelNodes).toEqual(panels);
      expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(panels);
    } finally {
      draft.dispose();
    }
  });

  it("panels are per-board: the same panel lives independently on two boards", () => {
    useBoard.getState().openPanelNode("inbox", { x: 5, y: 5 });
    useBoard.setState({ activeBoard: "qa" });
    useBoard.getState().openPanelNode("inbox", { x: 50, y: 50 });
    expect(node("panel-inbox", "main")!.x).toBe(5);
    expect(node("panel-inbox", "qa")!.x).toBe(50);
    useBoard.getState().closePanelNode("panel-inbox");
    expect(node("panel-inbox", "qa")).toBeUndefined();
    expect(node("panel-inbox", "main")).toBeTruthy();
  });
});

function registerDirtyVaultDraft(panelId = "panel-vault") {
  const id = Symbol();
  const locked = vi.fn();
  const lock = createVaultDraftLock(locked);
  let text: string | null = "unsaved edit";
  let finish!: (success: boolean) => void;
  const read = () => text;
  const save = vi.fn(async () => {
    const saved = await new Promise<boolean>((resolve) => { finish = resolve; });
    if (saved) text = null;
    return saved;
  });
  vaultDraftSavers.set(id, {
    panelId, vaultDir: "/vault", path: "note.md", save, draft: read,
    acquire: lock.acquire, reload: vi.fn(), discard: vi.fn(),
  });
  return {
    save, locked, read, finish: (success: boolean) => finish(success),
    dispose: () => { vaultDraftSavers.delete(id); lock.dispose(); },
  };
}

describe("workspace sizes", () => {
  beforeEach(reset);

  it("persists resized workspace frames and enforces usable minimum dimensions", () => {
    useBoard.getState().resizeWorkspace("workspace-1", 420, 200);
    expect(useBoard.getState().workspaceSizes["workspace-1"]).toEqual({ w: 520, h: 320 });
    useBoard.getState().resizeWorkspace("workspace-1", 760, 480);
    expect(JSON.parse(localStorage.getItem("cv-workspacesizes:test-canvas")!)["workspace-1"]).toEqual({ w: 760, h: 480 });
  });

  it("preserves a workspace origin changed by a top or left edge resize", () => {
    useBoard.getState().resizeWorkspace("workspace-1", 760, 480, { x: 80, y: 120 });
    expect(useBoard.getState().positions["workspace-1"]).toEqual({ x: 80, y: 120 });
  });
});

describe("quick panel commands", () => {
  beforeEach(reset);

  it("routes Clave Tickets and Mission Map to their own panels", () => {
    useBoard.getState().quickRequest("open clave tickets");
    expect(node("panel-tickets")).toBeTruthy();
    expect(node("panel-notes")).toBeUndefined();
    useBoard.getState().quickRequest("open mission map");
    expect(node("panel-usage")).toBeTruthy();
  });

  it("keeps the legacy dex tickets command working without exposing it as the panel name", () => {
    useBoard.getState().quickRequest("open dex tickets");
    expect(node("panel-tickets")).toBeTruthy();
  });

  it("keeps all cards open when the quick close-all command cannot save a Vault draft", async () => {
    const board = useBoard.getState();
    board.openPanelNode("vault");
    board.openPanelNode("inbox");
    const draft = registerDirtyVaultDraft();
    try {
      const reply = board.quickRequest("close all panels");
      expect(draft.save).toHaveBeenCalledOnce();
      expect(node("panel-vault")).toBeDefined();
      draft.finish(false);
      await expect(reply).resolves.toBe("close canceled; cards were left open");
      expect(useBoard.getState().notices.at(-1)?.text).toBe("Cards left open because a Vault draft could not be saved.");
      expect(node("panel-vault")).toBeDefined();
      expect(node("panel-inbox")).toBeDefined();
      expect(draft.read()).toBe("unsaved edit");
    } finally {
      draft.dispose();
    }
  });

  it("returns the original quick-command reply after close cards saves the Vault draft", async () => {
    const board = useBoard.getState();
    board.openPanelNode("vault");
    board.openTermNode("agent-1");
    const draft = registerDirtyVaultDraft();
    try {
      const reply = board.quickRequest("close cards");
      expect(draft.save).toHaveBeenCalledOnce();
      expect(node("panel-vault")).toBeDefined();
      expect(useBoard.getState().termNodes.main["term-agent-1"]).toBeDefined();
      draft.finish(true);
      await expect(reply).resolves.toBe("closed all panels");
      expect(useBoard.getState().panelNodes.main).toEqual({});
      expect(useBoard.getState().termNodes.main).toEqual({});
    } finally {
      draft.dispose();
    }
  });

  it.each(["split", "expand"] as const)("keeps a Vault editor opened by %s while close cards awaits another save", async (action) => {
    const board = useBoard.getState();
    const addedId = "panel-vault-2";
    board.openPanelNode("vault");
    if (action === "expand") {
      board.splitPanelCard("panel-vault", "right");
      board.collapsePanelNode(addedId);
      await vi.waitFor(() => expect(node(addedId)?.collapsed).toBe(true));
    }
    const original = registerDirtyVaultDraft();
    try {
      const reply = board.quickRequest("close cards");
      expect(original.locked).toHaveBeenLastCalledWith(true);
      if (action === "expand") board.collapsePanelNode(addedId);
      else board.splitPanelCard("panel-vault", "right");
      const added = registerDirtyVaultDraft(addedId);
      const stored = localStorage.getItem("cv-panelnodes:test-canvas");
      try {
        original.finish(true);
        await expect(reply).resolves.toBe("close canceled; cards were left open");
        expect(node("panel-vault")).toBeDefined();
        expect(node(addedId)?.collapsed).not.toBe(true);
        expect(node(addedId)).toBeDefined();
        expect(added.save).not.toHaveBeenCalled();
        expect(added.read()).toBe("unsaved edit");
        expect(added.locked).not.toHaveBeenCalled();
        expect(original.locked.mock.calls).toEqual([[true], [false]]);
        expect(localStorage.getItem("cv-panelnodes:test-canvas")).toBe(stored);
      } finally {
        added.dispose();
      }
    } finally {
      original.dispose();
    }
  });

  it("reports chat close-all success only after the Vault draft is saved", async () => {
    const board = useBoard.getState();
    board.openPanelNode("vault");
    board.openPanelNode("inbox");
    const draft = registerDirtyVaultDraft();
    try {
      board.threadSend("close all cards");
      expect(useBoard.getState().threadLog.at(-1)?.text).toBe("close all cards");
      expect(node("panel-vault")).toBeDefined();
      draft.finish(true);
      await vi.waitFor(() => expect(useBoard.getState().threadLog.at(-1)?.text).toBe("closed all cards"));
      expect(useBoard.getState().panelNodes.main).toEqual({});
    } finally {
      draft.dispose();
    }
  });
});

describe("Dex chrome commands", () => {
  beforeEach(reset);

  it("routes show chrome to the chrome visibility command before panel navigation", () => {
    useBoard.getState().quickRequest("hide chrome");
    expect(useBoard.getState().chromeHidden).toBe(true);

    useBoard.getState().threadSend("show chrome");

    expect(useBoard.getState().chromeHidden).toBe(false);
    expect(useBoard.getState().threadLog.at(-1)?.text).toBe("chrome shown");
  });
});

describe("markdown node sizes", () => {
  beforeEach(reset);

  it("persists resized note cards and enforces usable minimum dimensions", () => {
    useBoard.getState().resizeMdNode("md-note", 200, 100);
    expect(useBoard.getState().mdNodeSizes["main:md-note"]).toEqual({ w: 260, h: 180 });
    useBoard.getState().resizeMdNode("md-note", 640, 420);
    expect(JSON.parse(localStorage.getItem("cv-mdnodesizes:test-canvas")!)["main:md-note"]).toEqual({ w: 640, h: 420 });
    useBoard.getState().resizeMdNode("md-note", 360, 240, true, "qa");
    expect(useBoard.getState().mdNodeSizes["main:md-note"].w).toBe(640);
    expect(useBoard.getState().mdNodeSizes["qa:md-note"].w).toBe(360);
  });

  it("preserves the origin reported by a top/left markdown resize", () => {
    useBoard.getState().resizeMdNode("md-note", 420, 320, true, "main", { x: 44, y: 66 });
    expect(useBoard.getState().positions["md-note"]).toEqual({ x: 44, y: 66 });
  });
});

describe("canvas card resize origins", () => {
  beforeEach(reset);

  it("preserves the origin reported by a top/left terminal resize", () => {
    useBoard.getState().openTermNode("agent-1", { x: 200, y: 180 });
    useBoard.getState().resizeTermNode("term-agent-1", 640, 420, { x: 140, y: 130 });
    const n = useBoard.getState().termNodes.main["term-agent-1"];
    expect({ x: n.x, y: n.y, w: n.w, h: n.h }).toEqual({ x: 140, y: 130, w: 640, h: 420 });
    const saved = JSON.parse(localStorage.getItem("cv-termnodes:test-canvas")!);
    expect(saved.main["term-agent-1"].x).toBe(140);
    expect(saved.main["term-agent-1"].y).toBe(130);
  });

  it("preserves the origin reported by a top/left web-page resize", () => {
    useBoard.getState().resizeWebNode("web-1", 500, 380, true, "main", { x: 84, y: 52 });
    expect(useBoard.getState().positions["web-1"]).toEqual({ x: 84, y: 52 });
    expect(useBoard.getState().webNodeSizes["main:web-1"]).toEqual({ w: 500, h: 380 });
  });
});
