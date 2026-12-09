import { useCallback } from "react";
import { useReactFlow } from "@xyflow/react";

export type ScreenRect = { left: number; top: number; right: number; bottom: number };

type ResizeLike = { x: number; y: number; width: number; height: number };

const CHROME_PADDING = 3;
const EPSILON = 0.75;

const CHROME_SELECTORS = [
  ".cv-topbar-fuse",
  ".cv-left-rail > nav",
  ".cv-right-rail > nav",
  ".cv-bottom-dock-actions",
  ".cv-bottom-dock-dex-wrap",
  ".react-flow__controls",
  ".react-flow__minimap",
  ".cv-minimap-empty",
  ".cv-minimap-resize",
];

function intersectionArea(a: ScreenRect, b: ScreenRect) {
  const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return w * h;
}

function area(r: ScreenRect) {
  return Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top);
}

function inflate(r: ScreenRect, px: number): ScreenRect {
  return { left: r.left - px, top: r.top - px, right: r.right + px, bottom: r.bottom + px };
}

function toRect(r: { left: number; top: number; right: number; bottom: number }): ScreenRect {
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

/** Area of a candidate card outside the visible canvas or over fixed chrome. */
export function resizeViolation(candidate: ScreenRect, canvas: ScreenRect, chrome: ScreenRect[]) {
  const outside = area(candidate) - intersectionArea(candidate, canvas);
  return outside + chrome.reduce((sum, rect) => sum + intersectionArea(candidate, rect), 0);
}

/** Reject geometry that newly crosses fixed chrome, while still allowing an
 * already-overlapping legacy card to shrink back into the safe area. */
export function resizeCrossesChrome(candidate: ScreenRect, current: ScreenRect, canvas: ScreenRect, chrome: ScreenRect[]) {
  return resizeViolation(candidate, canvas, chrome) > resizeViolation(current, canvas, chrome) + EPSILON;
}

export function readChromeRects(doc: Document = document): ScreenRect[] {
  const rects: ScreenRect[] = [];
  for (const selector of CHROME_SELECTORS) {
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>(selector))) {
      const box = el.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) continue;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      rects.push(inflate(toRect(box), CHROME_PADDING));
    }
  }
  return rects;
}

/** React Flow resize guard in screen space. Flow geometry alone cannot know
 * where fixed HTML chrome sits, especially in compact layouts where the dock
 * moves to the top. */
export function useChromeResizeGuard(nodeId: string) {
  const rf = useReactFlow();
  return useCallback((_event: unknown, params: ResizeLike) => {
    if (typeof document === "undefined") return true;
    const canvasEl = document.querySelector<HTMLElement>(".react-flow");
    if (!canvasEl) return true;
    const canvas = toRect(canvasEl.getBoundingClientRect());
    const internal = rf.getInternalNode(nodeId);
    const rel = internal?.position ?? { x: params.x, y: params.y };
    const abs = internal?.internals.positionAbsolute ?? rel;
    const parentOffset = { x: abs.x - rel.x, y: abs.y - rel.y };
    const zoom = rf.getViewport().zoom || 1;
    const screenRect = (r: ResizeLike): ScreenRect => {
      const point = rf.flowToScreenPosition({ x: r.x + parentOffset.x, y: r.y + parentOffset.y });
      return {
        left: point.x,
        top: point.y,
        right: point.x + r.width * zoom,
        bottom: point.y + r.height * zoom,
      };
    };
    const current: ResizeLike = {
      x: rel.x,
      y: rel.y,
      width: internal?.measured?.width ?? internal?.width ?? params.width,
      height: internal?.measured?.height ?? internal?.height ?? params.height,
    };
    return !resizeCrossesChrome(screenRect(params), screenRect(current), canvas, readChromeRects());
  }, [rf, nodeId]);
}
