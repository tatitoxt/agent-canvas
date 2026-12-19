# Wire Protocol

One websocket carries everything between a client and canvasd
(`GET /ws` on `127.0.0.1:4242` by default):

- **JSON text frames** — control messages. Client → daemon: `ClientMsg`
  (tagged `cmd`, snake_case). Daemon → client: `ServerMsg` (tagged `type`,
  snake_case). Schemas live in `crates/canvasd/src/protocol.rs`.
- **Binary frames** — PTY bytes, daemon → client only. Frame layout:
  `u8 agent_id_len | agent_id | payload` (`encode_pty_frame` /
  `decode_pty_frame`). Client writes PTY input as base64 JSON instead.

The first client frame must be `{"cmd":"authenticate","token":"…"}`.
Only after that credential validates does the daemon send `snapshot` with the
full board state and stream live events; no board data crosses an
unauthenticated socket. `?token=` on `/ws` is still accepted for one release
as a legacy upgrade path, but clients must not send it: URLs leak into proxy
logs, browser history and diagnostics. REST auth remains
`Authorization: Bearer` on `/api/*`.

### Token scopes

Every credential resolves to a scope at connect/request time:

- **`operator`** — full control: every `ClientMsg`, PTY input, and every
  `/api/*` endpoint.
- **`observer`** — read-only: receives the snapshot and live board event
  stream, may send read-only commands (`vault_list`, `vault_read`,
  `vault_peek`, `vault_asset`, `vault_graph`, `vault_search`,
  `vault_discover`, `repo_tree`, `repo_read`, `digest`, `studio_doc`,
  `memory_read`, `memory_cards_read`, `transcript`, `diff_detail`) and call
  ordinary `GET`/`HEAD` API endpoints. Mutate-type commands and PTY input are
  rejected with `error: "forbidden: observer tokens are read-only"`;
  non-GET API calls answer `403`. Token inventory, network pairing hints and
  `/api/github/*` are operator-only even though they are GET routes.
  Bot-launched task terminals are marked `private`: observers still see the agent card/status, but their PTY
  scrollback, live output, output-derived activity lines, held approval
  lines, artifacts, delegation instructions/results, session-digest excerpts
  and transcripts stay operator-only because bot instructions can contain
  private context. Durable conversation-thread events are operator-only even
  on non-private agents because operator inputs can contain sensitive context.
  Digest and Studio responses are requester-scoped.

The per-launch token printed at startup (`CANVASD_TOKEN=…`) is a bootstrap
`operator` credential: it is not store-backed, never expires, cannot be
revoked, and dies with its daemon — a restart mints a fresh one. Agent PTYs
do not receive this credential: canvasd issues each terminal an in-memory
agent-bound token. Agent tokens authenticate only a small self-orchestration
surface (`spawn_agent`, `delegate`, `artifact_create`, scoped `plan_tasks`
operations plus snapshot reads), cannot approve or write terminal input,
cannot use operator file/admin/control commands, cannot make Plan-DAG review
or autonomy decisions, inherit at most the parent permission for child spawns,
and are revoked when the terminal exits. Additional operator/observer tokens live in
the `tokens` table of `.canvas/board.db` with
`scope`/`created_at`/`expires_at`/`revoked`; expired or revoked tokens are
rejected when presented on `/ws` (legacy query auth answers `401`; first-frame
auth closes the socket) and on REST (`401`), and live `/ws`
sockets are re-validated every few seconds so a dead credential cannot
keep a connection alive. Mint and revoke via `POST /api/tokens` and
`POST /api/tokens/revoke` (operator-only; `ttl_secs` ≤ 315360000).
`/api/github/*` is operator-only even for reads — it rides the operator's
`gh` credentials.

## Client → daemon (`ClientMsg`)

### Bootstrap

| cmd            | Fields  | Effect |
|----------------|---------|--------|
| `authenticate` | `token` | First control frame on `/ws`; authenticates the socket with an operator or scoped token. Sending it again after authentication is an error. |

### Agents & terminals

| cmd                 | Fields                                              | Effect |
|---------------------|-----------------------------------------------------|--------|
| `spawn_agent`       | `name`, `command`, `cwd`, `workspace_id?`, `permission?`, `board_id?`, `account_id?`, `initial_input?`, `plan_task_id?`, `bot_task_id?`, `bot?`, `bot_ticket?` | New worktree + PTY. `permission`: `supervised` (default) \| `auto_accept` \| `auto` \| `full`. `initial_input` is typed a few seconds after spawn (Enter appended). A missing `account_id` fails closed instead of silently using the default sign-in. Conservative explicit model invocations (`<cli> --model <id>` or `--model=<id>`, with no other arguments) keep their provider session adapter; because neither a model nor a named account is portable across providers, either selection disables cross-provider CLI fallback rather than silently changing identity or model. Operator-only `plan_task_id` validates a ready `todo` task, pins the spawn to its board/workspace scope, derives a `canvasctl` launch prompt from SQLite (with `initial_input` appended as extra operator instructions), and claims the task for the spawned agent as soon as registration succeeds; chain fallbacks move that assignment to the replacement agent, while a startup death with no live fallback returns the task to `todo` unassigned. Clients should send this field only when the snapshot advertises `plan_task_launch`. Operator-only atomic bot launches send `bot`/`bot_ticket` with `bot_task_id` when the snapshot advertises `bot_atomic_launch`; the daemon reserves inside the spawn worker instead of relying on a separate client RPC. |
| `pty_input`         | `agent_id`, `data` (base64)                          | Bytes → PTY. In `supervised` mode the payload is stashed until `approve_input`. |
| `pty_resize`        | `agent_id`, `cols`, `rows`                           | Real `TIOCSWINSZ`. |
| `kill_agent`        | `agent_id`                                           | Terminate the child. |
| `confirm_destructive` | `agent_id`, `action`                               | Destructive-action gate — never triggered by text inside a prompt. |
| `approve_input`     | `agent_id`                                           | Write the supervised mode's stashed input (one pending per agent). |
| `deny_input`        | `agent_id`                                           | Drop the stashed input. |
| `decide_acp_permission` | `agent_id`, `permission_id`, `option_id`, `kind` | Operator-only answer to one pending structured ACP permission request. `kind` is `allow_once`/`allow_always`/`reject_once`/`reject_always`; the daemon validates both the exact advertised option id and kind before responding and never falls back to position or a broader grant. Requires snapshot feature `acp_permission_bridge`. |
| `cancel_acp_permission` | `agent_id`, `permission_id` | Operator-only cancellation of the whole provider turn holding that pending permission. This is the fail-closed denial path when the advertised options do not include the rejection shape the operator wants. |
| `transcript`        | `agent_id`                                           | Replay a dead agent's saved transcript as binary PTY frames. |
| `diff_detail`       | `agent_id`                                           | Full unified diff of uncommitted worktree changes. |
| `git_push`          | `agent_id`                                           | Push the worktree branch to origin. |
| `move_node`         | `agent_id`, `x`, `y`                                 | Persist canvas position (drag end). |

### Boards, workspaces, nodes

| cmd               | Fields                          | Effect |
|-------------------|---------------------------------|--------|
| `create_workspace`| `name`, `repo`, `board_id?`     | Project container — agents spawn in its repo. |
| `delete_workspace`| `workspace_id`                  | Refused while live agents remain; dead ones detach onto the canvas. |
| `create_board`    | `name`                          | New canvas ("Space"). |
| `rename_board`    | `board_id`, `name`              | |
| `delete_board`    | `board_id`                      | Refused while it holds nodes. |
| `move_to_board`   | `node_id`, `board_id`           | Agent or workspace → another board. |
| `rename_node`     | `node_id`, `name`               | |

### Delegation

| cmd        | Fields                                                                 | Effect |
|------------|------------------------------------------------------------------------|--------|
| `delegate` | `from`, `name`, `command`, `task`, `cwd`, `workspace_id?`, `permission?`, `account_id?`, `board_id?` | Spawn the child **as the edge**: `from` (agent id or `"orchestrator"`) is the delegator, `task` is typed into the child PTY. The child's permission is clamped to the parent's. `board_id` overrides the delegator's board (for non-agent delegators). |

The child's report comes back as a `CANVAS_RESULT: <text>` PTY line →
`result` event + the edge resolves.

### Local bots and durable run executions

`bots` is an operator-only envelope (`board`, `action`) for local bot profiles,
reminder occurrences and durable run executions. Profiles are stored in SQLite
and frozen into each run snapshot, so editing a bot does not rewrite the audit
of work already launched. Bot instructions and memory are prompt context, not
credentials; connector access remains mediated by explicit grants. A profile
may also pin `account_id` and `model`. The account must already exist and
belong to the bot's CLI; deleting it later makes save/reserve fail closed
instead of using the machine default sign-in. Claude/Codex models use the same
conservative id grammar as explicit `<cli> --model <id>` launches and are
frozen into the run profile with the account.

`reserve` is transactional before process launch. Current operator clients do
not send it as a separate pre-launch RPC when `bot_atomic_launch` is
advertised: they include the frozen bot profile, reminder ticket and
`bot_task_id` directly in `spawn_agent`, and the daemon/native orchestrator
performs the same reserve validation inside the spawn worker immediately
before launch setup. This closes the client-disconnect gap that could strand a
reservation for work nobody started. The legacy `reserve` + spawn sequence
remains accepted for older clients.

Schema v34 stores each execution with a server-generated `execution_id`, the
panel/task correlation `task_id`, opaque `run`, frozen profile, `origin`
(`manual` or `reminder`), `dedupe_key`, lifecycle `state`, optional `agent_id`,
`thread_id`, timestamps, transport `error`, an internal release reconciliation
marker, an operator `reviewed_at` resolution timestamp and an internal
cancellation-intent marker. The panel task id is a
dedupe/correlation key, not the execution identity. Only one `reserved` or
`started` row may exist for a task or run name, while terminal rows remain as
audit history and do not block a later retry. A trusted spawn that names a bot
task fails closed when no matching execution can be linked; it never continues
as an unregistered bot process. If an atomic reservation itself is rejected —
for example because the bot changed or the same task is already active — the
spawn fails before launch without rewriting that existing execution.

Lifecycle states are transport truth, not success verdicts:

- `reserved` — recorded before launch, no agent linked yet.
- `started` — a supervised operator-owned spawn linked the execution. CLI
  fallback may replace `agent_id` without creating a second execution; the
  execution's `thread_id` follows the replacement conversation.
- `ended` — the linked process ended. This does **not** mean the task
  succeeded; review the conversation/worktree before retrying.
- `spawn_failed` — launch failed before any agent started. `release` moves an
  unlaunched reservation here; for an atomic launch that is already terminally
  failed it reconciles that exact row exactly once and may restore the consumed
  reminder ticket. Repeating the release is idempotent and does not erase the
  transport failure state.
- `interrupted` — the host restarted while the run was reserved or started.
  This is ambiguous and must be reviewed before retrying.
- `released` — the operator explicitly cancelled reserved or started work.
  Cancellation records operator intent before process teardown; a racing exit
  watcher cannot rewrite it as a natural `ended` result. Cancelled rows are
  already operator-reviewed and do not remain in Inbox.

`mark_reviewed` resolves one terminal execution (`ended`, `spawn_failed`,
`interrupted` or an already terminal `released` row) by its stable execution id.
Repeating it is idempotent; active
work cannot be hidden as a result. `cancel` is transport-owned rather than a
plain store mutation: the daemon/native shell records cancellation intent,
removes the linked process without consuming CLI fallback, then reconciles the
execution as `released` exactly once. Successful bot mutations broadcast a
payload-free `bots_changed` invalidation so every operator client refetches
through the authorized RPC and Inbox/badge count the same execution ids.

`list` still includes the legacy derived `status` field for older clients, but
clients should use durable `state` for execution history and live agent status
only while `state` is `started`. When `bot_runs_all_boards` is advertised,
`list_runs` returns up to the 100 newest durable run rows for each live board
in one round trip and includes each row's durable `board_id`; the board field
in the envelope is unused for that read. Older clients can keep the board-scoped
`list` fallback. Restoring a database snapshot marks active or reserved runs
`interrupted` and defers reminder due times by their full interval, so a
copied/restored board never fires bot work immediately.

### Plan-DAG tasks

`plan_tasks` is one envelope (`request_id`, `action`) for the durable task
graph stored in SQLite. `action` is internally tagged by `op`; schemas live in
`crates/canvasd/src/store/tasks.rs`.

| op | Fields | Effect |
|----|--------|--------|
| `list` | `board_id`, `state?`, `include_events?` | List tasks on a board, with dependency ids, blocked ids and readiness; `include_events` embeds ordered audit events for export without extra round trips. |
| `ready` | `board_id` | List `todo` tasks whose dependencies are all `done`. |
| `show` | `task_id` | Return one task plus its ordered audit events. |
| `propose` | `board_id`, `title`, `brief?`, `task_key?`, `depends_on?`, `workspace_id?`, `priority?`, `autonomy?` | Create a `proposed` task. `task_key` is the idempotency key inside its scope: workspace-scoped for workspace tasks, board-scoped otherwise. Retrying the same key in that scope with the same title, brief, workspace and priority returns the existing permanent numeric id, while a changed definition conflicts. Autonomy is mutable operator policy, so it is not part of that immutable retry identity. Dependency edges are operator-repairable graph truth: a keyed retry never replaces them, but every requested edge must already be present; additional operator-added edges are allowed. Dependencies accept numeric ids or task keys in the wire format, but they must already exist in the same scope; this keeps workspace graphs self-contained when the workspace moves boards. Because task keys may themselves be numeric, `canvasctl task propose --depends` treats bare values as keys and requires the explicit `id:N` prefix for numeric ids (`key:K` is also accepted). |
| `batch` | `board_id`, `tasks[]` | Atomically propose up to 100 drafts; dependency keys may refer to tasks created earlier or later in the same batch. Cycles abort the whole batch. |
| `start` | `task_id`, `agent_id?` | Move a ready `todo` task to `doing` and link its worker. Agent credentials always claim it for themselves. |
| `set_state` | `task_id`, `state`, `reason?` | Operator-only governance transition: accept `proposed → todo`, complete `review → done`, reject, send review back to `doing`, or reopen `rejected → todo`. Direct entry into `doing` uses `start`. |
| `set_autonomy` | `task_id`, `autonomy` | Operator-only bounded-autonomy policy. `yolo` approves the target and its executable upstream proposals; `stop_before` approves upstream work but leaves the boundary proposed. Tightening an unstarted `todo` task to `stop_before` restores its proposed gate. |
| `set_dependencies` | `task_id`, `depends_on`, `expected_depends_on?` | Operator-only atomic replacement of a non-terminal task's dependency edges. `depends_on` is required; an explicit empty array clears the edges. References resolve in the task's existing scope, duplicates collapse, cycles abort the transaction, and active downstream autonomy chains are re-evaluated so newly added upstream proposals follow the same gates. Graph editors should send `expected_depends_on` with the edges shown when editing began; the replacement then fails instead of clobbering a concurrent operator repair. Clients should require the snapshot feature `plan_task_dependency_cas` before relying on that guard because older daemons ignore the unknown field. |
| `add_dependencies` | `task_id`, `depends_on` | Operator-only union edit used when adding ordering hints: existing edges are preserved even if another operator edited them concurrently, while new references still undergo the same scope, cycle, terminal and autonomy-chain validation. Clients should use this only when the snapshot advertises `plan_task_dependency_edit`. |
| `note` | `task_id`, `body` | Append a durable progress note. |
| `ask` | `task_id`, `question` | Record a pending human question on a `doing` task. |
| `answer` | `task_id`, `answer` | Operator-only answer; clears the pending question and appends it to the audit log. |
| `finish` | `task_id`, `summary` | Finish a `doing` task after any pending question is answered. Ordinary `autonomy=review` work upstream of an active `yolo`/`stop_before` target moves directly to `done`, unless that target is blocked by rejected upstream work; explicit `yolo`/`stop_before` checkpoints still move to `review`. This skips only the deliverable review gate, never command approvals, connectors or other guardrails. |
| `attach` | `task_id`, `kind`, `title`, `path?`, `text?` | Create an artifact and link it as task evidence. `image`/`screenshot` paths are copied into the board database as binary evidence (PNG/JPEG/WebP/GIF, max 5 MiB); the original file may later be removed with its worktree. |

Task states are `proposed`, `todo`, `doing`, `review`, `done` and `rejected`.
Numeric ids are monotonic and permanent. Agent credentials may read and claim
ready work on their own board/workspace and may mutate only tasks assigned to
that authenticated agent; operators make review, rejection and autonomy
decisions. `canvasctl task …` is the PTY-facing client for this surface.
`canvasctl task export [--events] [--file F]` writes a deterministic
caller-visible JSON snapshot derived from SQLite; it is suitable for committing
or reviewing a plan, but it is never editable source truth. `canvasctl init`
installs the portable `.agents/skills/agent-canvas` and
`.claude/skills/agent-canvas` instructions without overwriting local edits
unless `--force` is explicit.

### Durable conversation threads

Schema v31 stores a stable `agent_threads` row per durable agent identity and
append-only `thread_events` rows keyed by monotonically increasing per-thread
`seq`. Threads are keyed to the agent id, not a PID, PTY lifetime or provider
process; respawning or resuming the same agent keeps the same `thread_id` and
event sequence, while an explicit fresh provider session archives the old
thread and opens a new active one whose `origin_thread_id` points back to it.
Snapshot `threads` carries metadata only and is restricted to operator
snapshots. Event bodies are paged on demand and are never imported from raw
terminal scrollback. Snapshots advertise `agent_threads` for the base read/clear
surface, `agent_thread_live` when tail reads plus `thread_changed`
invalidations are available, and `acp_prompt_input` when `coordinator_input`
understands explicit input modes.

| cmd | Fields | Effect |
|-----|--------|--------|
| `thread_events_read` | `request_id`, `agent_id`, `after_seq?`, `limit?`, `thread_id?`, `tail?` | Operator-only correlated read of thread metadata plus events with `seq > after_seq` (default limit 200, maximum 500). Omit `thread_id` for the active conversation or pass an archived thread id from snapshot metadata to inspect a bifurcation origin. Reconnecting clients can resume from the last sequence they saw. `tail: true` instead returns the newest page in ascending display order for live conversation views. |
| `thread_clear` | `request_id`, `agent_id` | Operator-only explicit deletion of every thread event belonging to that agent, including archived bifurcations. The stable thread identity survives; there is no automatic retention sweep. |

The first recorded event kinds are `system_input` (orchestration-created
initial input), `operator_input` (decoded coordinator text) and
`delivery_receipt` (the authoritative `written`/`held`/`denied`/`rejected`
outcome, correlated by `request_id` with `coordinator_input_receipts`), and
`approval` (the later operator decision for held input). Coordinator receipt
finalization and its thread events commit in one SQLite transaction, so a
reconnect cannot find a durable receipt whose conversation events were lost.
`coordinator_input` defaults to `input_mode: terminal_pty`. A structured ACP
agent requires `input_mode: prompt_text`; terminal agents reject prompt text and
ACP agents reject raw terminal keystrokes. Prompt text must be valid non-empty
UTF-8 and is passed to the provider without a synthetic Enter key. The durable
operator-input and receipt metadata record the input mode. Terminal output is
not represented as a model reply. `thread_changed` is an
operator-only metadata invalidation (`agent_id`) emitted after recorded thread
events change; clients page authoritative bodies through `thread_events_read`
rather than trusting terminal echo. `canvasctl thread show` reads the same
spine and `canvasctl thread clear AGENT --yes` erases all event history for
that agent's active and archived threads while preserving thread identity
metadata.

The structured ACP conversation contract adds four durable kinds. `model_message`
is complete assistant text aggregated from `AgentMessageChunk` values, grouped
by ACP `messageId` when present; streaming chunks are ephemeral and are not
stored one row at a time. `model_thought` is the corresponding optional
reasoning stream, marked for collapsed presentation. `tool_call` is the final
or latest per-turn state of one ACP tool call, keyed by `tool_call_id`, with
bounded title/name/location metadata and at most a small display preview of
structured content. `turn_status` records cancellation, provider errors,
missing text replies, or flood/overflow drops; a normal `end_turn` with a
complete model reply does not need a redundant status row. ACP user echoes are
ignored because `operator_input` is already recorded by the control plane.
Raw tool input/output is not durable thread truth; raw input in particular may
contain secrets and is never copied into metadata.

### Provider session adapters

Descriptor-backed provider agents serialize `session.capabilities` with their adapter.
The first contract is intentionally conservative: `input` is `terminal_pty`,
`output` is `terminal_scrollback`, and `restore` is one of `exact_session`,
`latest_in_worktree`, `provider_continuation`, or `none`. Claude Code uses a
host-generated exact session id; Codex and Gemini continue the latest provider
conversation scoped to the agent worktree, which clients must not present as
exact restoration. OpenCode declares only `provider_continuation` because its
continuation command does not prove which provider session will be selected.
Unknown or future adapter versions downgrade to `none`. A conservative
explicit model invocation remains bound to the same provider adapter, and the
provider-specific resume command preserves that model; invocations with extra
arguments stay unclassified instead of guessing. Until a provider exposes
stable structured events, terminal scrollback remains output transport and is
never promoted into a model-reply event. The explicit ACP transport is
the first exception: an ACP descriptor declares input `acp_prompt` and output
`structured_acp`. Once initialization classifies the provider, the strategy is
`acp-v1-restore` when it advertises stable v1 `session/resume` or
`session/load`; only then does an exact opaque session id declare
`exact_session`. Providers without either capability are `acp-v1-no-restore`
and keep restore `none`. Legacy unclassified `acp-v1` rows also keep restore
`none` until their next startup reclassifies them.

### ACP v1 probe and runtime

`canvasctl acp probe` is the first stable-v1 Agent Client Protocol adapter
surface. It launches an ACP agent over newline-delimited JSON-RPC stdio and
uses the official Rust ACP SDK for the wire protocol. The probe initializes
protocol version 1, creates or restores a session, sends one text prompt when
requested, records structured `session/update` payloads, and answers permission
requests by option `kind` rather than position. The command prints one JSON
report containing normalized capabilities, session id, updates, permission
decisions, stop reason, and a bounded stderr tail. Agent process lifecycle
(including wrapper-process cleanup) is owned by the SDK; `--cwd` is the ACP
session working directory sent on the wire, not a shell command resolver.

The probe is deliberately conservative: Canvas advertises no client filesystem
or terminal methods, `allow-once` never escalates to an `allow_always` option,
and explicit `load`/`resume` are attempted only when initialization advertises the
matching capability. `--restore auto` prefers `session/resume`, falls back to
`session/load`, and reports the actual mode in the JSON report. Example:

```sh
canvasctl acp probe --cmd "gemini --acp" --cwd . --prompt "Summarize this repo"
```

`canvasd::acp_runtime` is the long-lived runtime counterpart. One runtime owns
one stable-v1 ACP session behind a small command/event seam: callers queue a
prompt (at most one active prompt, because `session/prompt` has no correlation
id), cancel the active turn, resolve a pending permission by option id after verifying its exact
schema `kind`, or shut the session down. Events expose session startup, structured
`session/update` payloads, permission requests/resolutions, prompt completion,
fatal startup/runtime errors, and close state. Startup is bounded explicitly;
process lifecycle and restore replay routing remain owned by the official SDK.
Production respawn carries the durable opaque provider session id through an
auto restore attempt: prefer `session/resume`, fall back to `session/load`, and
never treat latest-in-worktree as exact restoration. `session/load` replay is
read outside the operator-turn projection, so Canvas does not duplicate history
it already owns. If neither capability exists, the runtime may start a new
provider session for availability, but it records a visible `turn_status`
fallback and the descriptor downgrades to `acp-v1-no-restore` instead of
claiming exact continuity. Permission requests are held for an operator decision rather than auto-approved,
with at most 32 unresolved requests and 16 unique options per request before
the session is treated as malicious or defective. Permission requests outside
an active turn are answered `cancelled`; prompt cancellation resolves every
pending permission as `cancelled` before the turn ends.

`canvasd::acp_projection` is the deep module between runtime events and the
thread contract. Its interface is one `AcpTurnProjection` per operator turn:
`apply` each structured `SessionUpdate`, then `finish` with the provider stop
reason/error to receive bounded durable event drafts. The implementation hides
message-id grouping, approximate first-visible ordering, tool-call merging,
replay-safe user-echo suppression, UTF-8-safe truncation, and hostile flood
limits (32 message or thought streams, 64 tool calls, 16 KiB per text stream,
2 KiB tool previews, 8 locations). `session/load` replay uses
`AcpTurnProjection::replay_only`, which tolerates replay shape but never emits
durable drafts; live turns prefer `session/resume` when the provider advertises
it. Drafts convert into transport-neutral `ThreadEventDraft` rows and are
appended through one SQLite transaction so a crash cannot expose half of a
model turn.

`canvasd::acp_conversation` is the next lifecycle seam above the runtime. One
dedicated thread owns a single current-thread tokio runtime and all long-lived
ACP sessions, so canvasd/Tauri control callers keep a synchronous,
non-blocking interface and never depend on the caller's async executor. Its
interface is deliberately small: start/stop a session by stable Canvas agent
identity, queue one prompt with optional coordinator `request_id`, cancel, or
forward an exact permission decision. The implementation hides per-runtime
command ordering, async acceptance acknowledgements, replay/update separation,
one-active-turn enforcement, projection ownership, and provider failure
cleanup. Output is high-level conversation events rather than wire JSON:
session startup, permission state, and `TurnCompleted` batches containing the
bounded durable drafts for exactly one operator turn. The control plane remains
responsible for operator-input persistence, receipt finalization, atomic SQLite
insertion, and `thread_changed` invalidation.

Board agents can now opt into that service explicitly with a command of the
form `acp:<agent command>` (for example `acp:gemini --acp`). This is still an
experimental transport, not automatic provider selection. The first launch
starts a fresh stable-v1 provider session; respawn/resume of the same Canvas
node reuses the durable opaque provider session id and prefers exact
`session/resume` over replayed `session/load`. Every intentional replacement
first persists an unclassified empty ACP adapter row before the asynchronous
provider runtime starts, so even a very fast provider cannot have its exact
classification overwritten by startup bookkeeping. An explicit fresh session
then starts a new provider conversation and forks the durable Canvas thread; a
failed launch cannot resurrect the superseded provider reference.
Terminal scrollback is absent by design, and structured replies are written
only by the single process control-plane consumer. Operator chat/steering uses
`prompt_text`; the raw PTY writer is disabled.

ACP permission requests bridge into the Canvas approval policy instead of being
auto-approved or silently rejected. The control plane keeps a bounded in-memory
queue per live session, exposes exact provider-advertised options in operator
snapshots/events, and reconnecting operator clients rebuild the same pending
state. Approval UI chooses an exact `option_id` plus schema `kind`; the backend
revalidates both against the live request before answering the provider.
`allow_once` never widens into `allow_always`, terminal `approve_input` /
`deny_input` remain PTY-only, observer tokens cannot mutate either surface, and
agent credentials cannot approve themselves or another agent. Bulk terminal
approval actions never mass-decide structured permission requests. Requests
hold the provider turn until the operator decides, the operator cancels the
turn, or the session closes. Raw tool input may be shown transiently to help
the operator decide, but it is bounded, stripped from observer/agent snapshots
and events, and is not persisted as thread truth; durable `approval`
thread rows record only the request title, option metadata, and resolution.
If the daemon disappears while a permission is still operator-pending, startup
reconciliation appends an explicit `interrupted` resolution (`interrupted_by:
daemon_restart`) rather than silently deleting or rewriting the original
request. Permission ids are runtime-local, so reconciliation only pairs a
resolution that occurs after its matching request inside the same thread.

Conversation fork always copies the source agent's git-visible worktree into
a fresh agent, but has two explicitly reported conversation modes. At the
latest finished turn of a live `acp:` v1 runtime whose provider advertises
`sessionCapabilities.fork`, and whose live provider session id still matches
the durable session descriptor, canvasd first performs a pre-registration
`session/fork` into the copied worktree and then validates that the returned
provider session can be resumed or loaded from a fresh adapter process. Only
after both steps succeed is the result reported as `fork_mode:
"provider_exact"`; a fork/validation failure fails the operation instead of
mislabeling seeded context. Before validating that boundary, canvasd holds
new ACP input on the source conversation; a just-completed turn also remains
ineligible until its projection is committed to the durable thread. The copied
boundary therefore cannot move after eligibility was checked. Provider-native
history copies the provider's full session state; the memory/setup exclusions
below apply only to the seed. That history belongs to the provider session and
is not replayed as old Canvas thread rows in the fork. Older checkpoints,
active turns, PTY agents, and providers without the capability use
`fork_mode: "context_seed"`: a bounded one-line prompt built only from
durable operator/model messages. Memory, setup envelopes, approvals, receipts
and tool internals are never copied into that seed, and optional terminal
scrollback is current output rather than checkpointed history. When the daemon
advertises `conversation_fork_before_seq`, `fork_conversation.before_seq` is an
immutable SQLite sequence cutoff: only events with `seq` lower than that bound
may seed the fork. Current clients pin the operator-selected finished-turn
checkpoint (or, for PTY threads without authoritative model output, an
operator-input boundary) before submit, so later source-thread activity cannot
silently enter a seeded fork. When the daemon advertises
`conversation_fork_checkpoint_event`, current clients also send
`checkpoint_event_id` for the selected durable operator/model row. That event
identity is authoritative: it must still exist in the active thread and must
match `before_seq`, so a fresh replacement thread cannot coincidentally satisfy
an old numeric checkpoint. If an explicit cutoff no longer contains any
seedable operator/model event (for example after the source thread is cleared
or replaced), the fork fails closed instead of inventing an empty checkpointed
seed. Older clients may omit `before_seq`/`checkpoint_event_id` and keep the
latest-tail or numeric-cutoff behavior; older daemons do not advertise
checkpoint pinning. A client that has a selected durable checkpoint must not
silently fall back to the weaker numeric-only request there; it should reject
locally and ask the operator to restart the daemon.

### Kanban notes, vault, memory, artifacts

| cmd               | Fields                                             | Effect |
|-------------------|----------------------------------------------------|--------|
| `note_upsert`     | `note_id?`, `board_id?`, `col`, `text`, `pos?`, `due?` | No id = create (pos auto); id = move/edit. `due` is `YYYY-MM-DD`. |
| `note_delete`     | `note_id`                                          | |
| `vault_list`      | `dir`                                              | List markdown under a vault dir. |
| `vault_read`      | `dir`, `path`                                      | Read one vault file. |
| `vault_peek`      | `dir`, `path`, `base_sha256?`                      | Read embed/pinned content; when the digest still matches disk, no full-content answer is sent. |
| `obsidian_bridge_install` | `dir`                                      | Install/update the Canvas Bridge plugin under the vault's `.obsidian/plugins`; never enables it silently. |
| `obsidian_bridge_status` | `dir`                                       | Read plugin heartbeat, active note, real metadata graph and recent command acknowledgements. |
| `obsidian_bridge_command` | `dir`, `id`, `command_type`, `path?`, `create?` | Queue a safe plugin command (`open_note`, `create_or_open_note`, `sync_now`) through the vault-local inbox. |
| `memory_read` / `memory_write` | `node_id` (, `text`)                    | `"main"` = board repo memory; a workspace id = that repo's memory. |
| `artifact_create` | `board_id?`, `agent_id?`, `kind`, `title`, `path?`, `text?` | Register an agent deliverable (`canvasctl artifact`). |
| `web_preview_capture` | `board_id?`, `url`, `width`, `height`, `request_id?` | Operator-only controlled-browser capture of one explicitly requested HTTP(S) preview. The daemon validates the viewport, rejects embedded URL credentials, uses an isolated temporary browser profile, writes bounded PNG evidence as a durable artifact, and replies only to the requester because diagnostics can expose local paths or page details. Requires snapshot feature `web_preview_capture`. |
| `artifact_delete` | `artifact_id`                                      | |
| `digest`          | —                                                  | Session digest markdown. |
| `studio_doc`      | `board_id?`                                        | Repo-as-dossier document. |

Large vault markdown uses authenticated HTTP side channels so multi-megabyte
UTF-8 bodies do not inflate or saturate control websocket frames:

- `POST /api/vault-write?dir=...&path=...` accepts the exact markdown body up
  to 64 MiB. Successful writes broadcast `vault_file_changed` metadata
  (`size`, `sha256`) instead of copying the full note to every socket.
- `GET /api/vault-read?dir=...&path=...` returns the exact markdown body up
  to 64 MiB plus an `x-canvas-vault-sha256` digest header. New clients use it
  for correlated reads and peeks when the snapshot advertises
  `vault_read_http`; older daemons keep the websocket fallback. Peeks may
  include `base_sha256=<digest>`; an unchanged note returns `204 No Content`
  instead of transferring the same markdown again.

### Accounts, automations, loops, board-wide control

| cmd                | Fields                                                        | Effect |
|--------------------|---------------------------------------------------------------|--------|
| `create_account`   | `cli`, `label`                                                | Named CLI sign-in; own config dir under `.canvas/accounts/`. |
| `delete_account`   | `account_id`                                                  | Existing agent rows are detached and future unscoped spawns use the machine default; a stale explicit account id is rejected closed. |
| `create_automation`| `name`, `prompt`, `command`, `workspace_id?`, `permission?`, `idle_secs?`, `on_approval?`, `interval_secs?`, `account_id?`, `model?` | Saved task: `idle_secs` = PTY silence before `needs_attention`; `on_approval`: `hold` (default) \| `deny`; `interval_secs` = recurring schedule. Optional `account_id` pins a same-provider named sign-in and optional `model` pins a conservative Claude/Codex model; both are stored separately from the base command and fail closed if the account disappears. |
| `run_automation`   | `automation_id`                                               | One run: spawn + inject prompt. |
| `delete_automation`| `automation_id`                                               | |
| `create_loop`      | `board_id`, `target`, `instruction`, `trigger`, `interval_secs?`, `pattern?` | Re-send instruction to a live console. `trigger`: `interval` \| `idle` \| `match` (PTY tail gains `pattern`). `target`: agent id or `"*"` for the board. |
| `delete_loop`      | `loop_id`                                                     | |
| `set_loop_enabled` | `loop_id`, `enabled`                                          | |
| `pause_all` / `resume_all` | `board_id?`                                        | SIGSTOP/SIGCONT every live agent — PTYs freeze mid-task, output buffers in the kernel. |

Automation occurrences are durable transport records in `automation_ticks`, not
success verdicts. A scheduled trigger is claimed transactionally before launch and
pre-linked to the chosen agent id; a manual run reserves `manual:<agent>` in the
same way. The receipt moves that exact row from `reserved` to `started`, or to
`spawn_failed` when launch fails before a valid execution. CLI fallback reassigns
the same occurrence instead of duplicating it. Final process exit records `ended`;
that only means the transport ended. A daemon/native restart marks unfinished
occurrences `interrupted`, while a reattached or explicitly continued replacement
reactivates its newest interrupted or transport-ended occurrence. Restoring a copy disables future
schedules/loops and interrupts unfinished occurrences. Pausing a schedule clears
future `next_run_at` but deliberately does not kill an execution already running.

## Daemon → client (`ServerMsg`)

Sent once at connect:

| type       | Fields |
|------------|--------|
| `snapshot` | `boards[]`, `agents[]`, `delegations[]`, `workspaces[]`, `layout` (node_id → `[x, y]`), `approvals` (agent_id → first held input/permission line), `acp_approvals[]` (exact pending structured permission requests), `automations[]`, `accounts[]`, `notes[]`, `artifacts[]`, `plan_tasks[]` when present, `threads[]` metadata for operators, `loops[]`, `repo_url` (normalized https origin, or null). |

Plan-DAG mutations also broadcast `plan_tasks_changed` with `board_id` and
the refreshed `tasks[]` for that board. Carrying the board graph keeps clients
convergent when completing one task unblocks several downstream tasks; read
operations and idempotent failures do not produce the event.

Live events:

| type                  | Fields                                                |
|-----------------------|--------------------------------------------------------|
| `spawned`             | `agent_id`, `name`, `command`, `permission`, `workspace_id?`, `board_id?` |
| `status`              | `agent_id`, `status` — `idle` \| `working` \| `waiting` \| `blocked` \| `done` \| `exited`; `source` — `process` \| `canvas` \| `heuristic` \| `hook` \| `stored` |
| `activity`            | `agent_id`, `line` — latest non-empty PTY line, ANSI-stripped (the node's live one-liner) |
| `usage`               | `agent_id`, `usage` (`input_tokens`, `output_tokens`) — token counts the CLI itself emitted; absent for CLIs that expose nothing parseable |
| `diff`                | `agent_id`, `files`, `paths[]`, `branch` — uncommitted worktree state (the node's diff badge) |
| `needs_approval`      | `agent_id`, `line` — a supervised agent's PTY input matched a destructive pattern and is held |
| `acp_permission_needed` | `request` — pending structured permission with `agent_id`, runtime-local `permission_id`, bounded title/detail and exact advertised `options[]` |
| `acp_permission_resolved` | `agent_id`, `permission_id`, `decision` — the provider runtime answered or cancelled that pending request |
| `acp_permission_decision_failed` | `agent_id`, `permission_id`, `pending`, `message` — an operator decision was not submitted; `pending` means retry is still possible |
| `needs_attention`     | `agent_id`, `reason` — an automation guardrail fired (idle past `idle_secs`, or gated input its policy denied) |
| `delegation`          | `edge_id`, `from`, `to`, `task` — new delegation edge    |
| `result`              | `edge_id`, `summary`, `files` — the child's `CANVAS_RESULT` line + changed-file count; resolves the edge |
| `diff_detail`         | `agent_id`, `diff` — `diff_detail` answer              |
| `thread_changed`      | `agent_id` — operator-only invalidation after durable conversation events change |
| `session_updated`     | `agent_id`, `session` — operator-only provider adapter/capability refresh after startup classification |
| `git_pushed`          | `agent_id`, `output`                                    |
| `workspace_created` / `workspace_deleted` | `workspace_id`, `name`, `repo`, `board_id?` / `workspace_id` |
| `board_created` / `board_renamed` / `board_deleted` | `board_id`, `name` |
| `board_moved` / `node_renamed` | `node_id`, `board_id` / `node_id`, `name`      |
| `account_created` / `account_deleted` | `account_id`, `cli`, `label` / `account_id`    |
| `note_upserted` / `note_deleted` | `note` / `note_id`                               |
| `artifact_created` / `artifact_deleted` | `artifact` / `artifact_id`                     |
| `web_preview_capture_result` | `request_id`, `url`, `success`, `artifact_id?`, `path?`, `width?`, `height?`, `byte_len?`, `error?` — requester-direct controlled-browser capture result; the durable artifact still replicates through `artifact_created` |
| `automation_saved` / `automation_deleted` | `automation` / `automation_id`                 |
| `loop_saved` / `loop_deleted` | `l` / `loop_id`                                        |
| `memory`              | `node_id`, `text` — `memory_read` answer                |
| `session_digest`      | `text` — `digest` answer                               |
| `studio_doc_md`       | `text` — `studio_doc` answer                           |
| `vault_listing` / `vault_file` | `dir`, `entries[]` / `path`, `text` — vault answers |
| `vault_peeked`        | `dir?`, `path`, `text`, `sha256?` — vault embed/pinned content plus the digest clients use for change validation |
| `vault_file_changed`  | `dir?`, `path`, `size`, `sha256` — lightweight invalidation after a large HTTP vault write; interested clients fetch the note themselves |
| `obsidian_bridge_installed` | `dir`, `version` — plugin files were installed/refreshed; the user still enables the plugin in Obsidian |
| `obsidian_bridge_status` | `dir`, `installed`, `version`, `state`, `graph`, `outbox` — official-app heartbeat/active note, metadata graph and recent acknowledgements |
| `obsidian_bridge_command_queued` | `dir`, `id`, `command_type`, `path?` — command was atomically queued for the plugin inbox |
| `error`               | `agent_id?`, `message` — also the reply for `pause_all`/`resume_all` ("paused N agents") |

## Per-CLI usage metering

`usage` events and `SnapshotAgent.usage` report only what the CLI itself
printed on its PTY — never estimates from byte counts or timing. Per CLI:

| CLI      | What is parsed                                                        | Honesty notes |
|----------|----------------------------------------------------------------------|---------------|
| any      | JSON lines with a `usage`/`stats` object carrying `input_tokens`/`prompt_tokens`/`output_tokens`/`completion_tokens` (e.g. `claude --output-format json`, `--output-format stream-json` transcripts) | exact, machine-readable |
| `codex`  | `tokens used: N` status/history lines                                 | cumulative count as printed |
| `gemini` | `input tokens`/`output tokens` stats lines (what `/stats` prints)     | only present after the CLI prints stats |
| `aider`  | `Tokens: X sent, Y received` per-turn lines                           | per-turn maxima, not session totals |
| `claude` | nothing beyond the JSON markers above — the interactive TUI does not print reliable counts | chip hidden |
| `opencode` | nothing parseable on the PTY stream                                | chip hidden |
| shells/unknown | nothing                                                        | chip hidden |

When a CLI exposes nothing parseable, no `usage` event fires and the card
shows no token chip. Costs are not estimated: pricing depends on the model
and account the daemon cannot see, so inventing a dollar figure would be
fictional. `output_bytes` remains what it always was — replay accounting,
not usage.

`working`, `waiting`, and `idle` currently use PTY activity and prompt-shape
heuristics. Idle-triggered loops observe the inferred `working → idle`
transition, so they can run while a CLI is still processing; use them with
that limitation in mind until native lifecycle hooks are available.

### Payload types

- `SnapshotAgent`: `agent_id`, `name`, `command`, `worktree`, `status`,
  `status_source` (`process`/`canvas`/`heuristic`/`hook`/`stored`),
  `permission`, `workspace_id`, `board_id`, `account_label`,
  `output_bytes` (PTY bytes captured to disk — usage metering).
- `SnapshotDelegation`: `edge_id`, `from`, `to`, `task`, `result`,
  `files`, `state`, `created_at`, `resolved_at` (ISO — the history panel
  replays the graph over time).
- `SnapshotWorkspace`: `workspace_id`, `name`, `repo`, `board_id`.
- `SnapshotBoard`: `board_id`, `name`.
- `SnapshotAccount`: `account_id`, `cli`, `label`.
- `SnapshotAutomation`: `id`, `name`, `prompt`, `command`, scheduling/guardrail fields, optional `account_id`, and optional `model`. At launch Canvas composes `<command> --model <model>` without rewriting the stored base command, so restore/fallback rules remain provider-exact.
- `SnapshotNote`: `note_id`, `board_id`, `col`, `text`, `pos`, `due?`.
- `SnapshotArtifact`: `artifact_id`, `board_id`, `agent_id`,
  `agent_name`, `kind`, `title`, `path`, `text`, `created_at`, `mime?`, `has_blob`.
  Blob bytes never ride in snapshots; clients fetch them lazily through `/api/artifact-asset` or the native `artifact_asset` command.
- `SnapshotAutomation`: `id`, `name`, `prompt`, `command`,
  `workspace_id`, `permission`, `idle_secs`, `on_approval`,
  `last_run_at`, `interval_secs`, `next_run_at`.
- `SnapshotLoop`: `loop_id`, `board_id`, `target`, `instruction`,
  `trigger`, `interval_secs`, `pattern`, `max_runs`, `run_count`,
  `enabled`, `last_fired_at`. New loops default to ten prompt attempts in the UI;
  `max_runs: null` keeps older saved loops unbounded. The final claimed run
  disables the loop atomically. A firing aimed at multiple agents counts once;
  prompts held for approval or denied by guardrails still consume the attempt
  cap. Failed PTY writes are reported to the operator and consume the attempt.

## HTTP surface

| Route                     | Auth                    | Purpose |
|---------------------------|-------------------------|---------|
| `GET /health`             | —                       | `{status, version}`. |
| `GET /ws`                 | first-frame `authenticate` | The channel above. Legacy `GET /ws?token=…` is accepted for one release. |
| `GET /api/github/{*rest}?…` | `Authorization: Bearer` | Proxies `api.github.com` via `gh api` when `gh` is installed (authenticated), `curl` otherwise. |
| `GET /api/artifact-asset?id=…` | `Authorization: Bearer` | Stream durable image evidence stored in the board database. Observer access follows the same private-bot hiding rules as artifact metadata; private artifacts answer 404 rather than leaking their existence. |
| `POST /api/share`         | `Authorization: Bearer` | Publish base64 artifact bytes (decoded cap 8 MB) → `{id, url}`. Lives only while the daemon runs. |
| `GET /share/{id}`         | — (loopback) / `?key=` or token (exposed) | On loopback the unguessable 16-hex id is the capability. When the daemon binds a non-loopback address (`CANVASD_HOST`), a credential is required: the per-share `?key=` embedded in the publish link, `?token=`, or `Authorization: Bearer` (any scope) — see [EXPOSING.md](EXPOSING.md). |
| `GET /api/export`         | `Authorization: Bearer` | Full board-state dump (boards, layout, agents, workspaces, delegations), `version: 1`. |
| `POST /api/tokens`        | `Authorization: Bearer` (operator) | Mint a scoped token. Body `{scope: "operator"\|"observer", ttl_secs?: int}` → `{token, scope, expires_at}`. |
| `GET /api/tokens`         | `Authorization: Bearer` (operator) | Inventory recent minted token rows, newest first, including `revoked` and currently-`active` state. Intended for revocation UX; callers must redact embedded credentials before display. |
| `POST /api/tokens/revoke` | `Authorization: Bearer` (operator) | Revoke a minted token. Body `{token}` → `{revoked: true}`. The launch token cannot be revoked. |
| `GET /api/network`        | `Authorization: Bearer` (operator) | Local pairing hints: bound host/port, exposed mode, LAN IPv4 and Tailscale IPv4 when detectable. Contains no credentials. |

Bound to a non-loopback address the daemon runs *exposed* (see
[EXPOSING.md](EXPOSING.md)): `/share/{id}` requires a token, CORS is
deny-by-default (`CANVASD_CORS_ORIGINS` allowlists origins), and `/ws`
connections are capped at `CANVASD_MAX_WS_CLIENTS` (default 32) on top of
the shared ingress rate limit.

In the Tauri shell these endpoints are native commands (`github_proxy`,
`share_create`, `export_state`) plus an embedded localhost server that
serves `/share/{id}` and `/api/export` on an ephemeral port — see
ARCHITECTURE.md.

## `canvasctl`

In-PTY helper (`crates/canvasd/src/bin/canvasctl.rs`). Shim-backed Unix
agent PTYs get `CANVAS_STATE_FILE` (plus `CANVAS_PORT` and
`CANVAS_AGENT_ID`); the runtime file is rewritten by each daemon boot with
the live port plus a fresh agent-bound token and is the credential source
canvasctl trusts. Direct PTYs — Windows and the Unix fallback path — receive
that agent-scoped `CANVAS_TOKEN` in the environment. In every case a process
inside a terminal can drive its own canvas within its agent identity:

| Command      | Effect |
|--------------|--------|
| `canvasctl agents`   | `agent_id  status  command  name` per agent (from the snapshot). |
| `canvasctl boards`   | `board_id  name` per board. |
| `canvasctl spawn --name N --cmd C [--cwd .] [--workspace W] [--board B]` | `spawn_agent`. |
| `canvasctl delegate --name N --cli C --task T [--cwd .] [--workspace W] [--permission P]` | `delegate` with `from = CANVAS_AGENT_ID` — must run inside an agent. |
| `canvasctl artifact --kind K --title T [--path P] [--text T]` | `artifact_create`. |
| `canvasctl task attach ID --kind screenshot --title T --path image.png` | Plan `attach`; copies PNG/JPEG/WebP/GIF evidence into the board database. |
| `canvasctl task finish ID --summary S [--attach image.png]` | Plan `finish`, then attach each image capture as durable task evidence. Repeat `--attach` or comma-separate paths. |

## Result contract

A delegated child reports by printing one line on its PTY:

```
CANVAS_RESULT: <one-line summary>
```

The daemon scans each PTY line's **last non-empty `\r`-segment** (real
terminal semantics — a prompt can't overwrite its way into a fake
result) and emits `result`, resolving the delegation edge with the
child's changed-file count.
