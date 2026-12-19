//! Versioned wire protocol between the web client and canvasd.
//!
//! Control channel: JSON text frames (`ClientMsg`/`ServerMsg`).
//! PTY output: binary frames — `[id_len:u8][agent_id:utf8][payload:bytes]`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum CoordinatorInputMode {
    /// Bytes are terminal keystrokes and may include control input.
    #[default]
    TerminalPty,
    /// Bytes are UTF-8 natural-language prompt text for a structured agent
    /// session. They must never be written to a PTY or have a synthetic Enter
    /// key appended by the control plane.
    PromptText,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CoordinatorInputRequest {
    pub request_id: String,
    pub canvas_id: String,
    pub board_id: String,
    pub agent_id: String,
    /// Standard base64-encoded input bytes interpreted according to
    /// `input_mode` and the target agent's transport capability.
    pub data: String,
    #[serde(default)]
    pub input_mode: CoordinatorInputMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordinatorInputStatus {
    /// Accepted into the PTY writer queue. The CLI may not have read it yet.
    Written,
    Held,
    Denied,
    Rejected,
    Unconfirmed,
}

#[derive(Debug, Clone, Serialize)]
pub struct CoordinatorInputReceipt {
    pub status: CoordinatorInputStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Durable receipt metadata. A pending request may have reached the PTY before the runtime stopped.
#[derive(Debug, Clone, Serialize)]
pub struct SnapshotCoordinatorInputReceipt {
    pub request_id: String,
    pub agent_id: String,
    pub board_id: String,
    pub status: String,
}

/// Wire-safe projection of one advertised ACP permission option. The backend
/// still revalidates `option_id` + `kind` against the live request before
/// answering the agent; clients never select by position or display name.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AcpPermissionOptionSnapshot {
    pub option_id: String,
    pub name: String,
    pub kind: crate::acp_runtime::AcpPermissionKind,
}

/// Pending structured-agent tool permission. Unlike terminal input approvals,
/// one ACP agent may have a small queue of concurrent permission requests;
/// `permission_id` is runtime-local and correlates decision/resolution events.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AcpPermissionRequestSnapshot {
    pub agent_id: String,
    pub permission_id: u64,
    pub session_id: String,
    pub tool_call_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub options: Vec<AcpPermissionOptionSnapshot>,
}

impl CoordinatorInputReceipt {
    pub fn rejected(message: impl Into<String>) -> Self {
        Self {
            status: CoordinatorInputStatus::Rejected,
            message: Some(message.into()),
        }
    }

    pub fn for_request(self, request: CoordinatorInputRequest) -> ServerMsg {
        ServerMsg::CoordinatorInputResult {
            request_id: request.request_id,
            agent_id: request.agent_id,
            receipt: self,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum ClientMsg {
    Bots {
        request_id: String,
        board: String,
        action: crate::store::bots::BotAction,
    },
    /// Durable Plan-DAG task operation. One envelope keeps the control seam
    /// small while the store module owns validation and state transitions.
    PlanTasks {
        request_id: String,
        action: crate::store::tasks::PlanTaskAction,
    },
    TaskBranches {
        request_id: String,
        workspace_id: Option<String>,
    },
    /// First control frame on an otherwise unauthenticated WebSocket. The
    /// daemon accepts the legacy `?token=` upgrade parameter for one release,
    /// but clients should authenticate in-band so the credential never enters
    /// the URL.
    Authenticate {
        token: String,
    },
    SpawnAgent {
        #[serde(default)]
        base_ref: Option<String>,
        name: String,
        /// Command to run inside the PTY, e.g. "claude" or "bash".
        command: String,
        /// Working directory inside the board's repository.
        cwd: String,
        /// Workspace container this agent belongs to (none = loose node).
        workspace_id: Option<String>,
        /// Permission ladder level: "supervised" | "auto_accept" | "auto" | "full".
        /// Unknown/None values normalize to "supervised" (most restrictive).
        permission: Option<String>,
        /// Canvas board this node lives on; None = the default "main" board.
        board_id: Option<String>,
        /// Named account profile this agent signs in as — two terminals of
        /// the same CLI can run different accounts side by side.
        account_id: Option<String>,
        /// Text typed into the PTY a few seconds after spawn (a "quick
        /// request" — Deska-style task given at spawn time, Enter appended).
        #[serde(default)]
        initial_input: Option<String>,
        /// Local bot task reservation this spawn belongs to. The daemon uses
        /// it only to correlate the run; it is never a capability by itself.
        #[serde(default)]
        bot_task_id: Option<String>,
        /// Operator-trusted bot profile for atomic reservation+launch. New
        /// clients send this instead of exposing a client-disconnect gap
        /// between the legacy reserve RPC and the spawn frame.
        #[serde(default)]
        bot: Option<crate::store::bots::Bot>,
        /// Consumed reminder ticket belonging to the atomic bot launch.
        #[serde(default)]
        bot_ticket: Option<String>,
        /// Ready Plan-DAG task this new agent should claim once its identity
        /// and worktree exist. Operator-only; the daemon derives the task
        /// brief and assignment instead of trusting client prompt text.
        #[serde(default)]
        plan_task_id: Option<i64>,
    },
    /// Explicitly continue a provider conversation for an exited agent when
    /// a verified adapter exists. The node/worktree identity is preserved.
    ResumeAgent {
        agent_id: String,
    },
    /// Start a new provider conversation in the same exited agent node and
    /// worktree, leaving its captured transcript intact.
    FreshAgentSession {
        agent_id: String,
    },
    /// Create a workspace container — user-defined project groupings that
    /// coexist spatially on the same canvas.
    CreateWorkspace {
        name: String,
        /// Absolute path to the repo this workspace runs agents in.
        repo: String,
        /// Board the workspace node appears on; None = "main".
        board_id: Option<String>,
    },
    /// Create a named board — a separate canvas with its own agents,
    /// workspaces and edges (Deska "Spaces").
    CreateBoard {
        name: String,
    },
    /// Move an agent or workspace node to another board.
    MoveToBoard {
        node_id: String,
        board_id: String,
    },
    /// Rename an agent or workspace node.
    RenameNode {
        node_id: String,
        name: String,
    },
    /// Set the ordered CLI fallback chain for a workspace. Spawned agents
    /// whose CLI dies at launch retry with the next entry automatically.
    SetAgentChain {
        workspace_id: String,
        chain: Vec<String>,
    },
    /// Change a live agent's permission level ("always allow" bumps
    /// supervised → auto so future commands stop asking).
    SetPermission {
        agent_id: String,
        permission: String,
    },
    /// Rename a board.
    RenameBoard {
        board_id: String,
        name: String,
    },
    /// Delete a board — refused while it still holds nodes.
    DeleteBoard {
        board_id: String,
    },
    /// Remove a delegation record (and its edge) from the board.
    DeleteDelegation {
        edge_id: String,
    },
    /// Create or update a kanban note: no id = create (pos auto),
    /// id = move/edit (col/text/pos replace).
    NoteUpsert {
        note_id: Option<String>,
        board_id: Option<String>,
        col: String,
        text: String,
        pos: Option<i64>,
        /// Optional due date (YYYY-MM-DD) — the calendar dimension.
        due: Option<String>,
    },
    /// Delete a kanban note.
    NoteDelete {
        note_id: String,
    },
    /// List markdown files under a vault directory (Obsidian-style vault).
    VaultList {
        dir: String,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// List the file tree of a repository/root directory — all file types,
    /// for the repo explorer panel. Same sandbox rules as the vault.
    RepoTree {
        dir: String,
    },
    /// Read a text file for the repo viewer — capped, binary rejected.
    RepoRead {
        dir: String,
        path: String,
    },
    /// Save edits to an existing text file under a registered repository.
    /// The base text is checked to avoid overwriting external changes.
    RepoWrite {
        dir: String,
        path: String,
        text: String,
        base_text: String,
    },
    /// Read one file from the vault.
    VaultRead {
        dir: String,
        path: String,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Read one file without making it "the open note" — powers `![[embeds]]`.
    VaultPeek {
        dir: String,
        path: String,
        /// Digest of the markdown copy the client already has. When it still
        /// matches disk, the daemon omits the full-content answer entirely.
        #[serde(default)]
        base_sha256: Option<String>,
    },
    /// Read a binary vault asset (image) as base64 — powers `![[image.png]]`.
    /// Allowed extensions only (png/jpg/jpeg/gif/webp/svg/ico), root-scoped.
    VaultAsset {
        dir: String,
        path: String,
    },
    /// Append markdown text to a vault file — Dex's "leave it in Obsidian"
    /// path. Creates the file (and parent dirs) when missing; the path is
    /// constrained to the vault root and must end in .md.
    VaultAppend {
        dir: String,
        path: String,
        text: String,
    },
    /// Overwrite a vault file with the given text — editing notes inside
    /// the app. Same constraints as vault_append (root-scoped, .md only,
    /// creates parent dirs).
    VaultWrite {
        dir: String,
        path: String,
        text: String,
        #[serde(default)]
        base_text: Option<String>,
        #[serde(default)]
        base_sha256: Option<String>,
        #[serde(default)]
        create_only: bool,
        #[serde(default)]
        recreate_missing: bool,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Write a binary file into the vault (base64 body) — OS drag & drop
    /// of attachments (images, pdfs, anything). Root-scoped, no `..`,
    /// 8 MiB decoded cap, name deduped with `-N` on collision.
    VaultWriteAsset {
        dir: String,
        path: String,
        data: String,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Delete a markdown file from the vault (root-scoped, .md only).
    VaultDelete {
        dir: String,
        path: String,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Rename/move a markdown file inside the vault (root-scoped, .md only).
    VaultRename {
        dir: String,
        path: String,
        new_path: String,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Build the whole-vault link graph (all notes + resolved links).
    VaultGraph {
        dir: String,
    },
    /// Full-text search across the vault's markdown files.
    VaultSearch {
        dir: String,
        query: String,
    },
    /// Discover Obsidian vaults registered on this machine — the native
    /// integration surface is obsidian.json plus `.obsidian/` folders.
    VaultDiscover,
    /// Register a directory as an Obsidian vault (creates `.obsidian/` and
    /// adds it to obsidian.json) so it opens from the real Obsidian app too.
    VaultRegister {
        dir: String,
    },
    /// Install or update the Canvas Bridge plugin inside an Obsidian vault.
    /// This writes only the plugin folder; enabling the plugin remains an
    /// explicit trust decision in Obsidian's settings UI.
    ObsidianBridgeInstall {
        dir: String,
    },
    /// Read plugin heartbeat, active note, real metadata graph and recent
    /// command acknowledgements for a vault.
    ObsidianBridgeStatus {
        dir: String,
    },
    /// Ask the plugin inside official Obsidian to run a safe vault command.
    ObsidianBridgeCommand {
        dir: String,
        id: String,
        command_type: String,
        #[serde(default)]
        path: Option<String>,
        #[serde(default)]
        create: bool,
    },
    /// Push an agent's worktree branch to origin (its committed work).
    GitPush {
        agent_id: String,
    },
    /// Run the ship pipeline for an agent worktree: commit dirty files when
    /// needed, push the branch, and optionally ensure a pull request exists.
    GitShip {
        agent_id: String,
        /// "commit" | "push" | "pr".
        target: String,
        #[serde(default)]
        message: Option<String>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        body: Option<String>,
        /// Optional exact dirty-file selection. Omitting it preserves the
        /// legacy stage-everything behavior; an empty list means do not commit
        /// dirty files while still allowing later ship stages.
        #[serde(default)]
        paths: Option<Vec<String>>,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Fork an agent's git-visible output into a fresh worktree/agent. This
    /// copies files and branch state only; it never claims to fork provider
    /// conversation state.
    ForkOutput {
        agent_id: String,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Fork a conversation by copying the worktree and seeding a fresh agent
    /// with operator-reviewed historical context. This is the explicit fallback
    /// when exact provider-session forking is unavailable; it never mutates or
    /// copies events into the original thread.
    ForkConversation {
        agent_id: String,
        #[serde(default)]
        goal: Option<String>,
        #[serde(default)]
        include_terminal: Option<bool>,
        /// Immutable durable sequence cutoff. Events with seq lower than this
        /// bound may seed the fork; omitting it preserves the latest-tail
        /// compatibility behavior for older clients.
        #[serde(default)]
        before_seq: Option<i64>,
        /// Optional durable event identity for the selected checkpoint. When
        /// present it is authoritative and must still exist in the active
        /// thread, preventing a replacement thread from satisfying a stale
        /// numeric cutoff by coincidence.
        #[serde(default)]
        checkpoint_event_id: Option<String>,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Register an artifact (an agent's deliverable — a report, plan,
    /// exported file). Agents emit these via canvasctl.
    ArtifactCreate {
        board_id: Option<String>,
        agent_id: Option<String>,
        kind: String,
        title: String,
        path: Option<String>,
        text: Option<String>,
    },
    /// Capture one operator-authorized web preview in an isolated controlled
    /// browser. This is operator-only because it spawns a browser and writes a
    /// local artifact file.
    WebPreviewCapture {
        board_id: Option<String>,
        url: String,
        width: u32,
        height: u32,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Remove an artifact.
    ArtifactDelete {
        artifact_id: String,
    },
    /// A digest of the agents on one board: status and transcript tail.
    Digest {
        board_id: Option<String>,
    },
    /// Build a "studio" document: repo materialized as a markdown dossier
    /// (tree + README + agents + notes + artifacts) — repo→material.
    StudioDoc {
        board_id: Option<String>,
    },
    /// Read a node's memory file — "main" is the board repo's memory,
    /// a workspace id reads that workspace's repo memory.
    MemoryRead {
        node_id: String,
    },
    /// Overwrite a node's memory file.
    MemoryWrite {
        node_id: String,
        text: String,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Read categorized project-memory cards for one repo/workspace scope.
    MemoryCardsRead {
        scope_id: String,
    },
    /// Replace the typed cards for one repo/workspace scope.
    MemoryCardsWrite {
        scope_id: String,
        cards: Vec<SnapshotMemoryCard>,
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Delete a workspace — refused while it holds live agents; dead
    /// agents are detached and stay on the canvas.
    DeleteWorkspace {
        workspace_id: String,
    },
    PtyInput {
        agent_id: String,
        /// Base64-encoded bytes to write to the PTY.
        data: String,
    },
    /// Authoritatively write coordinator-originated input with a durable
    /// request receipt, so reconnect retries cannot duplicate the write.
    CoordinatorInput(CoordinatorInputRequest),
    PtyResize {
        agent_id: String,
        cols: u16,
        rows: u16,
        #[serde(default)]
        request_id: Option<String>,
    },
    KillAgent {
        agent_id: String,
    },
    /// Destructive action gate: the backend only executes `kill` or cleanup
    /// when this is sent — never from text inside a prompt.
    ConfirmDestructive {
        agent_id: String,
        action: String,
    },
    /// Supervised-input gate: writes the stashed payload the operator just
    /// approved (the daemon holds one pending input per agent).
    ApproveInput {
        agent_id: String,
    },
    /// Drops the stashed payload — the agent never receives it.
    DenyInput {
        agent_id: String,
    },
    /// Operator decision for a structured ACP tool-permission request. The
    /// backend validates that the exact advertised option identity and kind
    /// are still pending before answering the agent.
    DecideAcpPermission {
        agent_id: String,
        permission_id: u64,
        option_id: String,
        kind: crate::acp_runtime::AcpPermissionKind,
    },
    /// Cancel the whole provider turn holding this permission. Used when the
    /// advertised option set does not include the denial shape the operator wants.
    CancelAcpPermission {
        agent_id: String,
        permission_id: u64,
    },
    /// Persist a node's canvas position (drag end).
    MoveNode {
        agent_id: String,
        x: f64,
        y: f64,
    },
    /// Spawn an agent AS a delegation edge: `from` is the delegating node id
    /// ("orchestrator" or an agent id). The edge carries `task` down and the
    /// child's `CANVAS_RESULT:` PTY line back as the Result event.
    Delegate {
        from: String,
        name: String,
        command: String,
        task: String,
        cwd: String,
        workspace_id: Option<String>,
        permission: Option<String>,
        account_id: Option<String>,
        /// Explicit target board — the child lands here instead of on the
        /// delegator's board (delegators that aren't agents, e.g. an
        /// orchestrator node, have no board row to inherit).
        board_id: Option<String>,
        /// Optional first input typed into the child's PTY after boot
        /// (e.g. a handoff brief) — the edge's `task` stays the short label.
        initial_input: Option<String>,
        /// Client-generated correlation id for an explicit spawn acknowledgement.
        #[serde(default)]
        request_id: Option<String>,
    },
    /// Register a named account for a CLI (e.g. a second Codex sign-in).
    /// The account gets its own config dir under .canvas/accounts/; `env`
    /// optionally overrides which env var points at it (for CLIs without
    /// a built-in config-dir key).
    CreateAccount {
        cli: String,
        label: String,
        env: Option<String>,
    },
    /// Remove a named account — existing agent rows are detached; stale explicit account ids fail closed.
    DeleteAccount {
        account_id: String,
    },
    /// Define an automation: a saved task that runs an agent with a prompt
    /// and guardrails (idle hang limit + approval policy).
    CreateAutomation {
        name: String,
        prompt: String,
        command: String,
        workspace_id: Option<String>,
        permission: Option<String>,
        /// Seconds of PTY silence before a `needs_attention` alert fires.
        idle_secs: Option<u64>,
        /// "hold" (default: wait for operator) or "deny" (drop gated input).
        on_approval: Option<String>,
        /// Re-run automatically every N seconds (schedule); null = manual.
        interval_secs: Option<u64>,
        /// Optional named CLI account. Stale ids fail closed at launch rather
        /// than falling back to the machine's default sign-in.
        #[serde(default)]
        account_id: Option<String>,
        /// Optional Claude/Codex model stored separately from the base CLI.
        #[serde(default)]
        model: Option<String>,
    },
    /// Run a saved automation once: spawns its agent and injects the prompt.
    RunAutomation {
        automation_id: String,
    },
    DeleteAutomation {
        automation_id: String,
    },
    /// Enable or pause an automation's repeating schedule.
    SetAutomationEnabled {
        automation_id: String,
        enabled: bool,
    },
    /// Define a loop: a saved instruction the daemon re-sends to a live
    /// console on a trigger — 'interval' (every interval_secs), 'idle'
    /// (when the agent finishes/goes idle) or 'match' (when the PTY tail
    /// gains `pattern`). `target` is an agent id or "*" for the board.
    CreateLoop {
        board_id: String,
        target: String,
        instruction: String,
        trigger: String,
        interval_secs: Option<u64>,
        pattern: Option<String>,
        max_runs: Option<u32>,
    },
    DeleteLoop {
        loop_id: String,
    },
    SetLoopEnabled {
        loop_id: String,
        enabled: bool,
    },
    /// Fire a loop's instruction immediately, regardless of its schedule.
    RunLoop {
        loop_id: String,
    },
    /// Pause/resume every live agent on a board — Symvibe's "pause all".
    /// Unix uses SIGSTOP/SIGCONT so output buffers in the kernel; Windows v1
    /// has no suspension primitive and reports zero signalled agents.
    PauseAll {
        board_id: Option<String>,
    },
    ResumeAll {
        board_id: Option<String>,
    },
    /// Re-launch an exited agent in its existing worktree with its saved
    /// command — the durable-session path after a daemon/app restart. The
    /// node keeps its id, layout, edges and transcript; only the PTY is new.
    RespawnAgent {
        agent_id: String,
    },
    /// Suspend or continue one live agent. Availability follows the
    /// authorization policy of the enclosing control transport.
    PauseAgent {
        agent_id: String,
    },
    ContinueAgent {
        agent_id: String,
    },
    /// Stream an agent's saved transcript back as PtyOutput frames — for
    /// reading dead agents' terminals after they exited or after a
    /// daemon restart.
    Transcript {
        agent_id: String,
    },
    /// Read the durable conversation spine for one agent. This is metadata
    /// and append-only operator/receipt events, never terminal scrollback.
    ThreadEventsRead {
        request_id: String,
        agent_id: String,
        after_seq: Option<i64>,
        limit: Option<usize>,
        /// Explicit archived/active thread to page. When absent, the agent's
        /// current active conversation is used.
        #[serde(default)]
        thread_id: Option<String>,
        /// Return the newest page in ascending display order instead of the
        /// first page after `after_seq`. Used by live views that need the tail.
        #[serde(default)]
        tail: bool,
    },
    /// Explicit operator-initiated history deletion. There is no automatic
    /// retention sweep; clearing is always a deliberate destructive action.
    ThreadClear {
        request_id: String,
        agent_id: String,
    },
    /// Full unified diff of the agent's uncommitted worktree changes.
    DiffDetail {
        agent_id: String,
    },
    /// Operator-only connector inventory for one board. Secret values are
    /// never included; the response is metadata, grants and recent audit rows.
    ConnectorList {
        request_id: String,
        board_id: Option<String>,
    },
    /// Connect a Slack workspace with an operator-supplied bot token. The
    /// token travels only over the authenticated local control channel and is
    /// stored in the connector secret store after Slack validates it.
    SlackConnect {
        request_id: String,
        label: String,
        token: String,
        board_id: Option<String>,
    },
    SlackDisconnect {
        request_id: String,
        connector_id: String,
        board_id: Option<String>,
    },
    SlackGrantCreate {
        request_id: String,
        connector_id: String,
        channel: String,
        holder_kind: String,
        holder_id: String,
        board_id: Option<String>,
        mode: String,
    },
    SlackGrantSetEnabled {
        request_id: String,
        grant_id: String,
        enabled: bool,
    },
    SlackGrantDelete {
        request_id: String,
        grant_id: String,
    },
    /// Post one Slack message. Operators may post directly; agent-scoped
    /// credentials require an enabled exact-holder grant for slack.post.
    SlackPost {
        request_id: String,
        connector_id: Option<String>,
        channel: String,
        text: String,
        board_id: Option<String>,
    },
}

impl ClientMsg {
    /// Whether this command mutates board state, spawns/kills/pauses a
    /// process, writes to a PTY or touches the filesystem. `observer`-scoped
    /// tokens may only send the read-only complement; the default for any
    /// variant not listed here is `true` so new commands stay operator-only
    /// until deliberately classified.
    pub fn is_mutation(&self) -> bool {
        if let ClientMsg::PlanTasks { action, .. } = self {
            return action.is_mutation();
        }
        !matches!(
            self,
            ClientMsg::VaultList { .. }
                | ClientMsg::RepoTree { .. }
                | ClientMsg::RepoRead { .. }
                | ClientMsg::VaultRead { .. }
                | ClientMsg::VaultPeek { .. }
                | ClientMsg::VaultAsset { .. }
                | ClientMsg::VaultGraph { .. }
                | ClientMsg::VaultSearch { .. }
                | ClientMsg::VaultDiscover
                | ClientMsg::ObsidianBridgeStatus { .. }
                | ClientMsg::Digest { .. }
                | ClientMsg::StudioDoc { .. }
                | ClientMsg::MemoryRead { .. }
                | ClientMsg::MemoryCardsRead { .. }
                | ClientMsg::Transcript { .. }
                | ClientMsg::ThreadEventsRead { .. }
                | ClientMsg::DiffDetail { .. }
        )
    }
}

/// Deska-style permission ladder, most → least restrictive. The level
/// gates what an agent may do without a human confirm in the loop.
pub fn normalize_permission(level: Option<&str>) -> &'static str {
    match level {
        Some("full" | "full_access") => "full",
        Some("auto") => "auto",
        Some("auto_accept" | "auto-accept") => "auto_accept",
        _ => "supervised",
    }
}

fn permission_rank(level: &str) -> u8 {
    match level {
        "full" => 3,
        "auto" => 2,
        "auto_accept" => 1,
        _ => 0,
    }
}

/// A delegation child may never exceed its parent's level — a supervised
/// agent can't spawn an autonomous one behind the operator's back.
pub fn clamp_to_parent<'a>(requested: &'a str, parent: Option<&str>) -> &'a str {
    match parent {
        Some(p) if permission_rank(requested) > permission_rank(p) => match p {
            "full" => "full",
            "auto" => "auto",
            "auto_accept" => "auto_accept",
            _ => "supervised",
        },
        _ => requested,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
// Snapshots carry the complete board; ordinary events use the same wire enum.
#[allow(clippy::large_enum_variant)]
pub enum ServerMsg {
    SpawnFailed {
        name: String,
        message: String,
    },
    Bots {
        request_id: String,
        data: Option<crate::store::bots::BotData>,
        error: Option<String>,
    },
    /// Payload-free invalidation after any successful bot mutation. Bot
    /// profiles/runs are operator-only, so other clients re-fetch them through
    /// the authorized RPC instead of receiving private data in a broadcast.
    BotsChanged {
        board_id: String,
    },
    PlanTasks {
        request_id: String,
        /// Agent credential this requester-oriented reply belongs to. Native
        /// control sockets use it to keep audit history off other agents.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
        data: Option<crate::store::tasks::PlanTaskData>,
        error: Option<String>,
    },
    /// Broadcast refresh after a successful Plan-DAG mutation. Carrying the
    /// whole board graph keeps clients convergent when one completion changes
    /// the readiness of several downstream tasks.
    PlanTasksChanged {
        board_id: String,
        tasks: Vec<crate::store::tasks::PlanTask>,
    },
    TaskBranches {
        request_id: String,
        branches: Vec<String>,
        error: Option<String>,
    },
    ThreadEvents {
        request_id: String,
        agent_id: String,
        data: Option<crate::store::threads::ThreadEventsData>,
        error: Option<String>,
    },
    ThreadCleared {
        request_id: String,
        agent_id: String,
        deleted: u64,
        error: Option<String>,
    },
    /// Durable conversation events changed for an agent. Metadata-only
    /// invalidation; operator clients page bodies through ThreadEventsRead.
    ThreadChanged {
        agent_id: String,
    },
    /// Provider session capabilities/reference changed after startup. Kept
    /// separate from Spawned so clients can refresh continuation controls
    /// without treating the process as newly launched.
    SessionUpdated {
        agent_id: String,
        session: crate::cli_session::SessionDescriptor,
    },
    ConnectorListResult {
        request_id: String,
        board_id: String,
        connectors: Vec<crate::store::connectors::ConnectorRecord>,
        grants: Vec<crate::store::connectors::ConnectorGrant>,
        audit: Vec<crate::store::connectors::ConnectorAuditEvent>,
        error: Option<String>,
    },
    SlackConnectResult {
        request_id: String,
        success: bool,
        connector: Option<crate::store::connectors::ConnectorRecord>,
        error: Option<String>,
    },
    ConnectorGrantResult {
        request_id: String,
        success: bool,
        grant: Option<crate::store::connectors::ConnectorGrant>,
        error: Option<String>,
    },
    SlackPostResult {
        request_id: String,
        success: bool,
        connector_id: Option<String>,
        channel: String,
        ts: Option<String>,
        /// Authenticated agent recipient for agent-originated posts. Operator
        /// posts leave this empty and are shown to operator clients.
        agent_id: Option<String>,
        error: Option<String>,
    },
    Spawned {
        agent_id: String,
        name: String,
        command: String,
        permission: String,
        workspace_id: Option<String>,
        board_id: Option<String>,
        /// Set when this spawn is a chain fallback replacement: the CLI that
        /// was originally requested (and failed). Keeps the substitution
        /// structural instead of embedding it in the display name.
        #[serde(default)]
        fallback_from: Option<String>,
        /// The agent's git worktree on disk — the snapshot carries it, and
        /// live spawns need it too or the client only learns it on reconnect.
        #[serde(default)]
        worktree: Option<String>,
        /// Bot-launched task terminal: output may contain operator
        /// instructions, so observer sockets receive state but not PTY bytes.
        #[serde(default)]
        private: bool,
        #[serde(default)]
        session: Option<crate::cli_session::SessionDescriptor>,
    },
    Status {
        agent_id: String,
        status: AgentStatus,
        #[serde(default)]
        source: StatusSource,
    },
    /// Live one-line activity preview — the agent's latest non-empty PTY
    /// line, ANSI-stripped. Deska's "background work" summaries: the node
    /// shows what the agent is doing without opening the terminal.
    Activity {
        agent_id: String,
        line: String,
    },
    /// Native token counts emitted by the CLI, if the PTY exposed them.
    Usage {
        agent_id: String,
        usage: crate::agent::AgentUsage,
    },
    /// Files with uncommitted changes in the agent's worktree — the
    /// node's diff badge; what the delegation actually produced.
    Diff {
        agent_id: String,
        files: u32,
        paths: Vec<String>,
        /// Porcelain status for each path, in the same order. Kept separate
        /// from `paths` so older clients can continue using the simple list.
        path_details: Vec<crate::git::DirtyPath>,
        branch: String,
    },
    /// A supervised agent's PTY input matched a destructive pattern and
    /// is held until ApproveInput/DenyInput.
    NeedsApproval {
        agent_id: String,
        line: String,
    },
    /// The daemon accepted an operator's approval or denial of held PTY input.
    ApprovalResolved {
        agent_id: String,
        approved: bool,
    },
    /// An approval decision failed; `pending` says whether the held input can be retried.
    ApprovalFailed {
        agent_id: String,
        pending: bool,
        message: String,
    },
    /// A structured ACP agent is waiting for the operator to choose one of
    /// the exact permission options advertised by the provider.
    AcpPermissionNeeded {
        request: AcpPermissionRequestSnapshot,
    },
    /// A pending ACP permission request was answered or cancelled by the
    /// provider runtime. `decision` is diagnostic text, not a grant by itself.
    AcpPermissionResolved {
        agent_id: String,
        permission_id: u64,
        decision: String,
    },
    /// An operator ACP permission decision could not be submitted. `pending`
    /// says whether the request is still available for retry.
    AcpPermissionDecisionFailed {
        agent_id: String,
        permission_id: u64,
        pending: bool,
        message: String,
    },
    /// An automation guardrail fired: the agent hung past its idle limit
    /// or hit a gated command its policy denied.
    NeedsAttention {
        agent_id: String,
        reason: String,
    },
    AutomationSaved {
        automation: SnapshotAutomation,
    },
    /// An automation finished registering a run; includes its persisted run timestamp.
    AutomationRan {
        automation_id: String,
        last_run_at: Option<String>,
        next_run_at: Option<String>,
    },
    AutomationDeleted {
        automation_id: String,
    },
    Error {
        agent_id: Option<String>,
        message: String,
    },
    /// Successful pause/resume acknowledgement; kept separate from Error so
    /// the UI can present it as an informational result.
    AgentControlResult {
        agent_id: Option<String>,
        action: String,
        affected: usize,
    },
    /// A delegated child spawn was rejected before a delegation edge existed.
    DelegationRejected {
        request_id: String,
        from: String,
        name: String,
        message: String,
    },
    /// A repeated durable dispatch already owns a confirmed ticket; the
    /// client must attach to it rather than spawn a duplicate worker.
    DelegationAlreadyAccepted {
        request_id: String,
        edge_id: String,
        from: String,
        to: String,
    },
    /// A repeated durable dispatch has no confirmed ticket. The previous
    /// attempt may have spawned work, so automatic retry is unsafe.
    DelegationDispatchUncertain {
        request_id: String,
        from: String,
        name: String,
        message: String,
    },
    /// An open ticket moved from a dead worker to its fallback replacement.
    DelegationReassigned {
        edge_id: String,
        previous_to: String,
        to: String,
    },
    CoordinatorInputResult {
        request_id: String,
        agent_id: String,
        #[serde(flatten)]
        receipt: CoordinatorInputReceipt,
    },
    /// Neutral operator feedback for successful actions, distinct from errors.
    Notice {
        message: String,
    },
    AgentProcessesPaused {
        count: usize,
    },
    AgentProcessesResumed {
        count: usize,
    },
    PtyResized {
        agent_id: String,
        request_id: String,
    },
    Delegation {
        #[serde(default)]
        request_id: Option<String>,
        edge_id: String,
        from: String,
        to: String,
        task: String,
    },
    Result {
        edge_id: String,
        summary: String,
        files: u32,
    },
    /// A delegated child exited without ever printing a result —
    /// the ticket is done but empty-handed.
    DelegationFailed {
        edge_id: String,
    },
    WorkspaceCreated {
        workspace_id: String,
        name: String,
        repo: String,
        board_id: Option<String>,
    },
    BoardCreated {
        board_id: String,
        name: String,
    },
    /// A node (agent or workspace) changed boards.
    BoardMoved {
        node_id: String,
        board_id: String,
    },
    /// A node was renamed.
    NodeRenamed {
        node_id: String,
        name: String,
    },
    PermissionChanged {
        agent_id: String,
        permission: String,
    },
    /// A board was renamed.
    BoardRenamed {
        board_id: String,
        name: String,
    },
    /// A board was deleted (only emitted for empty boards).
    BoardDeleted {
        board_id: String,
    },
    /// A delegation record was removed; clients drop the edge.
    DelegationRemoved {
        edge_id: String,
    },
    /// A workspace was deleted; agents keep existing detached from it.
    WorkspaceDeleted {
        workspace_id: String,
    },
    /// Unified diff text for one agent's worktree (DiffDetail answer).
    DiffDetail {
        agent_id: String,
        diff: String,
    },
    /// Board state replay sent once when a client connects: every agent the
    /// board knows (live and dead) plus saved node positions.
    Snapshot {
        /// Additive wire capabilities advertised to clients. Older daemons
        /// omit this field, which keeps attachment writes backward-compatible.
        #[serde(default)]
        features: Vec<String>,
        /// Stable opaque id for the SQLite database backing this canvas.
        #[serde(default)]
        canvas_id: String,
        /// Basename of the newest quarantined damaged board database, when one
        /// still exists next to the active local board. Absolute paths stay local.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        recovery_backup_file: Option<String>,
        boards: Vec<SnapshotBoard>,
        agents: Vec<SnapshotAgent>,
        delegations: Vec<SnapshotDelegation>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        coordinator_input_receipts: Vec<SnapshotCoordinatorInputReceipt>,
        /// Stable conversation-thread metadata keyed to durable agent ids.
        /// Event bodies stay out of snapshots and are paged through
        /// ThreadEventsRead instead.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        threads: Vec<crate::store::threads::AgentThread>,
        workspaces: Vec<SnapshotWorkspace>,
        layout: std::collections::HashMap<String, (f64, f64)>,
        /// Held supervised inputs: agent_id → the line awaiting approval.
        /// Replayed so late-joining clients still see pending gates. The first
        /// visible structured ACP permission is represented here too so older
        /// approval queues still count it, while `acp_approvals` carries the
        /// exact actionable options.
        approvals: std::collections::HashMap<String, String>,
        /// Pending structured ACP permission requests with exact advertised
        /// option identities. Operator-only decision messages mutate them.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        acp_approvals: Vec<AcpPermissionRequestSnapshot>,
        automations: Vec<SnapshotAutomation>,
        /// Registered named accounts (id, cli, label).
        accounts: Vec<SnapshotAccount>,
        /// Kanban notes across boards.
        notes: Vec<SnapshotNote>,
        /// Agent-produced artifacts.
        artifacts: Vec<SnapshotArtifact>,
        /// Durable Plan-DAG tasks across boards. Kept out of the empty wire
        /// form for older/small boards that do not use the planner yet.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        plan_tasks: Vec<crate::store::tasks::PlanTask>,
        /// Autopilot loops across boards.
        loops: Vec<SnapshotLoop>,
        /// The board repo's git remote (https-normalized) — powers the
        /// GitHub shortcuts in the web UI; None when there is no origin.
        repo_url: Option<String>,
        /// Whether this host has a usable Git executable for workspace actions.
        #[serde(default)]
        git_availability: crate::git::GitAvailability,
        /// Detected account/model per CLI, best-effort from the CLI's own
        /// config files — `unknown` fields are simply absent.
        cli_identities: std::collections::HashMap<String, CliIdentity>,
        /// Whether each known agent CLI binary is currently executable on
        /// this host's PATH. Availability is separate from identity: a CLI may
        /// be installed but not signed in, and absence means not detected,
        /// never an inference about licenses or accounts.
        #[serde(default)]
        cli_availability: std::collections::HashMap<String, bool>,
    },
    /// A named account was registered.
    AccountCreated {
        account_id: String,
        cli: String,
        label: String,
        env: Option<String>,
    },
    /// A named account was removed.
    AccountDeleted {
        account_id: String,
    },
    /// Memory file contents (MemoryRead answer).
    Memory {
        node_id: String,
        text: String,
    },
    /// Correlated result for a MemoryWrite that carries a request id.
    MemoryWriteResult {
        request_id: String,
        node_id: String,
        success: bool,
        error: Option<String>,
    },
    /// Typed memory cards for a repo/workspace scope.
    MemoryCards {
        scope_id: String,
        cards: Vec<SnapshotMemoryCard>,
    },
    MemoryCardsWriteResult {
        request_id: String,
        scope_id: String,
        success: bool,
        error: Option<String>,
    },
    /// Session digest markdown (Digest answer).
    SessionDigest {
        board_id: String,
        text: String,
    },
    /// Studio document markdown (StudioDoc answer).
    StudioDocMd {
        text: String,
    },
    /// A kanban note was created or edited.
    NoteUpserted {
        note: SnapshotNote,
    },
    /// Recovered snapshot content was imported into newly created boards.
    SnapshotNotesRecovered {
        boards: Vec<SnapshotBoard>,
        notes: Vec<SnapshotNote>,
        artifacts: Vec<SnapshotArtifact>,
    },
    /// A kanban note was removed.
    NoteDeleted {
        note_id: String,
    },
    /// An artifact was registered.
    ArtifactCreated {
        artifact: SnapshotArtifact,
    },
    /// Correlated result for an operator-authorized controlled-browser capture.
    /// Errors are requester-direct because browser diagnostics can contain local
    /// paths or page details that do not belong in a board-wide event.
    WebPreviewCaptureResult {
        request_id: Option<String>,
        url: String,
        success: bool,
        artifact_id: Option<String>,
        path: Option<String>,
        width: Option<u32>,
        height: Option<u32>,
        byte_len: Option<usize>,
        error: Option<String>,
    },
    /// git push finished for an agent's worktree.
    GitPushed {
        agent_id: String,
        output: String,
    },
    /// Correlated result for a GitShip request.
    GitShipResult {
        request_id: Option<String>,
        agent_id: String,
        target: String,
        success: bool,
        stage: String,
        committed: bool,
        pushed: bool,
        output: String,
        commit_sha: Option<String>,
        pr_url: Option<String>,
        /// Dirty paths still present after a successful pipeline. Missing on
        /// errors or when the final scan could not run.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        remaining_paths: Option<Vec<String>>,
        error: Option<String>,
    },
    /// Correlated result for a ForkOutput request. `agent_id` is the source;
    /// `forked_agent_id` appears only after the fresh fork was spawned and its
    /// output copy completed.
    ForkOutputResult {
        request_id: Option<String>,
        agent_id: String,
        forked_agent_id: Option<String>,
        success: bool,
        output: String,
        error: Option<String>,
    },
    /// Correlated result for a ForkConversation request. The forked agent uses
    /// a copied worktree. `fork_mode` distinguishes a completed provider-native
    /// session/fork from the bounded historical context-seed fallback; Canvas
    /// never labels the seed as exact provider history.
    ForkConversationResult {
        request_id: Option<String>,
        agent_id: String,
        forked_agent_id: Option<String>,
        success: bool,
        output: String,
        error: Option<String>,
        /// `provider_exact` only when the provider advertised and completed
        /// session/fork; `context_seed` for the explicit fallback.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fork_mode: Option<String>,
    },
    /// Vault file listing (VaultList answer): "sub/path.md" entries.
    /// Vault/repo-relative paths are always forward-slash joined on the
    /// wire (Obsidian convention) regardless of the daemon's platform —
    /// the client splits and matches on `/`, so a Windows daemon must
    /// never leak `\` separators here.
    VaultListing {
        dir: String,
        entries: Vec<String>,
    },
    VaultListResult {
        request_id: String,
        dir: String,
        entries: Option<Vec<String>>,
        error: Option<String>,
    },
    /// Repo explorer: flat file tree of a root. Same forward-slash wire
    /// contract as VaultListing.
    RepoListing {
        dir: String,
        entries: Vec<String>,
    },
    /// Repo viewer: file contents (utf-8 text, size-capped).
    RepoFile {
        dir: String,
        path: String,
        text: String,
    },
    /// Vault file contents (VaultRead answer).
    VaultFile {
        #[serde(default)]
        dir: Option<String>,
        path: String,
        text: String,
    },
    /// Lightweight invalidation for large vault writes. Clients that care
    /// about the note fetch it out-of-band instead of receiving the full
    /// markdown in every control socket broadcast.
    VaultFileChanged {
        #[serde(default)]
        dir: Option<String>,
        path: String,
        size: u64,
        sha256: String,
    },
    VaultReadResult {
        request_id: String,
        dir: String,
        path: String,
        text: Option<String>,
        error: Option<String>,
    },
    /// Correlated result for a vault markdown write.
    VaultWriteResult {
        request_id: String,
        path: String,
        success: bool,
        error: Option<String>,
    },
    /// Correlated result for vault delete/rename operations.
    VaultMutationResult {
        request_id: String,
        operation: String,
        path: String,
        new_path: Option<String>,
        success: bool,
        error: Option<String>,
    },
    /// Vault file contents for an embed (VaultPeek answer) — cached client-side,
    /// never replaces the open note.
    VaultPeeked {
        #[serde(default)]
        dir: Option<String>,
        path: String,
        text: String,
        /// Digest of `text`, letting pollers validate future refreshes
        /// without receiving unchanged markdown again.
        #[serde(default)]
        sha256: Option<String>,
    },
    /// Binary vault asset (VaultAsset answer): base64 body + mime.
    VaultAssetData {
        #[serde(default)]
        dir: Option<String>,
        path: String,
        mime: String,
        data: String,
    },
    /// Correlated acknowledgement for a completed binary attachment write.
    VaultAssetSaved {
        request_id: Option<String>,
        path: String,
    },
    /// Correlated failure for a rejected binary attachment write.
    VaultAssetFailed {
        request_id: Option<String>,
        message: String,
    },
    /// Vault search hits (VaultSearch answer).
    VaultHits {
        dir: String,
        query: String,
        hits: Vec<VaultHit>,
    },
    /// Whole-vault link graph (VaultGraph answer): every note plus every
    /// resolved [[link]] or (x.md) edge between them.
    VaultGraph {
        dir: String,
        nodes: Vec<String>,
        edges: Vec<(String, String)>,
    },
    /// Obsidian vaults discovered on this machine (VaultDiscover answer).
    VaultDiscovered {
        vaults: Vec<VaultLocation>,
    },
    /// Canvas Bridge plugin files were installed or refreshed in a vault.
    ObsidianBridgeInstalled {
        dir: String,
        version: String,
    },
    /// Current Canvas Bridge state and real Obsidian metadata for a vault.
    ObsidianBridgeStatus {
        dir: String,
        installed: bool,
        version: Option<String>,
        state: Option<serde_json::Value>,
        graph: Option<serde_json::Value>,
        outbox: Vec<serde_json::Value>,
    },
    /// A command was durably queued for the plugin inbox.
    ObsidianBridgeCommandQueued {
        dir: String,
        id: String,
        command_type: String,
        path: Option<String>,
    },
    /// An artifact was removed.
    ArtifactDeleted {
        artifact_id: String,
    },
    /// A loop was created.
    LoopSaved {
        l: SnapshotLoop,
    },
    /// A loop was removed.
    LoopDeleted {
        loop_id: String,
    },
}

/// One Obsidian vault known on this machine.
#[derive(Debug, Clone, Serialize)]
pub struct VaultLocation {
    /// Display name (folder basename).
    pub name: String,
    /// Absolute vault path.
    pub path: String,
}

/// One matching line from a vault full-text search.
#[derive(Debug, Clone, Serialize)]
pub struct VaultHit {
    /// Vault-relative path.
    pub path: String,
    /// 1-based line number.
    pub line: u32,
    /// Trimmed line text (capped).
    pub text: String,
}

/// What the daemon could detect about a CLI's local account/setup from
/// its own config files. Every field is best-effort: absent means
/// unknown, never guessed.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CliIdentity {
    pub account: Option<String>,
    pub model: Option<String>,
    /// Which file the detection came from (displayed for trust).
    pub source: Option<String>,
}

/// An autopilot loop in a snapshot.
#[derive(Debug, Clone, Serialize)]
pub struct SnapshotLoop {
    pub loop_id: String,
    pub board_id: String,
    /// Agent id or "*" (all live agents on the board).
    pub target: String,
    pub instruction: String,
    /// 'interval' | 'idle' | 'match'.
    pub trigger: String,
    pub interval_secs: Option<u64>,
    pub pattern: Option<String>,
    /// Maximum fires before the loop disables itself; None means unbounded.
    #[serde(default)]
    pub max_runs: Option<u32>,
    /// Number of trigger firings consumed. Held-for-approval or guardrail-
    /// denied prompt attempts also consume the cap.
    #[serde(default)]
    pub run_count: u32,
    pub enabled: bool,
    pub last_fired_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SnapshotAutomation {
    pub id: String,
    pub name: String,
    pub prompt: String,
    pub command: String,
    pub workspace_id: Option<String>,
    pub permission: String,
    pub idle_secs: u64,
    pub on_approval: String,
    pub last_run_at: Option<String>,
    pub interval_secs: Option<u64>,
    pub next_run_at: Option<String>,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

/// A deliverable produced by an agent (or dropped in by the user):
/// kind drives the panel's symbol + color (report/plan/diff/log/image/note).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SnapshotArtifact {
    pub artifact_id: String,
    pub board_id: String,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub kind: String,
    pub title: String,
    pub path: Option<String>,
    pub text: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(default)]
    pub has_blob: bool,
}

/// A kanban card in a snapshot.
#[derive(Debug, Clone, Serialize)]
pub struct SnapshotNote {
    pub note_id: String,
    pub board_id: String,
    pub col: String,
    pub text: String,
    pub pos: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due: Option<String>,
}

/// Structured project memory; intentionally separate from Kanban notes.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotMemoryCard {
    pub card_id: String,
    pub scope_id: String,
    pub category: String,
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub targets: Vec<String>,
}

pub fn validate_memory_card(card: &SnapshotMemoryCard, scope_id: &str) -> Result<(), String> {
    const CATEGORIES: [&str; 6] = [
        "Architecture",
        "Structure",
        "Commands",
        "Conventions",
        "Gotchas",
        "Context",
    ];
    if card.scope_id != scope_id || card.card_id.trim().is_empty() {
        return Err("memory card scope and id are required".into());
    }
    if !CATEGORIES.contains(&card.category.as_str()) {
        return Err("unsupported memory card category".into());
    }
    if card.title.chars().count() > 200 {
        return Err("memory card title exceeds 200 characters".into());
    }
    if card.content.trim().is_empty() || card.content.len() > 64 * 1024 {
        return Err("memory card content must be non-empty and at most 64 KiB".into());
    }
    if card.targets.len() > 32
        || card
            .targets
            .iter()
            .any(|id| id.trim().is_empty() || id.len() > 128)
    {
        return Err("memory card targets must contain at most 32 valid target ids".into());
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
pub struct SnapshotAccount {
    pub account_id: String,
    pub cli: String,
    pub label: String,
    pub env: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SnapshotBoard {
    pub board_id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SnapshotWorkspace {
    pub workspace_id: String,
    pub name: String,
    pub repo: String,
    pub board_id: Option<String>,
    /// Ordered CLI fallback chain; None = the daemon's auto-detected default.
    pub agent_chain: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SnapshotDelegation {
    pub edge_id: String,
    pub from: String,
    pub to: String,
    pub task: String,
    pub result: Option<String>,
    /// Files the child changed in its worktree — what the edge produced.
    pub files: u32,
    pub state: String,
    /// ISO timestamps — the history panel replays the graph over time.
    pub created_at: Option<String>,
    pub resolved_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SnapshotAgent {
    pub agent_id: String,
    pub name: String,
    pub command: String,
    pub worktree: String,
    /// Repository root this agent's worktree belongs to. Older daemons omit
    /// it, so clients keep path/workspace inference as a compatibility fallback.
    #[serde(default)]
    pub repo: Option<String>,
    pub status: String,
    #[serde(default)]
    pub status_source: StatusSource,
    /// True when the PTY process has been suspended by the operator.
    #[serde(default)]
    pub paused: bool,
    pub permission: String,
    pub workspace_id: Option<String>,
    pub board_id: Option<String>,
    /// Label of the named account this agent signs in as, if any.
    pub account_label: Option<String>,
    /// Bytes of PTY output captured to disk (replay accounting only).
    pub output_bytes: u64,
    /// Native usage emitted by the CLI, when parseable from its PTY output.
    #[serde(default)]
    pub usage: Option<crate::agent::AgentUsage>,
    /// Uncommitted-change count / paths / branch of the worktree —
    /// replayed in the snapshot so a fresh client isn't stuck on
    /// "clean" until the diff ticker next fires.
    pub files: u32,
    pub paths: Vec<String>,
    /// Porcelain status for each path, in the same order as `paths`.
    pub path_details: Vec<crate::git::DirtyPath>,
    pub branch: String,
    /// Exited agent whose worktree and command survived — it can be
    /// relaunched in place via `respawn_agent`. The UI shows the
    /// one-click resume affordance only when this is true.
    pub resumable: bool,
    #[serde(default)]
    pub session: Option<crate::cli_session::SessionDescriptor>,
    /// Bot-launched task terminal: observers receive board state for it,
    /// but transcript/output bytes stay operator-only.
    #[serde(default)]
    pub private: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AgentStatus {
    Idle,
    Working,
    Waiting,
    Blocked,
    Paused,
    Done,
    Exited,
}

/// Evidence behind the status shown for an agent. Most CLIs do not expose a
/// native lifecycle hook, so their working/waiting/idle states are heuristics.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum StatusSource {
    Process,
    Canvas,
    Heuristic,
    Hook,
    #[default]
    Stored,
}

impl StatusSource {
    pub fn for_status(status: &str) -> Self {
        match status {
            "paused" | "exited" => Self::Process,
            "blocked" | "done" => Self::Canvas,
            "idle" | "working" | "waiting" => Self::Heuristic,
            _ => Self::Stored,
        }
    }
}

pub fn encode_pty_frame(agent_id: &str, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + agent_id.len() + payload.len());
    out.push(agent_id.len() as u8);
    out.extend_from_slice(agent_id.as_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn decode_pty_frame(frame: &[u8]) -> Option<(&str, &[u8])> {
    let (&len, rest) = frame.split_first()?;
    let (id, payload) = rest.split_at_checked(len as usize)?;
    let id = std::str::from_utf8(id).ok()?;
    Some((id, payload))
}

#[cfg(test)]
mod vault_write_protocol_tests {
    use super::{ClientMsg, ServerMsg};

    #[test]
    fn delegate_accepts_legacy_and_correlated_requests() {
        let legacy: ClientMsg = serde_json::from_str(
            r#"{"cmd":"delegate","from":"orch-1","name":"worker","command":"claude","task":"review","cwd":"."}"#,
        )
        .unwrap();
        assert!(matches!(
            legacy,
            ClientMsg::Delegate {
                request_id: None,
                ..
            }
        ));

        let correlated: ClientMsg = serde_json::from_str(
            r#"{"cmd":"delegate","from":"orch-1","name":"worker","command":"claude","task":"review","cwd":".","request_id":"delegate-1"}"#,
        )
        .unwrap();
        assert!(
            matches!(correlated, ClientMsg::Delegate { request_id: Some(id), .. } if id == "delegate-1")
        );

        let rejected = serde_json::to_value(ServerMsg::DelegationRejected {
            request_id: "delegate-1".into(),
            from: "orch-1".into(),
            name: "worker".into(),
            message: "spawn failed".into(),
        })
        .unwrap();
        assert_eq!(rejected["type"], "delegation_rejected");
        assert_eq!(rejected["request_id"], "delegate-1");
    }

    #[test]
    fn vault_write_accepts_legacy_messages_without_a_base_or_request_id() {
        let message: ClientMsg = serde_json::from_str(
            r#"{"cmd":"vault_write","dir":"/vault","path":"note.md","text":"draft"}"#,
        )
        .unwrap();

        assert!(matches!(
            message,
            ClientMsg::VaultWrite {
                base_text: None,
                request_id: None,
                ..
            }
        ));
    }

    #[test]
    fn vault_write_accepts_a_conflict_base_and_ack_id_together() {
        let message: ClientMsg = serde_json::from_str(
            r#"{"cmd":"vault_write","dir":"/vault","path":"note.md","text":"draft","base_text":"original","request_id":"write-1"}"#,
        )
        .unwrap();

        assert!(matches!(
            message,
            ClientMsg::VaultWrite {
                base_text: Some(base),
                request_id: Some(request_id),
                ..
            } if base == "original" && request_id == "write-1"
        ));
    }

    #[test]
    fn vault_write_accepts_a_digest_conflict_base() {
        let digest = "a".repeat(64);
        let message: ClientMsg = serde_json::from_str(&format!(
            r#"{{"cmd":"vault_write","dir":"/vault","path":"note.md","text":"draft","base_sha256":"{digest}","request_id":"write-1"}}"#
        ))
        .unwrap();

        assert!(matches!(
            message,
            ClientMsg::VaultWrite {
                base_sha256: Some(base),
                request_id: Some(request_id),
                ..
            } if base == digest && request_id == "write-1"
        ));
    }

    #[test]
    fn vault_mutations_accept_legacy_and_correlated_requests() {
        let legacy: ClientMsg =
            serde_json::from_str(r#"{"cmd":"vault_delete","dir":"/vault","path":"note.md"}"#)
                .unwrap();
        assert!(matches!(
            legacy,
            ClientMsg::VaultDelete {
                request_id: None,
                ..
            }
        ));

        let correlated: ClientMsg = serde_json::from_str(
            r#"{"cmd":"vault_rename","dir":"/vault","path":"old.md","new_path":"new.md","request_id":"rename-1"}"#,
        )
        .unwrap();
        assert!(matches!(
            correlated,
            ClientMsg::VaultRename { request_id: Some(id), .. } if id == "rename-1"
        ));
    }

    #[test]
    fn coordinator_input_uses_flat_correlated_wire_fields() {
        let message = serde_json::json!({
            "cmd": "coordinator_input",
            "request_id": "request-1",
            "canvas_id": "canvas-1",
            "board_id": "board-1",
            "agent_id": "agent-1",
            "data": "aGkN",
        });
        let ClientMsg::CoordinatorInput(request) = serde_json::from_value(message).unwrap() else {
            panic!("expected coordinator input");
        };
        assert_eq!(
            (&*request.canvas_id, &*request.board_id, &*request.data),
            ("canvas-1", "board-1", "aGkN")
        );
        let reply = super::CoordinatorInputReceipt {
            status: super::CoordinatorInputStatus::Written,
            message: None,
        };
        assert_eq!(
            serde_json::to_value(reply.for_request(request)).unwrap(),
            serde_json::json!({
                "type": "coordinator_input_result",
                "request_id": "request-1",
                "agent_id": "agent-1",
                "status": "written",
            })
        );
    }
}
