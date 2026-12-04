import { useReactFlow, useViewport } from "@xyflow/react";
import { edgePoint, obstacleRects, segmentHitsRect, type Rect } from "./anchorGeom";
import { useBoard } from "../store/board";

/** Dashed cables tying pinned cards / obsidian notes to the panel they
 * were pinned from — border to border, only drawn when the straight line
 * crosses no other node or panel (Deska anchor notes, collision-aware). */
export function AnchorCables({ nav }: { nav: string }) {
  const { flowToScreenPosition } = useReactFlow();
  useViewport();
  const anchors = useBoard((s) => s.anchors);
  const shapes = useBoard((s) => s.shapes);
  const positions = useBoard((s) => s.positions);
  const activeBoard = useBoard((s) => s.activeBoard);
  const lines: { x1: number; y1: number; x2: number; y2: number }[] = [];
  for (const [id, key] of Object.entries(anchors[activeBoard] ?? {})) {
    // Two anchor kinds: a panel key (draw only while that panel is open) or
    // `agent:<id>` — a note pinned next to an agent card, always drawn.
    let target: Rect | null = null;
    let skipSel = "";
    if (key.startsWith("agent:")) {
      const agentId = key.slice(6);
      const p = positions[agentId];
      if (!p) continue;
      const tl = flowToScreenPosition({ x: p.x, y: p.y });
      const br = flowToScreenPosition({ x: p.x + 340, y: p.y + 260 });
      target = { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y };
      skipSel = `[data-id="${agentId}"]`;
    } else {
      if (key !== nav) continue;
      const el = document.querySelector(`[data-panel="${key}"]`);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      target = { x: r.left, y: r.top, w: r.width, h: r.height };
      skipSel = `[data-panel="${key}"]`;
    }
    const sh = (shapes[activeBoard] ?? {})[id];
    let card: Rect | null = null;
    if (sh) {
      const tl = flowToScreenPosition({ x: sh.x, y: sh.y });
      const br = flowToScreenPosition({ x: sh.x + sh.w, y: sh.y + sh.h });
      card = { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y };
    } else if (positions[id]) {
      const tl = flowToScreenPosition({ x: positions[id].x, y: positions[id].y });
      const br = flowToScreenPosition({ x: positions[id].x + 340, y: positions[id].y + 260 });
      card = { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y };
    }
    if (!card) continue;
    const targetC = { x: target.x + target.w / 2, y: target.y + target.h / 2 };
    const cardC = { x: card.x + card.w / 2, y: card.y + card.h / 2 };
    const a = edgePoint(card, targetC);
    const b = edgePoint(target, cardC);
    // Draw only through free space — never across another node or panel.
    const obstacles = obstacleRects([`[data-id="${id}"]`, skipSel]);
    if (obstacles.some((o) => segmentHitsRect(a, b, o))) continue;
    lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }
  if (!lines.length) return null;
  return (
    <svg style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none", zIndex: 18 }}>
      {lines.map((l, i) => (
        <line key={i} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2}
          stroke="var(--cv-accent)" strokeWidth={1.5} strokeDasharray="6 5" opacity={0.8} strokeLinecap="round" />
      ))}
    </svg>
  );
}
