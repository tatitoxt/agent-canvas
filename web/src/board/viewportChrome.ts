type CanvasBounds = { left: number; top: number; bottom: number };

const TOP_DOCK_SELECTORS = [".cv-bottom-dock-shortcuts-wrap", ".cv-bottom-dock-dex-wrap"];

/** Bottom edge of the bottom-dock controls when compact layouts move them
 * beneath the topbar. Hidden/desktop controls contribute zero. */
export function readTopDockControlsBottom() {
  if (typeof document === "undefined") return 0;
  let bottom = 0;
  for (const selector of TOP_DOCK_SELECTORS) {
    const rect = document.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
    if (rect && rect.height > 0) bottom = Math.max(bottom, rect.bottom);
  }
  return bottom;
}

/** Fixed compact chrome can move from the bottom dock to the top of the
 * window. Geometry in flow units must reserve whichever strip is actually at
 * the top; desktop bottom-dock geometry must not inflate the top reserve. */
export function readSafeCanvasTop(canvasBounds: CanvasBounds) {
  if (typeof document === "undefined") return canvasBounds.top;
  const topbarBottom = document.querySelector<HTMLElement>(".cv-topbar-fuse")?.getBoundingClientRect().bottom;
  let top = Math.max(canvasBounds.top, (topbarBottom ?? canvasBounds.top) + 24);
  const midY = canvasBounds.top + (canvasBounds.bottom - canvasBounds.top) / 2;
  for (const selector of TOP_DOCK_SELECTORS) {
    const rect = document.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
    if (!rect || rect.height <= 0 || rect.top >= midY) continue;
    top = Math.max(top, rect.bottom + 12);
  }
  return top;
}

/** The library rail is a fixed clickable strip over the left side of the
 * canvas. Its bubbles are vertically centered rather than a full-height pane,
 * but cards opening beneath them are still hard to use, so default placement
 * starts to their right. */
export function readSafeCanvasLeft(canvasBounds: CanvasBounds) {
  if (typeof document === "undefined") return canvasBounds.left;
  let left = canvasBounds.left;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(".cv-left-rail > nav"))) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) left = Math.max(left, rect.right + 12);
  }
  return left;
}

