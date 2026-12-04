/* Canvas PNG export — full-board shot, marquee region shot, and the shared
 * composer that bakes markup pencil strokes into the bitmap. Extracted from
 * App.tsx; behavior identical. */
import { useCallback } from "react";
import { getNodesBounds, getViewportForBounds, useReactFlow } from "@xyflow/react";
import { useBoard } from "../store/board";

export function useCanvasShot({
  strokes,
  pencilColor,
}: {
  strokes: Array<Array<{ x: number; y: number }>>;
  pencilColor: string;
}) {
  const { screenToFlowPosition, getNodes } = useReactFlow();

  const composeShot = useCallback(
    async (dataUrl: string, viewport: { x: number; y: number; zoom: number }, name: string) => {
      const img = new Image();
      img.src = dataUrl;
      await img.decode();
      const cv = document.createElement("canvas");
      cv.width = img.width; cv.height = img.height;
      const ctx = cv.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      ctx.strokeStyle = pencilColor;
      ctx.lineWidth = 3;
      ctx.lineJoin = ctx.lineCap = "round";
      for (const st of strokes) {
        if (st.length < 2) continue;
        ctx.beginPath();
        const first = screenToFlowPosition({ x: st[0].x, y: st[0].y });
        ctx.moveTo(first.x * viewport.zoom + viewport.x, first.y * viewport.zoom + viewport.y);
        for (const p of st.slice(1)) {
          const flow = screenToFlowPosition({ x: p.x, y: p.y });
          ctx.lineTo(flow.x * viewport.zoom + viewport.x, flow.y * viewport.zoom + viewport.y);
        }
        ctx.stroke();
      }
      const a = document.createElement("a");
      a.download = name;
      a.href = cv.toDataURL("image/png");
      a.click();
    }, [strokes, pencilColor, screenToFlowPosition]);

  const shotCanvas = useCallback(async () => {
    const ns = getNodes();
    const bounds = getNodesBounds(ns);
    const w = Math.min(2400, Math.max(800, Math.ceil(bounds.width) + 240));
    const h = Math.min(2400, Math.max(600, Math.ceil(bounds.height) + 240));
    const vp = getViewportForBounds(bounds, w, h, 0.2, 2, 0.12);
    const el = document.querySelector<HTMLElement>(".react-flow__viewport");
    if (!el) return;
    const { toPng } = await import("html-to-image");
    const dataUrl = await toPng(el, {
      backgroundColor: "#0e0e10",
      width: w,
      height: h,
      style: {
        width: `${w}px`,
        height: `${h}px`,
        transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})`,
      },
    });
    void composeShot(dataUrl, vp, `canvas-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
  }, [getNodes, composeShot]);

  const shotRegion = useCallback(async (r: { x1: number; y1: number; x2: number; y2: number }) => {
    const ns = getNodes();
    const vp = document.querySelector<HTMLElement>(".react-flow__viewport");
    if (!vp) return;
    // Intersect each node's rendered box with the marquee to capture it.
    const picked = ns.filter((n) => {
      const el = document.querySelector(`[data-id="${n.id}"]`);
      if (!el) return false;
      const b = el.getBoundingClientRect();
      return b.left < r.x2 && b.right > r.x1 && b.top < r.y2 && b.bottom > r.y1;
    });
    if (picked.length === 0) {
      useBoard.getState().notify("region shot — no nodes in the selected area");
      return;
    }
    const bounds = getNodesBounds(picked);
    const w = Math.min(2400, Math.max(400, Math.ceil(bounds.width) + 160));
    const h = Math.min(2400, Math.max(300, Math.ceil(bounds.height) + 160));
    const v = getViewportForBounds(bounds, w, h, 0.2, 2, 0.12);
    const { toPng } = await import("html-to-image");
    const dataUrl = await toPng(vp, {
      backgroundColor: "#0e0e10",
      width: w,
      height: h,
      style: { width: `${w}px`, height: `${h}px`, transform: `translate(${v.x}px, ${v.y}px) scale(${v.zoom})` },
    });
    void composeShot(dataUrl, v, `canvas-region-${Date.now()}.png`);
    useBoard.getState().notify(`region shot — ${picked.length} node(s)`);
  }, [getNodes, composeShot]);

  return { composeShot, shotCanvas, shotRegion };
}
