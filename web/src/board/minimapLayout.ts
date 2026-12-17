export const MINIMAP_RIGHT_GAP = 16;
export const MINIMAP_BOTTOM_CHROME_LIFT = 38;
export const MINIMAP_HIDDEN_WIDTH = 700;
export const MINIMAP_BOTTOM_GAP = 15;
export const MINIMAP_RESIZE_HIT = 18;
export const MINIMAP_MIN_WIDTH = 96;
export const MINIMAP_MAX_WIDTH = 320;
export const MINIMAP_MIN_HEIGHT = 64;
export const MINIMAP_MAX_HEIGHT = 220;
export const DEFAULT_MINIMAP_SIZE = { w: 118, h: 76 };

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
  return bottomLayout(width, mapWidth, dockLane, overlayLane).right;
}

/** The live right inset for an undocked minimap. */
export function readMinimapRightGap() {
  if (typeof window === "undefined") return MINIMAP_RIGHT_GAP;
  return minimapRightGap(window.innerWidth, readMinimapSize().w);
}

/** At phone-width the minimap costs more usable board than it provides. CSS
 * hides it there; placement logic must not keep reserving its width. */
export function minimapHiddenForWidth(width?: number) {
  const resolved = width ?? (typeof window !== "undefined" ? window.innerWidth : undefined);
  return resolved !== undefined && resolved <= MINIMAP_HIDDEN_WIDTH;
}

/** The minimap has one canonical home: the canvas' bottom-right corner,
 * vertically clear of the bottom controls. It never chases Ask Clave or jumps
 * into the middle of the board when panels resize. An overlay Command Center
 * is the visible canvas edge, so the same bottom-right rule applies just left
 * of that lane. Width and dock arguments remain part of the layout interface
 * used by callers/tests. */
export function bottomLayout(_width: number, _mapWidth: number, _dockLane = 0, overlayLane = 0) {
  return {
    right: overlayLane ? overlayLane + MINIMAP_RIGHT_GAP : MINIMAP_RIGHT_GAP,
    shift: 0,
    lift: MINIMAP_BOTTOM_CHROME_LIFT,
  };
}
