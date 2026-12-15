export const MINIMAP_RIGHT_GAP = 184;
export const MINIMAP_RIGHT_GAP_COMPACT = 80;
export const MINIMAP_COMPACT_WIDTH = 1080;
export const MINIMAP_HIDDEN_WIDTH = 700;
export const MINIMAP_BOTTOM_GAP = 15;
export const MINIMAP_RESIZE_HIT = 18;
export const MINIMAP_MIN_WIDTH = 96;
export const MINIMAP_MAX_WIDTH = 320;
export const MINIMAP_MIN_HEIGHT = 64;
export const MINIMAP_MAX_HEIGHT = 220;
export const DEFAULT_MINIMAP_SIZE = { w: 148, h: 96 };

const clamp = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

/** Stored minimap geometry, sanitized before layout code depends on it. */
export function readMinimapSize(): { w: number; h: number } {
  if (typeof localStorage === "undefined") return DEFAULT_MINIMAP_SIZE;
  try {
    const parsed = JSON.parse(localStorage.getItem("cv-minimap-size") ?? "null");
    return {
      w: clamp(parsed?.w, MINIMAP_MIN_WIDTH, MINIMAP_MAX_WIDTH, DEFAULT_MINIMAP_SIZE.w),
      h: clamp(parsed?.h, MINIMAP_MIN_HEIGHT, MINIMAP_MAX_HEIGHT, DEFAULT_MINIMAP_SIZE.h),
    };
  } catch {
    return DEFAULT_MINIMAP_SIZE;
  }
}

export function minimapRightGap(width: number, mapWidth: number, dockLane = 0, overlayLane = 0) {
  const minRight = dockLane ? 18 : overlayLane ? overlayLane + 18 : MINIMAP_RIGHT_GAP;
  const desiredRight = width - dockLane - (width / 2 + 176) - mapWidth;
  return Math.max(minRight, desiredRight);
}

/** The live right inset for an undocked minimap. */
export function readMinimapRightGap() {
  if (typeof window === "undefined") return MINIMAP_RIGHT_GAP;
  return minimapRightGap(window.innerWidth, readMinimapSize().w);
}

/** At phone-width the minimap costs more usable board than it provides. CSS
 * hides it there; placement logic must not keep reserving its width. */
export function minimapHiddenForWidth() {
  return typeof window !== "undefined" && window.innerWidth <= MINIMAP_HIDDEN_WIDTH;
}

/** React Flow ends before a docked project list, whereas the composer is
 * centered in the window. Prefer a minimap immediately right of Ask Clave;
 * when the zoom/dock clearance does not leave enough room, shift the composer
 * left within the safe gutter. If even that cannot fit, raise the map above
 * the bottom chrome instead of letting it sit behind the composer. */
export function bottomLayout(width: number, mapWidth: number, dockLane: number, overlayLane = 0) {
  const compact = width <= MINIMAP_COMPACT_WIDTH;
  const minRight = dockLane ? 18 : overlayLane ? overlayLane + 18 : MINIMAP_RIGHT_GAP;
  const availableRight = width - dockLane;
  const composerRight = width / 2 + 160;
  const desiredRight = availableRight - (composerRight + 16) - mapWidth;
  if (desiredRight >= minRight) return { right: desiredRight, shift: 0, lift: 0 };

  // Moving the composer one pixel left moves the desired minimap position one
  // pixel left too. Compute the shift needed to make the far-right placement
  // exactly adjacent to the composer, bounded by the left shortcut tray.
  const needed = Math.max(0, Math.ceil(width / 2 + 160 + 16 + mapWidth + minRight - availableRight));
  const room = Math.max(0, Math.floor(width / 2 - 160 - 206 - 118));
  const raised = needed > room;
  // Once the map is vertically clear of the bottom chrome it no longer needs
  // the zoom pill's horizontal clearance; compact layouts may use the smaller
  // rail-only inset again. Overlay/docked lanes keep their own hard boundary.
  const raisedRight = raised && compact && !dockLane && !overlayLane ? MINIMAP_RIGHT_GAP_COMPACT : minRight;
  return { right: raisedRight, shift: raised ? 0 : needed, lift: raised ? 74 : 0 };
}
