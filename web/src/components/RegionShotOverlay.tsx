interface RegionShotOverlayProps {
  marquee: { x1: number; y1: number; x2: number; y2: number } | null;
  setMarquee: React.Dispatch<React.SetStateAction<{ x1: number; y1: number; x2: number; y2: number } | null>>;
  onCapture: (r: { x1: number; y1: number; x2: number; y2: number }) => void;
  onExit: () => void;
}

/** Region shot: marquee-select part of the canvas → PNG of just that area. */
export function RegionShotOverlay({ marquee, setMarquee, onCapture, onExit }: RegionShotOverlayProps) {
  return (
    <div
      data-testid="region-shot-overlay"
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 30,
        cursor: "crosshair",
        background: "rgba(14,14,16,0.15)",
      }}
      onMouseDown={(e) => setMarquee({ x1: e.clientX, y1: e.clientY, x2: e.clientX, y2: e.clientY })}
      onMouseMove={(e) => { if (marquee) setMarquee({ ...marquee, x2: e.clientX, y2: e.clientY }); }}
      onMouseUp={(e) => {
        if (marquee) {
          const r = {
            x1: Math.min(marquee.x1, e.clientX), x2: Math.max(marquee.x1, e.clientX),
            y1: Math.min(marquee.y1, e.clientY), y2: Math.max(marquee.y1, e.clientY),
          };
          setMarquee(null);
          onExit();
          if (r.x2 - r.x1 > 20 && r.y2 - r.y1 > 20) onCapture(r);
        } else onExit();
      }}
    >
      {marquee && (
        <div
          style={{
            position: "absolute",
            left: Math.min(marquee.x1, marquee.x2),
            top: Math.min(marquee.y1, marquee.y2),
            width: Math.abs(marquee.x2 - marquee.x1),
            height: Math.abs(marquee.y2 - marquee.y1),
            border: "1.5px solid var(--cv-accent)",
            background: "color-mix(in srgb, var(--cv-accent) 8%, transparent)",
            borderRadius: 8,
          }}
        />
      )}
    </div>
  );
}
