import { describe, expect, it } from "vitest";
import { absoluteNodePosition, detourPath, layoutDelegationLabels } from "./edges";

type Point = { x: number; y: number };
type Rect = { x: number; y: number; w: number; h: number };

describe("absoluteNodePosition", () => {
  it("accumulates positions through nested workspace parents", () => {
    const root = { id: "root", position: { x: 120, y: 80 } };
    const child = { id: "child", parentId: "root", position: { x: 40, y: 25 } };
    const card = { id: "card", parentId: "child", position: { x: 7, y: 9 } };
    const nodes = new Map([[root.id, root], [child.id, child], [card.id, card]]);
    expect(absoluteNodePosition(card, nodes)).toEqual({ x: 167, y: 114 });
  });

  it("uses React Flow's measured absolute position when available", () => {
    const parent = { id: "parent", position: { x: 20, y: 30 } };
    const card = {
      id: "card", parentId: "parent", position: { x: 7, y: 9 },
      internals: { positionAbsolute: { x: 95, y: 115 } },
    };
    const nodes = new Map([[parent.id, parent], [card.id, card]]);
    expect(absoluteNodePosition(card, nodes)).toEqual({ x: 95, y: 115 });
  });

  it("keeps nested workspace cards and edge anchors in the same absolute coordinate space", () => {
    const workspace = { id: "workspace", position: { x: 320, y: 180 } };
    const source = {
      id: "source", parentId: "workspace", position: { x: 40, y: 50 },
      internals: { positionAbsolute: { x: 360, y: 230 } },
    };
    const target = {
      id: "target", parentId: "workspace", position: { x: 470, y: 50 },
      internals: { positionAbsolute: { x: 790, y: 230 } },
    };
    const middle = {
      id: "middle", parentId: "workspace", position: { x: 250, y: 40 },
      internals: { positionAbsolute: { x: 570, y: 220 } },
    };
    const nodes = new Map([[workspace.id, workspace], [source.id, source], [target.id, target], [middle.id, middle]]);
    const sourcePos = absoluteNodePosition(source, nodes);
    const targetPos = absoluteNodePosition(target, nodes);
    const middlePos = absoluteNodePosition(middle, nodes);
    expect(sourcePos).toEqual({ x: 360, y: 230 });
    expect(targetPos).toEqual({ x: 790, y: 230 });

    const obstacles = [{ x: middlePos.x, y: middlePos.y, w: 180, h: 120 }];
    const labelWidth = 150;
    const result = detourPath(sourcePos.x + 180, sourcePos.y + 60, targetPos.x, targetPos.y + 60, obstacles, labelWidth, obstacles);
    const label = { x: result.lx - labelWidth / 2, y: result.ly - 13, w: labelWidth, h: 26 };
    expect(label.x < 754 && label.x + label.w > 566 && label.y < 344 && label.y + label.h > 216).toBe(false);
    expectClear(result.path, obstacles);
  });
});

function routePoints(path: string): Point[] {
  return [...path.matchAll(/[ML]\s*(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g)]
    .map(([, x, y]) => ({ x: Number(x), y: Number(y) }));
}

function crosses(a: Point, b: Point, r: Rect): boolean {
  const steps = Math.max(24, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 4));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t;
    if (x >= r.x - 14 && x <= r.x + r.w + 14 && y >= r.y - 14 && y <= r.y + r.h + 14) return true;
  }
  return false;
}

function expectClear(path: string, obstacles: Rect[]) {
  const points = routePoints(path);
  expect(points.length).toBeGreaterThan(2);
  for (let i = 1; i < points.length; i++) {
    for (const obstacle of obstacles) expect(crosses(points[i - 1], points[i], obstacle)).toBe(false);
  }
}

describe("detourPath", () => {
  it("routes around multiple cards crossed by a horizontal delegation", () => {
    const obstacles = [
      { x: 130, y: 48, w: 110, h: 120 },
      { x: 250, y: 36, w: 110, h: 140 },
    ];
    const result = detourPath(0, 100, 480, 100, obstacles);
    expectClear(result.path, obstacles);
    expect(result.path).toContain("L");
  });

  it("uses a lateral lane for a vertical edge and works in reverse", () => {
    const obstacles = [{ x: 42, y: 130, w: 116, h: 150 }];
    const result = detourPath(100, 0, 100, 420, obstacles);
    expectClear(result.path, obstacles);
    const reverse = detourPath(100, 420, 100, 0, obstacles);
    expectClear(reverse.path, obstacles);
  });

  it("keeps a clear delegation on its gentle curve", () => {
    const result = detourPath(0, 0, 300, 180, []);
    expect(result.path).toContain("C");
    expect(result.lx).toBe(150);
    expect(result.ly).toBe(90);
  });

  it("places a delegation label in a clear gap between crowded cards", () => {
    const obstacles = [
      { x: 120, y: 35, w: 120, h: 130 },
      { x: 260, y: 35, w: 120, h: 130 },
    ];
    const labelWidth = 180;
    const result = detourPath(0, 100, 500, 100, obstacles, labelWidth);
    const label = { x: result.lx - labelWidth / 2, y: result.ly - 13, w: labelWidth, h: 26 };
    for (const obstacle of obstacles) {
      const overlaps = label.x < obstacle.x + obstacle.w + 4 && label.x + label.w > obstacle.x - 4 &&
        label.y < obstacle.y + obstacle.h + 4 && label.y + label.h > obstacle.y - 4;
      expect(overlaps, "the label chip must not cover a card").toBe(false);
    }
    expectClear(result.path, obstacles);
  });

  it("keeps the label chip off the source and target cards", () => {
    const endpointCards = [{ x: 320, y: 60, w: 140, h: 100 }];
    const result = detourPath(0, 100, 500, 100, [], 180, endpointCards);
    const label = { x: result.lx - 90, y: result.ly - 13, w: 180, h: 26 };
    expect(label.x < 464 && label.x + label.w > 316 && label.y < 164 && label.y + label.h > 56).toBe(false);
  });

  it("offsets labels perpendicular to a clear wire when the gap between cards is too narrow", () => {
    const endpointCards = [
      { x: 180, y: 60, w: 460, h: 100 },
      { x: 700, y: 45, w: 460, h: 100 },
    ];
    const result = detourPath(640, 110, 700, 95, [], 180, endpointCards);
    const label = { x: result.lx - 90, y: result.ly - 13, w: 180, h: 26 };
    for (const card of endpointCards) {
      const overlaps = label.x < card.x + card.w + 4 && label.x + label.w > card.x - 4 &&
        label.y < card.y + card.h + 4 && label.y + label.h > card.y - 4;
      expect(overlaps, "the label chip must use free space beside the wire").toBe(false);
    }
    expect(result.path).toContain("C");
  });
});

describe("layoutDelegationLabels", () => {
  const widthFor = (label: string) => Math.min(208, Math.max(96, label.length * 6.1 + 44));
  const intersects = (a: Rect, b: Rect) =>
    a.x < b.x + b.w + 4 && a.x + a.w > b.x - 4 &&
    a.y < b.y + b.h + 4 && a.y + a.h > b.y - 4;

  it("keeps sibling delegation labels from colliding with each other", () => {
    const nodes = [
      { id: "orch", type: "orchestrator", position: { x: 0, y: 0 }, measured: { width: 180, height: 220 } },
      { id: "builder", type: "agent", position: { x: 320, y: 0 }, measured: { width: 460, height: 130 } },
      { id: "tests", type: "agent", position: { x: 330, y: 170 }, measured: { width: 460, height: 130 } },
    ];
    const edges = [
      { id: "e-orch-builder", source: "orch", target: "builder", type: "delegation", data: { state: "delegated" as const, task: "Implement POST /checkout" } },
      { id: "e-orch-tests", source: "orch", target: "tests", type: "delegation", data: { state: "delegated" as const, task: "Write checkout tests" } },
    ];
    const placements = layoutDelegationLabels(nodes, edges);
    const first = placements.get("e-orch-builder");
    const second = placements.get("e-orch-tests");
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    const width = 208;
    const overlap = Math.abs(first!.x - second!.x) < width && Math.abs(first!.y - second!.y) < 26;
    expect(overlap, "shared fanout labels must occupy separate lanes").toBe(false);
  });

  it("keeps labels clear of every card in the crowded demo fanout", () => {
    const nodes = [
      { id: "orch", type: "orchestrator", position: { x: 30, y: 260 }, measured: { width: 292, height: 190 } },
      { id: "a1", type: "agent", position: { x: 180, y: 60 }, measured: { width: 460, height: 124 } },
      { id: "a2", type: "agent", position: { x: 390, y: 280 }, measured: { width: 460, height: 124 } },
      { id: "a5", type: "agent", position: { x: 700, y: 45 }, measured: { width: 460, height: 124 } },
      { id: "a3", type: "agent", position: { x: 430, y: 500 }, measured: { width: 460, height: 124 } },
    ];
    const edges = [
      { id: "e-orch-a1", source: "orch", target: "a1", type: "delegation", data: { state: "delegated" as const, task: "Implement POST /checkout" } },
      { id: "e-orch-a2", source: "orch", target: "a2", type: "delegation", data: { state: "delegated" as const, task: "Write checkout tests" } },
      { id: "e-a3-orch", source: "a3", target: "orch", type: "delegation", data: { state: "returned" as const, result: "docs updated, 12 pages" } },
      { id: "e-a1-a5", source: "a1", target: "a5", type: "delegation", data: { state: "delegated" as const, task: "review diff +142/-38" } },
    ];
    const placements = layoutDelegationLabels(nodes, edges);
    const nodeRects = nodes.map((n) => ({
      x: n.position.x - 8,
      y: n.position.y - 8,
      w: n.measured.width + 16,
      h: n.measured.height + 16,
    }));
    const labelRects = edges.map((edge) => {
      const text = edge.data.state === "returned" ? edge.data.result! : edge.data.task!;
      const point = placements.get(edge.id)!;
      const width = widthFor(text);
      return { x: point.x - width / 2, y: point.y - 13, w: width, h: 26 };
    });
    for (const label of labelRects) {
      for (const card of nodeRects) expect(intersects(label, card), "label must not cover a card").toBe(false);
      for (const other of labelRects) {
        if (label !== other) expect(intersects(label, other), "labels must not cover each other").toBe(false);
      }
    }
  });
});
