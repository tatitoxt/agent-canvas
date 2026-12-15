import { useEffect, useState } from "react";
import { isTauri } from "../daemon/tauriClient";
import { useBoard } from "../store/board";
import { Icon } from "./icons";

/** Transient toasts — macOS-style stack top-right, below the topbar.
 * Each notice auto-expires on its own clock, clicks dismiss individually,
 * and newer ones slide in under the previous instead of replacing them —
 * bottom-center collided with the spawn chooser and the Dex bar. */
function Toast({ id, text, at }: { id: number; text: string; at: number }) {
  const dismissNotice = useBoard((s) => s.dismissNotice);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLeaving(true), 5400);
    const gone = setTimeout(() => dismissNotice(id), 5800);
    return () => { clearTimeout(t); clearTimeout(gone); };
  }, [id, dismissNotice]);
  const error = text.startsWith("error");
  return (
    <div
      className="glass-pill cv-toast-in"
      role="button"
      tabIndex={0}
      aria-label={`Dismiss notification: ${text}`}
      onClick={() => dismissNotice(id)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " " || event.key === "Escape") {
          event.preventDefault();
          dismissNotice(id);
        }
      }}
      title={text}
      style={{
        maxWidth: 340,
        padding: "8px 14px",
        fontSize: "var(--cv-text-xs)",
        lineHeight: 1.45,
        color: "var(--cv-ink)",
        cursor: "pointer",
        whiteSpace: "normal",
        overflow: "hidden",
        display: "-webkit-box",
        WebkitLineClamp: 3,
        WebkitBoxOrient: "vertical",
        borderLeft: error ? "2px solid var(--cv-danger, #e5484d)" : "2px solid var(--cv-accent)",
        borderRadius: 16,
        boxShadow: "0 14px 40px rgba(0,0,0,0.24)",
        opacity: leaving ? 0 : 1,
        transform: leaving ? "translateX(12px)" : "none",
        transition: "opacity 380ms ease, transform 380ms ease",
      }}
    >
      <span style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 3, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", letterSpacing: "0.01em" }}>
        <Icon name="bell" size={12} color="var(--cv-ink-faint)" />
        <span>{error ? "Error" : "Notification"}</span>
        <time dateTime={new Date(at).toISOString()} style={{ marginLeft: "auto" }}>
          {new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
        </time>
      </span>
      {text}
    </div>
  );
}

export function NoticePill() {
  const notices = useBoard((s) => s.notices);
  const recoveryFile = useBoard((s) =>
    s.recoveryBackupFile && !s.dismissedRecoveryBackups[s.recoveryBackupFile] ? s.recoveryBackupFile : null,
  );
  const dismissRecovery = useBoard((s) => s.dismissBoardRecoveryNotice);
  if (!notices.length && !recoveryFile) return null;
  return (
    <div
      style={{
        position: "absolute",
        top: 60,
        right: 14,
        zIndex: 80,
        display: "flex",
        flexDirection: "column",
        gap: 8,
        alignItems: "flex-end",
        pointerEvents: "none",
      }}
    >
      {recoveryFile && (
        <section
          aria-label="Board recovery"
          className="glass"
          style={{
            width: "min(340px, calc(100vw - 28px))",
            boxSizing: "border-box",
            padding: "10px 14px",
            fontSize: "var(--cv-text-xs)",
            lineHeight: 1.45,
            color: "var(--cv-ink)",
            borderLeft: "2px solid var(--cv-danger, #e5484d)",
            borderRadius: 12,
            overflowWrap: "anywhere",
            pointerEvents: "auto",
          }}
        >
          <div role="status">
            <strong>Damaged board database kept</strong>
            <div>Canvas kept the damaged file at <code>.canvas/{recoveryFile}</code> inside the board folder.</div>
            {isTauri() && <div>To restore a previous valid snapshot, close Canvas and run <code>canvasctl restore-database</code>.</div>}
          </div>
          <button type="button" className="glass-pill" onClick={dismissRecovery} aria-label="Dismiss board recovery notice" style={{ marginTop: 8, padding: "3px 9px" }}>
            Dismiss
          </button>
        </section>
      )}
      {notices.map((n) => (
        <div key={n.id} style={{ pointerEvents: "auto" }}>
          <Toast id={n.id} text={n.text} at={n.at} />
        </div>
      ))}
    </div>
  );
}
