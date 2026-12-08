import { useBoard } from "../store/board";
import { Icon } from "./icons";

const hintRow: React.CSSProperties = {
  display: "flex",
  alignItems: "baseline",
  gap: 10,
  fontFamily: "var(--cv-font-mono)",
  fontSize: "var(--cv-text-xxs)",
  lineHeight: 1.8,
};

/** Empty-board invitation. The overlay itself stays pointer-transparent so
 * double-click-to-spawn keeps working everywhere except on the call to action. */
export function CanvasEmptyState() {
  return (
    <div
      data-testid="canvas-empty-state"
      className="cv-canvas-empty"
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 5,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
        pointerEvents: "none",
      }}
    >
      <div
        className="glass"
        style={{
          width: "min(352px, calc(100vw - 48px))",
          boxSizing: "border-box",
          borderRadius: 24,
          padding: "24px 24px 22px",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          textAlign: "center",
          transform: "translateY(-4vh)",
        }}
      >
        <div
          aria-hidden
          style={{
            width: 46,
            height: 46,
            borderRadius: 999,
            background: "var(--cv-ink-fill-control)",
            border: "1px solid var(--cv-hairline-strong)",
            boxShadow: "inset 0 1px 0 var(--cv-glass-shine)",
            display: "grid",
            placeItems: "center",
            marginBottom: 15,
          }}
        >
          <Icon name="clave" size={20} color="var(--cv-ink-dim)" />
        </div>
        <div
          style={{
            fontSize: "var(--cv-text-lg)",
            fontWeight: 650,
            letterSpacing: "0.01em",
            color: "var(--cv-ink)",
            lineHeight: 1.3,
          }}
        >
          Spawn your first agent
        </div>
        <div
          style={{
            fontSize: "var(--cv-text-xs)",
            color: "var(--cv-ink-dim)",
            lineHeight: 1.55,
            marginTop: 7,
            maxWidth: 282,
          }}
        >
          Pick a cli and its terminal becomes a card you can move, connect and steer from here.
        </div>
        <button
          type="button"
          data-testid="canvas-empty-spawn"
          title="open the agent chooser — the card lands on this board"
          style={{
            pointerEvents: "auto",
            marginTop: 17,
            padding: "8px 18px",
            border: "1px solid color-mix(in srgb, var(--cv-ink) 68%, transparent)",
            borderRadius: 999,
            background: "var(--cv-ink)",
            color: "var(--cv-base)",
            boxShadow: "inset 0 1px 0 rgba(255,255,255,0.22)",
            cursor: "pointer",
            fontFamily: "inherit",
            fontSize: "var(--cv-text-xs)",
            fontWeight: 700,
          }}
          onClick={() => useBoard.getState().setSpawnOpen(true)}
        >
          spawn an agent
        </button>
        <div style={{ marginTop: 17, display: "flex", flexDirection: "column", alignItems: "flex-start" }}>
          <div style={hintRow}>
            <span style={{ color: "var(--cv-ink-dim)", minWidth: 88, textAlign: "right" }}>double-click</span>
            <span style={{ color: "var(--cv-ink-faint)" }}>works here too</span>
          </div>
          <div style={hintRow}>
            <span style={{ color: "var(--cv-ink-dim)", minWidth: 88, textAlign: "right" }}>right-click</span>
            <span style={{ color: "var(--cv-ink-faint)" }}>tools and terminals</span>
          </div>
        </div>
      </div>
    </div>
  );
}
