import { useEffect, useMemo, useRef } from "react";
import { useBoard } from "../store/board";
import { FALLBACK_CLIS, cliProviderLabel } from "../lib/cliProviders";
import { Icon } from "./icons";
import { PRODUCT_NAME } from "../brand";

const steps = [
  {
    icon: "clave",
    title: "spawn an agent",
    body: "double-click the canvas or open new task, then choose the cli that should work there.",
  },
  {
    icon: "terminal",
    title: "steer it inline",
    body: "open the card's terminal and type the next instruction without leaving the board.",
  },
  {
    icon: "orchestrator",
    title: "delegate between agents",
    body: "drag from a card's right handle onto empty canvas to hand part of the work to a child agent.",
  },
  {
    icon: "worktree",
    title: "keep repo work reviewable",
    body: "agents work in isolated worktrees of this repository, so their changes stay separate until you review them.",
  },
  {
    icon: "panels",
    title: "pin panels and vault notes",
    body: "keep files, notes, artifacts and tools beside the agents that need them.",
  },
] as const;

/** One-time first-run orientation. Deliberately compact: concrete facts, one
 * primary action, and no tour state machine. Dismissal is durable across
 * boards and browser sessions. */
export function OnboardingOverlay() {
  const dismissed = useBoard((s) => s.onboardingWelcomeDismissed);
  const dismiss = useBoard((s) => s.dismissOnboardingWelcome);
  const cliAvailability = useBoard((s) => s.cliAvailability);
  const cliIdentities = useBoard((s) => s.cliIdentities);
  const gitAvailability = useBoard((s) => s.gitAvailability);
  const requestSettingsSection = useBoard((s) => s.requestSettingsSection);
  const openPanelNode = useBoard((s) => s.openPanelNode);
  const startRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);

  const cliRows = useMemo(() => {
    const rows = FALLBACK_CLIS.map((cli) => {
      const installed = cliAvailability?.[cli] === true;
      const account = cliIdentities[cli]?.account ?? null;
      return {
        cli,
        installed,
        account,
        status: cliAvailability == null
          ? "detection unavailable"
          : !installed
            ? "not on PATH"
            : account
              ? "account detected"
              : "sign-in unknown",
      };
    });
    return rows
      .sort((a, b) => Number(b.installed) - Number(a.installed) || FALLBACK_CLIS.indexOf(a.cli) - FALLBACK_CLIS.indexOf(b.cli))
      .slice(0, 4);
  }, [cliAvailability, cliIdentities]);
  const installedCount = cliAvailability == null ? null : FALLBACK_CLIS.filter((cli) => cliAvailability[cli] === true).length;
  const openCliSettings = () => {
    requestSettingsSection("agents");
    openPanelNode("settings");
    dismiss();
  };

  useEffect(() => {
    if (dismissed) return;
    startRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
        "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
      ));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (!active || !dialog.contains(active)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      } else {
        return;
      }
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [dismissed, dismiss]);

  if (dismissed) return null;

  return (
    <div
      data-testid="onboarding-overlay"
      className="cv-onboarding"
      onClick={dismiss}
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 90,
        display: "grid",
        placeItems: "center",
        padding: 24,
        background: "rgba(0, 0, 0, 0.48)",
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-title"
        ref={dialogRef}
        className="glass"
        onClick={(event) => event.stopPropagation()}
        style={{
          width: "min(430px, calc(100vw - 48px))",
          boxSizing: "border-box",
          maxHeight: "calc(100vh - 48px)",
          overflowY: "auto",
          padding: 22,
          borderRadius: 24,
          color: "var(--cv-ink)",
          background: "var(--cv-glass-popover)",
          backdropFilter: "blur(var(--cv-blur-popover)) saturate(1.08)",
          WebkitBackdropFilter: "blur(var(--cv-blur-popover)) saturate(1.08)",
          boxShadow: "inset 0 1px 0 var(--cv-glass-shine), var(--cv-shadow-overlay)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 18 }}>
          <div
            aria-hidden
            style={{
              width: 38,
              height: 38,
              borderRadius: 999,
              display: "grid",
              placeItems: "center",
              background: "var(--cv-ink-fill-control)",
              border: "1px solid var(--cv-hairline-strong)",
              boxShadow: "inset 0 1px 0 var(--cv-glass-shine)",
            }}
          >
            <img src="/favicon.svg" alt="" width={20} height={20} style={{ display: "block" }} />
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h1 id="onboarding-title" style={{ margin: 0, fontSize: "var(--cv-text-lg)", lineHeight: 1.25, fontWeight: 650, letterSpacing: "0.01em" }}>
              welcome to {PRODUCT_NAME.toLowerCase()}
            </h1>
            <div style={{ marginTop: 3, color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xs)", lineHeight: 1.4 }}>
              a spatial board for agents, terminals and project context
            </div>
          </div>
          <button
            type="button"
            aria-label="Dismiss welcome"
            data-testid="onboarding-dismiss"
            onClick={dismiss}
            className="glass-pill"
            style={{
              width: 30,
              height: 30,
              display: "grid",
              placeItems: "center",
              border: "1px solid var(--cv-hairline)",
              color: "var(--cv-ink-dim)",
              cursor: "pointer",
              padding: 0,
            }}
          >
            <Icon name="x" size={13} color="currentColor" />
          </button>
        </div>

        <div style={{ display: "grid", gap: 8 }}>
          {steps.map((step) => (
            <div
              key={step.title}
              style={{
                display: "grid",
                gridTemplateColumns: "30px 1fr",
                gap: 10,
                alignItems: "start",
                padding: "9px 10px",
                borderRadius: 16,
                background: "var(--cv-ink-fill-subtle)",
                border: "1px solid var(--cv-hairline)",
              }}
            >
              <div
                aria-hidden
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 999,
                  display: "grid",
                  placeItems: "center",
                  background: "var(--cv-ink-fill-control)",
                  border: "1px solid var(--cv-hairline)",
                }}
              >
                <Icon name={step.icon} size={14} color="var(--cv-ink-dim)" />
              </div>
              <div>
                <div style={{ fontSize: "var(--cv-text-xs)", fontWeight: 650, lineHeight: 1.35 }}>{step.title}</div>
                <div style={{ marginTop: 2, color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xs)", lineHeight: 1.45 }}>{step.body}</div>
              </div>
            </div>
          ))}
        </div>

        <div
          data-testid="onboarding-cli-readiness"
          style={{
            marginTop: 12,
            padding: "10px 11px",
            borderRadius: 16,
            background: "var(--cv-ink-fill-subtle)",
            border: "1px solid var(--cv-hairline)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 8 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: "var(--cv-text-xs)", fontWeight: 650 }}>local cli readiness</div>
              <div style={{ marginTop: 2, color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xxs)", lineHeight: 1.35 }}>
                {installedCount == null
                  ? `daemon did not report CLI availability · git ${gitAvailability === "available" ? "available" : "not ready"}`
                  : installedCount === 0
                    ? "no supported agent CLI detected on PATH"
                    : `${installedCount} supported CLI${installedCount === 1 ? "" : "s"} detected · git ${gitAvailability === "available" ? "available" : "not ready"}`}
              </div>
            </div>
            <button
              type="button"
              data-testid="onboarding-cli-settings"
              onClick={openCliSettings}
              className="glass-pill"
              style={{
                flex: "0 0 auto",
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                border: "1px solid var(--cv-hairline)",
                color: "var(--cv-ink)",
                cursor: "pointer",
                fontFamily: "inherit",
                fontSize: "var(--cv-text-xxs)",
                fontWeight: 650,
                padding: "6px 10px",
              }}
            >
              <Icon name="settings" size={12} color="currentColor" />
              cli setup
            </button>
          </div>
          <div style={{ display: "grid", gap: 5 }}>
            {cliRows.map((row) => (
              <div key={row.cli} style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, fontSize: "var(--cv-text-xxs)" }}>
                <span style={{ color: "var(--cv-ink)", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {cliProviderLabel(row.cli).replace(/^\S+\s/, "")}
                </span>
                {row.account && (
                  <span style={{ color: "var(--cv-ink-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                    {row.account}
                  </span>
                )}
                <span style={{ marginLeft: "auto", flex: "0 0 auto", color: row.installed ? "var(--cv-ink-dim)" : "var(--cv-ink-faint)" }}>
                  {row.status}
                </span>
              </div>
            ))}
          </div>
          <div style={{ marginTop: 8, color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", lineHeight: 1.35 }}>
            install and sign-in stay in each provider's own CLI; {PRODUCT_NAME} only reports what it can detect.
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginTop: 18 }}>
          <span style={{ color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)" }}>esc dismisses this forever</span>
          <button
            type="button"
            data-testid="onboarding-start"
            ref={startRef}
            onClick={dismiss}
            style={{
              border: "1px solid color-mix(in srgb, var(--cv-ink) 72%, transparent)",
              borderRadius: 999,
              background: "var(--cv-ink)",
              color: "var(--cv-base)",
              boxShadow: "inset 0 1px 0 rgba(255,255,255,0.24)",
              cursor: "pointer",
              fontFamily: "inherit",
              fontSize: "var(--cv-text-xs)",
              fontWeight: 700,
              padding: "8px 17px",
            }}
          >
            start {PRODUCT_NAME.toLowerCase()}
          </button>
        </div>
      </section>
    </div>
  );
}
