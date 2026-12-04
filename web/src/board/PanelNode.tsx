import { memo } from "react";
import { NodeResizer, useReactFlow, type NodeProps } from "@xyflow/react";
import { useBoard } from "../store/board";
import { Icon } from "../components/icons";
import { CardChrome, CardChromeButton } from "../components/CardChrome";
import { PANEL_DEFS } from "../components/panelRegistry";
import { countRender } from "../lib/renderProbe";

/** A tool panel living on the canvas — Deska "Add to board": the live
 * panel UI inside a real card (title bar, close X, resizable, movable
 * like any node). */
export const PanelNode = memo(function PanelNode({ id, selected }: NodeProps) {
  countRender("PanelNode", id);
  const rf = useReactFlow();
  const n = useBoard((s) => s.panelNodes[s.activeBoard]?.[id]);
  if (!n) return null;
  const def = PANEL_DEFS[n.panel];
  if (!def) return null;
  return (
    <div
      className="glass-panel"
      data-panel={n.panel}
      onPointerDownCapture={(e) => {
        // Mouse selection must not move keyboard focus out of the panel (or
        // onto React Flow's node wrapper asynchronously); keyboard focus is
        // for the interactive control the user actually chose. Chromium
        // applies that focus as a pointer-down default, so cancel it in the
        // capture phase while leaving the event free to propagate to XYDrag.
        const t = e.target as HTMLElement;
        if (!t.closest('button, a, input, select, textarea, [contenteditable="true"], [role="button"], [role="link"], [role="textbox"], [role="menuitem"], [role="tab"], [role="checkbox"]')) e.preventDefault();
      }}
      onClickCapture={(e) => {
        // Panel content sits inside `nodrag`, so React Flow never selects
        // the card when the click lands in a dead area (empty states,
        // padding, labels). Force-select unless the target is a real
        // interactive control.
        const t = e.target as HTMLElement;
        if (t.closest('button, a, input, select, textarea, [contenteditable="true"], [role="button"], [role="link"], [role="textbox"], [role="menuitem"], [role="tab"], [role="checkbox"]')) return;
        rf.setNodes((ns) =>
          ns.map((x) =>
            x.id === id
              ? { ...x, selected: true }
              : e.shiftKey
                ? x
                : x.selected
                  ? { ...x, selected: false }
                  : x,
          ),
        );
      }}
      style={{
        width: "100%",
        height: "100%",
        borderRadius: 12,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        boxShadow: "var(--cv-card-shadow)",
      }}
    >
      <NodeResizer
        isVisible={selected}
        minWidth={def.minW ?? 240}
        minHeight={def.minH ?? 180}
        handleClassName="cv-node-resize-handle"
        lineClassName="cv-node-resize-line"
        onResizeEnd={(_, p) =>
          useBoard.getState().resizePanelNode(id, Math.round(p.width), Math.round(p.height), { x: p.x, y: p.y })
        }
      />
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 7,
          padding: "6px 8px 6px 11px",
          borderBottom: "1px solid var(--cv-glass-edge)",
          flexShrink: 0,
          cursor: "grab",
        }}
        onDoubleClick={() => useBoard.getState().collapsePanelNode(id)}
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button, a, input, select, textarea")) e.stopPropagation();
        }}
      >
        {def.img ? (
          <img src={def.img} alt="" width={14} height={14} style={{ display: "block" }} />
        ) : (
          <Icon name={def.icon ?? "panels"} size={13} color="var(--cv-ink-dim)" />
        )}
        <span style={{ fontSize: "var(--cv-text-sm)", fontWeight: 600, color: "var(--cv-text-main)" }}>{def.title}</span>
        <span style={{ flex: 1 }} />
        <CardChrome>
          <CardChromeButton
            icon={n.collapsed ? "expand" : "collapse"}
            title={n.collapsed ? "Expand" : "Collapse"}
            ariaLabel={n.collapsed ? "Expand panel" : "Minimize panel"}
            onClick={() => useBoard.getState().collapsePanelNode(id)}
          />
          <CardChromeButton
            icon={n.maximized ? "restore" : "maximize"}
            title={n.maximized ? "Restore size" : "Maximize — fill the view"}
            ariaLabel={n.maximized ? "Restore panel size" : "Maximize panel"}
            onClick={() => {
              if (n.maximized) {
                useBoard.getState().maximizePanelNode(id);
              } else {
                // y=64 keeps the title bar below the top chrome — otherwise
                // the restore button lands under the topbar and can't be clicked.
                const tl = rf.screenToFlowPosition({ x: 12, y: 64 });
                const br = rf.screenToFlowPosition({ x: window.innerWidth - 12, y: window.innerHeight - 12 });
                useBoard.getState().maximizePanelNode(id, { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y });
              }
            }}
          />
          <CardChromeButton
            icon="close"
            title="Close panel"
            ariaLabel="Close panel"
            onClick={() => {
              useBoard.getState().closePanelNode(id);
              useBoard.getState().requestNav("canvas");
            }}
          />
        </CardChrome>
      </div>
      {!n.collapsed && (
        <div className="nodrag nowheel" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          {def.render(id)}
        </div>
      )}
    </div>
  );
});
