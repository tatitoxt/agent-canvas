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

/** Desktop keeps the minimap left of the zoom pill. In compact layouts it is
 * already lifted above that control, so only the right rail needs clearance. */
export function readMinimapRightGap() {
  if (typeof window === "undefined") return MINIMAP_RIGHT_GAP;
  return window.innerWidth <= MINIMAP_COMPACT_WIDTH ? MINIMAP_RIGHT_GAP_COMPACT : MINIMAP_RIGHT_GAP;
}

/** At phone-width the minimap costs more usable board than it provides. CSS
 * hides it there; placement logic must not keep reserving its width. */
export function minimapHiddenForWidth() {
  return typeof window !== "undefined" && window.innerWidth <= MINIMAP_HIDDEN_WIDTH;
}

/** React Flow ends before a docked project list, whereas the composer is
 * centered in the window. Only reserve the zoom controls once. */
export function bottomLayout(width: number, mapWidth: number, dockLane: number, overlayLane = 0) {
  const compact = width <= MINIMAP_COMPACT_WIDTH;
  const right = dockLane ? 18 : overlayLane ? overlayLane + 18
    : compact ? MINIMAP_RIGHT_GAP_COMPACT : MINIMAP_RIGHT_GAP;
  const mapLeft = width - dockLane - right - mapWidth;
  // Keep 16px clear of Ask Clave (320px) and leave the left launchers
  // room for the 206px shortcut tray plus the two corner controls.
  const needed = Math.max(0, Math.ceil(width / 2 + 160 + 16 - mapLeft));
  const room = Math.max(0, Math.floor(width / 2 - 160 - 206 - 118));
  const raised = compact || needed > room;
  return { right, shift: raised ? 0 : needed, lift: raised ? 74 : 0 };
}
