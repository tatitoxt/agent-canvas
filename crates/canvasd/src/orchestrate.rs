//! Agent orchestration runtime shared by transports.
//!
//! The daemon historically owned this logic inside its WebSocket binary and
//! the Tauri shell carried a copy inside `main.rs`: spawn a PTY, persist the
//! node, wire chain fallbacks, hold supervised input, and close delegation
//! tickets when `CANVAS_RESULT:` appears. Neither concern belongs to a
//! transport. `Orchestrator` is the transport-independent core; the daemon,
//! the native shell, and the native control socket can all subscribe to the
//! same control/PTY event streams and drive the same operations.

use crate::agent::{sensitive_line, AgentManager};
use crate::chain::{chain_for_spawn, command_cli, substitute_cli};
use crate::control::{
    finish_worker_tickets, reassign_fallback_tickets, terminal_delegation_result,
};
use crate::protocol::{
    self, AgentStatus, CoordinatorInputReceipt, CoordinatorInputRequest, CoordinatorInputStatus,
    ServerMsg,
};
use crate::store::{CoordinatorInputReservation, Store};
use base64::Engine;
use std::collections::HashMap;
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
    /// Passed to a replacement only when no terminal input was queued.
    pub initial_input: Option<String>,
}

/// Inputs for a normal node spawn. Optional fields mirror `ClientMsg::SpawnAgent`.
#[derive(Debug, Clone)]
pub struct SpawnParams {
    pub name: String,
    pub command: String,
    pub cwd: String,
    pub workspace_id: Option<String>,
    pub permission: Option<String>,
    pub board_id: Option<String>,
    pub account_id: Option<String>,
    pub initial_input: Option<String>,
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
    /// Bytes were accepted into the PTY writer queue.
    Written,
    /// Bytes are parked in pending_inputs awaiting operator approval.
    Held,
    /// An automation deny-policy deliberately dropped the bytes.
    Denied,
}

fn approval_gate(
    agents: &AgentManager,
    agent_id: &str,
    permission: &str,
    bytes: &[u8],
) -> Option<(InputDisposition, ServerMsg)> {
    if permission != "supervised" {
        return None;
    }
    let line = sensitive_line(bytes)?;
    let agent_id = agent_id.to_string();
    if agents
        .automation(&agent_id)
        .is_some_and(|run| run.deny_approvals)
    {
        return Some((
            InputDisposition::Denied,
            ServerMsg::NeedsAttention {
                agent_id,
                reason: format!("automation policy denied: {line}"),
            },
        ));
    }
    Some((
        InputDisposition::Held,
        ServerMsg::NeedsApproval { agent_id, line },
    ))
}

/// Authoritatively route a coordinator prompt and report the PTY queue decision.
pub fn coordinator_input(
    store: &Store,
    agents: &AgentManager,
    pending_inputs: &Mutex<HashMap<String, Vec<u8>>>,
    request: &CoordinatorInputRequest,
    emit: impl FnOnce(ServerMsg),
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

    let (receipt, event) = write_coordinator_input(store, agents, pending_inputs, request);
    let status = match receipt.status {
        Written => "written",
        Held => "held",
        Denied => "denied",
        Rejected => "rejected",
        Unconfirmed => return unconfirmed(),
    };
    let saved = store.finish_coordinator_input(&request.request_id, status);
    if let Some(event) = event {
        emit(event);
    }
    if let Err(error) = saved {
        tracing::warn!(%error, "could not finalize coordinator input receipt");
        return unconfirmed();
    }
    receipt
}

fn write_coordinator_input(
    store: &Store,
    agents: &AgentManager,
    pending_inputs: &Mutex<HashMap<String, Vec<u8>>>,
    request: &CoordinatorInputRequest,
) -> (CoordinatorInputReceipt, Option<ServerMsg>) {
    use CoordinatorInputStatus::{Denied, Held, Written};

    let rejected = |message| (CoordinatorInputReceipt::rejected(message), None);
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&request.data) else {
        return rejected("Terminal input was not valid base64.");
    };
    if bytes.is_empty() {
        return rejected("The message is empty.");
    }

    let agent_id = &request.agent_id;
    let decision = store.with_agent_on_board(agent_id, &request.board_id, || {
        let mut pending = pending_inputs.lock().unwrap();
        if pending.contains_key(agent_id) {
            return Err("An approval is already pending for this agent.".into());
        }
        agents.with_coordinator_input_target(agent_id, |agent| {
            if let Some((disposition, event)) =
                approval_gate(agents, agent_id, &agent.permission, &bytes)
            {
                if disposition == InputDisposition::Held {
                    pending.insert(agent_id.clone(), bytes);
                }
                return Ok((disposition, Some(event)));
            }
            agent.write(&bytes).map_err(|error| error.to_string())?;
            Ok((InputDisposition::Written, None))
        })
    });
    let (disposition, event) = match decision {
        Ok(Some(Ok(decision))) => decision,
        Ok(Some(Err(error))) => return (CoordinatorInputReceipt::rejected(error), None),
        Ok(None) => return rejected("Agent is no longer on the selected board."),
        Err(_) => return rejected("Could not verify the agent's board."),
    };
    let (status, message) = match disposition {
        InputDisposition::Written => (Written, None),
        InputDisposition::Held => (Held, Some("Waiting for operator approval.".into())),
        InputDisposition::Denied => (
            Denied,
            Some("The automation's approval policy denied this input.".into()),
        ),
    };
    (CoordinatorInputReceipt { status, message }, event)
}

#[cfg(all(test, unix))]
mod coordinator_input_tests {
    use super::*;
    use crate::agent::initialize_default_repo;

    #[tokio::test]
    async fn coordinator_respects_board_process_pause_and_approval_state() {
        use CoordinatorInputStatus::{Denied, Held, Rejected, Unconfirmed, Written};

        let directory = tempfile::tempdir().unwrap();
        initialize_default_repo(directory.path()).unwrap();
        let store = Arc::new(Store::open(directory.path()).unwrap());
        let agents = Arc::new(AgentManager::new());
        let core = Orchestrator::new(
            store.clone(),
            agents.clone(),
            directory.path().to_path_buf(),
            tokio_task_spawner(),
        );
        let mut control = core.subscribe_control();
        let mut pty = core.subscribe_pty();
        let agent_id = core
            .spawn_node(SpawnParams {
                name: "fixture".into(),
                command: "cat".into(),
                cwd: ".".into(),
                workspace_id: None,
                permission: Some("supervised".into()),
                board_id: None,
                account_id: None,
                initial_input: None,
            })
            .unwrap();
        let request = |canvas: &str, board: &str, bytes: &[u8]| CoordinatorInputRequest {
            request_id: uuid::Uuid::new_v4().to_string(),
            canvas_id: canvas.into(),
            board_id: board.into(),
            agent_id: agent_id.clone(),
            data: base64::engine::general_purpose::STANDARD.encode(bytes),
        };
        let current = |bytes| request(store.canvas_id(), "main", bytes);

        assert_eq!(
            core.coordinator_input(&request("other-canvas", "main", b"check"))
                .status,
            Rejected
        );
        store.board_created("other-board", "Other").unwrap();
        store.node_moved_to_board(&agent_id, "other-board").unwrap();
        assert_eq!(core.coordinator_input(&current(b"check")).status, Rejected);
        store.node_moved_to_board(&agent_id, "main").unwrap();

        assert_eq!(agents.suspend_many(std::slice::from_ref(&agent_id)), Ok(1));
        let paused = core.coordinator_input(&current(b"check"));
        assert_eq!(paused.status, Rejected);
        assert!(paused.message.unwrap().contains("paused"));
        assert_eq!(agents.resume_many(std::slice::from_ref(&agent_id)), Ok(1));

        // This phrase trips the existing gate and must never reach the PTY
        // until explicitly approved. The fixture only ever runs `cat`.
        let sensitive = b"Check the sudo policy\r";
        assert_eq!(core.coordinator_input(&current(sensitive)).status, Held);
        let subsequent = core.coordinator_input(&current(b"follow-up\r"));
        assert_eq!(subsequent.status, Rejected);
        assert!(subsequent
            .message
            .unwrap()
            .contains("approval is already pending"));
        assert_eq!(
            core.pending_inputs
                .lock()
                .unwrap()
                .remove(&agent_id)
                .as_deref(),
            Some(sensitive.as_slice())
        );
        assert!(std::iter::from_fn(|| control.try_recv().ok()).any(
            |msg| matches!(msg, ServerMsg::NeedsApproval { agent_id: id, .. } if id == agent_id)
        ));

        agents.set_automation(&agent_id, 60, true);
        assert_eq!(core.coordinator_input(&current(sensitive)).status, Denied);
        assert!(core.pending_inputs.lock().unwrap().is_empty());
        assert!(std::iter::from_fn(|| control.try_recv().ok()).any(
            |msg| matches!(msg, ServerMsg::NeedsAttention { agent_id: id, .. } if id == agent_id)
        ));

        let mut written = current(b"coordinator fixture\r");
        assert_eq!(core.coordinator_input(&written).status, Written);

        // Even another Store connection must use the saved outcome instead of
        // writing a second time, including if the request now carries other bytes.
        let reopened = Store::open(directory.path()).unwrap();
        written.data = base64::engine::general_purpose::STANDARD.encode(b"unexpected duplicate\r");
        assert_eq!(
            coordinator_input(&reopened, &agents, &core.pending_inputs, &written, |_| {}).status,
            Written
        );
        written.board_id = "other-board".into();
        assert_eq!(core.coordinator_input(&written).status, Rejected);

        let pending = current(b"unexpected pending input\r");
        assert!(matches!(
            store
                .reserve_coordinator_input(&pending.request_id, &agent_id, "main")
                .unwrap(),
            CoordinatorInputReservation::New
        ));
        assert_eq!(core.coordinator_input(&pending).status, Unconfirmed);

        assert_eq!(
            core.coordinator_input(&current(b"read after duplicate checks\r"))
                .status,
            Written
        );
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let (id, _) = pty.recv().await.unwrap();
                if id == agent_id
                    && agents
                        .tail_text(&agent_id)
                        .is_some_and(|tail| tail.contains("read after duplicate checks"))
                {
                    break;
                }
            }
        })
        .await
        .unwrap();
        let tail = agents.tail_text(&agent_id).unwrap();
        assert!(tail.contains("coordinator fixture"));
        assert!(!tail.contains("unexpected duplicate"));
        assert!(!tail.contains("unexpected pending input"));

        agents.kill(&agent_id).unwrap();
        assert_eq!(
            core.coordinator_input(&current(b"closed\r")).status,
            Rejected
        );
    }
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
        }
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
        let permission = self.agents.permission(agent_id).unwrap_or_default();
        if let Some((disposition, event)) =
            approval_gate(&self.agents, agent_id, &permission, bytes)
        {
            if disposition == InputDisposition::Held {
                let mut pending = self.pending_inputs.lock().unwrap();
                if self.agents.exited_without_queued_input(agent_id).is_some() {
                    return Err("agent terminal has closed".into());
                }
                if pending.contains_key(agent_id) {
                    return Err("an approval is already pending for this agent".to_string());
                }
                pending.insert(agent_id.to_string(), bytes.to_vec());
            }
            self.emit_control(event);
            return Ok(disposition);
        }
        self.agents
            .write(agent_id, bytes)
            .map_err(|e| e.to_string())?;
        Ok(InputDisposition::Written)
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
        chain_override: Option<Vec<String>>,
        automation: Option<(u64, bool)>,
    ) -> Result<(String, Option<String>, RegistrationGate), String> {
        self.spawn_internal(
            None,
            name,
            command,
            cwd,
            workspace_id,
            permission,
            board_id,
            account_id,
            initial_input,
            chain_override,
            automation,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_internal(
        &self,
        existing_id: Option<&str>,
        name: &str,
        command: &str,
        cwd: &str,
        workspace_id: Option<&str>,
        permission: &str,
        board_id: Option<&str>,
        account_id: Option<&str>,
        initial_input: Option<&str>,
        chain_override: Option<Vec<String>>,
        automation: Option<(u64, bool)>,
    ) -> Result<(String, Option<String>, RegistrationGate), String> {
        let prepared_session = if existing_id.is_none() {
            crate::cli_session::prepare_session(command)
        } else {
            None
        };
        let launch_command = prepared_session
            .as_ref()
            .map(|prepared| prepared.launch_command.as_str())
            .unwrap_or(command);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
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

        let repo_root = match workspace_id.and_then(|w| self.store.workspace_repo(w).ok().flatten())
        {
            Some(repo) => PathBuf::from(repo),
            None => self.repo_root.clone(),
        };
        // Named account: per-account config dir so several sign-ins of the
        // same CLI coexist.
        let pty_env: Vec<(String, String)> = account_id
            .and_then(|a| self.store.account_record(a).ok().flatten())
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
        // Fallback chain: sync spawn failures (missing binary, bad exec) retry
        // with the next CLI; early PTY deaths retry from the exit watcher.
        let configured = workspace_id.and_then(|w| self.store.workspace_chain(w).ok().flatten());
        let chain =
            chain_override.unwrap_or_else(|| chain_for_spawn(configured, command_cli(command)));
        let mut remaining: Vec<String> = chain.iter().skip(1).cloned().collect();
        let mut cmd_attempt = launch_command.to_string();
        let id = loop {
            let spawned = if let Some(existing_id) = existing_id {
                self.agents.spawn_with_id(
                    existing_id,
                    name,
                    &cmd_attempt,
                    cwd,
                    &repo_root,
                    permission,
                    out_tx.clone(),
                    exit_tx.clone(),
                    &pty_env,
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
        if !remaining.is_empty() {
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
            self.store.agent_spawned(
                &id,
                name,
                command,
                &format!(".canvas-worktrees/{id}"),
                workspace_id,
                permission,
                board.as_deref(),
                account_id,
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
        if session_matches_provider {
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
        if let Some(prepared) = &prepared_session {
            if let Err(e) = self.store.set_agent_session(&id, &prepared.descriptor) {
                tracing::warn!(error = %e, "failed to persist provider session descriptor");
            }
        }
        Ok((id, board, ready_tx))
    }

    /// Exit watcher shared by `spawn` and `respawn`: holds processing until
    /// the registration gate fires, then handles chain fallback, persisted
    /// status, held-input cleanup and delegation tickets for each exit.
    fn watch_exits(
        &self,
        mut exit_rx: mpsc::UnboundedReceiver<String>,
        ready_rx: tokio::sync::oneshot::Receiver<()>,
        _original_workspace: Option<String>,
    ) {
        let watcher = self.clone();
        (self.spawner)(Box::pin(async move {
            // Hold exit processing until the spawning call signals that all
            // registration for this agent is complete. Dropping the sender
            // (spawn error paths) releases the watcher too.
            let _ = ready_rx.await;
            while let Some(id) = exit_rx.recv().await {
                // Only retry startup before any input was queued. Once
                // queued, a worker may have acted even without a result.
                let fb = watcher.pending_fallbacks.lock().unwrap().remove(&id);
                if let Some(fb) = fb {
                    if fb.spawned_at.elapsed() < std::time::Duration::from_secs(5)
                        && !fb.remaining.is_empty()
                        && watcher.agents.exited_without_queued_input(&id) == Some(true)
                        && terminal_delegation_result(&watcher.agents, &id).is_none()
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
                            // The replacement's chain is what remained — never
                            // recomputed, so a fully-dead chain ends instead of
                            // looping through the same failing CLIs forever.
                            Some(fb.remaining.clone()),
                            // Automation guardrails ride the fallback state —
                            // the replacement keeps the original's idle alert
                            // and approval policy instead of losing them with
                            // the dead agent's id.
                            fb.automation,
                        );
                        if let Ok((new_id, new_board, new_ready)) = respawned {
                            match reassign_fallback_tickets(
                                &watcher.store,
                                &watcher.pending_results,
                                &id,
                                &new_id,
                            ) {
                                Ok(Some(tickets)) => {
                                    let wt = watcher
                                        .agents
                                        .worktree(&new_id)
                                        .map(|p| p.to_string_lossy().to_string());
                                    watcher.emit_control(ServerMsg::Spawned {
                                        agent_id: new_id.clone(),
                                        name: fb.name.clone(),
                                        command: cmd.clone(),
                                        permission: fb.permission.clone(),
                                        workspace_id: fb.workspace_id.clone(),
                                        board_id: new_board.or(fb.board_id.clone()),
                                        fallback_from: Some(command_cli(&fb.command).to_string()),
                                        worktree: wt,
                                        session: None,
                                        request_id: None,
                                    });
                                    for edge_id in tickets {
                                        watcher.emit_control(ServerMsg::DelegationReassigned {
                                            edge_id,
                                            previous_to: id.clone(),
                                            to: new_id.clone(),
                                        });
                                    }
                                    let _ = new_ready.send(());
                                    if let Some(text) = fb.initial_input {
                                        let delayed = watcher.clone();
                                        (watcher.spawner)(Box::pin(async move {
                                            tokio::time::sleep(std::time::Duration::from_secs(3))
                                                .await;
                                            let mut data = text.into_bytes();
                                            data.push(b'\r');
                                            delayed.gated_write(&new_id, &data);
                                        }));
                                    }
                                }
                                Ok(None) => watcher.cleanup_unregistered_agent(&new_id),
                                Err(error) => {
                                    watcher.cleanup_unregistered_agent(&new_id);
                                    watcher.emit_error(
                                        Some(id.clone()),
                                        format!(
                                            "could not transfer delegation to fallback: {error:#}"
                                        ),
                                    );
                                }
                            }
                        }
                    }
                }
                let _ = watcher.store.agent_status(&id, "exited");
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
                for event in finish_worker_tickets(
                    &watcher.store,
                    &watcher.agents,
                    &watcher.pending_results,
                    &watcher.repo_root,
                    &id,
                ) {
                    watcher.emit_control(event);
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
    /// command, not just the CLIs `cli_session` knows. True PTY reattach
    /// is impossible once the owning process died (the master fd is
    /// gone); respawn is the honest version of "the session came back":
    /// same node, same files, same transcript, fresh shell.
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
            &name,
            &command,
            &spawn_rel,
            workspace_id.as_deref(),
            &permission,
            board_id.as_deref(),
            account_id.as_deref(),
            None,
            Some(vec![command.clone()]),
            None,
        )?;
        let _ = ready.send(());
        let session = self.store.agent_session(&id).ok().flatten();
        self.emit_control(ServerMsg::Spawned {
            request_id: None,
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
            &row.1,
            &command,
            &cwd,
            row.5.as_deref(),
            &row.6,
            row.7.as_deref(),
            row.8.as_deref(),
            None,
            Some(vec![command.clone()]),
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
        let worktree = self
            .agents
            .worktree(&id)
            .map(|p| p.to_string_lossy().to_string());
        self.emit_control(ServerMsg::Spawned {
            request_id: None,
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
        let resumed = self.spawn_internal(
            Some(&row.0),
            &row.1,
            launch_command,
            &cwd,
            row.5.as_deref(),
            &row.6,
            row.7.as_deref(),
            row.8.as_deref(),
            None,
            Some(vec![launch_command.to_string()]),
            None,
        );
        let (id, board, ready) = match resumed {
            Ok(value) => value,
            Err(error) => {
                let _ = self.store.agent_resume_failed(agent_id);
                return Err(error);
            }
        };
        let session = prepared.map(|prepared| {
            if let Err(error) = self.store.set_agent_session(&id, &prepared.descriptor) {
                tracing::warn!(%error, "failed to persist fresh provider session descriptor");
            }
            prepared.descriptor
        });
        let worktree = self
            .agents
            .worktree(&id)
            .map(|p| p.to_string_lossy().to_string());
        self.emit_control(ServerMsg::Spawned {
            request_id: None,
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

    /// Normal node spawn: low-level spawn + quick-request injection + Spawned event.
    pub fn spawn_node(&self, params: SpawnParams) -> Result<String, String> {
        let level = protocol::normalize_permission(params.permission.as_deref());
        let (id, board, ready) = self.spawn(
            &params.name,
            &params.command,
            &params.cwd,
            params.workspace_id.as_deref(),
            level,
            params.board_id.as_deref(),
            params.account_id.as_deref(),
            params.initial_input.as_deref(),
            None,
            None,
        )?;
        if let Some(text) = params.initial_input.clone() {
            // Quick request: type the task once the CLI has booted. If the
            // terminal closes first, only the fallback may pass on the brief.
            let delayed = self.clone();
            let target = id.clone();
            (self.spawner)(Box::pin(async move {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                let mut data = text.into_bytes();
                data.push(b'\r');
                // Initial prompts use the same supervised destructive-input
                // gate as typed input; a held prompt can then only be released
                // by the native UI.
                let _ = delayed.gated_write(&target, &data);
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
            request_id: None,
            agent_id: id.clone(),
            name: params.name,
            command: params.command,
            permission: level.to_string(),
            workspace_id: params.workspace_id,
            board_id: board,
            fallback_from: None,
            worktree: wt,
            session: self.store.agent_session(&id).ok().flatten(),
        });
        Ok(id)
    }

    /// Delegation: spawn a child and persist its result edge. The child must
    /// never climb above its parent's permission level.
    pub fn delegate(&self, params: DelegateParams) -> Result<Option<String>, String> {
        let parent_level = self.store.agent_permission(&params.from).ok().flatten();
        if parent_level.is_none() && !params.allow_unpersisted_parent {
            return Err(format!("unknown delegation parent: {}", params.from));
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
        };
        let requested = protocol::normalize_permission(params.permission.as_deref());
        // A missing row is only reachable for a trusted operator surface such
        // as an orchestrator card; then there is no agent ceiling to inherit.
        let level = protocol::clamp_to_parent(requested, parent_level.as_deref());
        // The child lands on the requested board, else its parent's
        // (orchestrator nodes aren't agents — they carry theirs over).
        let parent_board = params.board_id.clone().or(self
            .store
            .agent_board(&params.from)
            .ok()
            .flatten());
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
            params.account_id.as_deref(),
            initial_input.as_deref(),
            None,
            None,
        )?;
        let edge_id = format!("edge-{id}");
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
                let mut data = text.into_bytes();
                data.push(b'\r');
                // Delegated briefs are usually agent-authored. They must pass
                // the same supervised destructive-input gate as typed input;
                // a held brief can then only be released by the native UI.
                let _ = delayed.gated_write(&target, &data);
            }));
        }
        let wt = self
            .agents
            .worktree(&id)
            .map(|p| p.to_string_lossy().to_string());
        self.emit_control(ServerMsg::Spawned {
            request_id: None,
            agent_id: id.clone(),
            name: params.name,
            command: params.command,
            permission: level.to_string(),
            workspace_id: params.workspace_id,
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
                self.pending_fallbacks.lock().unwrap().remove(agent_id);
                // no-op if the agent is already gone
                let _ = self.agents.kill(agent_id);
                self.store
                    .remove_agent(agent_id)
                    .map_err(|e| e.to_string())?;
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
            Some(b) => self.agents.write(agent_id, &b).map_err(|e| e.to_string()),
            None => Err("no pending input to approve".to_string()),
        }
    }
}

#[cfg(all(test, unix))]
mod fallback_tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Duration;

    #[tokio::test]
    async fn fallback_retries_only_before_any_input_was_queued() {
        #[derive(Clone, Copy)]
        enum OriginalExit {
            Returned,
            BeforeInput,
            AfterInput,
        }
        use OriginalExit::*;

        for original_exit in [Returned, BeforeInput, AfterInput] {
            let directory = tempfile::tempdir().unwrap();
            let workspace = directory.path().join("repo");
            let bin = directory.path().join("bin");
            fs::create_dir(&workspace).unwrap();
            fs::create_dir(&bin).unwrap();
            crate::agent::initialize_default_repo(&workspace).unwrap();

            let first_output = match original_exit {
                Returned => "#!/bin/sh\nprintf 'CANVAS_RESULT: completed by original\\n'\n",
                BeforeInput => "#!/bin/sh\nexit 1\n",
                AfterInput => {
                    "#!/bin/sh\nIFS= read -r brief\nprintf 'Read: %s\\n' \"$brief\"\nexit 1\n"
                }
            };
            for (name, body) in [
                ("claude", first_output),
                (
                    "codex",
                    "#!/bin/sh\nprintf 'CANVAS_RESULT: completed by fallback\\n'\n",
                ),
            ] {
                let path = bin.join(name);
                fs::write(&path, body).unwrap();
                fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
            }

            let store = Arc::new(Store::open(&workspace).unwrap());
            store
                .workspace_created("test", "Test", workspace.to_str().unwrap(), None)
                .unwrap();
            store
                .set_workspace_chain("test", &["claude".into(), "codex".into()])
                .unwrap();
            let agents = Arc::new(AgentManager::new());
            agents.set_transcript_dir(workspace.join(".canvas/transcripts"));
            agents.prepend_path_entry(&bin);
            let core = Orchestrator::new(store.clone(), agents, workspace, tokio_task_spawner());
            let mut events = core.subscribe_control();
            let request = DelegateParams {
                from: "parent".into(),
                name: "Worker".into(),
                command: "claude".into(),
                task: "Review the fixture".into(),
                cwd: ".".into(),
                workspace_id: Some("test".into()),
                permission: Some("supervised".into()),
                account_id: None,
                board_id: None,
                initial_input: None,
                request_id: Some("dispatch".into()),
                allow_unpersisted_parent: true,
            };
            let first = core.delegate(request.clone()).unwrap().unwrap();
            if matches!(original_exit, AfterInput) {
                assert_eq!(
                    core.gated_write_disposition(&first, b"Review the fixture\n")
                        .unwrap(),
                    InputDisposition::Written
                );
            }
            let mut saw_initial_ticket = false;
            let mut replacement = None;
            let summary = tokio::time::timeout(Duration::from_secs(4), async {
                loop {
                    match events.recv().await.unwrap() {
                        ServerMsg::Delegation { to, .. } => {
                            assert_eq!(to, first);
                            saw_initial_ticket = true;
                        }
                        ServerMsg::DelegationReassigned {
                            previous_to, to, ..
                        } => {
                            assert!(saw_initial_ticket);
                            assert_eq!(previous_to, first);
                            replacement = Some(to);
                        }
                        ServerMsg::Result {
                            edge_id, summary, ..
                        } => {
                            assert!(saw_initial_ticket);
                            assert_eq!(edge_id, format!("edge-{first}"));
                            break Some(summary);
                        }
                        ServerMsg::DelegationFailed {
                            edge_id,
                            failure_reason,
                        } => {
                            assert!(saw_initial_ticket);
                            assert!(matches!(original_exit, AfterInput));
                            assert_eq!(edge_id, format!("edge-{first}"));
                            assert_eq!(
                                failure_reason,
                                Some(protocol::DelegationFailureReason::InputDeliveryUnconfirmed)
                            );
                            break None;
                        }
                        _ => (),
                    }
                }
            })
            .await
            .expect("worker should settle its ticket");
            let (owner, state) = match original_exit {
                Returned => {
                    assert!(replacement.is_none());
                    assert_eq!(summary.as_deref(), Some("completed by original"));
                    assert_eq!(store.agents_snapshot().unwrap().len(), 1);
                    (first.clone(), "returned")
                }
                BeforeInput => {
                    assert_eq!(summary.as_deref(), Some("completed by fallback"));
                    (
                        replacement.expect("received the fallback ticket"),
                        "returned",
                    )
                }
                AfterInput => {
                    assert!(replacement.is_none());
                    assert_eq!(store.agents_snapshot().unwrap().len(), 1);
                    let transcript = core.agents.scrollback(&first).unwrap();
                    assert!(
                        String::from_utf8_lossy(&transcript).contains("Read: Review the fixture")
                    );
                    (first.clone(), "failed")
                }
            };
            assert_eq!(core.delegate(request).unwrap(), Some(owner.clone()));
            let tickets = store.delegations_snapshot().unwrap();
            assert_eq!(tickets.len(), 1);
            assert_eq!(tickets[0].2, owner);
            assert_eq!(tickets[0].5, state);
        }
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
        let worktree = agents.worktree(&resumed_id).unwrap();
        assert_eq!(worktree, root.join(".canvas-worktrees/resume-stable-id"));
        assert!(
            String::from_utf8_lossy(&agents.scrollback(&resumed_id).unwrap())
                .contains("previous conversation tail")
        );

        let expected_cwd = std::fs::canonicalize(worktree.join("docs/guide"))
            .unwrap()
            .to_string_lossy()
            .into_owned();
        for _ in 0..100 {
            let args_ready = std::fs::read_to_string(&args_path)
                .is_ok_and(|args| args.trim() == "--mini --continue");
            let cwd_ready = std::fs::read_to_string(&cwd_path)
                .is_ok_and(|cwd| cwd.trim() == expected_cwd);
            if args_ready && cwd_ready {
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
            expected_cwd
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
    async fn failed_delegation_persistence_cleans_up_child_without_success_events() {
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
        let db = rusqlite::Connection::open(root.join(".canvas").join("board.db")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_delegation_insert
             BEFORE INSERT ON delegations
             BEGIN SELECT RAISE(ABORT, 'forced delegation insert failure'); END;",
        )
        .unwrap();
        drop(db);

        let agents = Arc::new(AgentManager::new());
        let orchestrator =
            Orchestrator::new(store.clone(), agents.clone(), root, tokio_task_spawner());
        let mut control = orchestrator.subscribe_control();
        let outcome = orchestrator
            .delegate(DelegateParams {
                from: "operator".into(),
                name: "delegation-child".into(),
                command: "sleep 120".into(),
                task: "complete the task".into(),
                cwd: ".".into(),
                workspace_id: None,
                permission: None,
                account_id: None,
                board_id: None,
                initial_input: None,
                request_id: Some("forced-db-error".into()),
                allow_unpersisted_parent: true,
            })
            .unwrap();

        assert!(outcome.is_none());
        assert!(
            matches!(control.try_recv().unwrap(), ServerMsg::DelegationDispatchUncertain { request_id, message, .. }
            if request_id == "forced-db-error" && message.contains("forced delegation insert failure"))
        );
        assert!(
            agents.list().is_empty(),
            "the spawned PTY was not cleaned up"
        );
        assert!(orchestrator.pending_results.lock().unwrap().is_empty());
        assert!(store.delegations_snapshot().unwrap().is_empty());
        let child = store
            .agents_snapshot()
            .unwrap()
            .into_iter()
            .find(|row| row.1 == "delegation-child")
            .expect("spawned child row should remain for audit");
        assert_eq!(child.4, "exited");
        assert!(control.try_recv().is_err(), "success event was emitted");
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
        store.agent_status("fresh-custom-id", "exited").unwrap();
        let agents = Arc::new(AgentManager::new());
        let cwd_path = temp.path().join("fresh-cwd.txt");
        agents.set_env("CANVAS_TEST_CWD", cwd_path.to_string_lossy().as_ref());
        let orchestrator =
            Orchestrator::new(store.clone(), agents.clone(), root, tokio_task_spawner());

        let fresh_id = orchestrator.fresh_agent_session("fresh-custom-id").unwrap();

        assert_eq!(fresh_id, "fresh-custom-id");
        assert!(store.agent_session(&fresh_id).unwrap().is_none());
        assert_ne!(agents.status(&fresh_id).as_deref(), Some("exited"));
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
}
