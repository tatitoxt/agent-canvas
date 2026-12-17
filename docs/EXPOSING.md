# Exposing canvasd beyond localhost

canvasd is a local-first daemon. By default it binds `127.0.0.1` and every
endpoint already requires the per-launch token (first-frame `authenticate`
on `/ws`, `Authorization: Bearer` on `/api/*`). Setting `CANVASD_HOST` to a
non-loopback address — `0.0.0.0`, a LAN IP, a public IP — puts the daemon
in **exposed mode**, which tightens the defaults that are only safe on a
private socket.

## What changes in exposed mode

| Behavior | Loopback (default) | Exposed (`CANVASD_HOST` non-loopback) |
|---|---|---|
| `GET /share/{id}` | Token-free: the unguessable 16-hex id is the capability | `401` unless a credential is presented: `?key=` (the per-share access key embedded in the publish link), `?token=`, or `Authorization: Bearer` (any scope) |
| CORS | Permissive (vite dev, LAN hostnames) | Deny-by-default; only origins in `CANVASD_CORS_ORIGINS` are allowed |
| `/ws` clients | Rate-limited per message/byte | Same, plus a cap on concurrent non-operator sockets (`CANVASD_MAX_WS_CLIENTS`, default 32), a small cap on unauthenticated bootstrap sockets, and a dead-peer ping watchdog |

Exposed mode logs a startup warning so a stray `CANVASD_HOST` does not go
unnoticed.

## Flags / environment

| Variable | Purpose |
|---|---|
| `CANVASD_HOST` | Bind address. `127.0.0.1` default; `0.0.0.0` exposes on every interface. |
| `CANVASD_PORT` | Port (default 4242). One port serves UI + `/ws` + `/api/*`. |
| `CANVASD_WEB_DIR` | Serve a built `web/dist` so the same port delivers the UI (PWA on a phone, etc.). |
| `CANVASD_MAX_WS_CLIENTS` | Max concurrent `/ws` connections (default 32). |
| `CANVASD_CORS_ORIGINS` | Comma-separated origins allowed to call the daemon cross-origin in exposed mode (e.g. `https://canvas.example.com`). Empty = same-origin only. |

## Behind a reverse proxy (Caddy) with TLS

Never put canvasd directly on a public interface without TLS — the token
travels as a websocket frame/header that plaintext HTTP exposes. Put it
behind a terminator:

```
# Caddyfile
canvas.example.com {
    reverse_proxy 127.0.0.1:4242
}
```

Run canvasd bound to loopback and let Caddy listen publicly:

```sh
CANVASD_HOST=127.0.0.1 CANVASD_PORT=4242 CANVASD_WEB_DIR=web/dist canvasd
```

With a loopback bind the daemon still counts as private (share links stay
token-free, CORS permissive) — Caddy is the public boundary and the token
is enforced on every request anyway. If you want the stricter posture
through the proxy, bind the LAN interface instead
(`CANVASD_HOST=<lan-ip>`) so exposed mode engages; clients then need the
token on `/share/{id}` too, and `CANVASD_CORS_ORIGINS` controls any
cross-origin callers.

Caddy forwards `Upgrade`/`Connection` automatically, so `/ws` works with
no extra config. For nginx: `proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection "upgrade";` plus a long `proxy_read_timeout`
for the socket.

## Mobile triage pairing

Settings → Mobile mints a scoped, expiring token and renders a QR code for
`http(s)://host:port/?triage=1#token=…`. The credential is deliberately in
the URL fragment: browsers do not send fragments in HTTP requests, websocket
handshakes, or `Referer` headers. The triage page is a lightweight decision
surface — command approvals, Plan questions and attention alerts — not a
remote terminal.

Recommended pairing paths:

1. **Tailscale:** bind canvasd to the tailnet interface or expose the loopback
   daemon with `tailscale serve`, then pair using the detected
   `100.64.0.0/10` address or tailnet hostname. Tailscale supplies transport encryption and
   tailnet access control; canvasd still requires the minted token. Never
   treat tailnet reachability as a substitute for authentication.
2. **LAN:** bind `CANVASD_HOST=0.0.0.0` only on a trusted LAN and pair using
   the detected LAN address. Prefer `observer` tokens for watch-only phones.
3. **Reverse proxy:** terminate TLS as shown above and enter the public
   hostname in the Mobile panel as `https://canvas.example.com` (or
   `https://canvas.example.com:port` when non-default). The web client
   upgrades websocket and API calls to `wss:`/`https:` when loaded over TLS.

`operator` phone tokens can approve commands and answer Plan questions;
`observer` tokens render the same queue read-only. Revoke a phone from
Settings → Mobile (`POST /api/tokens/revoke`); live websocket connections are
re-validated and close shortly after revocation. Inventory rows list only scope
and a short suffix; the full credential appears only inside the newly-created
pairing link/QR. The launch token never appears in the revocation inventory.

The current v0 pairing surface requires the daemon-served browser client
(`CANVASD_WEB_DIR`). The desktop shell's embedded localhost server is not a
remote UI host, and Tauri does not yet expose mobile pairing.

## What never to expose

- **The launch token.** `CANVASD_TOKEN` is a bootstrap operator
  credential: full PTY control, never expires, dies with the daemon.
  The web UI accepts it as `http://host:port/#token=…`; the fragment is
  not sent in HTTP requests, unlike the legacy `?token=…` form. Do not put
  either form in bookmarks, public tickets, or proxy access logs you share.
  The websocket itself no longer carries the token in its URL: the client
  sends `authenticate` as the first control frame (`?token=` on `/ws` is
  only a one-release compatibility path). Mint scoped TTL tokens
  (`POST /api/tokens`, `observer` for read-only viewers) for anything shared.
  Observers still receive board state, but private bot task terminals do not
  stream output, transcripts, digest excerpts, artifacts or delegation content to them.
- **`/api/export`** already requires a token; never proxy-exempt it.
- **The repo filesystem.** `repo_read`, vault mounts, and worktrees are
  authorized against the board repo and registered workspaces — do not
  loosen `allowed-roots` for a shared deployment.
- **Plain HTTP on a WAN path.** Always terminate TLS before traffic
  leaves a trusted network.

## Checklist for a hardened public deployment

1. `CANVASD_HOST=127.0.0.1`, Caddy/nginx terminates TLS in front.
2. Distribute scoped tokens, never the launch token.
3. Share links for outside viewers: in exposed mode the publish link
   carries a per-share `?key=` that opens only that artifact — safe to
   hand out. On loopback links stay token-free; decide per deployment
   whether link secrecy is enough for the recipients you share with.
4. `CANVASD_MAX_WS_CLIENTS` sized to your real client count.
5. `CANVASD_CORS_ORIGINS` only if another origin genuinely calls the API
   (otherwise leave empty).
6. Restrict the bind/firewall to the networks that should reach it —
   `0.0.0.0` is a statement about intent, not just a default.

## Agent-shell credential residual risk

Agent shells use agent-bound control credentials rather than the launch
operator token. New shim-backed Unix shells do not receive `CANVAS_TOKEN` in
their environment. `canvasctl` reads
`<repo>/.canvas/shims/<agent>.runtime.json` instead, and canvasd rewrites
that file with a fresh agent-scoped credential whenever it reattaches after
restart. The file is still readable by the same local user (mode `0600`,
inside a `0700` directory), so treat agent commands as same-user code. The
credential is limited to agent self-orchestration, cannot approve its own
input or use operator-only control surfaces, is clamped to the parent
permission for child spawns, and is revoked when the terminal exits.
Windows/direct-PTY fallback shells receive the same kind of agent-scoped
`CANVAS_TOKEN` in their environment; shells launched by older versions may
retain a dead operator value there, and the runtime file takes precedence in
current `canvasctl`.

## Connector credential storage

External connector secrets are not board data and are never written to
`.canvas/board.db`, terminal environments, transcripts, websocket messages
or portable backups. The daemon uses the operator's system credential store
when one is available. On a headless Linux host without Secret Service it
falls back to `connector-secrets.json` under the user config directory with
owner-only permissions; treat that host's local user as trusted, exactly as
with agent runtime files. Exported boards mark connectors disabled and
disable every connector grant, so restoring a backup does not restore live
Slack/Drive authority.
