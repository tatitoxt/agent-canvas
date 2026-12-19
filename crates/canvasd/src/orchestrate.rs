//! Agent orchestration runtime shared by transports.
//!
//! The daemon historically owned this logic inside its WebSocket binary and
//! the Tauri shell carried a copy inside `main.rs`: spawn a PTY, persist the
//! node, wire chain fallbacks, hold supervised input, and close delegation
//! tickets when `CANVAS_RESULT:` appears. Neither concern belongs to a
//! transport. `Orchestrator` is the transport-independent core; the daemon,
//! the native shell, and the native control socket can all subscribe to the
//! same control/PTY event streams and drive the same operations.

use crate::agent::{canvas_result_line_for, dirty_file_count, sensitive_line, AgentManager};
use crate::chain::{chain_for_spawn, command_cli, substitute_cli};
use crate::plan_launch::{plan_tasks_changed_event, prepare_plan_launch, start_plan_launch};
use crate::protocol::{
    self, AgentStatus, CoordinatorInputMode, CoordinatorInputReceipt, CoordinatorInputRequest,
    CoordinatorInputStatus, ServerMsg,
};
use crate::store::{CoordinatorInputReservation, Store};
use base64::Engine;
use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::sync::{broadcast, mpsc};

/// Registration-completion gate handed back from [`Orchestrator::spawn`].
/// The agent's exit watcher waits on it before processing any exit, so a PTY
/// dying during spawn can never outrun the registration of its fallback
/// state, automation metadata, or delegation ticket. Callers fire it once
/// their own post-spawn registration completes; dropping it (error paths)
/// releases the watcher too — a permanently-blocked watcher would never
/// mark the agent exited at all.
pub type RegistrationGate = tokio::sync::oneshot::Sender<()>;

type BoxedTask = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'static>>;

/// Runtime-specific fire-and-forget task launcher. canvasd runs directly on
/// tokio; Tauri commands may execute outside a tokio thread-local context and
/// therefore need `tauri::async_runtime::spawn`. Keeping the launcher injected
/// keeps this crate independent of either runtime's event loop shape.
pub type TaskSpawner = Arc<dyn Fn(BoxedTask) + Send + Sync>;

/// Runtime-specific credential/lifecycle hook invoked when a PTY exit is
/// processed. The timestamp is the process exit time, before any registration
/// gate delay, so implementations can avoid revoking a replacement credential
/// issued after that exit.
pub type AgentExitHook = Arc<dyn Fn(&str, std::time::Instant) + Send + Sync>;

/// A spawner for hosts already running inside tokio (tests, canvasd, axum).
pub fn tokio_task_spawner() -> TaskSpawner {
    Arc::new(|task| {
        drop(tokio::spawn(task));
    })
}

/// Per-spawn retry state: when a fresh PTY dies within seconds, the next
/// chain candidate gets a chance with the same parameters.
pub struct FallbackState {
    pub spawned_at: std::time::Instant,
    pub name: String,
    pub command: String,
    pub cwd: String,
    pub workspace_id: Option<String>,
    pub permission: String,
    pub board_id: Option<String>,
    pub account_id: Option<String>,
    /// Automation guardrails (idle alert secs, deny-approvals policy) —
    /// re-applied to every replacement so a fallback keeps the original's
    /// automation constraints.
    pub automation: Option<(u64, bool)>,
    /// CLIs not yet tried, in order.
    pub remaining: Vec<String>,
    /// Task text queued for the original PTY — re-injected into the
    /// replacement so a fallback never silently drops the user's task.
    /// Never cleared on a successful write: fallback only fires when the
    /// original DIED within seconds of launch, so its copy of the task
    /// never completed and re-running it is the correct retry semantics.
    pub initial_input: Option<String>,
    /// Bot task reservation carried across fallback replacements.
    pub bot_task_id: Option<String>,
    /// Whether that reservation linkage was operator-trusted. Untrusted
    /// agent-launched fallbacks must not enter the legacy run-name path.
    pub allow_bot_linkage: bool,
    /// Plan-launched workers keep this marker even when there is no CLI
    /// fallback left, so a startup death can return their task to ready.
    pub plan_launch: bool,
}

/// Inputs for a normal node spawn. Optional fields mirror `ClientMsg::SpawnAgent`.
#[derive(Debug, Clone)]
pub struct SpawnParams {
    pub base_ref: Option<String>,
    pub name: String,
    pub command: String,
    pub cwd: String,
    pub workspace_id: Option<String>,
    pub permission: Option<String>,
    pub board_id: Option<String>,
    pub account_id: Option<String>,
    pub initial_input: Option<String>,
    /// Ready Plan-DAG task this spawn should claim after the agent row exists.
    /// The orchestrator derives the launch brief from durable task state.
    pub plan_task_id: Option<i64>,
    /// Local bot task reservation this spawn belongs to. Additive correlation
    /// metadata; missing values keep the legacy name/profile matching path.
    pub bot_task_id: Option<String>,
    /// Operator-trusted bot profile for atomic reservation+launch. When set,
    /// the orchestrator owns the reservation immediately before launch setup,
    /// so a disappearing client cannot leave an unlaunched reservation behind.
    pub bot: Option<crate::store::bots::Bot>,
    /// Consumed reminder ticket belonging to the atomic bot launch.
    pub bot_ticket: Option<String>,
    /// Explicit CLI fallback chain. Respawn/fork-style exact relaunches pass
    /// the launch command here so a missing CLI does not silently turn into a
    /// different agent implementation.
    pub chain_override: Option<Vec<String>>,
    /// Whether bot reservation linkage in this spawn is operator-trusted.
    /// Agent-authenticated control callers must not claim a bot identity even
    /// indirectly through the legacy run-name fallback.
    pub bot_reservation_trusted: bool,
}

/// Inputs for an edge-owned delegation spawn.
#[derive(Debug, Clone)]
pub struct DelegateParams {
    pub from: String,
    pub name: String,
    pub command: String,
    pub task: String,
    pub cwd: String,
    pub workspace_id: Option<String>,
    pub permission: Option<String>,
    pub account_id: Option<String>,
    pub board_id: Option<String>,
    pub initial_input: Option<String>,
    pub request_id: Option<String>,
    /// Trusted operator surfaces may delegate from orchestrator cards, which
    /// are board objects rather than agent rows. Agent-authenticated control
    /// callers leave this false so forgotten agents have no residual power.
    pub allow_unpersisted_parent: bool,
}

/// What happened to a supervised-gated input write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputDisposition {
    /// Bytes reached the PTY.
    Written,
    /// Bytes are parked in pending_inputs awaiting operator approval.
    Held,
    /// An automation deny-policy deliberately dropped the bytes.
    Denied,
}

pub(crate) fn gated_write_disposition_parts(
    agents: &AgentManager,
    pending_inputs: &Mutex<HashMap<String, Vec<u8>>>,
    agent_id: &str,
    bytes: &[u8],
    emit: impl FnOnce(ServerMsg),
) -> Result<InputDisposition, String> {
    let supervised = agents
        .permission(agent_id)
        .map(|p| p == "supervised")
        .unwrap_or(false);
    if supervised {
        if let Some(line) = sensitive_line(bytes) {
            // Automation guardrail: a run whose approval policy is "deny"
            // never waits on a human — the input is dropped and reported.
            if agents
                .automation(agent_id)
                .map(|m| m.deny_approvals)
                .unwrap_or(false)
            {
                emit(ServerMsg::NeedsAttention {
                    agent_id: agent_id.to_string(),
                    reason: format!("automation policy denied: {line}"),
                });
                return Ok(InputDisposition::Denied);
            }
            {
                let mut pending = pending_inputs.lock().unwrap();
                if pending.contains_key(agent_id) {
                    return Err("an approval is already pending for this agent".to_string());
                }
                pending.insert(agent_id.to_string(), bytes.to_vec());
            }
            emit(ServerMsg::NeedsApproval {
                agent_id: agent_id.to_string(),
                line,
            });
            return Ok(InputDisposition::Held);
        }
    }
    agents.write(agent_id, bytes).map_err(|e| e.to_string())?;
    Ok(InputDisposition::Written)
}

/// Authoritatively route coordinator input and persist its receipt before
/// acknowledging it. A retained pending receipt never writes again: it means
/// the prior runtime stopped after the PTY side effect became possible.
pub fn coordinator_input(
    store: &Store,
    agents: &AgentManager,
    pending_inputs: &Mutex<HashMap<String, Vec<u8>>>,
    request: &CoordinatorInputRequest,
    emit: impl Fn(ServerMsg),
) -> CoordinatorInputReceipt {
    use CoordinatorInputStatus::{Denied, Held, Rejected, Unconfirmed, Written};

    let unconfirmed = || CoordinatorInputReceipt {
        status: Unconfirmed,
        message: Some(
            "Delivery could not be confirmed. Check the terminal before sending again.".into(),
        ),
    };

    if request.canvas_id != store.canvas_id() {
        return CoordinatorInputReceipt::rejected("The selected canvas has changed.");
    }
    if request.request_id.is_empty()
        || request.request_id.len() > 128
        || !request
            .request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
    {
        return CoordinatorInputReceipt::rejected("Invalid coordinator request ID.");
    }
    if [&request.agent_id, &request.board_id]
        .into_iter()
        .any(|id| id.is_empty() || id.len() > 256)
    {
        return CoordinatorInputReceipt::rejected("Invalid coordinator target.");
    }
    match store.reserve_coordinator_input(&request.request_id, &request.agent_id, &request.board_id)
    {
        Ok(CoordinatorInputReservation::New) => {}
        Ok(CoordinatorInputReservation::Existing(record)) => {
            let status = match record.status.as_str() {
                "written" => Written,
                "held" => Held,
                "denied" => Denied,
                "rejected" => Rejected,
                _ => return unconfirmed(),
            };
            return CoordinatorInputReceipt {
                status,
                message: None,
            };
        }
        Ok(CoordinatorInputReservation::TargetMismatch) => {
            return CoordinatorInputReceipt::rejected(
                "This request ID already belongs to a different terminal or board.",
            );
        }
        Err(error) => {
            tracing::warn!(%error, "could not reserve coordinator input");
            return unconfirmed();
        }
    }

    let decoded = base64::engine::general_purpose::STANDARD.decode(&request.data);
    let decoded_bytes = decoded.as_ref().ok().cloned();
    let (status, message) = match decoded {
        Err(_) => (
            Rejected,
            Some("Terminal input was not valid base64.".to_string()),
        ),
        Ok(bytes) if bytes.is_empty() => (Rejected, Some("The message is empty.".to_string())),
        Ok(bytes) => {
            let on_board = store
                .agent_board(&request.agent_id)
                .ok()
                .flatten()
                .as_deref()
                == Some(request.board_id.as_str());
            if !on_board {
                (
                    Rejected,
                    Some("Agent is no longer on the selected board.".to_string()),
                )
            } else {
                let structured = agents.is_acp(&request.agent_id);
                match (structured, request.input_mode) {
                    (true, CoordinatorInputMode::TerminalPty) => (
                        Rejected,
                        Some(
                            "Structured ACP agents require prompt_text input, not terminal keystrokes."
                                .to_string(),
                        ),
                    ),
                    (false, CoordinatorInputMode::PromptText) => (
                        Rejected,
                        Some(
                            "Terminal agents require terminal_pty input, not prompt text.".to_string(),
                        ),
                    ),
                    (true, CoordinatorInputMode::PromptText) => match std::str::from_utf8(&bytes) {
                        Err(_) => (
                            Rejected,
                            Some("Prompt text was not valid UTF-8.".to_string()),
                        ),
                        Ok(text) if text.trim().is_empty() => (
                            Rejected,
                            Some("The message is empty.".to_string()),
                        ),
                        Ok(text) => match agents.write_prompt(
                            &request.agent_id,
                            text,
                            Some(request.request_id.clone()),
                        ) {
                            Ok(()) => (Written, None),
                            Err(error) => (Rejected, Some(error.to_string())),
                        },
                    },
                    (false, CoordinatorInputMode::TerminalPty) => {
                        match gated_write_disposition_parts(
                            agents,
                            pending_inputs,
                            &request.agent_id,
                            &bytes,
                            &emit,
                        ) {
                            Ok(InputDisposition::Written) => (Written, None),
                            Ok(InputDisposition::Held) => {
                                (Held, Some("Waiting for operator approval.".to_string()))
                            }
                            Ok(InputDisposition::Denied) => (
                                Denied,
                                Some(
                                    "The automation's approval policy denied this input.".to_string(),
                                ),
                            ),
                            Err(error) => (Rejected, Some(error)),
                        }
                    }
                }
            }
        }
    };
    let saved_status = match status {
        Written => "written",
        Held => "held",
        Denied => "denied",
        Rejected => "rejected",
        Unconfirmed => return unconfirmed(),
    };
    let input_bytes = decoded_bytes.as_deref().unwrap_or(&[]);
    match store.finish_coordinator_input_with_thread(
        &request.agent_id,
        &request.request_id,
        input_bytes,
        saved_status,
        message.as_deref(),
        match request.input_mode {
            CoordinatorInputMode::TerminalPty => "terminal_pty",
            CoordinatorInputMode::PromptText => "prompt_text",
        },
    ) {
        Ok(events) if !events.is_empty() => {
            emit(ServerMsg::ThreadChanged {
                agent_id: request.agent_id.clone(),
            });
        }
        Ok(_) => {}
        Err(error) => {
            tracing::warn!(%error, "could not finalize coordinator input receipt and durable thread events");
            return unconfirmed();
        }
    }
    if status == Written && agents.is_acp(&request.agent_id) {
        emit(ServerMsg::Status {
            agent_id: request.agent_id.clone(),
            status: AgentStatus::Working,
            source: crate::protocol::StatusSource::Process,
        });
    }
    CoordinatorInputReceipt { status, message }
}

/// Cancel one durable bot execution through the transport that owns its
/// process. The store records operator intent before teardown; a racing exit
/// watcher therefore cannot erase the cancellation or present it as success.
/// `emit_status` is transport-specific because canvasd fans control frames
/// out differently from the native orchestration core.
pub fn cancel_bot_run_execution<T>(
    store: &Store,
    agents: &AgentManager,
    pending_fallbacks: &Mutex<HashMap<String, T>>,
    board: &str,
    execution_id: &str,
    emit_status: impl Fn(ServerMsg),
) -> Result<crate::store::bots::BotData, String> {
    let start = store
        .bot_run_cancel_begin(board, execution_id)
        .map_err(|error| error.to_string())?;
    if let crate::store::BotRunCancelStart::Kill(agent_id) = start {
        // Cancellation is deliberate operator intent, so an early PTY death
        // must never consume the CLI fallback chain.
        pending_fallbacks.lock().unwrap().remove(&agent_id);
        if let Err(error) = agents.kill(&agent_id) {
            // The manager normally reports "no such agent" when its exit
            // watcher already won the race. That process is no longer live as
            // far as this transport is concerned, so cancellation can still be
            // finalized from the durable cancel marker.
            tracing::warn!(agent_id, %error, "bot cancellation found no live agent");
        }
        let _ = store.agent_status(&agent_id, "exited");
        emit_status(ServerMsg::Status {
            agent_id,
            status: AgentStatus::Exited,
            source: protocol::StatusSource::Process,
        });
        store
            .bot_run_cancel_finish(board, execution_id)
            .map_err(|error| error.to_string())?;
    }
    store
        .bot_action(board, crate::store::bots::BotAction::List)
        .map_err(|error| error.to_string())
}

/// Transport-independent agent orchestration state and operations.
///
/// The event senders are broadcast channels rather than callbacks: the native
/// shell forwards one subscription to the webview, the control socket forwards
/// another to WebSocket clients, and tests can subscribe directly.
#[derive(Clone)]
pub struct Orchestrator {
    pub agents: Arc<AgentManager>,
    pub store: Arc<Store>,
    pub repo_root: PathBuf,
    /// agent_id → delegation edge_id: which child still owes a CANVAS_RESULT.
    pub pending_results: Arc<Mutex<HashMap<String, String>>>,
    /// agent_id → held PTY input bytes a supervised agent needs approval for.
    pub pending_inputs: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    /// agent_id → chain-retry state for early PTY deaths.
    pub pending_fallbacks: Arc<Mutex<HashMap<String, FallbackState>>>,
    control_events: broadcast::Sender<ServerMsg>,
    pty_events: broadcast::Sender<(String, Vec<u8>)>,
    spawner: TaskSpawner,
    agent_exit_hook: Option<AgentExitHook>,
}

impl Orchestrator {
    pub fn new(
        store: Arc<Store>,
        agents: Arc<AgentManager>,
        repo_root: PathBuf,
        spawner: TaskSpawner,
    ) -> Self {
        let (control_events, _) = broadcast::channel(512);
        // PTY output is much noisier than control traffic. 1024 chunks is
        // generous for interactive terminals while still bounding a lagging
        // client; very noisy agents rely on transcript files for durability.
        let (pty_events, _) = broadcast::channel(1024);
        Self {
            agents,
            store,
            repo_root,
            pending_results: Arc::new(Mutex::new(HashMap::new())),
            pending_inputs: Arc::new(Mutex::new(HashMap::new())),
            pending_fallbacks: Arc::new(Mutex::new(HashMap::new())),
            control_events,
            pty_events,
            spawner,
            agent_exit_hook: None,
        }
    }

    /// Attach runtime credential lifecycle handling to processed PTY exits.
    /// Kept as a builder hook so this transport-independent core does not know
    /// about daemon/native token types.
    pub fn with_agent_exit_hook(
        mut self,
        hook: impl Fn(&str, std::time::Instant) + Send + Sync + 'static,
    ) -> Self {
        self.agent_exit_hook = Some(Arc::new(hook));
        self
    }

    pub fn control_sender(&self) -> broadcast::Sender<ServerMsg> {
        self.control_events.clone()
    }

    pub fn pty_sender(&self) -> broadcast::Sender<(String, Vec<u8>)> {
        self.pty_events.clone()
    }

    pub fn subscribe_control(&self) -> broadcast::Receiver<ServerMsg> {
        self.control_events.subscribe()
    }

    pub fn subscribe_pty(&self) -> broadcast::Receiver<(String, Vec<u8>)> {
        self.pty_events.subscribe()
    }

    pub fn emit_control(&self, msg: ServerMsg) {
        // No receivers is normal (e.g. a headless test that only inspects
        // the store), so broadcast's Err(no receivers) is deliberately ignored.
        let _ = self.control_events.send(msg);
    }

    pub fn emit_error(&self, agent_id: Option<String>, message: impl Into<String>) {
        self.emit_control(ServerMsg::Error {
            agent_id,
            message: message.into(),
        });
    }

    fn emit_plan_tasks_changed(&self, board_id: &str) {
        if let Some(event) = plan_tasks_changed_event(&self.store, board_id) {
            self.emit_control(event);
        }
    }

    pub fn emit_notice(&self, message: impl Into<String>) {
        self.emit_control(ServerMsg::Notice {
            message: message.into(),
        });
    }

    pub fn emit_pty(&self, agent_id: &str, bytes: &[u8]) {
        let _ = self.pty_events.send((agent_id.to_string(), bytes.to_vec()));
    }

    fn cleanup_unregistered_agent(&self, id: &str) {
        self.pending_fallbacks.lock().unwrap().remove(id);
        self.pending_inputs.lock().unwrap().remove(id);
        self.agents.clear_automation(id);
        if let Err(error) = self.agents.kill(id) {
            tracing::warn!(agent_id = id, %error, "failed to stop agent after registration error");
        }
        let _ = self.store.agent_status(id, "exited");
        let _ = self.store.bot_run_launch_aborted(id);
    }

    /// Memory file for a node: the board repo's `.canvas/memory.md`, or the
    /// workspace's repo memory when node_id is a workspace.
    pub fn memory_path(&self, node_id: &str) -> PathBuf {
        let repo = if node_id == "main" {
            self.repo_root.clone()
        } else {
            self.store
                .workspace_repo(node_id)
                .ok()
                .flatten()
                .map(PathBuf::from)
                .unwrap_or_else(|| self.repo_root.clone())
        };
        repo.join(".canvas").join("memory.md")
    }

    /// Write PTY input honoring the supervised-input gate and report how the
    /// bytes were disposed. `supervised` agents hold destructive-looking input
    /// until the operator approves; automation deny-policies deliberately drop
    /// it rather than parking a run nobody is watching.
    pub fn gated_write_disposition(
        &self,
        agent_id: &str,
        bytes: &[u8],
    ) -> Result<InputDisposition, String> {
        gated_write_disposition_parts(
            &self.agents,
            &self.pending_inputs,
            agent_id,
            bytes,
            |message| self.emit_control(message),
        )
    }

    pub fn coordinator_input(&self, request: &CoordinatorInputRequest) -> CoordinatorInputReceipt {
        coordinator_input(
            &self.store,
            &self.agents,
            &self.pending_inputs,
            request,
            |message| self.emit_control(message),
        )
    }

    /// Write PTY input honoring the supervised-input gate. Returns true when
    /// the payload was written, held, or deliberately policy-dropped without
    /// a PTY error.
    pub fn gated_write(&self, agent_id: &str, bytes: &[u8]) -> bool {
        self.gated_write_disposition(agent_id, bytes).is_ok()
    }

    /// Spawn a PTY agent wired to emit events + persist. Shared by normal
    /// spawns, delegation children, automations, and chain-fallback retries.
    #[allow(clippy::too_many_arguments)]
    pub fn spawn(
        &self,
        name: &str,
        command: &str,
        cwd: &str,
        workspace_id: Option<&str>,
        permission: &str,
        board_id: Option<&str>,
        account_id: Option<&str>,
        initial_input: Option<&str>,
        bot_task_id: Option<&str>,
        chain_override: Option<Vec<String>>,
        automation: Option<(u64, bool)>,
        allow_bot_linkage: bool,
        plan_launch: bool,
    ) -> Result<(String, Option<String>, RegistrationGate), String> {
        self.spawn_internal(
            None,
            None,
            name,
            command,
            cwd,
            workspace_id,
            permission,
            board_id,
            account_id,
            initial_input,
            bot_task_id,
            chain_override,
            automation,
            allow_bot_linkage,
            plan_launch,
            false,
            None,
        )
    }

    /// Spawn a fresh agent with a caller-chosen identity while preserving the
    /// normal fallback chain. Automation reservations use this so the durable
    /// occurrence is correlated before the PTY can survive a host crash.
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_fresh_with_id(
        &self,
        agent_id: &str,
        name: &str,
        command: &str,
        cwd: &str,
        workspace_id: Option<&str>,
        permission: &str,
        board_id: Option<&str>,
        account_id: Option<&str>,
        initial_input: Option<&str>,
        bot_task_id: Option<&str>,
        chain_override: Option<Vec<String>>,
        automation: Option<(u64, bool)>,
        allow_bot_linkage: bool,
        plan_launch: bool,
    ) -> Result<(String, Option<String>, RegistrationGate), String> {
        self.spawn_internal(
            None,
            Some(agent_id),
            name,
            command,
            cwd,
            workspace_id,
            permission,
            board_id,
            account_id,
            initial_input,
            bot_task_id,
            chain_override,
            automation,
            allow_bot_linkage,
            plan_launch,
            false,
            None,
        )
    }

    /// Spawn a fresh agent using an identity/worktree reserved before launch.
    /// The id must come from `AgentManager::prepare_worktree`; callers use
    /// this when files must be copied into the target before the process can
    /// write there.
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_preallocated(
        &self,
        agent_id: &str,
        name: &str,
        command: &str,
        cwd: &str,
        workspace_id: Option<&str>,
        permission: &str,
        board_id: Option<&str>,
        account_id: Option<&str>,
        initial_input: Option<&str>,
        automation: Option<(u64, bool)>,
        acp_fork_source_session_id: Option<&str>,
    ) -> Result<(String, Option<String>, RegistrationGate), String> {
        self.spawn_internal(
            None,
            Some(agent_id),
            name,
            command,
            cwd,
            workspace_id,
            permission,
            board_id,
            account_id,
            initial_input,
            None,
            // Preallocated spawns are exact relaunches: fallback would move the
            // replacement into a different worktree than the prepared copy.
            Some(vec![command.to_string()]),
            automation,
            false,
            false,
            false,
            acp_fork_source_session_id,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_internal(
        &self,
        existing_id: Option<&str>,
        preallocated_id: Option<&str>,
        name: &str,
        command: &str,
        cwd: &str,
        workspace_id: Option<&str>,
        permission: &str,
        board_id: Option<&str>,
        account_id: Option<&str>,
        initial_input: Option<&str>,
        bot_task_id: Option<&str>,
        chain_override: Option<Vec<String>>,
        automation: Option<(u64, bool)>,
        allow_bot_linkage: bool,
        plan_launch: bool,
        restore_provider_session: bool,
        acp_fork_source_session_id: Option<&str>,
    ) -> Result<(String, Option<String>, RegistrationGate), String> {
        let prepared_session = if existing_id.is_none() {
            crate::cli_session::prepare_session(command)
        } else {
            None
        };
        let generated_acp_id = if existing_id.is_none()
            && preallocated_id.is_none()
            && prepared_session
                .as_ref()
                .is_some_and(|prepared| prepared.descriptor.provider == "acp")
        {
            Some(crate::agent::new_agent_id())
        } else {
            None
        };
        let preallocated_id = preallocated_id.or(generated_acp_id.as_deref());
        let launch_command = prepared_session
            .as_ref()
            .map(|prepared| prepared.launch_command.as_str())
            .unwrap_or(command);
        let (out_tx, mut out_rx) = mpsc::channel::<(String, Vec<u8>)>(256);
        let (exit_tx, exit_rx) = mpsc::unbounded_channel::<String>();
        // The exit watcher waits on this gate before processing any exit —
        // the PTY reader can report a death before spawn even returns, and
        // without the gate that exit would be handled with fallback state,
        // automation metadata, or delegation tickets not yet registered.
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();

        let output_core = self.clone();
        (self.spawner)(Box::pin(async move {
            while let Some((id, bytes)) = out_rx.recv().await {
                output_core.emit_pty(&id, &bytes);
            }
        }));

        self.watch_exits(exit_rx, ready_rx, workspace_id.map(str::to_string));

        let repo_root = if let Some(existing_id) = existing_id {
            // Respawn must reopen the durable worktree the agent already used.
            // Workspace membership can intentionally be gone by then; resolving
            // from the request would create a fresh checkout in the board repo.
            self.store
                .agent_repo_root(existing_id, &self.repo_root)
                .map_err(|e| e.to_string())?
        } else {
            match workspace_id {
                Some(workspace) => PathBuf::from(
                    self.store
                        .workspace_repo(workspace)
                        .map_err(|e| e.to_string())?
                        .ok_or_else(|| "workspace no longer exists".to_string())?,
                ),
                None => self.repo_root.clone(),
            }
        };
        // Named account: per-account config dir so several sign-ins of the
        // same CLI coexist. A referenced account that disappeared must fail
        // closed; silently launching the CLI's default account would violate
        // the operator's account selection.
        let account = match account_id {
            Some(id) => Some(
                self.store
                    .account_record(id)
                    .map_err(|e| e.to_string())?
                    .ok_or_else(|| "account no longer exists".to_string())?,
            ),
            None => None,
        };
        let pty_env: Vec<(String, String)> = account
            .and_then(|(cli, _label, dir, env)| {
                let abs = self.repo_root.join(&dir);
                let _ = std::fs::create_dir_all(&abs);
                // Account-level env override, else the CLI's known config-dir key.
                let key = env.or_else(|| crate::agent::account_env_key(&cli).map(str::to_string));
                key.map(|k| vec![(k, abs.to_string_lossy().to_string())])
            })
            .unwrap_or_default();
        // Workspace (or board) memory — injected as CANVAS_MEMORY.
        let mem_scope = workspace_id.unwrap_or("main");
        let mem_path = self.memory_path(mem_scope);
        if let Some(p) = mem_path.parent() {
            let _ = std::fs::create_dir_all(p);
        }
        if !mem_path.exists() {
            let _ = std::fs::write(&mem_path, "");
        }
        let mut pty_env = pty_env;
        pty_env.push((
            "CANVAS_MEMORY".to_string(),
            mem_path.to_string_lossy().to_string(),
        ));
        let env_board = board_id
            .map(str::to_string)
            .or_else(|| workspace_id.and_then(|w| self.store.workspace_board(w).ok().flatten()))
            .unwrap_or_else(|| "main".to_string());
        pty_env.push(("CANVAS_BOARD_ID".to_string(), env_board));
        if let Some(workspace) = workspace_id {
            pty_env.push(("CANVAS_WORKSPACE_ID".to_string(), workspace.to_string()));
        }
        // Fallback chain: sync spawn failures (missing binary, bad exec) retry
        // with the next CLI; early PTY deaths retry from the exit watcher.
        let configured = workspace_id.and_then(|w| self.store.workspace_chain(w).ok().flatten());
        let chain = chain_override.unwrap_or_else(|| {
            if account_id.is_some() || crate::cli_session::explicit_model(command).is_some() {
                let cli = command_cli(command);
                if cli.is_empty() {
                    Vec::new()
                } else {
                    vec![cli.to_string()]
                }
            } else {
                chain_for_spawn(configured, command_cli(command))
            }
        });
        let acp_session_id = if restore_provider_session {
            existing_id
                .and_then(|id| self.store.agent_session(id).ok().flatten())
                .and_then(|session| crate::cli_session::acp_restore_session_id(Some(&session)))
        } else {
            None
        };
        if let Some(prepared) = prepared_session
            .as_ref()
            .filter(|prepared| prepared.descriptor.provider == "acp")
        {
            let session_agent_id = preallocated_id
                .expect("ACP initial spawns always have a preallocated agent identity");
            self.store
                .set_agent_session(session_agent_id, &prepared.descriptor)
                .map_err(|error| {
                    format!("failed to persist ACP provider session before launch: {error}")
                })?;
        }
        let mut remaining: Vec<String> = chain.iter().skip(1).cloned().collect();
        let mut cmd_attempt = launch_command.to_string();
        let id = loop {
            let spawned = if let Some(existing_id) = existing_id {
                self.agents.spawn_with_id_and_acp_session(
                    existing_id,
                    name,
                    &cmd_attempt,
                    cwd,
                    &repo_root,
                    permission,
                    out_tx.clone(),
                    exit_tx.clone(),
                    &pty_env,
                    acp_session_id.clone(),
                    None,
                )
            } else if let Some(preallocated_id) = preallocated_id {
                self.agents.spawn_with_id_and_acp_session(
                    preallocated_id,
                    name,
                    &cmd_attempt,
                    cwd,
                    &repo_root,
                    permission,
                    out_tx.clone(),
                    exit_tx.clone(),
                    &pty_env,
                    None,
                    acp_fork_source_session_id.map(str::to_string),
                )
            } else {
                self.agents.spawn(
                    name,
                    &cmd_attempt,
                    cwd,
                    &repo_root,
                    permission,
                    out_tx.clone(),
                    exit_tx.clone(),
                    &pty_env,
                )
            };
            match spawned {
                Ok(id) => break id,
                Err(e) => {
                    if let Some(next) = remaining.first().cloned() {
                        tracing::warn!(error = %e, cli = %command_cli(&cmd_attempt), fallback = %next, "spawn failed — trying fallback CLI");
                        cmd_attempt = substitute_cli(
                            prepared_session
                                .as_ref()
                                .map(|_| command)
                                .unwrap_or(&cmd_attempt),
                            &next,
                        );
                        remaining.remove(0);
                        continue;
                    }
                    if prepared_session
                        .as_ref()
                        .is_some_and(|prepared| prepared.descriptor.provider == "acp")
                    {
                        if let Some(session_agent_id) = preallocated_id {
                            let _ = self.store.clear_unclassified_acp_session(session_agent_id);
                        }
                    }
                    return Err(e.to_string());
                }
            }
        };
        // Automation guardrails attach here — inside the spawn, before the
        // registration gate fires — so even a PTY dying in the meantime is
        // handled with the policy in place, and the fallback state carries it
        // to any replacement.
        if let Some((idle_secs, deny)) = automation {
            self.agents.set_automation(&id, idle_secs, deny);
        }
        if !remaining.is_empty() || plan_launch {
            self.pending_fallbacks.lock().unwrap().insert(
                id.clone(),
                FallbackState {
                    spawned_at: std::time::Instant::now(),
                    name: name.to_string(),
                    command: if prepared_session.is_some() {
                        command.to_string()
                    } else {
                        cmd_attempt.clone()
                    },
                    cwd: cwd.to_string(),
                    workspace_id: workspace_id.map(str::to_string),
                    permission: permission.to_string(),
                    board_id: board_id.map(str::to_string),
                    account_id: account_id.map(str::to_string),
                    automation,
                    remaining,
                    initial_input: initial_input.map(str::to_string),
                    bot_task_id: bot_task_id.map(str::to_string),
                    allow_bot_linkage,
                    plan_launch,
                },
            );
        }
        // The persisted command is the one that actually launched, which may
        // be a fallback substitute of the requested one.
        let session_matches_provider =
            prepared_session.is_some() && command_cli(&cmd_attempt) == command_cli(command);
        let command = if session_matches_provider {
            prepared_session
                .as_ref()
                .map(|prepared| prepared.display_command.as_str())
                .unwrap_or(cmd_attempt.as_str())
        } else {
            cmd_attempt.as_str()
        };
        // Board: explicit, else the workspace's board, else 'main'.
        let board = board_id
            .map(|b| b.to_string())
            .or_else(|| workspace_id.and_then(|w| self.store.workspace_board(w).ok().flatten()));
        let persist = if existing_id.is_some() {
            self.store.agent_restarted(&id)
        } else {
            self.store.agent_spawned_in_repo_with_bot_task(
                &id,
                name,
                command,
                &format!(".canvas-worktrees/{id}"),
                workspace_id,
                permission,
                board.as_deref(),
                account_id,
                bot_task_id,
                allow_bot_linkage,
                Some(&repo_root),
            )
        };
        if let Err(e) = persist {
            self.cleanup_unregistered_agent(&id);
            return Err(format!(
                "failed to persist agent before announcing spawn: {e}"
            ));
        }
        if let Err(e) = self.store.set_agent_cwd(&id, cwd) {
            self.cleanup_unregistered_agent(&id);
            return Err(format!("failed to persist agent working directory: {e}"));
        }
        if session_matches_provider
            && prepared_session
                .as_ref()
                .is_some_and(|prepared| prepared.descriptor.provider != "acp")
        {
            let prepared = prepared_session
                .as_ref()
                .expect("matching prepared session exists");
            if let Err(e) = self.store.set_agent_session(&id, &prepared.descriptor) {
                self.cleanup_unregistered_agent(&id);
                return Err(format!(
                    "failed to persist provider session before announcing spawn: {e}"
                ));
            }
        }
        if let Err(error) = self.store.ensure_agent_thread(&id) {
            tracing::warn!(error = %error, agent_id = %id, "failed to ensure durable conversation thread");
        }
        if let Some(text) = initial_input {
            if let Err(error) = self.store.append_thread_event(
                &id,
                "system_input",
                "canvas",
                text,
                None,
                serde_json::json!({ "transport": "initial_input" }),
            ) {
                tracing::warn!(error = %error, agent_id = %id, "failed to record initial thread input");
            } else {
                self.emit_control(ServerMsg::ThreadChanged {
                    agent_id: id.clone(),
                });
            }
        }
        Ok((id, board, ready_tx))
    }

    /// Exit watcher shared by `spawn` and `respawn`: holds processing until
    /// the registration gate fires, then handles chain fallback, persisted
    /// status, held-input cleanup and delegation tickets for each exit.
    fn watch_exits(
        &self,
        mut raw_exit_rx: mpsc::UnboundedReceiver<String>,
        ready_rx: tokio::sync::oneshot::Receiver<()>,
        original_workspace: Option<String>,
    ) {
        // Timestamp exits before the registration gate. Registration can be
        // slow under load; that delay must not make an immediate CLI death
        // look too old for chain fallback when the gate finally opens.
        let (timed_exit_tx, mut exit_rx) =
            mpsc::unbounded_channel::<(String, std::time::Instant)>();
        (self.spawner)(Box::pin(async move {
            while let Some(id) = raw_exit_rx.recv().await {
                if timed_exit_tx.send((id, std::time::Instant::now())).is_err() {
                    break;
                }
            }
        }));
        let watcher = self.clone();
        (self.spawner)(Box::pin(async move {
            // Hold exit processing until the spawning call signals that all
            // registration for this agent is complete. Dropping the sender
            // (spawn error paths) releases the watcher too.
            let _ = ready_rx.await;
            while let Some((id, exited_at)) = exit_rx.recv().await {
                // Chain fallback: a PTY dying within seconds of launch never
                // gave the operator a working agent — retry the next CLI with
                // the same parameters and announce the replacement.
                let bot_cancelled = match watcher.store.bot_run_finish_cancelled_agent(&id) {
                    Ok(cancelled) => cancelled,
                    Err(error) => {
                        tracing::warn!(agent_id = %id, %error, "could not reconcile cancelled bot execution");
                        false
                    }
                };
                let fb = watcher.pending_fallbacks.lock().unwrap().remove(&id);
                let startup_plan_failure = fb.as_ref().is_some_and(|fb| {
                    fb.plan_launch
                        && exited_at.saturating_duration_since(fb.spawned_at)
                            < std::time::Duration::from_secs(5)
                });
                let mut fell_back = false;
                if let Some(fb) = fb.filter(|_| !bot_cancelled) {
                    if exited_at.saturating_duration_since(fb.spawned_at)
                        < std::time::Duration::from_secs(5)
                        && !fb.remaining.is_empty()
                        && watcher
                            .agents
                            .scrollback(&id)
                            .and_then(|bytes| {
                                canvas_result_line_for(
                                    watcher.agents.cli_kind(&id),
                                    &String::from_utf8_lossy(&bytes),
                                )
                            })
                            .is_none()
                    {
                        let next = fb.remaining[0].clone();
                        let cmd = substitute_cli(&fb.command, &next);
                        let respawned = watcher.spawn(
                            &fb.name,
                            &cmd,
                            &fb.cwd,
                            fb.workspace_id.as_deref(),
                            &fb.permission,
                            fb.board_id.as_deref(),
                            fb.account_id.as_deref(),
                            fb.initial_input.as_deref(),
                            fb.bot_task_id.as_deref(),
                            // The replacement's chain is what remained — never
                            // recomputed, so a fully-dead chain ends instead of
                            // looping through the same failing CLIs forever.
                            Some(fb.remaining.clone()),
                            // Automation guardrails ride the fallback state —
                            // the replacement keeps the original's idle alert
                            // and approval policy instead of losing them with
                            // the dead agent's id.
                            fb.automation,
                            // Fallback preserves the trust level of the
                            // original launch rather than upgrading an
                            // agent-initiated spawn into operator linkage.
                            fb.allow_bot_linkage,
                            fb.plan_launch,
                        );
                        if let Ok((new_id, new_board, new_ready)) = respawned {
                            fell_back = true;
                            // Re-inject the queued task into the replacement —
                            // gated, so a supervised automation keeps its
                            // approval gate on the fallback too.
                            if let Some(text) = fb.initial_input.clone() {
                                let delayed = watcher.clone();
                                let target = new_id.clone();
                                (watcher.spawner)(Box::pin(async move {
                                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                                    if delayed.agents.is_acp(&target) {
                                        let _ = delayed.agents.write_prompt(&target, &text, None);
                                    } else {
                                        let mut data = text.into_bytes();
                                        data.push(b'\r');
                                        delayed.gated_write(&target, &data);
                                    }
                                }));
                            }
                            // A delegation awaiting this child's result moves to
                            // the replacement — otherwise the original exit marks
                            // the ticket failed and the parent's result is lost.
                            let moved_edges = watcher
                                .store
                                .reassign_open_delegations(&id, &new_id)
                                .unwrap_or_default();
                            for edge_id in &moved_edges {
                                watcher.emit_control(ServerMsg::DelegationReassigned {
                                    edge_id: edge_id.clone(),
                                    previous_to: id.clone(),
                                    to: new_id.clone(),
                                });
                            }
                            if let Err(error) =
                                watcher.store.automation_reassign_agent(&id, &new_id)
                            {
                                tracing::warn!(%error, from = %id, to = %new_id, "could not move automation run to fallback agent");
                            }
                            match watcher
                                .store
                                .reassign_plan_tasks_agent(&id, &new_id, "system")
                            {
                                Ok(moved) => {
                                    let boards: BTreeSet<String> =
                                        moved.into_iter().map(|(_, board_id)| board_id).collect();
                                    for board_id in boards {
                                        watcher.emit_plan_tasks_changed(&board_id);
                                    }
                                }
                                Err(error) => {
                                    tracing::warn!(%error, from = %id, to = %new_id, "could not move plan task assignments to fallback agent");
                                }
                            }
                            let edge = watcher.pending_results.lock().unwrap().remove(&id);
                            if let Some(edge) = edge {
                                // The replacement may have exited in the microseconds
                                // since spawn — its exit runs on a different watcher,
                                // so a ticket keyed to it would strand in flight.
                                // Already dead: fail the ticket now instead.
                                let replacement_live = watcher
                                    .agents
                                    .statuses()
                                    .iter()
                                    .any(|(aid, st)| aid == &new_id && *st != "exited");
                                if replacement_live {
                                    watcher
                                        .pending_results
                                        .lock()
                                        .unwrap()
                                        .insert(new_id.clone(), edge);
                                } else {
                                    let _ = watcher.store.delegation_failed(&edge, 0);
                                    watcher.emit_control(ServerMsg::DelegationFailed {
                                        edge_id: edge,
                                    });
                                }
                            }
                            // Registration for the replacement is complete
                            // (fallback state inside spawn, ticket transfer
                            // above) — release its exit watcher.
                            let _ = new_ready.send(());
                            let wt = watcher
                                .agents
                                .worktree(&new_id)
                                .map(|p| p.to_string_lossy().to_string());
                            watcher.emit_control(ServerMsg::Spawned {
                                private: watcher.store.bot_run_has_agent(&new_id).unwrap_or(false),
                                agent_id: new_id,
                                name: fb.name.clone(),
                                command: cmd.clone(),
                                permission: fb.permission.clone(),
                                workspace_id: fb.workspace_id.clone(),
                                board_id: new_board.or(fb.board_id.clone()),
                                fallback_from: Some(command_cli(&fb.command).to_string()),
                                worktree: wt,
                                session: None,
                            });
                        }
                    }
                }
                if startup_plan_failure && !fell_back {
                    match watcher.store.release_plan_tasks_agent(
                        &id,
                        "system",
                        "worker exited during startup",
                    ) {
                        Ok(moved) => {
                            let boards: BTreeSet<String> =
                                moved.into_iter().map(|(_, board_id)| board_id).collect();
                            for board_id in boards {
                                watcher.emit_plan_tasks_changed(&board_id);
                            }
                        }
                        Err(error) => {
                            tracing::warn!(%error, agent_id = %id, "could not release plan tasks after startup failure");
                        }
                    }
                }
                let mut startup_error = None;
                if !fell_back {
                    if let Some(output) = watcher.agents.scrollback(&id) {
                        if let Some(message) = crate::agent::shell_startup_failure(&output) {
                            startup_error = Some(message.clone());
                            watcher.emit_control(ServerMsg::Error {
                                agent_id: Some(id.clone()),
                                message,
                            });
                        }
                    }
                }
                let _ = watcher.store.agent_status(&id, "exited");
                // A same-id restart can be registered before this delayed
                // exit event is processed. The replacement owns the agent
                // credential now, so the old PTY's death must not revoke it.
                let replacement_live = watcher.agents.is_alive(&id);
                if !replacement_live {
                    if !fell_back {
                        let _ = watcher.store.automation_run_agent_exited(&id);
                    }
                    let _ = watcher
                        .store
                        .bot_run_agent_exited(&id, startup_error.as_deref());
                    if let Some(hook) = &watcher.agent_exit_hook {
                        hook(&id, exited_at);
                    }
                }
                // Held input keyed to a dead agent can never be approved —
                // drop it. On fallback the re-injection re-holds against the
                // replacement through the gate.
                if watcher.pending_inputs.lock().unwrap().remove(&id).is_some() {
                    watcher.emit_control(ServerMsg::ApprovalFailed {
                        agent_id: id.clone(),
                        pending: false,
                        message: "agent exited before approval; pending input was discarded".into(),
                    });
                }
                // Close delegation tickets waiting on this agent: last-chance
                // CANVAS_RESULT scan, else fail so the board isn't stuck in
                // flight. Skipped when the agent fell back — its ticket moved
                // to the replacement and belongs to the replacement's exit.
                if !fell_back {
                    // The in-memory ticket map is the primary key (a fallback
                    // replacement inherits the ticket under its own id, while
                    // the store row keeps the original's); the store scan
                    // sweeps tickets the map no longer holds — e.g. one
                    // removed by a kill confirmation before the PTY died.
                    let mut edges: Vec<String> = watcher
                        .pending_results
                        .lock()
                        .unwrap()
                        .remove(&id)
                        .into_iter()
                        .collect();
                    for (edge_id, _) in watcher
                        .store
                        .unresolved_delegations()
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|(_, to)| to == &id)
                    {
                        if !edges.contains(&edge_id) {
                            edges.push(edge_id);
                        }
                    }
                    if !edges.is_empty() {
                        let summary = watcher
                            .agents
                            .scrollback(&id)
                            .map(|b| String::from_utf8_lossy(&b).to_string())
                            .and_then(|t| canvas_result_line_for(watcher.agents.cli_kind(&id), &t))
                            .map(|s| s.trim().to_string());
                        let repo = original_workspace
                            .as_deref()
                            .and_then(|w| watcher.store.workspace_repo(w).ok().flatten())
                            .map(PathBuf::from)
                            .unwrap_or_else(|| watcher.repo_root.clone());
                        let files = watcher
                            .store
                            .agent_worktree_abs(&id, &repo)
                            .ok()
                            .flatten()
                            .map(|w| dirty_file_count(&w))
                            .unwrap_or(0);
                        for edge_id in edges {
                            if let Some(summary) = summary.clone() {
                                let _ =
                                    watcher.store.delegation_resolved(&edge_id, &summary, files);
                                watcher.emit_control(ServerMsg::Result {
                                    edge_id,
                                    summary,
                                    files,
                                });
                            } else {
                                let _ = watcher.store.delegation_failed(&edge_id, files);
                                watcher.emit_control(ServerMsg::DelegationFailed { edge_id });
                            }
                        }
                    }
                }
                watcher.emit_control(ServerMsg::Status {
                    agent_id: id,
                    status: AgentStatus::Exited,
                    source: crate::protocol::StatusSource::Process,
                });
            }
        }));
    }

    /// Re-launch an exited agent in place: same id, same worktree, same
    /// command — the durable-session answer to a daemon/app restart, and
    /// the generic counterpart to provider-aware resume: it restarts ANY
    /// command, not just the CLIs `cli_session` knows. Respawn is the
    /// fallback for when the detached shim is gone too — a reattached
    /// shell never reaches this path: same node, same files, same
    /// transcript, fresh shell.
    pub fn respawn(&self, agent_id: &str) -> Result<(), String> {
        let (id, name, command, _wt, status, workspace_id, permission, board_id, account_id) = self
            .store
            .agent_record(agent_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "no such agent".to_string())?;
        if status != "exited" {
            return Err("agent is still running".to_string());
        }
        let worktree = self
            .store
            .agent_worktree_abs(&id, &self.repo_root)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "agent has no recorded worktree".to_string())?;
        if !worktree.is_dir() {
            return Err("worktree is gone — spawn a new agent instead".to_string());
        }
        // Launch in the subdirectory the original spawn used — the row
        // stores it as `cwd` (v16), so respawn rides the same field the
        // provider-aware resume paths already honor.
        let spawn_rel = self
            .store
            .agent_cwd(&id)
            .ok()
            .unwrap_or_else(|| ".".to_string());
        let (id, board, ready) = self.spawn_internal(
            Some(&id),
            None,
            &name,
            &command,
            &spawn_rel,
            workspace_id.as_deref(),
            &permission,
            board_id.as_deref(),
            account_id.as_deref(),
            None,
            None,
            Some(vec![command.clone()]),
            None,
            false,
            false,
            true,
            None,
        )?;
        crate::control::restore_automation_guardrail(&self.store, &self.agents, &id);
        let _ = self.store.bot_run_agent_restarted(&id);
        let _ = ready.send(());
        let session = self.store.agent_session(&id).ok().flatten();
        self.emit_control(ServerMsg::Spawned {
            private: self.store.bot_run_has_agent(&id).unwrap_or(false),
            agent_id: id.clone(),
            name,
            command,
            permission,
            workspace_id,
            board_id: board.or(board_id),
            fallback_from: None,
            worktree: Some(worktree.to_string_lossy().to_string()),
            session,
        });
        // Attached terminals render the earlier session's scrollback — the
        // transcript file still holds it (respawned agents replay from
        // disk) and pushing it through PtyOutput keeps it out of the live
        // tail, where loop tickers would re-match stale output.
        if let Some(bytes) = self.agents.scrollback(&id) {
            if !bytes.is_empty() {
                self.emit_pty(&id, &bytes);
            }
        }
        self.emit_control(ServerMsg::Status {
            agent_id: id,
            status: AgentStatus::Idle,
            source: crate::protocol::StatusSource::Process,
        });
        Ok(())
    }

    /// Explicitly continue a persisted provider conversation while preserving
    /// the canvas node and worktree identity.
    pub fn resume_existing_agent(&self, agent_id: &str) -> Result<String, String> {
        let row = self
            .store
            .agents_snapshot()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|row| row.0 == agent_id)
            .ok_or_else(|| "agent session not found".to_string())?;
        if row.4 != "exited" {
            return Err("only an exited agent can be resumed".into());
        }
        let session = self.store.agent_session(agent_id).ok().flatten();
        let cwd = self.store.agent_cwd(agent_id).map_err(|e| e.to_string())?;
        let command = crate::cli_session::resume_session_command(&row.2, session.as_ref())
            .ok_or_else(|| "conversation resume is not supported for this command".to_string())?;
        self.store
            .agent_resume_started(agent_id)
            .map_err(|e| e.to_string())?;
        let resumed = self.spawn_internal(
            Some(&row.0),
            None,
            &row.1,
            &command,
            &cwd,
            row.5.as_deref(),
            &row.6,
            row.7.as_deref(),
            row.8.as_deref(),
            None,
            None,
            Some(vec![command.clone()]),
            None,
            false,
            false,
            true,
            None,
        );
        let resumed = match resumed {
            Ok(resumed) => resumed,
            Err(error) => {
                let _ = self.store.agent_resume_failed(agent_id);
                return Err(error);
            }
        };
        let (id, board, ready) = resumed;
        crate::control::restore_automation_guardrail(&self.store, &self.agents, &id);
        let _ = self.store.bot_run_agent_restarted(&id);
        let worktree = self
            .agents
            .worktree(&id)
            .map(|p| p.to_string_lossy().to_string());
        self.emit_control(ServerMsg::Spawned {
            private: self.store.bot_run_has_agent(&id).unwrap_or(false),
            agent_id: id.clone(),
            name: row.1,
            command: row.2,
            permission: row.6,
            workspace_id: row.5,
            board_id: board.or(row.7),
            fallback_from: None,
            worktree,
            session,
        });
        let _ = ready.send(());
        Ok(id)
    }

    /// Start a new Claude conversation in the same node/worktree. The stored
    /// provider identity is replaced only after the PTY spawn succeeds.
    pub fn fresh_agent_session(&self, agent_id: &str) -> Result<String, String> {
        let row = self
            .store
            .agents_snapshot()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|row| row.0 == agent_id)
            .ok_or_else(|| "agent session not found".to_string())?;
        if row.4 != "exited" {
            return Err("only an exited agent can start a fresh session".into());
        }
        let prepared = crate::cli_session::prepare_session(&row.2);
        let cwd = self.store.agent_cwd(agent_id).map_err(|e| e.to_string())?;
        let launch_command = prepared
            .as_ref()
            .map(|session| session.launch_command.as_str())
            .unwrap_or(&row.2);
        self.store
            .agent_resume_started(agent_id)
            .map_err(|e| e.to_string())?;
        if let Err(error) = self.store.automation_fresh_pending_agent(agent_id) {
            let _ = self.store.agent_resume_failed(agent_id);
            return Err(format!(
                "could not retire the prior automation run safely: {error}"
            ));
        }
        if let Some(prepared) = prepared
            .as_ref()
            .filter(|prepared| prepared.descriptor.provider == "acp")
        {
            // Clear the superseded opaque reference before the asynchronous
            // ACP runtime can publish the replacement; writing the placeholder
            // only after spawn would race a very fast provider classification.
            if let Err(error) = self.store.set_agent_session(agent_id, &prepared.descriptor) {
                let _ = self.store.agent_resume_failed(agent_id);
                if let Err(reactivate_error) = self
                    .store
                    .automation_reactivate_fresh_pending_agent(agent_id)
                {
                    tracing::warn!(error = %reactivate_error, agent_id = %agent_id, "failed to restore automation run after fresh session persistence failure");
                }
                return Err(format!(
                    "failed to replace the prior ACP provider session safely: {error}"
                ));
            }
        }
        let resumed = self.spawn_internal(
            Some(&row.0),
            None,
            &row.1,
            launch_command,
            &cwd,
            row.5.as_deref(),
            &row.6,
            row.7.as_deref(),
            row.8.as_deref(),
            None,
            None,
            Some(vec![launch_command.to_string()]),
            None,
            false,
            false,
            false,
            None,
        );
        let (id, board, ready) = match resumed {
            Ok(value) => value,
            Err(error) => {
                let _ = self.store.agent_resume_failed(agent_id);
                if let Err(reactivate_error) = self
                    .store
                    .automation_reactivate_fresh_pending_agent(agent_id)
                {
                    tracing::warn!(error = %reactivate_error, agent_id = %agent_id, "failed to restore automation run after fresh launch failure");
                }
                return Err(error);
            }
        };
        if let Err(error) = self.store.automation_supersede_agent(&id) {
            tracing::warn!(%error, agent_id = %id, "failed to supersede automation run for fresh session");
        }
        let session = prepared.map(|prepared| {
            if prepared.descriptor.provider != "acp" {
                if let Err(error) = self.store.set_agent_session(&id, &prepared.descriptor) {
                    tracing::warn!(%error, "failed to persist fresh provider session descriptor");
                }
            }
            prepared.descriptor
        });
        if let Err(error) = self.store.fork_agent_thread(&id) {
            tracing::warn!(%error, agent_id = %id, "failed to fork durable conversation thread for fresh session");
        } else if let Err(error) = self.store.ensure_agent_thread(&id) {
            tracing::warn!(%error, agent_id = %id, "failed to refresh fresh conversation thread metadata");
        } else {
            self.emit_control(ServerMsg::ThreadChanged {
                agent_id: id.clone(),
            });
        }
        let worktree = self
            .agents
            .worktree(&id)
            .map(|p| p.to_string_lossy().to_string());
        self.emit_control(ServerMsg::Spawned {
            private: self.store.bot_run_has_agent(&id).unwrap_or(false),
            agent_id: id.clone(),
            name: row.1,
            command: row.2,
            permission: row.6,
            workspace_id: row.5,
            board_id: board.or(row.7),
            fallback_from: None,
            worktree,
            session,
        });
        let _ = ready.send(());
        Ok(id)
    }

    /// Normal node spawn: low-level spawn + optional Plan-DAG assignment +
    /// quick-request injection + Spawned event.
    pub fn spawn_node(&self, mut params: SpawnParams) -> Result<String, String> {
        if params.bot.is_some() && (!params.bot_reservation_trusted || params.bot_task_id.is_none())
        {
            return Err("bot launches require operator identity and a bot task".into());
        }
        if let Some(bot) = params.bot.take() {
            let board = params.board_id.as_deref().unwrap_or("main").to_string();
            let task_id = params.bot_task_id.clone().expect("validated bot task id");
            // Reservation errors happen before this launch has a durable row;
            // return them directly so a duplicate active execution is never
            // misclassified as this launch's spawn failure.
            self.store
                .bot_action(
                    &board,
                    crate::store::bots::BotAction::Reserve {
                        bot,
                        ticket: params.bot_ticket.take(),
                        task_id,
                        run: params.name.clone(),
                    },
                )
                .map_err(|error| error.to_string())?;
        }
        let failure = params
            .bot_reservation_trusted
            .then(|| {
                params.bot_task_id.as_ref().map(|task_id| {
                    (
                        params.board_id.clone(),
                        task_id.clone(),
                        params.name.clone(),
                    )
                })
            })
            .flatten();
        let result = self.spawn_node_inner(params);
        if let (Err(error), Some((board_id, task_id, run))) = (&result, failure) {
            if let Err(mark_error) =
                self.store
                    .bot_run_spawn_failed(board_id.as_deref(), &task_id, &run, error)
            {
                tracing::warn!(error = %mark_error, "failed to record bot spawn failure");
            }
        }
        result
    }

    fn spawn_node_inner(&self, mut params: SpawnParams) -> Result<String, String> {
        let level = protocol::normalize_permission(params.permission.as_deref());
        let plan_task = if let Some(task_id) = params.plan_task_id {
            let launch = prepare_plan_launch(
                &self.store,
                task_id,
                params.workspace_id.as_deref(),
                params.board_id.as_deref(),
                params.initial_input.as_deref(),
            )?;
            params.workspace_id = launch.workspace_id.clone();
            params.board_id = Some(launch.board_id.clone());
            params.initial_input = Some(launch.initial_input.clone());
            Some(launch.task)
        } else {
            None
        };
        let prepared = params
            .base_ref
            .as_deref()
            .map(|base| {
                crate::agent::task_root(
                    &self.store,
                    &self.repo_root,
                    params.workspace_id.as_deref(),
                )
                .and_then(|root| self.agents.prepare_task_base(&root, &params.name, base))
            })
            .transpose()
            .map_err(|e| e.to_string())?;
        let (id, board, ready) = self.spawn_internal(
            None,
            prepared.as_ref().map(|p| p.agent_id.as_str()),
            &params.name,
            &params.command,
            &params.cwd,
            params.workspace_id.as_deref(),
            level,
            params.board_id.as_deref(),
            params.account_id.as_deref(),
            params.initial_input.as_deref(),
            params.bot_task_id.as_deref(),
            prepared
                .as_ref()
                .map(|_| vec![params.command.clone()])
                .or(params.chain_override),
            None,
            params.bot_reservation_trusted,
            plan_task.is_some(),
            false,
            None,
        )?;
        if let Some(task) = &plan_task {
            if let Err(error) = start_plan_launch(&self.store, task.id, &id) {
                // The task may have been claimed concurrently while the
                // worktree was being prepared. Do not leave an unassigned
                // worker running with a task prompt it cannot own.
                let _ = self.confirm_destructive(&id, "forget");
                return Err(format!(
                    "plan task #{} could not be assigned: {error}",
                    task.id
                ));
            }
        }
        if let Some(text) = params.initial_input.clone() {
            // Quick request: type the task once the CLI has booted. The copy
            // in the fallback state is NOT cleared on write — fallback only
            // fires when the original died within seconds of launch, so its
            // copy of the task never completed and re-running it on the
            // replacement is the correct retry semantics.
            let delayed = self.clone();
            let target = id.clone();
            (self.spawner)(Box::pin(async move {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                if delayed.agents.is_acp(&target) {
                    let _ = delayed.agents.write_prompt(&target, &text, None);
                } else {
                    let mut data = text.into_bytes();
                    data.push(b'\r');
                    // Initial prompts use the same supervised destructive-input
                    // gate as typed input; a held prompt can then only be released
                    // by the native UI.
                    let _ = delayed.gated_write(&target, &data);
                }
            }));
        }
        // Normal spawns register nothing beyond what spawn already did —
        // release the exit watcher.
        let _ = ready.send(());
        let wt = self
            .agents
            .worktree(&id)
            .map(|p| p.to_string_lossy().to_string());
        self.emit_control(ServerMsg::Spawned {
            private: self.store.bot_run_has_agent(&id).unwrap_or(false),
            agent_id: id.clone(),
            name: params.name,
            command: params.command,
            permission: level.to_string(),
            workspace_id: match self.store.agent_record(&id) {
                Ok(Some(row)) => row.5,
                _ => params.workspace_id,
            },
            board_id: board,
            fallback_from: None,
            worktree: wt,
            session: self.store.agent_session(&id).ok().flatten(),
        });
        if let Some(task) = &plan_task {
            self.emit_plan_tasks_changed(&task.board_id);
        }
        Ok(id)
    }

    /// Delegation: spawn a child and persist its result edge. The child must
    /// never climb above its parent's permission level.
    pub fn delegate(&self, params: DelegateParams) -> Result<Option<String>, String> {
        let parent = self.store.agent_record(&params.from).ok().flatten();
        let parent_level = parent.as_ref().map(|row| row.6.clone());
        if parent_level.is_none() && !params.allow_unpersisted_parent {
            return Err(format!("unknown delegation parent: {}", params.from));
        }
        if !params.allow_unpersisted_parent {
            let parent = parent.as_ref().expect("agent-authenticated parent row");
            let parent_board = parent.7.as_deref().unwrap_or("main");
            if params
                .board_id
                .as_deref()
                .is_some_and(|id| id != parent_board)
            {
                return Err("delegate board does not match the authenticated agent".into());
            }
            if params
                .account_id
                .as_deref()
                .is_some_and(|id| Some(id) != parent.8.as_deref())
            {
                return Err("delegate account does not match the authenticated agent".into());
            }
        }
        match self
            .store
            .prepare_delegation_dispatch(&params.from, params.request_id.as_deref())
            .map_err(|error| format!("could not check delegation dispatch: {error:#}"))?
        {
            crate::store::DelegationDispatch::New => {}
            crate::store::DelegationDispatch::Uncertain { request_id } => {
                self.emit_control(ServerMsg::DelegationDispatchUncertain {
                    request_id,
                    from: params.from,
                    name: params.name,
                    message: "The previous attempt has no confirmed ticket.".into(),
                });
                return Ok(None);
            }
            crate::store::DelegationDispatch::Accepted {
                request_id,
                edge_id,
                child_id,
            } => {
                self.emit_control(ServerMsg::DelegationAlreadyAccepted {
                    request_id,
                    edge_id,
                    from: params.from,
                    to: child_id.clone(),
                });
                return Ok(Some(child_id));
            }
        }
        let requested = protocol::normalize_permission(params.permission.as_deref());
        // A missing row is only reachable for a trusted operator surface such
        // as an orchestrator card; then there is no agent ceiling to inherit.
        let level = protocol::clamp_to_parent(requested, parent_level.as_deref());
        // Trusted operators may choose a board explicitly. Agent-authenticated
        // delegation is pinned to the parent's board/account instead: board
        // assignment scopes connector grants, so a child must not relocate its
        // own descendants into a more permissive board.
        let parent_row_board = parent.as_ref().and_then(|row| row.7.clone());
        let (parent_board, child_account) = if params.allow_unpersisted_parent {
            (
                params.board_id.clone().or(parent_row_board),
                params.account_id.clone(),
            )
        } else {
            let parent = parent.as_ref().expect("agent-authenticated parent row");
            (
                Some(parent.7.clone().unwrap_or_else(|| "main".to_string())),
                parent.8.clone(),
            )
        };
        // The delegation task is the child brief unless a caller supplies an
        // explicit initial prompt override.
        let initial_input = params
            .initial_input
            .clone()
            .or_else(|| (!params.task.trim().is_empty()).then(|| params.task.clone()));
        let (id, board, ready) = self.spawn(
            &params.name,
            &params.command,
            &params.cwd,
            params.workspace_id.as_deref(),
            level,
            parent_board.as_deref(),
            child_account.as_deref(),
            initial_input.as_deref(),
            None,
            None,
            None,
            false,
            false,
        )?;
        let edge_id = format!("edge-{}", &id[..8.min(id.len())]);
        if let Err(error) = self.store.delegation_created(
            &edge_id,
            &params.from,
            &id,
            &params.task,
            params.request_id.as_deref(),
        ) {
            self.cleanup_unregistered_agent(&id);
            let message = format!("failed to persist delegation before announcing spawn: {error}");
            if let Some(request_id) = params.request_id {
                self.emit_control(ServerMsg::DelegationDispatchUncertain {
                    request_id,
                    from: params.from,
                    name: params.name,
                    message,
                });
                return Ok(None);
            }
            return Err(message);
        }
        self.pending_results
            .lock()
            .unwrap()
            .insert(id.clone(), edge_id.clone());
        if let Some(text) = initial_input {
            // Type the brief once the CLI has booted (same delay as spawn).
            let delayed = self.clone();
            let target = id.clone();
            (self.spawner)(Box::pin(async move {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                if delayed.agents.is_acp(&target) {
                    let _ = delayed.agents.write_prompt(&target, &text, None);
                } else {
                    let mut data = text.into_bytes();
                    data.push(b'\r');
                    // Delegated briefs are usually agent-authored. They must pass
                    // the same supervised destructive-input gate as typed input;
                    // a held brief can then only be released by the native UI.
                    let _ = delayed.gated_write(&target, &data);
                }
            }));
        }
        let wt = self
            .agents
            .worktree(&id)
            .map(|p| p.to_string_lossy().to_string());
        self.emit_control(ServerMsg::Spawned {
            private: self.store.bot_run_has_agent(&id).unwrap_or(false),
            agent_id: id.clone(),
            name: params.name,
            command: params.command,
            permission: level.to_string(),
            workspace_id: match self.store.agent_record(&id) {
                Ok(Some(row)) => row.5,
                _ => params.workspace_id,
            },
            board_id: board,
            fallback_from: None,
            worktree: wt,
            session: self.store.agent_session(&id).ok().flatten(),
        });
        self.emit_control(ServerMsg::Delegation {
            request_id: params.request_id,
            edge_id,
            from: params.from,
            to: id.clone(),
            task: params.task,
        });
        // Publish the original edge before its exit watcher can reassign it
        // or return a result, even when the process exits immediately.
        let _ = ready.send(());
        Ok(Some(id))
    }

    /// Register an artifact and emit the protocol event. Returns the wire
    /// shape so a transport can answer its caller without re-reading the DB.
    pub fn artifact_create(
        &self,
        board_id: Option<String>,
        agent_id: Option<String>,
        kind: String,
        title: String,
        path: Option<String>,
        text: Option<String>,
    ) -> Result<protocol::SnapshotArtifact, String> {
        let id = format!("art-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let board = board_id
            .or_else(|| {
                agent_id
                    .as_deref()
                    .and_then(|a| self.store.agent_board(a).ok().flatten())
            })
            .unwrap_or_else(|| "main".to_string());
        let agent_name = agent_id
            .as_deref()
            .and_then(|a| self.store.agent_name(a).ok().flatten());
        self.store
            .artifact_created(
                &id,
                &board,
                agent_id.as_deref(),
                &kind,
                &title,
                path.as_deref(),
                text.as_deref(),
            )
            .map_err(|e| e.to_string())?;
        let artifact = protocol::SnapshotArtifact {
            artifact_id: id,
            board_id: board,
            agent_id,
            agent_name,
            kind,
            title,
            path,
            text,
            created_at: String::new(),
            mime: None,
            has_blob: false,
        };
        self.emit_control(ServerMsg::ArtifactCreated {
            artifact: artifact.clone(),
        });
        Ok(artifact)
    }

    /// Operator-confirmed destructive actions. Prompt text alone can never
    /// reach this method; transports must expose it as an explicit gesture.
    pub fn confirm_destructive(&self, agent_id: &str, action: &str) -> Result<(), String> {
        match action {
            "kill" => {
                // A deliberate kill is operator intent — never retry the chain.
                // Disarm BEFORE signaling the PTY: the exit watcher fires as soon
                // as the process closes and would claim the retry while the kill
                // was still returning.
                self.pending_fallbacks.lock().unwrap().remove(agent_id);
                self.agents.kill(agent_id).map_err(|e| e.to_string())?;
                let _ = self.store.agent_status(agent_id, "exited");
                self.pending_results.lock().unwrap().remove(agent_id);
                self.emit_control(ServerMsg::Status {
                    agent_id: agent_id.to_string(),
                    status: AgentStatus::Exited,
                    source: crate::protocol::StatusSource::Process,
                });
                Ok(())
            }
            "forget" => {
                // Forget is operator intent too — a live agent cleared within
                // seconds of launch must not respawn as a fallback. Disarm
                // BEFORE the kill so the exit watcher can't claim the retry
                // in between.
                let cleanup_private = self.store.bot_run_has_agent(agent_id).unwrap_or(false);
                let cleanup_context =
                    self.store
                        .agent_record(agent_id)
                        .ok()
                        .flatten()
                        .and_then(|row| {
                            self.store
                                .agent_repo_root(agent_id, &self.repo_root)
                                .ok()
                                .map(|repo| (row.1, repo))
                        });
                self.pending_fallbacks.lock().unwrap().remove(agent_id);
                // no-op if the agent is already gone
                let _ = self.agents.kill(agent_id);
                self.store
                    .remove_agent(agent_id)
                    .map_err(|e| e.to_string())?;
                if let Some((name, repo_root)) = cleanup_context {
                    let orchestrator = self.clone();
                    let cleanup_agent_id = agent_id.to_string();
                    std::thread::spawn(move || {
                        let message = crate::agent::worktree_cleanup_notice(
                            &repo_root,
                            &cleanup_agent_id,
                            &name,
                        );
                        if !cleanup_private {
                            if let Some(message) = message {
                                orchestrator.emit_control(ServerMsg::Notice { message });
                            }
                        }
                    });
                }
                self.emit_control(ServerMsg::Status {
                    agent_id: agent_id.to_string(),
                    status: AgentStatus::Exited,
                    source: crate::protocol::StatusSource::Process,
                });
                Ok(())
            }
            other => Err(format!("unknown destructive action: {other}")),
        }
    }

    pub fn approve_input(&self, agent_id: &str) -> Result<(), String> {
        let bytes = self.pending_inputs.lock().unwrap().remove(agent_id);
        match bytes {
            Some(b) => {
                self.agents.write(agent_id, &b).map_err(|e| e.to_string())?;
                if let Err(error) = self.store.append_thread_event(
                    agent_id,
                    "approval",
                    "operator",
                    "",
                    None,
                    serde_json::json!({ "decision": "approved" }),
                ) {
                    tracing::warn!(%error, agent_id = %agent_id, "failed to record durable input approval");
                } else {
                    self.emit_control(ServerMsg::ThreadChanged {
                        agent_id: agent_id.to_string(),
                    });
                }
                self.emit_control(ServerMsg::ApprovalResolved {
                    agent_id: agent_id.to_string(),
                    approved: true,
                });
                Ok(())
            }
            None => Err("no pending input to approve".to_string()),
        }
    }

    pub fn deny_input(&self, agent_id: &str) -> Result<(), String> {
        if self
            .pending_inputs
            .lock()
            .unwrap()
            .remove(agent_id)
            .is_none()
        {
            return Err("no pending input to deny".to_string());
        }
        if let Err(error) = self.store.append_thread_event(
            agent_id,
            "approval",
            "operator",
            "",
            None,
            serde_json::json!({ "decision": "denied" }),
        ) {
            tracing::warn!(%error, agent_id = %agent_id, "failed to record durable input denial");
        } else {
            self.emit_control(ServerMsg::ThreadChanged {
                agent_id: agent_id.to_string(),
            });
        }
        self.emit_control(ServerMsg::ApprovalResolved {
            agent_id: agent_id.to_string(),
            approved: false,
        });
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod edge_tests {
    use super::*;
    use crate::{agent::AgentManager, store::Store};
    use std::{os::unix::fs::PermissionsExt, process::Command, time::Duration};

    fn git_repo(root: &std::path::Path) {
        std::fs::create_dir_all(root).unwrap();
        for args in [
            vec!["init"],
            vec!["config", "user.email", "canvas@test"],
            vec!["config", "user.name", "Canvas Test"],
        ] {
            assert!(Command::new("git")
                .arg("-C")
                .arg(root)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(
            root.join("README.md"),
            "fixture
",
        )
        .unwrap();
        assert!(Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["add", "README.md"])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["commit", "-qm", "fixture"])
            .status()
            .unwrap()
            .success());
    }

    fn core(root: &std::path::Path) -> (Arc<Store>, Arc<AgentManager>, Orchestrator) {
        let store = Arc::new(Store::open(root).unwrap());
        let agents = Arc::new(AgentManager::new());
        let orchestrator = Orchestrator::new(
            store.clone(),
            agents.clone(),
            root.to_path_buf(),
            tokio_task_spawner(),
        );
        (store, agents, orchestrator)
    }

    #[tokio::test]
    async fn native_spawn_with_missing_account_fails_closed() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        let (store, _agents, orchestrator) = core(&root);
        let error = orchestrator
            .spawn(
                "missing account",
                "bash",
                ".",
                None,
                "auto",
                None,
                Some("deleted-account"),
                None,
                None,
                None,
                None,
                false,
                false,
            )
            .expect_err("a stale account id must not fall through to default authentication");
        assert!(
            error.contains("account no longer exists"),
            "unexpected error: {error}"
        );
        assert!(
            store.agents_snapshot().unwrap().is_empty(),
            "the failed closed launch must not register a board node"
        );
    }

    #[tokio::test]
    async fn native_workspace_spawn_uses_the_current_board_after_a_move() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        git_repo(&root);
        let (store, agents, orchestrator) = core(&root);
        store
            .workspace_created("ws-moving", "moving", root.to_str().unwrap(), None)
            .unwrap();
        store.board_created("release-board", "release").unwrap();
        assert!(store
            .node_moved_to_board("ws-moving", "release-board")
            .unwrap());

        let (agent_id, board, ready) = orchestrator
            .spawn(
                "board moved",
                "sh",
                ".",
                Some("ws-moving"),
                "auto",
                None,
                None,
                None,
                None,
                None,
                None,
                false,
                false,
            )
            .unwrap();
        let _ = ready.send(());
        assert_eq!(board.as_deref(), Some("release-board"));
        agents.kill(&agent_id).unwrap();
    }

    #[tokio::test]
    async fn native_named_account_injects_config_and_does_not_cross_cli_fallback() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        git_repo(&root);
        let shim_dir = temp.path().join("bin");
        std::fs::create_dir_all(&shim_dir).unwrap();
        let env_log = temp.path().join("claude-env.txt");
        let claude = shim_dir.join("claude");
        std::fs::write(
            &claude,
            r#"#!/bin/sh
printf '%s' "$CLAUDE_CONFIG_DIR" > "$CANVAS_TEST_ACCOUNT_ENV"
exit 1
"#,
        )
        .unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let codex = shim_dir.join("codex");
        std::fs::write(
            &codex,
            r#"#!/bin/sh
sleep 30
"#,
        )
        .unwrap();
        std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();

        let (store, agents, orchestrator) = core(&root);
        agents.prepend_path_entry(&shim_dir);
        agents.set_env(
            "CANVAS_TEST_ACCOUNT_ENV",
            env_log.to_string_lossy().as_ref(),
        );
        store
            .account_created(
                "acct-claude",
                "claude",
                "work",
                "accounts/claude-work",
                None,
            )
            .unwrap();
        store
            .workspace_created("ws-account-chain", "chain", root.to_str().unwrap(), None)
            .unwrap();
        store
            .set_workspace_chain(
                "ws-account-chain",
                &["claude".to_string(), "codex".to_string()],
            )
            .unwrap();

        let (agent_id, _, ready) = orchestrator
            .spawn(
                "named account",
                "claude",
                ".",
                Some("ws-account-chain"),
                "auto",
                None,
                Some("acct-claude"),
                None,
                None,
                None,
                None,
                false,
                false,
            )
            .unwrap();
        let _ = ready.send(());
        tokio::time::sleep(Duration::from_millis(1200)).await;
        let rows = store.agents_snapshot().unwrap();
        assert_eq!(
            rows.len(),
            1,
            "a named account must not silently fall back onto another provider: {rows:?}"
        );
        assert_eq!(rows[0].0, agent_id);
        assert_eq!(
            std::fs::read_to_string(&env_log).unwrap(),
            root.join("accounts/claude-work").to_string_lossy()
        );
    }

    #[tokio::test]
    async fn native_explicit_model_does_not_cross_cli_fallback() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        git_repo(&root);
        let shim_dir = temp.path().join("bin");
        std::fs::create_dir_all(&shim_dir).unwrap();
        for (name, body) in [
            (
                "claude",
                "#!/bin/sh
exit 1
",
            ),
            (
                "codex",
                "#!/bin/sh
sleep 30
",
            ),
        ] {
            let shim = shim_dir.join(name);
            std::fs::write(&shim, body).unwrap();
            std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let (store, agents, orchestrator) = core(&root);
        agents.prepend_path_entry(&shim_dir);
        store
            .workspace_created("ws-chain", "chain", root.to_str().unwrap(), None)
            .unwrap();
        store
            .set_workspace_chain("ws-chain", &["claude".to_string(), "codex".to_string()])
            .unwrap();

        let (agent_id, _, ready) = orchestrator
            .spawn(
                "explicit model",
                "claude --model sonnet",
                ".",
                Some("ws-chain"),
                "auto",
                None,
                None,
                None,
                None,
                None,
                None,
                false,
                false,
            )
            .unwrap();
        let _ = ready.send(());
        tokio::time::sleep(Duration::from_millis(1600)).await;
        let rows = store.agents_snapshot().unwrap();
        assert_eq!(
            rows.len(),
            1,
            "an operator-selected model must not silently move onto another provider: {rows:?}"
        );
        assert_eq!(rows[0].0, agent_id);
        assert_eq!(rows[0].2, "claude --model sonnet");
        let session = store.agent_session(&agent_id).unwrap().unwrap();
        assert_eq!(session.provider, "claude-code");
        assert_eq!(session.strategy, "explicit-id");
    }
}

#[cfg(all(test, unix))]
mod resume_tests {
    use super::*;
    use crate::{agent::AgentManager, store::Store};
    use std::{os::unix::fs::PermissionsExt, process::Command, time::Duration};

    #[tokio::test]
    async fn resumes_opencode_with_same_node_worktree_and_saved_transcript() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        for args in [
            vec!["init"],
            vec!["config", "user.email", "canvas@test"],
            vec!["config", "user.name", "Canvas Test"],
        ] {
            assert!(Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(root.join("README.md"), "fixture\n").unwrap();
        let resume_dir = root.join("docs/guide");
        std::fs::create_dir_all(&resume_dir).unwrap();
        std::fs::write(resume_dir.join("README.md"), "resume cwd fixture\n").unwrap();
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "README.md", "docs/guide/README.md"])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["commit", "-m", "fixture"])
            .status()
            .unwrap()
            .success());

        let shim_dir = temp.path().join("bin");
        std::fs::create_dir_all(&shim_dir).unwrap();
        let args_path = temp.path().join("opencode-args.txt");
        let cwd_path = temp.path().join("opencode-cwd.txt");
        let shim = shim_dir.join("opencode");
        std::fs::write(&shim, "#!/bin/sh\nprintf '%s\\n' \"$*\" > \"$CANVAS_TEST_ARGS\"\npwd > \"$CANVAS_TEST_CWD\"\nprintf 'simulated resume output\\n'\nsleep 30\n").unwrap();
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();

        let store = Arc::new(Store::open(&root).unwrap());
        store
            .agent_spawned(
                "resume-stable-id",
                "opencode",
                "opencode",
                ".canvas-worktrees/resume-stable-id",
                None,
                "auto",
                None,
                None,
            )
            .unwrap();
        let session = crate::cli_session::prepare_session("opencode")
            .unwrap()
            .descriptor;
        store
            .set_agent_session("resume-stable-id", &session)
            .unwrap();
        store
            .set_agent_cwd("resume-stable-id", "docs/guide")
            .unwrap();
        store.agent_status("resume-stable-id", "exited").unwrap();
        let agents = Arc::new(AgentManager::new());
        agents.prepend_path_entry(&shim_dir);
        agents.set_env("CANVAS_TEST_ARGS", args_path.to_string_lossy().as_ref());
        agents.set_env("CANVAS_TEST_CWD", cwd_path.to_string_lossy().as_ref());
        let transcript_dir = root.join(".canvas/transcripts");
        std::fs::create_dir_all(&transcript_dir).unwrap();
        std::fs::write(
            transcript_dir.join("resume-stable-id.bin"),
            b"previous conversation tail\n",
        )
        .unwrap();
        agents.set_transcript_dir(&transcript_dir);
        let orchestrator = Orchestrator::new(
            store.clone(),
            agents.clone(),
            root.clone(),
            tokio_task_spawner(),
        );
        let mut controls = orchestrator.subscribe_control();

        let resumed_id = orchestrator
            .resume_existing_agent("resume-stable-id")
            .unwrap();
        assert_eq!(resumed_id, "resume-stable-id");
        let event = tokio::time::timeout(Duration::from_secs(2), controls.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(event, ServerMsg::Spawned { ref agent_id, ref command, .. } if agent_id == "resume-stable-id" && command == "opencode")
        );
        if let ServerMsg::Spawned {
            session: Some(session),
            ..
        } = &event
        {
            assert_eq!(
                session.capabilities().restore,
                crate::cli_session::RestoreConfidence::ProviderContinuation
            );
            assert_eq!(
                serde_json::to_value(session).unwrap()["capabilities"]["input"],
                "terminal_pty"
            );
        } else {
            panic!("resumed opencode spawn must carry its adapter session");
        }
        let worktree = agents.worktree(&resumed_id).unwrap();
        assert_eq!(worktree, root.join(".canvas-worktrees/resume-stable-id"));
        assert!(
            String::from_utf8_lossy(&agents.scrollback(&resumed_id).unwrap())
                .contains("previous conversation tail")
        );

        for _ in 0..100 {
            if std::fs::read_to_string(&cwd_path).is_ok_and(|cwd| !cwd.trim().is_empty()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            std::fs::read_to_string(&args_path).unwrap().trim(),
            "--mini --continue"
        );
        assert_eq!(
            std::fs::read_to_string(&cwd_path).unwrap().trim(),
            std::fs::canonicalize(worktree.join("docs/guide"))
                .unwrap()
                .to_string_lossy()
        );
        assert_eq!(store.agents_snapshot().unwrap()[0].0, resumed_id);
        assert_eq!(store.agents_snapshot().unwrap()[0].4, "idle");
        agents.kill(&resumed_id).unwrap();
    }

    #[tokio::test]
    async fn failed_resume_restores_exited_status() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        let store = Arc::new(Store::open(&root).unwrap());
        store
            .agent_spawned(
                "resume-failed-id",
                "opencode",
                "opencode",
                ".canvas-worktrees/resume-failed-id",
                None,
                "auto",
                None,
                None,
            )
            .unwrap();
        store.agent_status("resume-failed-id", "exited").unwrap();
        let agents = Arc::new(AgentManager::new());
        let orchestrator = Orchestrator::new(store.clone(), agents, root, tokio_task_spawner());

        let error = orchestrator
            .resume_existing_agent("resume-failed-id")
            .unwrap_err();

        assert!(!error.is_empty());
        assert_eq!(store.agents_snapshot().unwrap()[0].4, "exited");
    }

    #[tokio::test]
    async fn native_watcher_marks_final_automation_process_exit_ended() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        for args in [
            vec!["init"],
            vec!["config", "user.email", "canvas@test"],
            vec!["config", "user.name", "Canvas Test"],
        ] {
            assert!(Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(root.join("README.md"), "fixture\n").unwrap();
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "README.md"])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["commit", "-m", "fixture"])
            .status()
            .unwrap()
            .success());

        let store = Arc::new(Store::open(&root).unwrap());
        store
            .automation_created(
                "native-automation",
                "automation",
                "check",
                "bash -c 'exit 0'",
                None,
                "supervised",
                5,
                "deny",
                Some(60),
                None,
                None,
            )
            .unwrap();
        let agents = Arc::new(AgentManager::new());
        let orchestrator =
            Orchestrator::new(store.clone(), agents, root.clone(), tokio_task_spawner());
        let preallocated_id = "native-automation-worker";
        store
            .automation_manual_reserved("native-automation", preallocated_id, 5, "deny")
            .unwrap();
        let (agent_id, _, ready) = orchestrator
            .spawn_fresh_with_id(
                preallocated_id,
                "automation",
                "bash -c 'exit 0'",
                ".",
                None,
                "supervised",
                None,
                None,
                None,
                None,
                None,
                Some((5, true)),
                false,
                false,
            )
            .unwrap();
        assert_eq!(agent_id, preallocated_id);
        store
            .automation_manual_started("native-automation", &agent_id, 5, "deny")
            .unwrap();
        let _ = ready.send(());

        let db_path = root.join(".canvas/board.db");
        let mut ended = false;
        for _ in 0..100 {
            let state: String = rusqlite::Connection::open(&db_path)
                .unwrap()
                .query_row(
                    "SELECT state FROM automation_ticks WHERE agent_id=?1",
                    [agent_id.as_str()],
                    |row| row.get(0),
                )
                .unwrap();
            if state == "ended" {
                ended = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        assert!(
            ended,
            "native watcher must close the final automation process as ended"
        );
    }

    #[tokio::test]
    async fn failed_fresh_session_keeps_automation_occurrence_resumable() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        let store = Arc::new(Store::open(&root).unwrap());
        store
            .agent_spawned(
                "fresh-failed-id",
                "worker",
                "bash",
                ".canvas-worktrees/fresh-failed-id",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        store
            .automation_created(
                "fresh-failed-automation",
                "automation",
                "check",
                "bash",
                None,
                "supervised",
                9,
                "deny",
                Some(60),
                None,
                None,
            )
            .unwrap();
        store
            .automation_manual_started("fresh-failed-automation", "fresh-failed-id", 9, "deny")
            .unwrap();
        store.agent_status("fresh-failed-id", "exited").unwrap();
        let agents = Arc::new(AgentManager::new());
        let orchestrator = Orchestrator::new(store.clone(), agents, root, tokio_task_spawner());

        let error = orchestrator
            .fresh_agent_session("fresh-failed-id")
            .unwrap_err();

        assert!(!error.is_empty());
        assert_eq!(store.agents_snapshot().unwrap()[0].4, "exited");
        assert_eq!(
            store.automation_guardrails_for_agent("fresh-failed-id").unwrap(),
            Some((9, "deny".to_string())),
            "a failed fresh launch must not retire the automation run the operator may still resume"
        );
    }

    #[tokio::test]
    async fn fresh_session_supports_custom_commands_without_provider_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        for args in [
            vec!["init"],
            vec!["config", "user.email", "canvas@test"],
            vec!["config", "user.name", "Canvas Test"],
        ] {
            assert!(Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(root.join("README.md"), "fixture\n").unwrap();
        let fresh_dir = root.join("docs/guide");
        std::fs::create_dir_all(&fresh_dir).unwrap();
        std::fs::write(fresh_dir.join("README.md"), "fresh cwd fixture\n").unwrap();
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "README.md", "docs/guide/README.md"])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["commit", "-m", "fixture"])
            .status()
            .unwrap()
            .success());

        let store = Arc::new(Store::open(&root).unwrap());
        store
            .agent_spawned(
                "fresh-custom-id",
                "shell",
                "bash -c 'pwd > \"$CANVAS_TEST_CWD\"; sleep 30'",
                ".canvas-worktrees/fresh-custom-id",
                None,
                "auto",
                None,
                None,
            )
            .unwrap();
        store
            .set_agent_cwd("fresh-custom-id", "docs/guide")
            .unwrap();
        store
            .automation_created(
                "fresh-automation",
                "automation",
                "check",
                "bash",
                None,
                "supervised",
                5,
                "deny",
                Some(60),
                None,
                None,
            )
            .unwrap();
        store
            .automation_manual_started("fresh-automation", "fresh-custom-id", 5, "deny")
            .unwrap();
        store.agent_status("fresh-custom-id", "exited").unwrap();
        store
            .append_thread_event(
                "fresh-custom-id",
                "operator_input",
                "operator",
                "before fresh session",
                None,
                serde_json::json!({}),
            )
            .unwrap();
        let original_thread = store
            .agent_thread("fresh-custom-id")
            .unwrap()
            .expect("initial durable thread");
        let agents = Arc::new(AgentManager::new());
        let cwd_path = temp.path().join("fresh-cwd.txt");
        agents.set_env("CANVAS_TEST_CWD", cwd_path.to_string_lossy().as_ref());
        let orchestrator =
            Orchestrator::new(store.clone(), agents.clone(), root, tokio_task_spawner());

        let fresh_id = orchestrator.fresh_agent_session("fresh-custom-id").unwrap();

        assert_eq!(fresh_id, "fresh-custom-id");
        assert!(store.agent_session(&fresh_id).unwrap().is_none());
        assert_eq!(
            store.automation_guardrails_for_agent(&fresh_id).unwrap(),
            None,
            "a fresh conversation must not inherit the prior automation run's policy"
        );
        assert_ne!(agents.status(&fresh_id), Some("exited"));
        let fresh_thread = store
            .agent_thread(&fresh_id)
            .unwrap()
            .expect("fresh durable thread");
        assert_ne!(fresh_thread.thread_id, original_thread.thread_id);
        assert_eq!(
            fresh_thread.origin_thread_id.as_deref(),
            Some(original_thread.thread_id.as_str()),
            "fresh provider sessions fork the durable conversation while respawn/resume keep it"
        );
        assert!(
            store
                .thread_events(&fresh_id, None, 20)
                .unwrap()
                .events
                .is_empty(),
            "the forked conversation starts empty instead of copying terminal scrollback"
        );
        for _ in 0..100 {
            if cwd_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            std::fs::read_to_string(&cwd_path).unwrap().trim(),
            std::fs::canonicalize(agents.worktree(&fresh_id).unwrap().join("docs/guide"),)
                .unwrap()
                .to_string_lossy()
        );
        agents.kill(&fresh_id).unwrap();
    }

    #[tokio::test]
    async fn resumes_codex_in_same_node_worktree_with_saved_transcript() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        for args in [
            vec!["init"],
            vec!["config", "user.email", "canvas@test"],
            vec!["config", "user.name", "Canvas Test"],
        ] {
            assert!(Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(root.join("README.md"), "fixture\n").unwrap();
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "README.md"])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["commit", "-m", "fixture"])
            .status()
            .unwrap()
            .success());

        let shim_dir = temp.path().join("bin");
        std::fs::create_dir_all(&shim_dir).unwrap();
        let args_path = temp.path().join("codex-args.txt");
        let shim = shim_dir.join("codex");
        std::fs::write(
            &shim,
            "#!/bin/sh\nprintf '%s|%s\\n' \"$*\" \"$PWD\" > \"$CANVAS_TEST_ARGS\"\nprintf 'simulated Codex continuation output\\n'\nsleep 30\n",
        )
        .unwrap();
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();

        let prepared = crate::cli_session::prepare_session("codex").unwrap();
        let store = Arc::new(Store::open(&root).unwrap());
        store
            .agent_spawned(
                "codex-resume-stable-id",
                "codex",
                "codex",
                ".canvas-worktrees/codex-resume-stable-id",
                None,
                "auto",
                None,
                None,
            )
            .unwrap();
        store
            .agent_status("codex-resume-stable-id", "exited")
            .unwrap();
        store
            .set_agent_session("codex-resume-stable-id", &prepared.descriptor)
            .unwrap();

        let agents = Arc::new(AgentManager::new());
        agents.prepend_path_entry(&shim_dir);
        agents.set_env("CANVAS_TEST_ARGS", args_path.to_string_lossy().as_ref());
        let transcript_dir = root.join(".canvas/transcripts");
        std::fs::create_dir_all(&transcript_dir).unwrap();
        std::fs::write(
            transcript_dir.join("codex-resume-stable-id.bin"),
            b"previous Codex conversation tail\n",
        )
        .unwrap();
        agents.set_transcript_dir(&transcript_dir);
        let orchestrator = Orchestrator::new(
            store.clone(),
            agents.clone(),
            root.clone(),
            tokio_task_spawner(),
        );

        let resumed_id = orchestrator
            .resume_existing_agent("codex-resume-stable-id")
            .unwrap();
        assert_eq!(resumed_id, "codex-resume-stable-id");
        let worktree = agents.worktree(&resumed_id).unwrap();
        assert_eq!(
            std::fs::canonicalize(&worktree).unwrap(),
            std::fs::canonicalize(root.join(".canvas-worktrees/codex-resume-stable-id")).unwrap()
        );
        assert!(
            String::from_utf8_lossy(&agents.scrollback(&resumed_id).unwrap())
                .contains("previous Codex conversation tail")
        );

        for _ in 0..100 {
            if args_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let invocation = std::fs::read_to_string(&args_path).unwrap();
        let (args, cwd) = invocation.trim().split_once('|').unwrap();
        assert_eq!(args, "resume --last");
        assert_eq!(
            std::fs::canonicalize(PathBuf::from(cwd)).unwrap(),
            std::fs::canonicalize(worktree).unwrap()
        );
        assert_eq!(store.agents_snapshot().unwrap()[0].0, resumed_id);
        agents.kill(&resumed_id).unwrap();
    }

    #[tokio::test]
    async fn resumes_claude_with_persisted_explicit_session_id() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        for args in [
            vec!["init"],
            vec!["config", "user.email", "canvas@test"],
            vec!["config", "user.name", "Canvas Test"],
        ] {
            assert!(Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(root.join("README.md"), "fixture\n").unwrap();
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "README.md"])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["commit", "-m", "fixture"])
            .status()
            .unwrap()
            .success());

        let shim_dir = temp.path().join("bin");
        std::fs::create_dir_all(&shim_dir).unwrap();
        let args_path = temp.path().join("claude-args.txt");
        let shim = shim_dir.join("claude");
        std::fs::write(&shim, "#!/bin/sh\nprintf '%s\\n' \"$*\" > \"$CANVAS_TEST_ARGS\"\nif [ \"$1\" = \"--resume\" ]; then printf 'Error: session ID not found\\n'; exit 1; fi\nprintf 'simulated fresh Claude session\\n'\nsleep 30\n").unwrap();
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();

        let store = Arc::new(Store::open(&root).unwrap());
        let descriptor = crate::cli_session::prepare_session("claude")
            .unwrap()
            .descriptor;
        store
            .agent_spawned(
                "claude-stable-id",
                "Claude",
                "claude",
                ".canvas-worktrees/claude-stable-id",
                None,
                "auto",
                None,
                None,
            )
            .unwrap();
        store
            .set_agent_session("claude-stable-id", &descriptor)
            .unwrap();
        store.agent_status("claude-stable-id", "exited").unwrap();
        let agents = Arc::new(AgentManager::new());
        agents.prepend_path_entry(&shim_dir);
        agents.set_env("CANVAS_TEST_ARGS", args_path.to_string_lossy().as_ref());
        let transcript_dir = root.join(".canvas/transcripts");
        std::fs::create_dir_all(&transcript_dir).unwrap();
        std::fs::write(
            transcript_dir.join("claude-stable-id.bin"),
            b"prior Claude transcript\n",
        )
        .unwrap();
        agents.set_transcript_dir(&transcript_dir);
        let orchestrator = Orchestrator::new(
            store.clone(),
            agents.clone(),
            root.clone(),
            tokio_task_spawner(),
        );
        let resumed_id = orchestrator
            .resume_existing_agent("claude-stable-id")
            .unwrap();
        assert_eq!(resumed_id, "claude-stable-id");
        assert_eq!(
            store.agent_session(&resumed_id).unwrap(),
            Some(descriptor.clone())
        );
        for _ in 0..100 {
            if args_path.exists() && store.agents_snapshot().unwrap()[0].4 == "exited" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(store.agents_snapshot().unwrap()[0].4, "exited");
        let id = descriptor.session_id.unwrap();
        assert_eq!(
            std::fs::read_to_string(&args_path).unwrap().trim(),
            format!("--resume {id}")
        );
        let stale_transcript =
            String::from_utf8_lossy(&agents.scrollback(&resumed_id).unwrap()).to_string();
        assert!(stale_transcript.contains("prior Claude transcript"));
        assert!(stale_transcript.contains("session ID not found"));
        let fresh_id = orchestrator
            .fresh_agent_session("claude-stable-id")
            .unwrap();
        assert_eq!(fresh_id, resumed_id);
        let fresh_session = store.agent_session(&fresh_id).unwrap().unwrap();
        let fresh_provider_id = fresh_session.session_id.unwrap();
        assert_ne!(fresh_provider_id, id);
        for _ in 0..100 {
            let args = std::fs::read_to_string(&args_path).unwrap_or_default();
            if args.contains(&fresh_provider_id) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            std::fs::read_to_string(&args_path).unwrap().trim(),
            format!("--session-id {fresh_provider_id}")
        );
        assert_eq!(
            agents.worktree(&fresh_id).unwrap(),
            root.join(".canvas-worktrees/claude-stable-id")
        );
        assert!(
            String::from_utf8_lossy(&agents.scrollback(&fresh_id).unwrap())
                .contains("prior Claude transcript")
        );
        agents.kill(&fresh_id).unwrap();
    }

    #[tokio::test]
    async fn forget_cleans_native_spawned_worktree() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        for args in [
            vec!["init"],
            vec!["config", "user.email", "canvas@test"],
            vec!["config", "user.name", "Canvas Test"],
        ] {
            assert!(Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(root.join("README.md"), "fixture\n").unwrap();
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "README.md"])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["commit", "-qm", "fixture"])
            .status()
            .unwrap()
            .success());
        let store = Arc::new(Store::open(&root).unwrap());
        let agents = Arc::new(AgentManager::new());
        let orchestrator = Orchestrator::new(
            store.clone(),
            agents.clone(),
            root.clone(),
            tokio_task_spawner(),
        );
        let agent_id = orchestrator
            .spawn_node(SpawnParams {
                base_ref: None,
                name: "native cleanup".into(),
                command: "bash".into(),
                cwd: ".".into(),
                workspace_id: None,
                permission: Some("auto".into()),
                board_id: None,
                account_id: None,
                initial_input: None,
                plan_task_id: None,
                bot_task_id: None,
                bot: None,
                bot_ticket: None,
                chain_override: None,
                bot_reservation_trusted: true,
            })
            .unwrap();
        let worktree = root.join(".canvas-worktrees").join(&agent_id);
        assert!(worktree.exists());
        orchestrator
            .confirm_destructive(&agent_id, "forget")
            .unwrap();
        for _ in 0..100 {
            if !worktree.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!worktree.exists(), "forget should remove a clean worktree");
        // Branch deletion follows `git worktree remove` in the same cleanup
        // thread, but the directory can disappear one instant before the ref
        // deletion is committed. Wait for both facts instead of sampling that
        // interleaving as a failure.
        let branches = || {
            Command::new("git")
                .args(["branch", "--list", "canvas/*"])
                .current_dir(&root)
                .output()
                .unwrap()
        };
        for _ in 0..100 {
            if String::from_utf8_lossy(&branches().stdout)
                .trim()
                .is_empty()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(String::from_utf8_lossy(&branches().stdout)
            .trim()
            .is_empty());
    }

    #[tokio::test]
    async fn acp_prompt_round_trip_persists_atomic_receipt_and_structured_reply() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        for args in [
            vec!["init"],
            vec!["config", "user.email", "canvas@test"],
            vec!["config", "user.name", "Canvas Test"],
        ] {
            assert!(Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(root.join("README.md"), "fixture\n").unwrap();
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "README.md"])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["commit", "-qm", "fixture"])
            .status()
            .unwrap()
            .success());

        let fixture = temp.path().join("acp-fixture.py");
        std::fs::write(
            &fixture,
            r#"#!/usr/bin/env python3
import json, sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    def send(value):
        sys.stdout.write(json.dumps(value) + "\n")
        sys.stdout.flush()
    if method == "initialize":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"protocolVersion":1,"agentCapabilities":{}}})
    elif method == "session/new":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"fixture-session"}})
    elif method == "session/prompt":
        send({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId":"fixture-session",
            "update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"structured answer"}}
        }})
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"stopReason":"end_turn"}})
"#,
        )
        .unwrap();
        std::fs::set_permissions(&fixture, std::fs::Permissions::from_mode(0o755)).unwrap();

        let store = Arc::new(Store::open(&root).unwrap());
        let agents = Arc::new(AgentManager::new());
        let orchestrator = Orchestrator::new(
            store.clone(),
            agents.clone(),
            root.clone(),
            tokio_task_spawner(),
        );
        let control_events = orchestrator.control_sender();
        crate::acp_control::start_acp_control_plane(store.clone(), &agents, move |message| {
            let _ = control_events.send(message);
        })
        .unwrap();

        let command = format!("acp:{}", fixture.to_string_lossy());
        let (agent_id, _, ready) = orchestrator
            .spawn(
                "acp fixture",
                &command,
                ".",
                None,
                "auto",
                None,
                None,
                None,
                None,
                Some(vec![command.clone()]),
                None,
                true,
                false,
            )
            .unwrap();
        let _ = ready.send(());
        assert!(agents.is_acp(&agent_id));

        let request = crate::protocol::CoordinatorInputRequest {
            request_id: "acp-req-1".to_string(),
            canvas_id: store.canvas_id().to_string(),
            board_id: "main".to_string(),
            agent_id: agent_id.clone(),
            data: base64::engine::general_purpose::STANDARD.encode("hello fixture"),
            input_mode: crate::protocol::CoordinatorInputMode::PromptText,
        };
        let receipt = orchestrator.coordinator_input(&request);
        assert_eq!(receipt.status, CoordinatorInputStatus::Written);

        let mut kinds = Vec::new();
        for _ in 0..200 {
            let data = store.thread_events(&agent_id, None, 50).unwrap();
            kinds = data
                .events
                .iter()
                .map(|event| event.kind.clone())
                .collect::<Vec<_>>();
            if kinds.iter().any(|kind| kind == "model_message") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            kinds,
            vec!["operator_input", "delivery_receipt", "model_message"]
        );
        let data = store.thread_events(&agent_id, None, 50).unwrap();
        assert_eq!(data.events[0].body, "hello fixture");
        assert_eq!(data.events[2].body, "structured answer");
        assert!(data
            .events
            .iter()
            .all(|event| event.request_id.as_deref() == Some("acp-req-1")));
        let thread = data.thread.unwrap();
        assert_eq!(thread.provider.as_deref(), Some("acp"));
        assert_eq!(thread.session_ref.as_deref(), Some("fixture-session"));
        let session = store.agent_session(&agent_id).unwrap().unwrap();
        assert_eq!(session.strategy, "acp-v1-no-restore");
        let serialized = serde_json::to_value(&session).unwrap();
        assert_eq!(serialized["capabilities"]["input"], "acp_prompt");
        assert_eq!(serialized["capabilities"]["restore"], "none");

        let fast_request = crate::protocol::CoordinatorInputRequest {
            request_id: "acp-req-fast".to_string(),
            canvas_id: store.canvas_id().to_string(),
            board_id: "main".to_string(),
            agent_id: agent_id.clone(),
            data: base64::engine::general_purpose::STANDARD.encode("hello again"),
            input_mode: crate::protocol::CoordinatorInputMode::PromptText,
        };
        let fast_receipt = orchestrator.coordinator_input(&fast_request);
        assert_eq!(fast_receipt.status, CoordinatorInputStatus::Written);
        for _ in 0..200 {
            let data = store.thread_events(&agent_id, None, 50).unwrap();
            if data
                .events
                .iter()
                .filter(|event| event.kind == "model_message")
                .count()
                == 2
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let data = store.thread_events(&agent_id, None, 50).unwrap();
        assert_eq!(
            data.events
                .iter()
                .map(|event| event.kind.as_str())
                .collect::<Vec<_>>(),
            vec![
                "operator_input",
                "delivery_receipt",
                "model_message",
                "operator_input",
                "delivery_receipt",
                "model_message"
            ]
        );
        assert_eq!(data.events[3].body, "hello again");
        assert_eq!(data.events[3].request_id.as_deref(), Some("acp-req-fast"));
        assert_eq!(data.events[5].request_id.as_deref(), Some("acp-req-fast"));

        let rejected = orchestrator.coordinator_input(&crate::protocol::CoordinatorInputRequest {
            request_id: "acp-req-2".to_string(),
            input_mode: crate::protocol::CoordinatorInputMode::TerminalPty,
            data: base64::engine::general_purpose::STANDARD.encode("echo bad\r"),
            ..request
        });
        assert_eq!(rejected.status, CoordinatorInputStatus::Rejected);
        orchestrator
            .confirm_destructive(&agent_id, "forget")
            .unwrap();
    }
    #[tokio::test]
    async fn acp_respawn_restores_exact_provider_session_through_orchestrator() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        for args in [
            vec!["init"],
            vec!["config", "user.email", "canvas@test"],
            vec!["config", "user.name", "Canvas Test"],
        ] {
            assert!(Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(root.join("README.md"), "fixture\n").unwrap();
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "README.md"])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["commit", "-qm", "fixture"])
            .status()
            .unwrap()
            .success());

        let fixture = temp.path().join("acp-restore-fixture.py");
        let restore_log = temp.path().join("restore-log.txt");
        std::fs::write(
            &fixture,
            r#"#!/usr/bin/env python3
import json, sys
from pathlib import Path

log = Path(__file__).with_name("restore-log.txt")

def send(value):
    sys.stdout.write(json.dumps(value) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{
            "protocolVersion":1,
            "agentCapabilities":{"loadSession": True, "sessionCapabilities": {"resume": {}}}
        }})
    elif method == "session/new":
        with log.open("a") as output:
            output.write("new:orchestrator-exact-session\n")
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"orchestrator-exact-session"}})
    elif method == "session/resume":
        with log.open("a") as output:
            output.write("resume:" + msg["params"]["sessionId"] + "\n")
        send({"jsonrpc":"2.0","id":msg["id"],"result":{}})
    elif method == "session/load":
        with log.open("a") as output:
            output.write("load:" + msg["params"]["sessionId"] + "\n")
        send({"jsonrpc":"2.0","id":msg["id"],"result":{}})
"#,
        )
        .unwrap();
        std::fs::set_permissions(&fixture, std::fs::Permissions::from_mode(0o755)).unwrap();

        let store = Arc::new(Store::open(&root).unwrap());
        let agents = Arc::new(AgentManager::new());
        let orchestrator = Orchestrator::new(
            store.clone(),
            agents.clone(),
            root.clone(),
            tokio_task_spawner(),
        );
        let control_events = orchestrator.control_sender();
        crate::acp_control::start_acp_control_plane(store.clone(), &agents, move |message| {
            let _ = control_events.send(message);
        })
        .unwrap();

        let mut control_rx = orchestrator.subscribe_control();
        let command = format!("acp:{}", fixture.to_string_lossy());
        let (agent_id, _, ready) = orchestrator
            .spawn(
                "acp restore fixture",
                &command,
                ".",
                None,
                "auto",
                None,
                None,
                None,
                None,
                Some(vec![command.clone()]),
                None,
                true,
                false,
            )
            .unwrap();
        let _ = ready.send(());
        for _ in 0..200 {
            if store
                .agent_session(&agent_id)
                .unwrap()
                .is_some_and(|session| session.strategy == "acp-v1-restore")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let session = store.agent_session(&agent_id).unwrap().unwrap();
        assert_eq!(
            session.session_id.as_deref(),
            Some("orchestrator-exact-session")
        );
        assert_eq!(session.strategy, "acp-v1-restore");
        let mut saw_session_updated = false;
        for _ in 0..50 {
            let Ok(Ok(message)) =
                tokio::time::timeout(Duration::from_millis(100), control_rx.recv()).await
            else {
                break;
            };
            if matches!(
                message,
                crate::protocol::ServerMsg::SessionUpdated {
                    agent_id: updated_agent_id,
                    session,
                } if updated_agent_id == agent_id && session.strategy == "acp-v1-restore"
            ) {
                saw_session_updated = true;
                break;
            }
        }
        assert!(
            saw_session_updated,
            "operator clients must receive live provider capability refresh"
        );

        agents.kill(&agent_id).unwrap();
        let mut exited = false;
        for _ in 0..200 {
            if store
                .agent_record(&agent_id)
                .unwrap()
                .is_some_and(|row| row.4 == "exited")
            {
                exited = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(exited, "ACP agent did not reach exited state");

        orchestrator.respawn(&agent_id).unwrap();
        let mut log = String::new();
        for _ in 0..200 {
            log = std::fs::read_to_string(&restore_log).unwrap_or_default();
            if log
                .lines()
                .any(|line| line == "resume:orchestrator-exact-session")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            log.lines()
                .any(|line| line == "resume:orchestrator-exact-session"),
            "orchestrator respawn did not use exact provider resume: {log:?}"
        );
        assert!(
            !log.lines().any(|line| line.starts_with("load:")),
            "resume-capable provider must not fall back to replayed load: {log:?}"
        );
    }
}
