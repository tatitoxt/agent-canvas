# Agent Canvas — Beta Readiness Audit (comparative)

**Date:** 2026-11-30 · **Scope:** product-readiness comparison for the local beta of Agent Canvas against two external reference products, **Deska** (deska.dev) and **Symvibe** (symvibe.com).

**Historical snapshot, not the current release checklist.** The matrices and
PR references below describe the revisions audited on 2026-11-30. For the
integrated beta candidate see [PR #145](https://github.com/tatitoxt/agent-canvas/pull/145),
the current `README.md` and `docs/ROADMAP.md`. Unix supervisor reattach and
supported provider-session continuation are now implemented; Windows retains
the exited/resumable fallback. Vault access now requires an explicit user
selection rather than automatic mounting. Clean-profile GUI installation and
upgrade acceptance and distribution signing remain pending. The complete
closing E2E run is still in progress; this historical audit does not establish
its result.

**Method:** Two independent read-only research agents crawled the official sites and docs of deska.dev and symvibe.com on 2026-11-30 (feature inventories archived in session attachments). The authoring agent verified every matrix row against the repo: `main` @ `0e5b29a` and the open PR #119 head `705b65b` (129-commit stack on `codex/dock-tooltip-files-pr109` → `codex/github-actions-panel`). No application code was modified; this is the only file on this branch.

**Status legend:** ✅ implemented · 🟡 partial · ❌ missing · ❓ not verifiable from code/docs.

---

## 1. Canvas & local-first

| Feature | Source evidence | Repo evidence | Status | Beta impact | Priority |
|---|---|---|---|---|---|
| Spatial canvas of panels/nodes | https://deska.dev/canvas · https://www.symvibe.com/docs/board | `web/src/board/` (React Flow), `web/src/App.tsx` | ✅ | core | — |
| Local-first daemon, no cloud dependency | https://deska.dev/local-first | `crates/canvasd/src/main.rs:3` (binds 127.0.0.1), token per launch | ✅ | core | — |
| Durable board state on local disk | https://deska.dev/canvas · https://www.symvibe.com/docs/workspaces | `crates/canvasd/src/store.rs` — SQLite `.canvas/canvas.db`, snapshot replay (`control.rs:379`) | ✅ | core | — |
| Per-worktree canvases | https://deska.dev/canvas | per-agent worktrees `.canvas-worktrees/<id>` (`docs/ROADMAP.md:16`); no separate canvas per worktree | 🟡 | low | P2 |
| Boards/spaces switching | — | `NavRail.tsx` `SpacesBubble`, `store.rs` `boards` | ✅ | core | — |
| Minimap | https://deska.dev/inbox | `web/src/board/minimap.ts`, `minimap.test.ts` | ✅ | med | — |
| Presets / saved layouts | https://www.symvibe.com/docs/presets | `web/src/components/PresetsPanel.tsx` | ✅ | med | — |
| Undo (80-step) | https://www.symvibe.com/docs/board | `undoMove` + `moveHistory` (≤50 entries, Cmd+Z) reverses deliberate card moves only (`board.ts:2158-2184`) | 🟡 | low | P2 |
| Alignment guides / snapping | https://www.symvibe.com/docs/board | opt-in `snapAlign` setting snaps dropped cards to nearby cards in `onNodeDragStop` (`App.tsx:998-1008`); no guide-line rendering | 🟡 | low | P2 |
| Crash-safe hourly snapshots | https://www.symvibe.com/docs/workspaces | DB persists continuously; no versioned snapshots | 🟡 | low | P2 |
| Themes / appearance | https://deska.dev/appearance | `SettingsPanel.tsx`, CSS vars | 🟡 | low | P2 |

## 2. Terminals & agent management

| Feature | Source evidence | Repo evidence | Status | Beta impact | Priority |
|---|---|---|---|---|---|
| Real PTY per agent | https://www.symvibe.com/docs/consoles · https://deska.dev/terminal | `crates/canvasd/src/agent.rs` (portable-pty), live xterm `TerminalPanel.tsx` / `LazyTermHost.tsx` | ✅ | core | — |
| Per-agent git worktrees | https://www.symvibe.com/docs/git · https://deska.dev/parallel-tasks | `agent.rs` spawn → `.canvas-worktrees/<id>`, branch `agent/<name>-<id>` | ✅ | high | — |
| Permission ladder / approvals | https://deska.dev/approvals | `protocol.rs` `normalize_permission`/`clamp_to_parent`; supervised gate stashes `pty_input` until `approve_input` (`orchestrate.rs:797`), `sensitive_line` (`agent.rs:876`) | ✅ | core | — |
| Destructive-action gate | https://deska.dev/approvals | `confirm_destructive` control message; `sensitive_line` patterns incl. `rm -rf`, `git push --force` (`agent.rs:1093-1101`) | ✅ | core | — |
| Agent status detection | https://www.symvibe.com/docs/consoles | `detect.rs`, `last_visible_line`, `CANVAS_RESULT:` tail scanner | 🟡 | med | P1 |
| Transcript replay of dead agents | — | `control.rs:696` `transcript`, saved transcripts under `.canvas` | ✅ | med | — |
| Session resume on reopen | https://www.symvibe.com/docs/resume · https://deska.dev/docs/terminals | PR #119: `crates/canvasd/src/cli_session.rs` (`SessionDescriptor`, per-provider resume commands); main: transcripts only | 🟡 (PR) | high | P0 |
| Multi-line paste confirmation | https://www.symvibe.com/docs/terminal | PR #119: `web/src/board/terminalPasteGuard.ts` + confirm flow (commit `ca33476`); main: absent | 🟡 (PR) | med | P1 |
| Usage metering | https://deska.dev/usage · https://www.symvibe.com/docs/usage | `UsagePanel.tsx` + `SnapshotAgent.output_bytes` (`protocol.rs:794`) — bytes only, no quota/token gauges | 🟡 | med | P1 |
| Multi-account sign-ins per CLI | https://deska.dev/agent-accounts · https://www.symvibe.com/docs/profiles | `AccountsPanel.tsx`, `store.rs` `accounts`, `protocol.rs:528` | ✅ | med | — |
| Skills management | https://www.symvibe.com/docs/skills · https://deska.dev/skills | `SkillsPanel.tsx` (local SKILL.md manager; no marketplace) | 🟡 | low | P2 |
| Named agents / @-routing | https://www.symvibe.com/docs/command-bar | Named cards; Dex resolves "terminal N" and name substrings (`board.ts:293`) | 🟡 | med | P1 |
| Agent-spawned agents (self-orchestration) | https://www.symvibe.com/changelog (1.1.0) | `canvasctl` control socket — agents drive the canvas themselves (`main.rs:3065`, `ctl.rs`, Tauri socket #88) | ✅ | high | — |
| Live per-CLI status hooks | https://www.symvibe.com/docs/live-status | generic tail-scan only (`agent.rs`); ROADMAP Stage 1 (per-CLI parsers) is explicitly "next" | 🟡 | med | P1 |

## 3. Dex, orchestration & delegation

| Feature | Source evidence | Repo evidence | Status | Beta impact | Priority |
|---|---|---|---|---|---|
| Command bar / Dex thread | https://deska.dev/ask-deska · https://www.symvibe.com/docs/command-bar | `threadSend` (`board.ts:2891`), `BottomDock` (`NavRail.tsx:586,710`), `ThreadPanel.tsx` | ✅ | core | — |
| Natural-language multi-spawn | https://deska.dev/parallel-tasks | "spawn two codex / three reviewers" parser (`board.ts:2439-2473`) | ✅ | core | — |
| Orchestrator cards wired to subsets | https://www.symvibe.com/docs/orchestrator-cards | `spawnOrchestrator` (`board.ts:2408`), orchestrator nodes + wires | ✅ | high | — |
| Delegation edges / task assignment | https://deska.dev/tasks | `delegate` (`board.ts:2069`, `main.rs`), `protocol.rs` `Delegation`/`Result`; `CANVAS_RESULT:` resolves edge with changed-file count | ✅ | core | — |
| Handoff (task → fresh console) | https://www.symvibe.com/docs/handoffs | `handoff` = delegation carrying a brief (`board.ts:2081-2111`) | ✅ | med | — |
| Forwards (result digest pipelines) | https://www.symvibe.com/docs/handoffs | delegation `Result` propagates; no digest window/chaining beyond handoff | 🟡 | med | P1 |
| Inbox: needs-you / working / waiting | https://deska.dev/inbox | `InboxPanel.tsx` (approvals + waiting + in-flight delegations) | ✅ | high | — |
| Delegation history / replay | — | `HistoryPanel.tsx`, `store.rs` `delegations` | ✅ | med | — |
| Mission/chain-of-command map | https://www.symvibe.com/docs/mission-map | `MissionStrip.tsx` | 🟡 | low | P2 |
| Loops (recurring/idle/match triggers) | https://www.symvibe.com/docs/loops | `LoopsPanel.tsx`, `store.rs` loops (interval/idle/match) | ✅ | med | — |
| Self-retiring loop goals | https://www.symvibe.com/docs/loops | triggers exist; no goal-met exit check found | 🟡 | low | P2 |
| Automations (saved guardrailed runs) | https://deska.dev/automations | `AutomationsPanel.tsx`, `store.rs` automations (`idle_secs`, `on_approval`, `interval_secs`) | ✅ | med | — |
| Automation run history/analytics | https://deska.dev/automations | `automation_ran` (`store.rs:929-939`) stamps only `last_run_at`/`next_run_at` — no per-run rows, so no timeline/success-rate possible | 🟡 | low | P2 |
| Team/role grouping | https://www.symvibe.com/docs/teams | `TeamBuilder.tsx`, orchestrator group targets (PR #119 `b540cb4`) | ✅ | med | — |
| Dex sees/acts on panels (toolbox) | https://deska.dev/ask-deska | Dex is a board-local command parser, not an LLM with panel awareness | 🟡 | med | P2 |
| Hosted planner fallback | https://www.symvibe.com/docs/orders | none — fully local parser (by design, local-first) | ❌ | low | P2 |
| Dex Tickets / shared board | https://deska.dev/teams | `DevTicketsPanel.tsx` local; no team-keyed shared board | 🟡 | low | P2 |
| Issue-tracker integration | https://deska.dev/issues | `GitHubPanel.tsx` PR+issue panels via `/api/github` proxy; no Linear/GitLab/Jira | 🟡 | med | P1 |

## 4. Notes / Obsidian / vault

| Feature | Source evidence | Repo evidence | Status | Beta impact | Priority |
|---|---|---|---|---|---|
| Obsidian-style vault browser | https://deska.dev/notes · https://www.symvibe.com/docs/markdown | `VaultPanel.tsx:489` (vault browser), `vault.rs` `discover()`:73 + `register()`:111 (detects real Obsidian configs), `vaultWrite`/`vaultSearch` | ✅ | high | — |
| Vault read/write/edit | https://www.symvibe.com/docs/markdown | `vault_write` save (`VaultPanel.tsx:427-481`), file tree, bookmarks, recents, graph view (`VaultPanel.tsx:173`) | ✅ | high | — |
| Kanban notes | https://www.symvibe.com/docs/notes | `NotesPanel.tsx`, `notes` table `store.rs:217-253` (cols, pos, due) | ✅ | med | — |
| Markdown nodes on canvas | — | `MdNode.tsx`, `noteView.tsx` | ✅ | med | — |
| Live .md cards re-reading disk | https://www.symvibe.com/docs/files | memory/md nodes render saved text; live disk re-read not confirmed | 🟡 | low | P2 |
| Checklists / to-do | https://www.symvibe.com/docs/notes | vault Reading view renders `- [ ]`/`- [x]` tasks and toggling writes back via `vaultWrite` (`noteView.tsx:344-355`, `VaultPanel.tsx:1266-1270`); kanban notes cover workflow | ✅ | low | — |
| Calendar | https://www.symvibe.com/docs/notes | `CalendarPanel.tsx`, notes `due` column | ✅ | low | — |
| Sticky notes / text boxes | https://www.symvibe.com/docs/notes | `ShapeNode.tsx` shapes + MdNode | 🟡 | low | P2 |
| File explorer (repo) | https://deska.dev/canvas | `RepoExplorerPanel.tsx`; PR #119 adds `FilesPanel.tsx` (browse/preview, separated from Obsidian vault) | ✅ (+PR) | med | — |
| Code editor | https://deska.dev/editor | PR #119: `CodeEditorSurface.tsx`, `codeLanguage.ts`; main: none | 🟡 (PR) | med | P1 |
| Wiki-link graph | https://www.symvibe.com/docs/markdown | `GraphView` parses `[[links]]` and `[text](file.md)`, resolves them against vault entries (`VaultPanel.tsx:96-119`) | ✅ | low | — |

## 5. Artifacts

| Feature | Source evidence | Repo evidence | Status | Beta impact | Priority |
|---|---|---|---|---|---|
| Artifact records per agent | https://deska.dev/artifacts | `artifacts` table (`store.rs:236`), `artifact_created` (`orchestrate.rs:730`), `ArtifactsPanel.tsx` | ✅ | high | — |
| Artifact gallery/panel | https://deska.dev/artifacts | `ArtifactsPanel.tsx` | ✅ | med | — |
| Share/publish link | https://deska.dev/publishing | `share.rs` — `/api/share` + `/share/{id}` (16-hex ids, size-capped, PDF-oriented), `GeneratePdfMenu.tsx` | 🟡 | med | P1 |
| Version history + restore | https://deska.dev/artifacts | rows keyed by id; no per-artifact version stack | ❌ | med | P1 |
| Element/line comments → task feedback | https://deska.dev/artifacts | — | ❌ | low | P2 |
| Responsive preview widths | https://deska.dev/artifacts | — | ❌ | low | P2 |
| Documents/diagrams studio (agent-generated) | https://www.symvibe.com/docs/documents | `StudioPanel.tsx`, `DigestPanel.tsx` (session digest, studio doc captures) | 🟡 | med | P1 |
| Local draft persistence | — | PR #119: `lib/artifactDraft.ts` (draft key scoped to canvas+board) | 🟡 (PR) | low | — |
| Web tiles / embedded browser | https://deska.dev/browser · https://www.symvibe.com/docs/web-tiles | `WebLauncher.tsx`; no auto-preview wiring, no inspector | 🟡 | med | P1 |

## 6. Memory & persistence

| Feature | Source evidence | Repo evidence | Status | Beta impact | Priority |
|---|---|---|---|---|---|
| Scoped project memory injected into agents | https://www.symvibe.com/docs/memory | `.canvas/memory.md` per repo+workspace scope, injected as `CANVAS_MEMORY` (`orchestrate.rs:485-496`, `main.rs:655,883`), `MemoryPanel.tsx` | ✅ | high | — |
| Memory cards placed on canvas | https://www.symvibe.com/docs/memory | `memoryCards` (`board.ts:449,1516,2163`, `SnapshotMemoryCard`); PR #119: place on canvas (`4fff914`), wires to target consoles (`15799ef`), group targets (`b540cb4`) | ✅ (+PR) | high | — |
| Memory → Obsidian export | https://deska.dev/notes | PR #119: linked-card export to vault (`fe33762`, test `e2e`) | 🟡 (PR) | med | P1 |
| Memory scans (agent-proposed facts) | https://www.symvibe.com/docs/memory | manual `memoryWrite`; no scan/proposal flow | ❌ | med | P2 |
| Dex/thread history persistence | https://www.symvibe.com/docs/command-bar | Dex thread kept client-side in `localStorage` (last ~60 lines, `board.ts:329-341`); board snapshot in SQLite — thread not restorable from the daemon DB alone | 🟡 | med | P1 |
| Per-turn undo / pre-turn restore | https://deska.dev/approvals | — | ❌ | med | P2 |
| Live-agent reattach across daemon restart | https://deska.dev/tasks | ROADMAP Stage 2 explicitly "next": `mark_all_exited` on boot (`main.rs`); transcripts survive, PTYs don't | ❌ | high | P0 |
| Voice orders / dictation / TTS | https://www.symvibe.com/docs/voice · https://deska.dev/docs/voice | — | ❌ | low | P2 |
| Mobile / remote access | https://deska.dev/mobile | stubs only: `Topbar.tsx:321-322` ("Cloud box", "Phone — soon") | ❌ | see open questions | — |
| Diff review of agent edits | https://deska.dev/source-control | `SourceControlPanel.tsx`; per-delegation changed-file counts via `CANVAS_RESULT:` | 🟡 | med | P1 |
| Marketplace (panels/themes/skills) | https://deska.dev/panels · /skills · /themes | — | ❌ | low | P2 |
| MCP server management | https://deska.dev/mcp | none found | ❌ | low | P2 |
| Command palette | https://deska.dev/command-palette | `CommandPalette.tsx` | ✅ | med | — |

---

## Open questions (decisions deferred to end of phase — not implemented)

Per the audit request, these are **deliberately left as questions**, not work items:

1. **Cloud computers / remote access** — Deska sells always-on cloud boxes; Symvibe explicitly refuses them. Agent Canvas has UI stubs (`Topbar.tsx` "Cloud box", "Phone"). Does the beta stay strictly local, or is a remote-runner on the roadmap?
2. **Branding / name / logo** — "Agent Canvas" is the working name (`index.html` title; Tauri `productName` is just "Canvas"). Symvibe itself was renamed from Hypervibe (its data folder still says `Hypervibe`). Rename now or after beta?
3. **Public web / marketing site** — No landing site in the repo. Needed for beta distribution or deferred?
4. **Multiplayer / Teams** — Both competitors ship or sell team features. In or out of beta scope?

## Limits & caveats

- **External sources crawled 2026-11-30.** Deska docs lack a changelog (version refs "Deska 2.0" / desktop 2.1.0); Symvibe docs are versioned 1.0.46 while its changelog reaches 1.1.4 — several Symvibe features (per-agent worktrees, agent teams) are changelog-documented only and marked accordingly.
- **PR #119 is a 129-commit stack**, not a single fix; rows marked "(PR)" exist only on that branch and are not on `main`.
- **"Not verified" cells** mean the docs claim could not be mapped to code within this audit's depth — not proof of absence.
- Post-publish, six automated-review flags were triaged and the rows corrected (undo, alignment snap, checklists, wiki-link graph, Dex thread storage, automation history): all were real corrections of understated or misstated evidence.
- No manual E2E was run for this audit (per the request's "no hagas E2E"). However, the PR's automatic CI did run the repo's e2e suite and is green 7/7 (canvasd, web, tauri-ubuntu, tauri-macos, canvasd-windows-check, e2e, Devin Review). Status is from code and docs, not runtime behavior verified by this audit.

---

## Obsidian note (copy-paste)

```markdown
# Agent Canvas — beta readiness (2026-11-30)

Audit: Agent Canvas vs Deska (deska.dev) + Symvibe (symvibe.com).
Full matrix: `docs/product/AGENT-CANVAS-READINESS-AUDIT.md` (PR pending).

## Solid (implemented)
- Local-first canvasd daemon (127.0.0.1 + per-launch token), SQLite `.canvas/canvas.db`
- Real PTY per agent + per-agent git worktrees, live xterm terminals
- Permission ladder (supervised→full), supervised input gate, destructive gate
- Dex command bar: natural-language multi-spawn, orchestrator cards, delegation edges
- Agents self-orchestrate via canvasctl control socket
- Obsidian vault browser with auto-discovery, read/write/search/graph, `[[wiki-link]]` graph and Markdown checklists
- Kanban notes + calendar + markdown/shape nodes
- Memory: `.canvas/memory.md` injected as CANVAS_MEMORY; memory cards on canvas (PR #119 adds wires to consoles + Obsidian export)
- Automations + loops; Inbox; delegation history/replay

## Gaps that matter for beta (P0–P1)
- Live-agent reattach across daemon restart (ROADMAP Stage 2) — P0
- Per-provider session resume on reopen — lands in PR #119 (cli_session) — P0
- Per-CLI status parsers (today: generic tail-scan) — P1
- Usage/token gauges (today: output_bytes only) — P1
- Artifact versioning, per-element comments, publish-with-audiences — P1/P2
- Issue trackers beyond GitHub; forwards/digest pipelines — P1/P2
- Dex thread history persists only in browser localStorage (~60 lines) — P1
- Forwards digest chains; self-retiring loop goals; agent memory scans — P2

## Not present (by design or deferred)
- Voice/dictation, mobile/remote access, multiplayer, marketplace, MCP catalog
- Cloud + branding/name/web site → open questions, decide at end of phase

## Source caveats
- Deska docs have no changelog; Symvibe docs (1.0.46) lag its changelog (1.1.4).
- PR #119 = 129-commit stack; "(PR)" rows aren't on main yet.
- Sources retrieved 2026-11-30; no E2E run — code/docs evidence only.
```
