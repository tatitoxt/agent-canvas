import { useEffect, useRef, useState } from "react";
import { useViewport } from "@xyflow/react";
import { useBoard } from "../store/board";
import { readSafeCanvasLeft, readSafeCanvasTop } from "../board/viewportChrome";

/** Keeps the zoom % readout fresh — Deska's bottom-right zoom %. */
export function ViewportTracker() {
  const { zoom, x: vpX, y: vpY } = useViewport();
  const [winSize, setWinSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const previous = useRef<{ winSize: { w: number; h: number }; rect: { left: number; top: number; right: number; bottom: number } } | null>(null);
  const resizeBase = useRef<{ width: number; rect: { left: number; top: number; right: number; bottom: number } } | null>(null);
  const fitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (fitTimer.current) clearTimeout(fitTimer.current);
  }, []);
  useEffect(() => {
    const onResize = () => setWinSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    // Spawn layout must use the actual canvas viewport. The window also
    // contains the fixed topbar/rails; treating those as canvas space placed
    // fresh cards underneath chrome and made them hard to select.
    const canvas = document.querySelector<HTMLElement>(".react-flow");
    const canvasBounds = canvas?.getBoundingClientRect() ?? { left: 0, top: 0, right: winSize.w, bottom: winSize.h };
    // React Flow intentionally spans behind the chrome. Reserve the strips
    // actually occupied by the topbar, rails and compact top dock so cards
    // can receive clicks.
    const bounds = {
      left: readSafeCanvasLeft(canvasBounds),
      top: readSafeCanvasTop(canvasBounds),
      right: canvasBounds.right,
      bottom: canvasBounds.bottom,
    };
    const viewportRect = {
      left: (bounds.left - vpX) / zoom,
      top: (bounds.top - vpY) / zoom,
      right: (bounds.right - vpX) / zoom,
      bottom: (bounds.bottom - vpY) / zoom,
    };
    const prior = previous.current;
    useBoard.setState({ viewportRect, viewportZoom: zoom });
    if (prior && (prior.winSize.w !== winSize.w || prior.winSize.h !== winSize.h)) {
      if (!resizeBase.current) resizeBase.current = { width: prior.winSize.w, rect: prior.rect };
      if (fitTimer.current) clearTimeout(fitTimer.current);
      const base = resizeBase.current;
      fitTimer.current = setTimeout(() => {
        useBoard.getState().fitPanelsToViewport(base.rect, base.width);
        resizeBase.current = null;
        fitTimer.current = null;
      }, 90);
    }
    previous.current = { winSize, rect: viewportRect };
  }, [vpX, vpY, zoom, winSize]);
  useEffect(() => {
    useBoard.setState({ zoomPct: Math.round(zoom * 100) });
  }, [zoom]);
  return null;
}
