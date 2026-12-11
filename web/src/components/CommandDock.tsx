import { useBoard } from "../store/board";
import { CommandCenterContent } from "./CommandCenterPanel";
import { Icon } from "./icons";

/** Screen-edge Command Center. On wide screens the board reserves this lane,
 * so the dock behaves like a project sidebar rather than another floating
 * card; on narrow screens it intentionally becomes an overlay. */
export function CommandDock({ docked, railLane }: { docked: boolean; railLane: number }) {
  const closeDock = useBoard((s) => s.setCommandDockOpen);
  const openPanelNode = useBoard((s) => s.openPanelNode);

  return (
    <aside
      data-testid="command-dock"
      aria-label="Command Center dock"
      className="glass"
      style={{
        position: "absolute",
        top: 62,
        bottom: 76,
        right: railLane,
        width: docked ? 320 : `min(320px, calc(100vw - ${railLane + 16}px))`,
        zIndex: docked ? 19 : 45,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        borderRadius: 18,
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
          <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            projects, agents and reviews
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
