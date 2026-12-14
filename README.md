<p align="center">
  <img src="web/public/canvas-mark.png" width="72" height="72" alt="Agent Canvas mark" />
</p>

<h1 align="center">Agent Canvas</h1>

<p align="center">
  An infinite dark canvas for coordinating real coding agents. Nodes are live terminal sessions running in isolated git worktrees: spawn agents in parallel, steer them inline, delegate work between them, and keep the whole board understandable at a glance.
</p>

![Agent Canvas board with an orchestrator delegating work across live terminal agents](landing/assets/hero.webp)

**Status: active beta development.** The desktop shell, local daemon, persistence, delegation model, backups, security scaffold, and auto-update pipeline are implemented. Public distribution is being prepared through GitHub Releases.

## Download

Desktop builds are published on [GitHub Releases](https://github.com/tatitoxt/agent-canvas/releases/latest) when a release tag is cut:

- macOS, Apple Silicon (`.dmg`)
- Windows x64 (`.exe` / `.msi`)

Current builds are **not code-signed with Apple Developer or Microsoft certificates**. Gatekeeper or SmartScreen may show an “unverified developer” warning; that warning is expected for these unsigned builds. The full source is available in this repository for audit.

## What it does

- **Concurrent CLI agents.** Spawn `bash`, Claude Code, Codex, Gemini, or other terminal agents into live PTY-backed cards.
- **Isolated worktrees.** Agents work in separate git worktrees, so parallel workers do not overwrite each other's checkout.
- **Clave command bar.** Control the board in plain words: spawn agents, broadcast instructions, open panels, gather cards, or route a message to one terminal.
- **Delegation edges.** Orchestrators and parent agents can assign work to child agents; the edge carries the task down and the result back.
- **Live status and previews.** Cards expose process state, terminal activity, permission level, branch, token usage where available, and the latest visible output line.
- **Durable board state.** Agents, workspaces, delegations, panels, notes, artifacts, and positions persist in SQLite; reconnecting replays the board instead of losing it.
- **Terminal control.** Open a full xterm.js terminal for any live agent, type into it, resize it, pause/resume where supported, or respawn dead sessions.
- **Local vault plus official Obsidian integration.** Notes and artifacts are Markdown files on disk. Canvas can also install a small Canvas Bridge plugin into a vault so the official Obsidian app reports its active note, file events and real metadata graph; Canvas can follow active-note changes, mirrors those events into open/pinned notes and can ask Obsidian to open notes through safe acknowledged commands.
- **Backups and restore.** Export database snapshots, inspect them before restoring, and quarantine damaged SQLite files instead of overwriting them silently.
- **Desktop auto-updates.** Release builds can download signed updater artifacts when the release-signing secrets are configured.

## Architecture

A local Rust daemon (`canvasd`) owns the privileged work — PTY sessions, git worktrees, SQLite persistence, tokens, backups, and vault file access. The frontend is a client talking to it over an authenticated WebSocket. The same core also runs inside a Tauri shell (`src-tauri/`), so the app ships as a native desktop client without giving up the web client.

```text
web/                Vite + React 19 + TypeScript strict + React Flow + xterm.js + Zustand
crates/canvasd/     Rust daemon: tokio + axum + portable-pty + rusqlite
src-tauri/          Tauri shell embedding the same canvasd core
obsidian/           Canvas Bridge plugin source installed into user vaults
landing/            Static marketing/download page
```

The wire protocol is versioned: JSON control frames plus binary PTY frames `[id_len][agent_id][payload]` over one WebSocket. The Tauri transport mirrors it through `canvas://control` and `canvas://pty` events.

## Security model

- The daemon binds to `127.0.0.1` by default and requires authentication before board access.
- The bootstrap token is an operator credential: do not share it. For secondary clients or read-only views, mint scoped revocable tokens with `observer` or `operator` scope.
- `observer` tokens are read-only; `operator` tokens can control the board; active sockets are revalidated when tokens expire or are revoked. Bot task terminals are operator-only for output, transcripts, digest excerpts, artifacts and delegation content because bot instructions can contain private context.
- Agent working directories are validated against path traversal. Vault writes are canonicalized and must stay inside an allowed root.
- Shim-backed shells keep control tokens out of child process environment where possible.
- Destructive operations use explicit confirmation messages rather than prompt-text inference.
- Agent permission levels are normalized server-side and clamped on delegation: a supervised parent cannot silently spawn a more autonomous child.
- Canvas Bridge installation writes only the plugin folder inside the selected vault. Enabling a community plugin remains the user's explicit trust decision inside Obsidian; commands are validated to markdown notes inside that vault and acknowledgements are file-based, with no reverse-engineered Obsidian Sync access.

See [`docs/EXPOSING.md`](docs/EXPOSING.md) before exposing the daemon beyond localhost.

## Develop

```sh
cd web && npm install
cargo run -p canvasd        # daemon on 127.0.0.1:4242, prints CANVASD_TOKEN
cd web && npm run dev       # web on :5173 — open #token=<token>
```

Useful checks:

```sh
cargo test --workspace
cargo clippy --workspace -- -D warnings
(cd web && npm run typecheck && npm run build)
(cd web && npm test)
(cd src-tauri && cargo check)
```

The browser E2E harness boots a real daemon with fake CLI fixtures:

```sh
cd web && npm run e2e
```

## Desktop auto-updates and releases

The Tauri shell embeds `web/dist`, so web changes reach desktop users through a new app build. The release workflow in `.github/workflows/release.yml` builds macOS, Windows, and Linux artifacts for semver tags (`v*`).

For signed updater artifacts, a repo admin must configure:

- `TAURI_SIGNING_PRIVATE_KEY`
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`

Without those secrets, the workflow can still publish ordinary build artifacts, but it cannot produce a usable signed `latest.json` updater manifest.

## Current limitations

- Builds are unsigned until Apple/Microsoft certificate provisioning is funded and configured.
- Activity and prompt detection are partly heuristic until agent-native lifecycle hooks exist; inferred states are marked in the UI.
- Permission levels are enforced at spawn/delegation time; fine-grained command-level enforcement is still roadmap work.
- Windows does not support the same pause/resume behavior as Unix PTYs; respawn is the supported recovery path there.
- Remote access, cloud provisioning, payments, and multi-machine orchestration are not part of the current local-first beta.

## License

[MIT](LICENSE)
