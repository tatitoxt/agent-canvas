/* Agent spawn placement — shared by the spawn bar, the connection slice's
 * snapshot layout, and tests. Pure geometry, no store access. */

type CanvasPoint = { x: number; y: number };
type CanvasRect = { x: number; y: number; w: number; h: number };
export const DEFAULT_AGENT_CARD_SIZE = { w: 520, h: 360 };
export const AGENT_CARD_GAP = 28;

/** Place new agents in the visible canvas, preferring open space near its center. */
export function getAgentSpawnPositions(
  count: number,
  viewport: { left: number; top: number; right: number; bottom: number } | null,
  occupied: CanvasRect[],
  // Agent cards grow to ~506×347px with their default task, preview and
  // footer rows. Reserve the natural rendered size so consecutive spawns
  // don't overlap even before the user resizes a card.
  size = DEFAULT_AGENT_CARD_SIZE,
  origin?: CanvasPoint | null,
): CanvasPoint[] {
  const cols = Math.max(1, Math.floor((viewport ? viewport.right - viewport.left - 24 : 1120) / (size.w + 28)));
  const stepX = size.w + 28;
  const stepY = size.h + 28;
  const area = viewport ?? { left: 0, top: 0, right: cols * stepX, bottom: 3 * stepY };
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)));
  const center = origin
    ? { x: clamp(origin.x, area.left + 12, area.right - size.w - 12), y: clamp(origin.y, area.top + 12, area.bottom - size.h - 12) }
    : {
        x: clamp((area.left + area.right - size.w) / 2, area.left + 12, area.right - size.w - 12),
        y: clamp((area.top + area.bottom - size.h) / 2, area.top + 12, area.bottom - size.h - 12),
      };
  const xSlots: number[] = [];
  const ySlots: number[] = [];
  for (let x = area.left + 12; x + size.w <= area.right - 12; x += stepX) xSlots.push(x);
  for (let y = area.top + 12; y + size.h <= area.bottom - 12; y += stepY) ySlots.push(y);
  const candidates = xSlots.flatMap((x) => ySlots.map((y) => ({ x, y })))
    .sort((a, b) => Math.hypot(a.x - center.x, a.y - center.y) - Math.hypot(b.x - center.x, b.y - center.y));
  const selected: CanvasPoint[] = [];
  const fits = (p: CanvasPoint) => {
    const overlapsExisting = occupied.some((r) => p.x < r.x + r.w + 18 && p.x + size.w + 18 > r.x && p.y < r.y + r.h + 18 && p.y + size.h + 18 > r.y);
    const overlapsSelected = selected.some((r) => p.x < r.x + size.w + 18 && p.x + size.w + 18 > r.x && p.y < r.y + size.h + 18 && p.y + size.h + 18 > r.y);
    return !overlapsExisting && !overlapsSelected;
  };
  for (const p of candidates) {
    if (selected.length >= count) break;
    if (fits(p)) selected.push(p);
  }
  // If the visible canvas is full, preserve non-overlap in a tidy continuation
  // just below it. The visible cells are always returned first.
  for (let i = 0; selected.length < count; i++) {
    const p = { x: area.left + 12 + (i % cols) * stepX, y: area.bottom + 32 + Math.floor(i / cols) * stepY };
    if (fits(p)) selected.push(p);
  }
  return selected;
}

/** Keep a task's shell beside its conversation, even if fitting the pair needs a zoom out. */
export function besideTask(task: CanvasRect, occupied: CanvasRect[]) {
  const { w, h } = DEFAULT_AGENT_CARD_SIZE;
  return [task.x + task.w + AGENT_CARD_GAP, task.x - w - AGENT_CARD_GAP]
    .map(x => ({ x, y: task.y }))
    .find(p => occupied.every(r => p.x >= r.x + r.w + 18 || p.x + w + 18 <= r.x ||
      p.y >= r.y + r.h + 18 || p.y + h + 18 <= r.y));
}
