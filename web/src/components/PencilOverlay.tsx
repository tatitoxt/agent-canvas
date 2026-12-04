import { Icon } from "./icons";

export const PENCIL_COLORS = [
  { name: "Gold", value: "#e8b25a" },
  { name: "Coral", value: "#ff7048" },
  { name: "Mint", value: "#58d6bd" },
  { name: "Blue", value: "#6ea8ff" },
  { name: "White", value: "#f4f1eb" },
];

interface PencilOverlayProps {
  strokes: Array<Array<{ x: number; y: number }>>;
  setStrokes: React.Dispatch<React.SetStateAction<Array<Array<{ x: number; y: number }>>>>;
  drawing: Array<{ x: number; y: number }> | null;
  setDrawing: React.Dispatch<React.SetStateAction<Array<{ x: number; y: number }> | null>>;
  pencilColor: string;
  setPencilColor: React.Dispatch<React.SetStateAction<string>>;
  onDone: () => void;
}

/** Markup pencil — modal freehand draw surface over the canvas. Strokes are
 * kept in screen coords and baked into exported shots by the board. */
export function PencilOverlay({ strokes, setStrokes, drawing, setDrawing, pencilColor, setPencilColor, onDone }: PencilOverlayProps) {
  return (
    <div
      data-testid="pencil-overlay"
      /* The overlay must capture the pointer at all times — the old
         `drawing ? auto : none` trick made it impossible to ever START a
         stroke (mousedown always fell through to the canvas), so the mode
         looked dead and felt like a trap. Modal draw surface: while the
         pencil is on, the canvas below is intentionally not interactive. */
      style={{ position: "absolute", inset: 0, zIndex: 29, cursor: "crosshair", pointerEvents: "auto" }}
      onMouseDown={(e) => { if (e.button === 0) setDrawing([{ x: e.clientX, y: e.clientY }]); }}
      onMouseMove={(e) => {
        if (!drawing) return;
        // Mouse released outside the window and re-entered — end the stroke.
        if (e.buttons === 0) {
          if (drawing.length > 1) setStrokes((st) => [...st, drawing]);
          setDrawing(null);
          return;
        }
        setDrawing([...drawing, { x: e.clientX, y: e.clientY }]);
      }}
      onMouseUp={() => { if (drawing && drawing.length > 1) setStrokes((st) => [...st, drawing]); setDrawing(null); }}
      onMouseLeave={() => { if (drawing && drawing.length > 1) setStrokes((st) => [...st, drawing]); setDrawing(null); }}
    >
      <svg style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}>
        {[...strokes, ...(drawing ? [drawing] : [])].map((st, i) => (
          <polyline
            key={i}
            points={st.map((p) => `${p.x},${p.y}`).join(" ")}
            fill="none"
            stroke={pencilColor}
            strokeWidth={3}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
      </svg>
      {/* Mode indicator + exits — without this there was no visible sign
         the pencil was on or how to leave it. */}
      <div
        className="glass-pill"
        onMouseDown={(e) => e.stopPropagation()}
        onMouseUp={(e) => e.stopPropagation()}
        style={{
          position: "absolute",
          top: 62,
          left: "50%",
          transform: "translateX(-50%)",
          zIndex: 1,
          display: "flex",
          alignItems: "center",
          gap: 9,
          padding: "5px 6px 5px 13px",
          cursor: "default",
          pointerEvents: "auto",
        }}
      >
        <Icon name="draw" size={13} color="var(--cv-accent)" />
        <span style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600, color: "var(--cv-ink)" }}>Pencil</span>
        <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", fontWeight: 500 }}>drag to mark up the canvas</span>
        <span style={{ width: 1, height: 16, background: "var(--cv-glass-edge)" }} />
        <div role="group" aria-label="Pencil color" style={{ display: "flex", alignItems: "center", gap: 5 }}>
          {PENCIL_COLORS.map((color) => (
            <button
              key={color.value}
              type="button"
              aria-label={`${color.name} pencil color`}
              aria-pressed={pencilColor === color.value}
              title={`${color.name} pencil color`}
              onClick={(e) => { e.stopPropagation(); setPencilColor(color.value); }}
              style={{
                width: 17,
                height: 17,
                padding: 0,
                borderRadius: "50%",
                border: pencilColor === color.value ? "2px solid var(--cv-ink)" : "1px solid var(--cv-glass-edge)",
                background: color.value,
                boxShadow: pencilColor === color.value ? "0 0 0 2px var(--cv-accent)" : "none",
                cursor: "pointer",
              }}
            />
          ))}
        </div>
        <span style={{ width: 1, height: 16, background: "var(--cv-glass-edge)" }} />
        <button
          title="Clear every stroke"
          style={{ border: "none", background: "transparent", fontSize: "var(--cv-text-xxs)", padding: "4px 9px", cursor: "pointer", color: strokes.length ? "var(--cv-ink-dim)" : "var(--cv-ink-faint)", borderRadius: 999, fontWeight: 500 }}
          onClick={(e) => { e.stopPropagation(); setStrokes([]); }}
          onMouseEnter={(e) => (e.currentTarget.style.background = "var(--cv-glass-hi)")}
          onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
        >
          clear
        </button>
        <button
          title="Turn off pencil — same as Esc or the Pencil item in Tools"
          aria-label="Turn off pencil"
          style={{
            border: "none",
            background: "var(--cv-accent-dim)",
            fontSize: "var(--cv-text-xxs)",
            padding: "4px 10px",
            cursor: "pointer",
            color: "var(--cv-accent)",
            borderRadius: 999,
            fontWeight: 600,
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
          onClick={(e) => { e.stopPropagation(); setDrawing(null); onDone(); }}
        >
          done
          <kbd style={{ fontSize: "var(--cv-text-xxs)", fontFamily: "inherit", opacity: 0.75, border: "1px solid color-mix(in srgb, var(--cv-accent) 45%, transparent)", borderRadius: 4, padding: "0 4px" }}>esc</kbd>
        </button>
      </div>
    </div>
  );
}
