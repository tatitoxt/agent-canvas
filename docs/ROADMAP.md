# Roadmap

Where the code is today and where it goes next. Every "now" line names the
files that implement it; "next" items are staged, not committed.

## Now

**Daemon & transport**
- `canvasd`: axum daemon on `127.0.0.1:4242`, scoped token auth —
  `crates/canvasd/src/main.rs`.
- Scoped tokens: the per-launch token is a bootstrap `operator`
  credential; `POST /api/tokens` mints revocable `operator`/`observer`
  tokens with optional TTLs (observer = read-only, enforced on WS and
  HTTP; private bot terminal output and derived artifacts/delegations remain operator-only),
  `POST /api/tokens/revoke` kills them — `main.rs` (`token_mint`,
  `token_revoke`, `resolve_scope`), `store.rs` (`tokens` table).
- Exposed-mode hardening (`CANVASD_HOST` non-loopback): share links
  require a credential, CORS is deny-by-default
  (`CANVASD_CORS_ORIGINS`), non-operator `/ws` sockets are capped
  (`CANVASD_MAX_WS_CLIENTS`) — `main.rs`, `docs/EXPOSING.md`.
- WebSocket protocol: JSON control frames (`ClientMsg`/`ServerMsg`) +
  binary PTY frames (`u8 len | agent_id | payload`) —
  `crates/canvasd/src/protocol.rs`, `docs/PROTOCOL.md`.
- Real PTY per agent via `portable-pty`, rolling scrollback, ANSI-aware
  `CANVAS_RESULT:` tail scanner — `crates/canvasd/src/agent.rs`.
- Detached PTY supervisor: agent shells run under
  `canvasd-agent-shim`, a per-agent process that owns the PTY and
  serves framed IO on a unix socket — a daemon restart re-attaches to
  the live shim instead of losing the session —
  `crates/canvasd/src/bin/canvasd-agent-shim.rs`,
  `crates/canvasd/src/shim_proto.rs`, `agent.rs` (`reattach_detached`),
  `main.rs` (restart re-attach on boot).
- Per-CLI output parsing (partial): `CliKind` derives the interactive
  CLI from the spawn command and `last_visible_line_for` parses
  full-screen TUIs (Claude, Codex, Gemini) differently from plain
  shells — `agent.rs`.
- Per-agent git worktrees under `.canvas-worktrees/<id>` on branch
  `agent/<name>-<id>` — `agent.rs` (`spawn`), `main.rs` (`create agent`).

**State & persistence**
- SQLite board store at `.canvas/board.db`: boards, agents, workspaces,
  delegations, notes, artifacts, accounts, automations, loops —
  `crates/canvasd/src/store.rs`. Daemon restart replays it into `snapshot`;
  dead agents keep saved transcripts replayable via `transcript`.
- Durable Plan-DAG core (schema v30): monotonic task ids, idempotent
  caller keys, dependency edges, audit events and artifact links in
  SQLite; `plan_tasks` control operations plus `canvasctl task` expose
  propose/batch/start/ask/answer/finish/attach/review transitions.
  Image/screenshot evidence is copied into the board database (metadata
  in snapshots, bytes through lazy authenticated/native asset channels)
  so it survives worktree cleanup — `crates/canvasd/src/store/tasks.rs`,
  `control.rs`, `ctl.rs`, `main.rs`, `docs/PROTOCOL.md`.

**Safety model**
- Permission ladder `supervised → auto_accept → auto → full`, unknown
  values normalize to `supervised` — `protocol.rs`
  (`normalize_permission`, `permission_rank`, `clamp_to_parent`).
- Supervised-input gate: `pty_input` is stashed until `approve_input`;
  destructive input surfaces as `needs_approval` — `main.rs`, `agent.rs`
  (`sensitive_line`).
- `confirm_destructive` gate: kills/cleanup only execute from an explicit
  control message, never from text inside a prompt.

**Canvas**
- React Flow board: agent terminals, workspaces, orchestrators, shapes,
  markdown nodes, kanban notes — `web/src/App.tsx`, `web/src/board/`,
  `web/src/components/{ShapeNode,MdNode}.tsx`.
- Spaces (boards) with per-board agents — `NavRail.tsx` (`SpacesBubble`),
  `store.rs` (`boards`), `board.ts` (`activeBoard`).
- Live xterm.js terminal per node with real resize/keystrokes —
  `TerminalPanel.tsx`, `client.ts` binary frame demux.

**Orchestration**
- Orchestrator nodes that wire consoles and broadcast —
  `board.ts` (`orchestrators`, `spawnOrchestrator`), `App.tsx`.
- Delegation edges: `delegate` spawns the child carrying `task`;
  `CANVAS_RESULT:` resolves the edge with a changed-file count —
  `main.rs`, `store.rs` (`delegations`), `protocol.rs` (`Delegation`,
  `Result`).
- Clave: the command input in the bottom dock — parses "spawn two codex /
  three reviewers", `terminal N`, CLIs (`claude`, `codex`, `gemini`,
  `bash`, `aider`, …) — `board.ts` (`threadSend`, ~line 1199),
  `NavRail.tsx` (`BottomDock`), `ThreadPanel.tsx`.
- Automations (saved, guardrailed tasks: `idle_secs`, `on_approval`,
  `interval_secs` schedule) and Loops (`interval`/`idle`/`match`
  triggers) — `store.rs`, `main.rs`, `AutomationsPanel.tsx`,
  `LoopsPanel.tsx`.

**Panels**
- Juice (per-agent usage: `output_bytes`, files) —
  `UsagePanel.tsx`, `SnapshotAgent.output_bytes`.
- GitHub PR + issue panels via the `/api/github` proxy —
  `GitHubPanel.tsx`, `main.rs` (`github_proxy`).
- Vault explorer, Notes/dev tickets, Artifacts, Memory, Presets, Skills,
  Accounts, Digest, Studio doc, Inbox (approvals + waiting + in-flight
  delegations), History (delegation replay) — `web/src/components/*Panel.tsx`.
- Capture tools: pencil markups, region shot, canvas shot, session digest,
  studio doc — `ToolsRail.tsx` (`ToolsMenu`, `ToolsMenuActions`).

**Shells**
- Tauri 2 desktop shell embedding the same daemon logic and protocol —
  `src-tauri/src/main.rs`.

## Next

**Stage 1 — per-CLI awareness**
- Partially landed: `CliKind` + `last_visible_line_for` already parse
  TUI output per CLI (`agent.rs`). Still pending: deeper per-CLI
  status/reply parsers for each supported CLI (`claude`, `codex`,
  `gemini`, `aider`, … — the Clave keyword list in `board.ts`) beyond
  output-line extraction.
- Per-CLI token/cost metering: landed for what CLIs honestly emit —
  `SnapshotAgent.usage`/`usage` events carry token counts parsed from the
  PTY (JSON `usage` markers, codex `tokens used`, gemini stats, aider
  per-turn lines); CLIs that expose nothing show no chip rather than
  fabricated numbers. `output_bytes` stays replay accounting.

**Stage 2 — durable sessions — done**
- Landed: DB + transcripts survive restarts; exited agents restore
  `resumable` with one-click `respawn_agent` — same id, worktree,
  command and scrollback (`main.rs`); and live shells now run under
  detached `canvasd-agent-shim` supervisors, so a daemon restart
  re-attaches to the still-running shell rather than respawning it
  (`agent.rs` `reattach_detached`, boot-time re-attach in `main.rs`).

**Plan-driven orchestration**
- Landed core: SQLite-backed task graph and scoped `canvasctl task` surface.
- Landed portability: deterministic caller-visible plan JSON export and
  installable agent skill files, both derived from SQLite rather than
  replacing it.
- Pending: integrated Graph/Kanban planner UI, launch-ready tasks into
  worktrees, Inbox/ApprovalBar questions, review-in-row with diffs and
  Conflict Radar, and explicit `yolo`/`stop_before` chain execution.

**Stage 3 — machines & bridges**
- The Topbar machine menu already stubs `Cloud box` and `Phone`
  (`Topbar.tsx`, `drop("machine")`) — a remote runner that speaks the
  same protocol, paired devices. Blocked on cloud infrastructure: there
  is no remote runner host yet, so this stage cannot start until one
  exists.
- Extras bubble already lists `VS Code`, `Discord`, `GitHub Actions`
  marked "soon" (`NavRail.tsx`, `ExtrasBubble`) — external app bridges
  land there.

**Stage 4 — automation marketplace**
- Premature today. Automations + loops already persist and schedule
  (`store.rs`), but a shareable marketplace layer — import/export
  definitions, discovery — only makes sense once Stages 1–3 settle.
