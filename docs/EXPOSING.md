# Exposing canvasd beyond localhost

canvasd is a local-first daemon. By default it binds `127.0.0.1` and every
endpoint already requires the per-launch token (`?token=` on `/ws`,
`Authorization: Bearer` on `/api/*`). Setting `CANVASD_HOST` to a
non-loopback address — `0.0.0.0`, a LAN IP, a public IP — puts the daemon
in **exposed mode**, which tightens the defaults that are only safe on a
private socket.

## What changes in exposed mode

| Behavior | Loopback (default) | Exposed (`CANVASD_HOST` non-loopback) |
|---|---|---|
| `GET /share/{id}` | Token-free: the unguessable 16-hex id is the capability | `401` unless a credential is presented: `?key=` (the per-share access key embedded in the publish link), `?token=`, or `Authorization: Bearer` (any scope) |
| CORS | Permissive (vite dev, LAN hostnames) | Deny-by-default; only origins in `CANVASD_CORS_ORIGINS` are allowed |
| `/ws` clients | Rate-limited per message/byte | Same, plus a cap on concurrent non-operator sockets (`CANVASD_MAX_WS_CLIENTS`, default 32) and a dead-peer ping watchdog |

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
travels as a query param/header that plaintext HTTP exposes. Put it behind
a terminator:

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

With a loopback bind the daemon still counts as private: share links stay
token-free and CORS remains permissive. A reverse proxy does not make the
daemon detect a public deployment. The launch token protects control routes,
but is not enforced on every share request in this configuration. Do not
publish this example as a hardened hosted service. To engage the daemon's
stricter exposed-mode behavior, bind the LAN interface instead
(`CANVASD_HOST=<lan-ip>`) so exposed mode engages; `/share/{id}` then requires
its per-share `?key=` or a valid daemon credential, and `CANVASD_CORS_ORIGINS` controls any
cross-origin callers.

Caddy forwards `Upgrade`/`Connection` automatically, so `/ws` works with
no extra config. For nginx: `proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection "upgrade";` plus a long `proxy_read_timeout`
for the socket.

## What never to expose

- **The launch token.** `CANVASD_TOKEN` is a bootstrap operator
  credential: full PTY control, never expires, dies with the daemon.
  It lives in the UI URL (`?token=…`) — do not put it in bookmarks,
  public tickets, or proxy access logs you share. Mint scoped TTL
  tokens (`POST /api/tokens`, `observer` for read-only viewers) for
  anything shared.
- **`/api/export`** already requires a token; never proxy-exempt it.
- **The repo filesystem.** `repo_read`, vault mounts, and worktrees are
  authorized against the board repo and registered workspaces — do not
  loosen `allowed-roots` for a shared deployment.
- **Plain HTTP on a WAN path.** Always terminate TLS before traffic
  leaves a trusted network.

## Additional requirements before considering public exposure

1. Terminate TLS with Caddy/nginx and restrict backend access. A loopback
   backend retains private-mode share/CORS behavior; review that boundary
   explicitly or use exposed mode with a firewall-restricted LAN bind.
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
