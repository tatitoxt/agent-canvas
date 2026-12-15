import { useEffect, useRef, useState } from "react";
import { useViewport } from "@xyflow/react";
import { useBoard } from "../store/board";
import { readSafeCanvasLeft, readSafeCanvasTop } from "../board/viewportChrome";

/** Keeps the zoom % readout fresh — Deska's bottom-right zoom %. */
export function ViewportTracker() {
  const { zoom, x: vpX, y: vpY } = useViewport();
  const commandDockOpen = useBoard((s) => s.commandDockOpen);
  const [winSize, setWinSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const [canvasProbe, setCanvasProbe] = useState(0);
  const previous = useRef<{
    winSize: { w: number; h: number };
    layoutSize: { w: number; h: number };
    commandDockOpen: boolean;
    rect: { left: number; top: number; right: number; bottom: number };
  } | null>(null);
  const resizeBase = useRef<{ width: number; commandDockOpen: boolean; rect: { left: number; top: number; right: number; bottom: number } } | null>(null);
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
    // Docking the Command Center changes the React Flow width without a
    // window resize; panel fitting still needs that layout transition.
    const canvas = document.querySelector<HTMLElement>(".react-flow");
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setCanvasProbe((n) => n + 1));
    observer.observe(canvas);
    return () => observer.disconnect();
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
    const layoutSize = { w: canvasBounds.right - canvasBounds.left, h: canvasBounds.bottom - canvasBounds.top };
    const prior = previous.current;
    useBoard.setState({ viewportRect, viewportZoom: zoom });
    if (prior && (prior.winSize.w !== winSize.w || prior.winSize.h !== winSize.h || Math.abs(prior.layoutSize.w - layoutSize.w) > 0.5 || Math.abs(prior.layoutSize.h - layoutSize.h) > 0.5)) {
      if (!resizeBase.current) resizeBase.current = { width: prior.winSize.w, rect: prior.rect, commandDockOpen: prior.commandDockOpen };
      if (fitTimer.current) clearTimeout(fitTimer.current);
      const base = resizeBase.current;
      fitTimer.current = setTimeout(() => {
        useBoard.getState().fitPanelsToViewport(base.rect, base.width, base.commandDockOpen);
        resizeBase.current = null;
        fitTimer.current = null;
      }, 90);
    }
    previous.current = { winSize, layoutSize, commandDockOpen, rect: viewportRect };
  }, [vpX, vpY, zoom, winSize, canvasProbe, commandDockOpen]);
  useEffect(() => {
    useBoard.setState({ zoomPct: Math.round(zoom * 100) });
  }, [zoom]);
  return null;
}
