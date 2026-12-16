type CanvasBounds = { left: number; top: number; bottom: number };

export const COLLAPSED_LIBRARY_WIDTH = 48;

/** Canvas geometry starts below the fixed topbar. Bottom chrome stays at the
 * bottom in compact layouts, so it never inflates this top reserve. */
export function readSafeCanvasTop(canvasBounds: CanvasBounds) {
  if (typeof document === "undefined") return canvasBounds.top;
  const topbarBottom = document.querySelector<HTMLElement>(".cv-topbar-fuse")?.getBoundingClientRect().bottom;
  return Math.max(canvasBounds.top, (topbarBottom ?? canvasBounds.top) + 24);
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

const MAXIMIZE_CHROME_SELECTORS = [
  ".cv-topbar-fuse",
  ".cv-left-rail > nav",
  ".cv-left-rail-corner",
  ".cv-right-rail > nav",
  ".cv-bottom-dock-actions",
  ".cv-bottom-dock-dex-wrap",
  ".cv-command-dock",
  "[data-testid='spawn-bar']",
  ".react-flow__controls",
  ".react-flow__minimap",
  ".cv-minimap-empty",
  ".cv-minimap-resize",
];

/** Screen-space safe rectangle for a maximized canvas window. The shell bars
 * remain visible, so a maximized card treats them as hard edges rather than
 * sliding underneath their hit targets. */
export function readSafeMaximizeScreenRect() {
  const fallback = { left: 12, top: 64, right: window.innerWidth - 12, bottom: window.innerHeight - 12 };
  if (typeof document === "undefined") return fallback;
  let { left, top, right, bottom } = fallback;
  for (const selector of MAXIMIZE_CHROME_SELECTORS) {
    for (const element of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
      const measured = element.getBoundingClientRect();
      // Maximizing collapses the temporary expanded Library before the card
      // opens, but measurement happens in the same click before React commits
      // that collapse. Use the collapsed rail width for its hard edge.
      const expandedLibrary = element.classList.contains("cv-left-rail-library-expanded");
      const rect = expandedLibrary
        ? {
            left: measured.left,
            right: measured.left + COLLAPSED_LIBRARY_WIDTH,
            top: measured.top,
            bottom: measured.bottom,
            width: COLLAPSED_LIBRARY_WIDTH,
            height: measured.height,
          }
        : measured;
      if (rect.width <= 0 || rect.height <= 0) continue;
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const nearTop = centerY < window.innerHeight * 0.28;
      const nearBottom = centerY > window.innerHeight * 0.72;
      if (nearTop) {
        top = Math.max(top, rect.bottom + 10);
      } else if (nearBottom) {
        bottom = Math.min(bottom, rect.top - 10);
      } else {
        if (centerX < window.innerWidth * 0.28) left = Math.max(left, rect.right + 10);
        if (centerX > window.innerWidth * 0.72) right = Math.min(right, rect.left - 10);
      }
    }
  }
  return {
    left,
    top,
    right: Math.max(right, left + 1),
    bottom: Math.max(bottom, top + 1),
  };
}

