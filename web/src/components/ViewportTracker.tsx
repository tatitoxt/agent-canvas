import { useEffect, useState } from "react";
import { useViewport } from "@xyflow/react";
import { useBoard } from "../store/board";

/** Keeps the zoom % readout fresh — Deska's bottom-right zoom %. */
export function ViewportTracker() {
  const { zoom, x: vpX, y: vpY } = useViewport();
  const [winSize, setWinSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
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
    // React Flow intentionally spans behind the chrome. Reserve the topbar
    // strip so the first candidate row starts where cards can receive clicks.
    const topbarBottom = document.querySelector<HTMLElement>(".cv-topbar-fuse")?.getBoundingClientRect().bottom;
    const bounds = {
      left: canvasBounds.left,
      top: Math.max(canvasBounds.top, (topbarBottom ?? canvasBounds.top) + 24),
      right: canvasBounds.right,
      bottom: canvasBounds.bottom,
    };
    const viewportRect = {
      left: (bounds.left - vpX) / zoom,
      top: (bounds.top - vpY) / zoom,
      right: (bounds.right - vpX) / zoom,
      bottom: (bounds.bottom - vpY) / zoom,
    };
    useBoard.setState({ viewportRect, viewportZoom: zoom });
  }, [vpX, vpY, zoom, winSize]);
  useEffect(() => {
    useBoard.setState({ zoomPct: Math.round(zoom * 100) });
  }, [zoom]);
  return null;
}
