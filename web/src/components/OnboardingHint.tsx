import { useEffect, useState } from "react";
import type { OnboardingHintKind } from "../lib/onboarding";
import { useBoard } from "../store/board";
import { Icon } from "./icons";

const copy: Record<OnboardingHintKind, { icon: string; text: string }> = {
  spawn: {
    icon: "terminal",
    text: "tip: double-click the agent card to steer inline. type in its terminal; the session keeps working in place.",
  },
  complete: {
    icon: "history",
    text: "tip: finished agents keep their transcript. when a session is resumable, use ↻ respawn on the card to relaunch it.",
  },
};

/** First-interaction teaching, deliberately separate from system toasts:
 * there is only ever one hint, it expires quietly, and the store guarantees
 * a kind is never queued twice. */
export function OnboardingHint() {
  const active = useBoard((s) => s.onboardingHint);
  const dismiss = useBoard((s) => s.dismissOnboardingHint);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    setLeaving(false);
    if (!active) return;
    const fade = setTimeout(() => setLeaving(true), 6800);
    const gone = setTimeout(dismiss, 7200);
    return () => {
      clearTimeout(fade);
      clearTimeout(gone);
    };
  }, [active, dismiss]);

  if (!active) return null;
  const hint = copy[active.kind];

  return (
    <div
      data-testid={`onboarding-hint-${active.kind}`}
      role="status"
      className="glass-pill"
      style={{
        position: "absolute",
        left: "50%",
        bottom: "calc(var(--cv-control-clearance, 64px) + 8px)",
        transform: leaving ? "translate(-50%, 8px)" : "translate(-50%, 0)",
        zIndex: 46,
        display: "flex",
        alignItems: "center",
        gap: 9,
        maxWidth: "min(520px, calc(100vw - 40px))",
        padding: "8px 10px 8px 13px",
        color: "var(--cv-ink)",
        fontSize: "var(--cv-text-xs)",
        lineHeight: 1.4,
        opacity: leaving ? 0 : 1,
        transition: "opacity 340ms ease, transform 340ms ease",
        pointerEvents: "auto",
      }}
    >
      <span
        aria-hidden
        style={{
          width: 24,
          height: 24,
          flex: "none",
          borderRadius: 999,
          display: "grid",
          placeItems: "center",
          background: "var(--cv-ink-fill-control)",
          border: "1px solid var(--cv-hairline)",
        }}
      >
        <Icon name={hint.icon} size={12} color="var(--cv-ink-dim)" />
      </span>
      <span>{hint.text}</span>
      <button
        type="button"
        aria-label="Dismiss hint"
        onClick={dismiss}
        style={{
          width: 24,
          height: 24,
          flex: "none",
          display: "grid",
          placeItems: "center",
          border: "none",
          borderRadius: 999,
          background: "transparent",
          color: "var(--cv-ink-faint)",
          cursor: "pointer",
          padding: 0,
        }}
      >
        <Icon name="x" size={11} color="currentColor" />
      </button>
    </div>
  );
}
