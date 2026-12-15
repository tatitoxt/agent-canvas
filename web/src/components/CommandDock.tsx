import { useLayoutEffect, useState } from "react";
import { readTopDockControlsBottom } from "../board/viewportChrome";
import { useBoard } from "../store/board";
import { CommandCenterContent } from "./CommandCenterPanel";
import { Icon } from "./icons";

function measureCompactTop() {
  return Math.max(106, Math.ceil(readTopDockControlsBottom()) + 10);
}

/** Screen-edge Command Center. On wide screens the board reserves this lane,
 * so the dock behaves like a project sidebar rather than another floating
 * card; on narrow screens it intentionally becomes an overlay. */
export function CommandDock({ docked, railLane, compact = false }: { docked: boolean; railLane: number; compact?: boolean }) {
  const closeDock = useBoard((s) => s.setCommandDockOpen);
  const openPanelNode = useBoard((s) => s.openPanelNode);
  const [compactTop, setCompactTop] = useState(measureCompactTop);
  useLayoutEffect(() => {
    if (!compact) return;
    const update = () => setCompactTop(measureCompactTop());
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [compact]);

  return (
    <aside
      data-testid="command-dock"
      aria-label="Command Center dock"
      className="glass cv-command-dock"
      style={{
        position: "absolute",
        top: compact ? compactTop : 62,
        bottom: 76,
        right: railLane,
        width: docked ? 320 : `min(320px, calc(100vw - ${railLane + 16}px))`,
        zIndex: docked ? 19 : 45,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        borderRadius: 18,
        background: docked ? undefined : "var(--cv-base, #141518)",
      }}
    >
      <header
        style={{
          flex: "none",
          minHeight: 45,
          display: "flex",
          alignItems: "center",
          gap: 7,
          padding: "0 8px 0 13px",
          borderBottom: "1px solid var(--cv-glass-edge)",
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: "var(--cv-text-sm)", fontWeight: 650, color: "var(--cv-ink)", lineHeight: 1.15 }}>
            Command Center
          </div>
        </div>
        <button
          className="glass-pill"
          title="Open Command Center as a canvas panel"
          aria-label="Open Command Center as a canvas panel"
          onClick={() => {
            openPanelNode("command");
            closeDock(false);
          }}
          style={{ width: 27, height: 27, display: "grid", placeItems: "center", cursor: "pointer" }}
        >
          <Icon name="openin" size={13} color="var(--cv-ink-dim)" />
        </button>
        <button
          className="glass-pill"
          title="Close Command Center dock"
          aria-label="Close Command Center dock"
          onClick={() => closeDock(false)}
          style={{ width: 27, height: 27, display: "grid", placeItems: "center", cursor: "pointer" }}
        >
          <Icon name="x" size={13} color="var(--cv-ink-dim)" />
        </button>
      </header>
      <div style={{ flex: 1, minHeight: 0 }}>
        <CommandCenterContent
          style={{
            position: "relative",
            width: "100%",
            height: "100%",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            padding: "10px 8px 12px",
          }}
        />
      </div>
    </aside>
  );
}
