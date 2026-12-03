# Agent Canvas

An infinite dark canvas for coordinating real coding agents. Nodes are live PTY sessions running in isolated git worktrees — spawn them, watch what they are doing at a glance, delegate work between them, and see every delegation as a first-class edge carrying the task down and the result back.

**Status: local desktop beta candidate.** Real PTYs, persistence, delegation, automations and local agent control are implemented. Clean-profile GUI installation and upgrade acceptance and distribution signing remain release gates. Closing automated validation is tracked in the integration PR; remote access is outside the local pilot.

## Architecture

A local Rust daemon (`canvasd`) owns the real work — PTY sessions, git worktrees, SQLite persistence — and the frontend is a pure client talking to it over a session-token-authenticated WebSocket. The same core also runs inside a Tauri shell (`src-tauri/`), so the app ships native without giving up the web client.

```
web/                Vite + React 19 + TS strict + React Flow v12 + xterm.js + Zustand
crates/canvasd/     Rust daemon: tokio + axum + portable-pty + rusqlite
src-tauri/          Tauri shell embedding the same canvasd core
```

Wire protocol is versioned: JSON control frames (`cmd`/`type`) plus binary PTY frames `[id_len][agent_id][payload]` over one WebSocket. The Tauri transport mirrors it via `canvas://control` + `canvas://pty` events.

## What works today

- **Real agent nodes.** `+ agent` spawns a PTY (`bash`, `claude`, `codex`, `gemini`, any command) inside its own git worktree under `.canvas-worktrees/` — concurrent agents never touch each other's checkout.
- **Workspaces on one canvas.** User-created containers (`◫+`), each bound to a repo; agents spawned inside run against that repo's tree. Several workspaces coexist spatially.
- **Live status.** A 1s ticker derives `working / waiting / idle` from PTY activity and prompt-shaped tail lines. Status events identify their source: process facts, Canvas state, heuristic inference, reserved native-hook support, or stored fallback.
- **Live activity previews.** Nodes show the agent's latest visible output line (ANSI-stripped) so you can see what it is doing without opening the terminal.
- **Delegation as a first-class edge.** Drag from a node's handle onto empty canvas → name, command, task, permission → the child lands where you dropped it, wired to its parent. When the child prints `CANVAS_RESULT: <summary>` the edge resolves and the result travels back.
- **Parallel results in the coordinator.** When a local parallel ticket completes while the window is disconnected, reopening that canvas brings the saved result back into the conversation. A direct terminal reply being watched stops collecting when you switch canvases and points back to the original terminal.
- **Coordinator message delivery.** Direct mentions, broadcasts, and wired orchestrators skip paused agents and terminals with a pending approval. The desktop app and current daemon save a receipt for each message so reopening the same canvas can recover whether Canvas queued, held, denied, or rejected it. A repeated receipt ID returns the saved status. When delivery is unconfirmed, check the terminal before sending the same message again.
- **Canvas input handling.** Four persisted levels are shown on the node. `supervised` holds some detected sensitive text sent through Canvas; the other tiers pass input through and cap the level a delegated child can request. These levels do not set a CLI's native approval mode or sandbox.
- **Inbox.** Work grouped by what it needs from you — waiting/blocked agents, delegations in flight, returned results — with a live badge on the nav rail.
- **Persistence.** Agents, workspaces, delegations and node positions live in WAL-mode SQLite. On Unix, the detached supervisor keeps running shells available across runtime restarts and the receiving runtime reattaches them. Finished sessions retain their saved transcripts. The macOS desktop package includes the supervisor beside the app executable.
- **Terminal.** Click a live node → xterm.js panel with bidirectional PTY input/output and resize.

## Security model

- Daemon binds `127.0.0.1` only and requires a per-launch token (`CANVASD_TOKEN`, printed at startup; `?token=` on WS, `Bearer` on HTTP).
- `cwd` is sanitized against path traversal; agent env is an allowlist (`TERM`, `PATH`, `HOME`, `CANVAS_AGENT_ID`).
- Destructive actions ride a dedicated `confirm_destructive` control message — never inferred from prompt text.
- Permission levels are normalized server-side; unknown values clamp to `supervised`.

## Install the desktop beta

The Tauri desktop app bundles the built web client (`web/dist`) and starts its own local `canvasd` core. A separate daemon, Cargo, npm, or a browser token is not required for the desktop app.

You can open Canvas and use boards without Git. Starting an agent requires Git to create its worktree. On macOS, install standalone Git or the Apple Command Line Tools, then reopen Canvas. If you use a separate workspace folder, choose a Git checkout when you want to start agents there.

To start a separate board for an existing repository, choose **Workspaces → Open Git project…** and select the root of a checkout with at least one commit. The new window saves its board in `.canvas` inside that project. Use **Add workspace** in the same menu to run agents on a repository from the current board. Canvas stores generated worktrees in `.canvas-worktrees`; keep that directory and `.canvas` out of your project commits.

The agent picker checks for CLI executables in the app’s search path, including common Homebrew and user bin folders on macOS. The terminal uses those same paths alongside your login shell’s choices. Choose **Custom** and enter a full executable path for a CLI installed elsewhere. Complete provider sign-in through the CLI when prompted.

Release automation is configured to build macOS `.dmg` installers and Windows x64 `.msi` / NSIS `.exe` installers when a valid `vMAJOR.MINOR.PATCH` tag is pushed. Once the workflow is available on the default branch, use **Actions → release → Run workflow** to choose a branch and supply the installer version without creating a tag. The workflow keeps the installers and SHA-256 manifest in GitHub Actions artifacts for seven days. GitHub Releases publication is a separate step once signing and installation have been verified. Tauri updater artifacts and `latest.json` are currently disabled in this workflow. Tauri updater signatures are separate from operating-system distribution signatures: the macOS pilot uses ad hoc signing and checks the mounted app’s identifier, version, architecture, and bundle signature before upload. Apple Developer ID, notarization, and Windows Authenticode are still pending.

Windows installers require Microsoft Edge WebView2 Runtime. Keep the machine online during installation if that runtime is missing so the installer can download it.

Before describing a build as a supported commercial release, verify the downloaded installer on a clean machine/profile for each platform being offered. The first invite-only beta should choose one tested platform and architecture, explain the actual operating-system publisher/signature status, and use manual versioned installers until updater signing and platform coverage are verified. Do not ask testers to disable operating-system protections.

**Recover notes and text artifacts from a snapshot.** In desktop Settings → Board data, choose **Inspect snapshot**, then **Recover board content**. This copies up to 500 task notes and inline text artifacts in total into new boards named after their source boards and preserves the current boards. File links, external attachments and agent identities are excluded from this copy.

If Canvas recovers from a damaged database, the board shows where it kept the original within `.canvas`. The filename remains in Settings → Board data after you dismiss the notice. To restore your board from a previous valid snapshot, use the restore option below.

**Restore the SQLite database from a snapshot.** In desktop Settings → Board data, choose **Inspect snapshot**, select your saved SQLite file and schedule the full restore. You can cancel the request in Settings until it applies. Quit every copy of Canvas and `canvasd` using that workspace, then reopen Canvas. The app reports the outcome and the path to the previous database snapshot. To restore from a terminal, close those processes and run one of these commands with the workspace folder and the SQLite file.

```sh
canvasctl restore-database "/path/to/workspace" "/path/to/snapshot.db"
/Applications/Canvas.app/Contents/MacOS/canvas-app --canvasctl restore-database "/path/to/workspace" "/path/to/snapshot.db"
```

Use a snapshot you created for a trusted workspace. It carries saved repository and file references. The command replaces the target workspace's board database. If a database already exists, the command preserves its records in a separate snapshot and prints the path. To revert the restored data, pass that snapshot to the same command. Reopen Canvas after the command succeeds. Restored agents are marked exited, unfinished delegation tickets are marked failed, and scheduled automations and loops stay paused until you run or enable them. Repositories, worktrees, linked files, external vaults, terminal transcripts, provider credentials and local visual preferences live separately. The `/export` endpoint produces a partial diagnostic JSON dump.

**Back up board records with terminal history.** In desktop Settings → Board data, choose **Schedule backup…** and a new archive name. Quit every copy of Canvas and `canvasd` using that workspace, then reopen Canvas to save the archive. **Restore backup…** imports it into a separate folder or Git checkout without a `.canvas` directory. Use **Open workspace folder…** to open it again later. Settings confirms when the new window loads the board. If startup takes longer, the new window can keep opening in the background. Each restored copy has its own Canvas identity and preferences. A plain folder works for reviewing history. Choose a Git checkout if you want to launch agents there.

The same operations are available through the terminal. Close every runtime using the source before exporting.

```sh
canvasctl export-backup "/path/to/workspace" "/path/to/board-backup.tar"
canvasctl restore-backup "/path/to/separate-workspace" "/path/to/board-backup.tar"
```

The macOS app bundles the same commands. If `canvasctl` is unavailable on your PATH, invoke them directly and point the app to the restored workspace on launch.

```sh
/Applications/Canvas.app/Contents/MacOS/canvas-app --canvasctl export-backup "/path/to/workspace" "/path/to/board-backup.tar"
/Applications/Canvas.app/Contents/MacOS/canvas-app --canvasctl restore-backup "/path/to/separate-workspace" "/path/to/board-backup.tar"
CANVAS_REPO="/path/to/separate-workspace" /Applications/Canvas.app/Contents/MacOS/canvas-app
```

The archive contains the SQLite database and saved terminal transcripts. When restored, agents are exited, pending delegations are marked failed and scheduled jobs stay paused. Store the archive privately because terminal output can contain sensitive data. Restore archives you created for trusted workspaces. Keep the repositories and their Git metadata, worktrees, linked files, external vaults, provider credentials and visual preferences separately. Restored board records can still refer to files that were stored outside Canvas.

For a local developer build, use the commands below.

## Develop

```sh
cd web && npm install
cargo run -p canvasd        # daemon on 127.0.0.1:4242, prints CANVASD_TOKEN
cd web && npm run dev       # web on :5173 — open ?token=<token>
```

`cargo test -p canvasd` covers path sanitization and ANSI stripping; `npm run build` typechecks strict and bundles.

## Design language

Dark-first glass on a 22px dot grid: color-mix surfaces over `#0e0e10`, 20px backdrop blur, hairline reflected borders, one warm accent. Nodes are cards of the real CLI (Claude Code ◆, Codex ◈, Gemini ✦, Aider ▣, Terminal ›_), not abstract bubbles — and the mission strip answers at a glance: what is running, what needs you, what is blocked, what is done.

## Limitations

- Activity and prompt detection remain heuristic until agent-native hooks land; the UI marks inferred states with `~` and separates possible waits from confirmed Canvas attention. New idle-triggered loops start paused because silence can occur while a CLI is still thinking; enable one explicitly after reviewing its instruction.
- Permission tiers persist across spawn/delegation and cap a child's tier. `supervised` holds some detected sensitive text sent through Canvas; it does not intercept commands an agent runs itself or sandbox file/network access. CLI approval rules remain separate. Per-CLI permission adapters, a complete backup/restore flow, automations, pop-out panels, and remote/phone access remain roadmap work.
- The Tauri shell bundles `web/dist` and the shared canvasd core. Release workflow builds macOS and Windows installers; clean-profile installation, signing/notarization and the Windows updater path still need release validation.
- Single-board, single-machine: one daemon serves one board on one repo root plus workspace repos.

## File sandbox (vault operations)

The daemon validates every vault file path in its own process, never trusting the client:

- paths must be relative, inside the vault root — absolute paths and `..` are refused;
- symlinks that escape the vault are refused (canonicalized resolution);
- the vault root itself must sit inside an **allowed root**: the board repo always qualifies, and extra roots (e.g. an external notes vault) opt in one per line in `.canvas/allowed-roots` (`~` is expanded). Denied operations return `access denied: path is outside allowed directories`.

## Desktop updates

The desktop updater is disabled at runtime and is not ready to promise to beta users. `plugins.updater.pubkey` is currently empty; an empty or missing updater signature suppresses the macOS `latest.json` manifest, and Windows has no updater manifest. Beta users need a new manual installer for each version. Configure the updater public key, matching private-key secrets, architecture-specific artifacts and a user-visible clean upgrade flow before enabling automatic updates in a supported release. The Tauri updater key does not sign the installer for macOS Gatekeeper or Windows SmartScreen.
