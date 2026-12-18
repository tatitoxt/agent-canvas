import type { MobileNetworkInfo } from "../daemon/client";

export type MobileHostChoice = {
  kind: "tailscale" | "lan" | "current";
  label: string;
  host: string;
  port: number | null;
};

function hostWithOptionalPort(host: string, port: number | null): string {
  const alreadyHasPort = /^[^:\]]+:\d+$/.test(host);
  const hostPart = host.includes(":") && !host.startsWith("[") && !alreadyHasPort ? `[${host}]` : host;
  return `${hostPart}${port ? `:${port}` : ""}`;
}

/** Pairing links keep the credential in the URL fragment so it never enters
 * document requests, proxy logs or referrers; the client then presents it
 * explicitly as the daemon credential. `triage=1` stays in the query because
 * it is routing state, not a secret. */
export function mobilePairingUrl(host: string, port: number | null, token: string): string {
  let scheme = "http";
  let authority = host.trim();
  if (authority.startsWith("https://")) {
    scheme = "https";
    authority = authority.slice("https://".length);
  } else if (authority.startsWith("http://")) {
    authority = authority.slice("http://".length);
  }
  if (!authority || /[\s/?#]/.test(authority)) throw new Error("Use only a host or host:port, without a path.");
  return `${scheme}://${hostWithOptionalPort(authority, port)}/?triage=1#token=${encodeURIComponent(token)}`;
}

export function tokenHint(token: string): string {
  return token.length <= 8 ? token : `…${token.slice(-8)}`;
}

function pushChoice(choices: MobileHostChoice[], choice: MobileHostChoice) {
  const authority = hostWithOptionalPort(choice.host, choice.port);
  if (!choices.some((existing) => hostWithOptionalPort(existing.host, existing.port) === authority)) choices.push(choice);
}

/** Ordered pairing targets: Tailscale first because it works away from the
 * LAN, then the local network address, then the host the operator already
 * uses. A wildcard bind is never itself a dialable host. */
export function mobileHostChoices(network: MobileNetworkInfo | null, currentHost: string): MobileHostChoice[] {
  const choices: MobileHostChoice[] = [];
  const port = network?.port ?? null;
  const bindHost = network?.bind_host;
  const loopbackBind = !bindHost || bindHost.startsWith("127.") || bindHost === "::1" || bindHost === "localhost";
  // Direct interface addresses are dialable only when the daemon actually
  // listens there. On a loopback bind they would produce a QR that can never
  // connect; a reverse-proxy/Tailscale host is still represented by the
  // current browser address below.
  if (!loopbackBind) {
    if (network?.tailscale_ipv4) {
      pushChoice(choices, { kind: "tailscale", label: "Tailscale", host: network.tailscale_ipv4, port });
    }
    if (network?.lan_ipv4) {
      pushChoice(choices, { kind: "lan", label: "Local network", host: network.lan_ipv4, port });
    }
    if (bindHost && bindHost !== "0.0.0.0" && bindHost !== "::") {
      pushChoice(choices, { kind: "lan", label: "Daemon address", host: bindHost, port });
    }
  }
  const currentHostname = currentHost.replace(/^\[/, "").split("]")[0]?.split(":")[0]?.toLowerCase() ?? "";
  const currentIsLoopback = currentHostname === "localhost" || currentHostname.endsWith(".localhost") || currentHostname.startsWith("127.") || currentHostname === "::1";
  if (currentHost && !currentIsLoopback) pushChoice(choices, { kind: "current", label: "This browser address", host: currentHost, port: null });
  return choices;
}
