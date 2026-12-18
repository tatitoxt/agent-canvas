import { useCallback, useEffect, useMemo, useState } from "react";
import { CanvasClient, type MobileNetworkInfo, type MobileTokenRecord } from "../daemon/client";
import { isTauri } from "../daemon/tauriClient";
import { mobileHostChoices, mobilePairingUrl, tokenHint } from "../lib/mobilePairing";
import { getDaemonClient } from "../store/board-connect";
import { useBoard } from "../store/board";
import { SettingsRow } from "./settingsLayout";
import "./MobilePairingPanel.css";

const TTL_OPTIONS = [
  { value: 60 * 60, label: "1 hour" },
  { value: 12 * 60 * 60, label: "12 hours" },
  { value: 7 * 24 * 60 * 60, label: "7 days" },
] as const;

type Pairing = { url: string; qr: string; token: string; scope: "operator" | "observer" };

function expiryLabel(token: MobileTokenRecord): string {
  if (token.revoked) return "revoked";
  if (!token.active) return "expired";
  if (!token.expires_at) return "no expiry";
  const at = new Date(token.expires_at.replace(" ", "T") + "Z");
  return `expires ${at.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
}

/** Mobile pairing for daemon-served browser clients. The token itself is a
 * secret: it is copied or encoded into the QR, but never printed in the row
 * inventory beyond a short suffix. */
export function MobilePairingPanel() {
  const connected = useBoard((s) => s.connected);
  const operatorAccess = useBoard((s) => s.botAccess);
  const notify = useBoard((s) => s.notify);
  const [network, setNetwork] = useState<MobileNetworkInfo | null>(null);
  const [tokens, setTokens] = useState<MobileTokenRecord[]>([]);
  const [scope, setScope] = useState<"operator" | "observer">("operator");
  const [ttl, setTtl] = useState<number>(12 * 60 * 60);
  const [choiceKey, setChoiceKey] = useState("");
  const [customHost, setCustomHost] = useState("");
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const desktop = isTauri();
  const client = getDaemonClient();
  const daemonClient = client instanceof CanvasClient ? client : null;

  const choices = useMemo(
    () => mobileHostChoices(network, window.location.host),
    [network],
  );
  const detectedChoice = choices.find((item) => `${item.kind}:${item.host}:${item.port ?? ""}` === choiceKey) ?? choices[0];
  const trimmedCustomHost = customHost.trim();
  const customPort = trimmedCustomHost.includes(":") ? null : network?.port ?? null;
  const choice = trimmedCustomHost
    ? { kind: "current" as const, label: "Custom address", host: trimmedCustomHost, port: customPort }
    : detectedChoice;

  const refresh = useCallback(async () => {
    if (!daemonClient) return;
    const [nextNetwork, nextTokens] = await Promise.all([
      daemonClient.mobileNetwork(),
      daemonClient.mobileTokens(),
    ]);
    setNetwork(nextNetwork);
    setTokens(nextTokens);
  }, [daemonClient]);

  useEffect(() => {
    setError("");
    if (!connected || !operatorAccess || !daemonClient || desktop) return;
    refresh().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [connected, daemonClient, desktop, operatorAccess, refresh]);

  useEffect(() => {
    if (!choiceKey && choices[0]) setChoiceKey(`${choices[0].kind}:${choices[0].host}:${choices[0].port ?? ""}`);
  }, [choiceKey, choices]);

  const createPairing = async () => {
    if (!daemonClient || !choice) return;
    setBusy(true);
    setError("");
    try {
      const schemelessCurrent = choice.host === window.location.host && !choice.host.startsWith("http") && window.location.protocol === "https:";
      const pairingHost = schemelessCurrent ? `https://${choice.host}` : choice.host;
      mobilePairingUrl(pairingHost, choice.port, "validate");
      const minted = await daemonClient.mobileTokenMint(scope, ttl);
      const url = mobilePairingUrl(pairingHost, choice.port, minted.token);
      const qr = await (await import("qrcode")).toDataURL(url, {
        width: 280,
        margin: 1,
        errorCorrectionLevel: "M",
        color: { dark: "#111820", light: "#f4f7fb" },
      });
      setPairing({ url, qr, token: minted.token, scope });
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const copyPairing = async () => {
    if (!pairing) return;
    try {
      await navigator.clipboard.writeText(pairing.url);
      notify("Mobile pairing link copied.");
    } catch {
      notify("Clipboard unavailable — long-press the pairing link to copy it.");
    }
  };

  const revoke = async (token: string) => {
    if (!daemonClient) return;
    setBusy(true);
    setError("");
    try {
      await daemonClient.mobileTokenRevoke(token);
      if (pairing?.token === token) setPairing(null);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (desktop) {
    return (
      <div className="settings-note">
        Mobile pairing currently uses the daemon-served browser client. Start canvasd with <code>CANVASD_WEB_DIR</code> and open the board in a browser to pair a phone; the desktop shell's embedded server is localhost-only.
      </div>
    );
  }
  if (!daemonClient) return <div className="settings-note">Mobile pairing needs the browser daemon connection.</div>;
  if (!operatorAccess) return <div className="settings-note">Pairing and token revocation require an operator connection.</div>;

  return (
    <div className="mobile-pairing" data-testid="mobile-pairing-panel">
      {network && !network.exposed && (
        <div className="mobile-pairing-warning" role="status">
          This daemon is bound to loopback. A phone cannot reach its LAN or Tailscale address until canvasd is restarted with <code>CANVASD_HOST=0.0.0.0</code> or placed behind your own Tailscale/reverse proxy.
        </div>
      )}
      <SettingsRow label="Pair this phone" copy="Create a revocable link that opens the lightweight triage queue. Control tokens can approve commands and answer agents; watch tokens are read-only.">
        <div className="mobile-pairing-controls">
          <select aria-label="Mobile access role" className="settings-select" value={scope} onChange={(event) => setScope(event.target.value as "operator" | "observer")}>
            <option value="operator">Control</option>
            <option value="observer">Watch</option>
          </select>
          <select aria-label="Mobile token lifetime" className="settings-select" value={ttl} onChange={(event) => setTtl(Number(event.target.value))}>
            {TTL_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          {choices.length > 0 && (
            <select
              aria-label="Mobile pairing address"
              className="settings-select"
              value={detectedChoice ? `${detectedChoice.kind}:${detectedChoice.host}:${detectedChoice.port ?? ""}` : ""}
              disabled={Boolean(trimmedCustomHost)}
              title={trimmedCustomHost ? "Custom address overrides detected hosts" : "Detected pairing address"}
              onChange={(event) => setChoiceKey(event.target.value)}
            >
              {choices.map((item) => {
                const key = `${item.kind}:${item.host}:${item.port ?? ""}`;
                return <option key={key} value={key}>{item.label} · {item.host}{item.port ? `:${item.port}` : ""}</option>;
              })}
            </select>
          )}
          <input
            aria-label="Custom mobile host"
            className="mobile-pairing-host-input"
            placeholder="host[:port] or https://host"
            value={customHost}
            onChange={(event) => setCustomHost(event.target.value)}
          />
          <button className="glass settings-small-button" disabled={busy || !connected || !choice} onClick={() => void createPairing()}>
            {busy ? "working…" : "create QR"}
          </button>
        </div>
      </SettingsRow>
      {error && <div className="settings-error" role="alert">{error}</div>}
      {pairing && (
        <section className="mobile-pairing-card" aria-label="Mobile pairing QR">
          <img src={pairing.qr} alt="QR code for the mobile pairing link" width="280" height="280" />
          <div className="mobile-pairing-copy">
            <strong>{pairing.scope === "operator" ? "Control access" : "Watch access"} · {tokenHint(pairing.token)}</strong>
            <span>Scan only on your own phone. The token stops working when it expires or when you revoke it below.</span>
            <input aria-label="Mobile pairing link" readOnly value={pairing.url} onFocus={(event) => event.target.select()} />
            <div>
              <button className="glass settings-small-button" onClick={() => void copyPairing()}>copy link</button>{" "}
              <button className="glass settings-small-button" onClick={() => void revoke(pairing.token)}>revoke now</button>
            </div>
          </div>
        </section>
      )}
      <SettingsRow label="Paired tokens" copy="Minted credentials stored by canvasd. The launch token is not listed because it cannot be revoked.">
        <button className="glass settings-small-button" disabled={busy || !connected} onClick={() => void refresh().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))}>
          refresh
        </button>
      </SettingsRow>
      <div className="mobile-token-list">
        {tokens.length === 0 && <div className="settings-note">No minted tokens yet.</div>}
        {tokens.map((token) => (
          <div className="mobile-token-row" key={token.token}>
            <span className={token.active ? "mobile-token-dot active" : "mobile-token-dot"} aria-hidden="true" />
            <div>
              <strong>{token.scope === "operator" ? "Control" : "Watch"} · {tokenHint(token.token)}</strong>
              <small>{expiryLabel(token)} · created {token.created_at.slice(0, 16)}</small>
            </div>
            <button className="glass settings-small-button" disabled={busy || token.revoked || !token.active} onClick={() => void revoke(token.token)}>
              revoke
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
