//! Dedicated long-lived ACP conversation service.
//!
//! `AcpRuntime` is async, while board orchestration is deliberately synchronous
//! and runtime-agnostic across canvasd/Tauri. This module hides that impedance
//! mismatch behind a small synchronous interface: start/stop sessions, queue
//! one prompt at a time, cancel, and consume high-level conversation events.
//! A single dedicated thread owns a tokio runtime and every ACP child process;
//! callers never need a tokio thread-local context.

use crate::acp::AcpRestoreMode;
use crate::acp_projection::{AcpDurableEventDraft, AcpTurnProjection};
use crate::acp_runtime::{AcpPermissionDecision, AcpRuntime, AcpRuntimeConfig, AcpRuntimeEvent};
use agent_client_protocol::v1::schema::{PermissionOption, ToolCallUpdate};
use anyhow::{ensure, Result};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{mpsc as std_mpsc, Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;

// Match the existing PTY writer budget: large pasted design/code prompts must
// not become a structured-transport regression, while a wedged provider still
// cannot grow memory without bound.
const MAX_PROMPT_BYTES: usize = 1024 * 1024;
const MAX_CONVERSATION_SESSIONS: usize = 64;

#[derive(Debug, Clone)]
pub struct AcpConversationStart {
    pub agent_id: String,
    pub command: String,
    pub cwd: PathBuf,
    pub restore: AcpRestoreMode,
    pub session_id: Option<String>,
    pub startup_timeout: Duration,
    pub env: Vec<(String, String)>,
}

#[derive(Debug)]
pub enum AcpConversationEvent {
    SessionStarted {
        agent_id: String,
        session_id: String,
        restore: String,
        restore_requested: String,
        agent_capabilities: Value,
        agent_info: Option<Value>,
    },
    /// Completed turn projection. `drafts` are still transport-neutral: the
    /// control plane owns atomic SQLite insertion and thread invalidation.
    TurnCompleted {
        agent_id: String,
        request_id: Option<String>,
        drafts: Vec<AcpDurableEventDraft>,
        stop_reason: Option<String>,
        error: Option<String>,
    },
    PermissionRequested {
        agent_id: String,
        permission_id: u64,
        session_id: String,
        tool_call: ToolCallUpdate,
        options: Vec<PermissionOption>,
    },
    PermissionResolved {
        agent_id: String,
        permission_id: u64,
        session_id: String,
        decision: String,
    },
    /// A queued operator decision never reached the provider. The control
    /// plane keeps the request visible while it is still pending so the
    /// operator can retry instead of mistaking the failure for a denial.
    PermissionDecisionFailed {
        agent_id: String,
        permission_id: u64,
        message: String,
    },
    Fatal {
        agent_id: String,
        message: String,
    },
    Closed {
        agent_id: String,
        reason: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionPhase {
    Starting,
    Running,
    Closing,
}

#[derive(Debug)]
struct SharedSessionState {
    phase: SessionPhase,
    prompt_active: bool,
    fork_capable: bool,
    exact_fork_active: bool,
    pending_durable_turns: usize,
    provider_session_id: Option<String>,
}

impl SharedSessionState {
    fn starting() -> Self {
        Self {
            phase: SessionPhase::Starting,
            prompt_active: false,
            fork_capable: false,
            exact_fork_active: false,
            pending_durable_turns: 0,
            provider_session_id: None,
        }
    }
}

enum ActorMsg {
    Start(AcpConversationStart),
    Prompt {
        agent_id: String,
        text: String,
        request_id: Option<String>,
    },
    Cancel {
        agent_id: String,
    },
    ResolvePermission {
        agent_id: String,
        decision: AcpPermissionDecision,
    },
    Stop {
        agent_id: String,
    },
    ShutdownAll,
    Runtime {
        agent_id: String,
        event: Box<AcpRuntimeEvent>,
    },
    PromptAccepted {
        agent_id: String,
        request_id: Option<String>,
        result: std::result::Result<(), String>,
    },
}

struct ActivePrompt {
    request_id: Option<String>,
    projection: AcpTurnProjection,
}

struct ConversationSession {
    runtime: AcpRuntime,
    active_prompt: Option<ActivePrompt>,
}

/// Synchronous handle to the dedicated ACP service thread. All methods are
/// non-blocking queue operations; completion/failure is reported through the
/// event receiver returned by [`acp_conversation_service`].
struct ServiceInner {
    messages: mpsc::UnboundedSender<ActorMsg>,
    states: Arc<Mutex<HashMap<String, SharedSessionState>>>,
}

impl Drop for ServiceInner {
    fn drop(&mut self) {
        let _ = self.messages.send(ActorMsg::ShutdownAll);
    }
}

/// Cloning is cheap and safe: the service shuts down only after the last
/// handle is dropped.
#[derive(Clone)]
pub struct AcpConversationService {
    inner: Arc<ServiceInner>,
}

/// RAII hold that keeps an ACP conversation at a finished boundary while a
/// provider-native fork copies its latest session state.
pub struct ExactForkHold {
    service: AcpConversationService,
    agent_id: String,
}

impl Drop for ExactForkHold {
    fn drop(&mut self) {
        self.service.finish_exact_fork(&self.agent_id);
    }
}

impl AcpConversationService {
    pub fn start_session(&self, start: AcpConversationStart) -> Result<()> {
        ensure!(
            !start.agent_id.is_empty(),
            "ACP conversation agent id is empty"
        );
        ensure!(
            start.agent_id.len() <= 256,
            "ACP conversation agent id is too long"
        );
        ensure!(
            !start.command.trim().is_empty(),
            "ACP agent command is empty"
        );
        ensure!(start.command.len() <= 4096, "ACP agent command is too long");
        if let Some(session_id) = start.session_id.as_deref() {
            ensure!(!session_id.is_empty(), "ACP provider session id is empty");
            ensure!(
                session_id.len() <= 512,
                "ACP provider session id is too long"
            );
        }
        {
            let mut states = self.inner.states.lock().unwrap();
            ensure!(
                states.len() < MAX_CONVERSATION_SESSIONS || states.contains_key(&start.agent_id),
                "ACP conversation session limit reached"
            );
            if states.contains_key(&start.agent_id) {
                anyhow::bail!("ACP conversation already exists for {}", start.agent_id);
            }
            states.insert(start.agent_id.clone(), SharedSessionState::starting());
        }
        if self
            .inner
            .messages
            .send(ActorMsg::Start(start.clone()))
            .is_err()
        {
            self.inner.states.lock().unwrap().remove(&start.agent_id);
            anyhow::bail!("ACP conversation service is closed");
        }
        Ok(())
    }

    /// Queue a prompt for the session. A successful return means the prompt is
    /// accepted by the service's ordered per-agent queue, analogous to a PTY
    /// writer-queue receipt; model completion is a later `TurnCompleted` event.
    pub fn send_prompt(
        &self,
        agent_id: &str,
        text: impl Into<String>,
        request_id: Option<String>,
    ) -> Result<()> {
        let text = text.into();
        ensure!(!text.trim().is_empty(), "ACP prompt is empty");
        ensure!(
            text.len() <= MAX_PROMPT_BYTES,
            "ACP prompt exceeds {MAX_PROMPT_BYTES} bytes"
        );
        if let Some(request_id) = request_id.as_deref() {
            ensure!(!request_id.is_empty(), "ACP prompt request id is empty");
            ensure!(request_id.len() <= 256, "ACP prompt request id is too long");
        }
        {
            let mut states = self.inner.states.lock().unwrap();
            let Some(state) = states.get_mut(agent_id) else {
                anyhow::bail!("no ACP conversation for {agent_id}");
            };
            if state.phase == SessionPhase::Closing {
                anyhow::bail!("ACP conversation for {agent_id} is closing");
            }
            ensure!(
                !state.prompt_active,
                "an ACP prompt is already active for {agent_id}"
            );
            ensure!(
                !state.exact_fork_active,
                "an exact provider fork is in progress for {agent_id}"
            );
            state.prompt_active = true;
        }
        let sent = self.inner.messages.send(ActorMsg::Prompt {
            agent_id: agent_id.to_string(),
            text,
            request_id,
        });
        if sent.is_err() {
            if let Some(state) = self.inner.states.lock().unwrap().get_mut(agent_id) {
                state.prompt_active = false;
            }
            anyhow::bail!("ACP conversation service is closed");
        }
        Ok(())
    }

    pub fn cancel_prompt(&self, agent_id: &str) -> Result<()> {
        {
            let states = self.inner.states.lock().unwrap();
            let Some(state) = states.get(agent_id) else {
                anyhow::bail!("no ACP conversation for {agent_id}");
            };
            ensure!(
                state.prompt_active,
                "no ACP prompt is active for {agent_id}"
            );
        }
        self.inner
            .messages
            .send(ActorMsg::Cancel {
                agent_id: agent_id.to_string(),
            })
            .map_err(|_| anyhow::anyhow!("ACP conversation service is closed"))
    }

    pub fn decide_permission(&self, agent_id: &str, decision: AcpPermissionDecision) -> Result<()> {
        if !self.inner.states.lock().unwrap().contains_key(agent_id) {
            anyhow::bail!("no ACP conversation for {agent_id}");
        }
        self.inner
            .messages
            .send(ActorMsg::ResolvePermission {
                agent_id: agent_id.to_string(),
                decision,
            })
            .map_err(|_| anyhow::anyhow!("ACP conversation service is closed"))
    }

    pub fn fork_capable(&self, agent_id: &str) -> bool {
        self.inner
            .states
            .lock()
            .unwrap()
            .get(agent_id)
            .is_some_and(|state| state.fork_capable)
    }

    pub fn provider_session_id(&self, agent_id: &str) -> Option<String> {
        self.inner
            .states
            .lock()
            .unwrap()
            .get(agent_id)
            .and_then(|state| state.provider_session_id.clone())
    }

    /// Hold the source conversation at a stable finished boundary while the
    /// provider copies its current session. Without this hold an operator
    /// prompt can slip between the eligibility check and `session/fork`, making
    /// the copy newer than the checkpoint Canvas validated.
    pub fn try_begin_exact_fork(&self, agent_id: &str) -> Option<ExactForkHold> {
        let mut states = self.inner.states.lock().unwrap();
        let state = states.get_mut(agent_id)?;
        if state.phase == SessionPhase::Closing
            || state.prompt_active
            || state.exact_fork_active
            || state.pending_durable_turns > 0
        {
            return None;
        }
        state.exact_fork_active = true;
        drop(states);
        Some(ExactForkHold {
            service: self.clone(),
            agent_id: agent_id.to_string(),
        })
    }

    fn finish_exact_fork(&self, agent_id: &str) {
        if let Some(state) = self.inner.states.lock().unwrap().get_mut(agent_id) {
            state.exact_fork_active = false;
        }
    }

    pub(crate) fn mark_turn_durable(&self, agent_id: &str) {
        if let Some(state) = self.inner.states.lock().unwrap().get_mut(agent_id) {
            state.pending_durable_turns = state.pending_durable_turns.saturating_sub(1);
        }
    }

    pub fn shutdown_session(&self, agent_id: &str) -> Result<()> {
        {
            let mut states = self.inner.states.lock().unwrap();
            let Some(state) = states.get_mut(agent_id) else {
                return Ok(());
            };
            if state.phase == SessionPhase::Closing {
                return Ok(());
            }
            state.phase = SessionPhase::Closing;
        }
        self.inner
            .messages
            .send(ActorMsg::Stop {
                agent_id: agent_id.to_string(),
            })
            .map_err(|_| anyhow::anyhow!("ACP conversation service is closed"))
    }

    #[cfg(test)]
    fn has_session(&self, agent_id: &str) -> bool {
        self.inner.states.lock().unwrap().contains_key(agent_id)
    }
}

/// Start the dedicated service. The returned receiver is ordered per service
/// thread; callers that write SQLite should batch each `TurnCompleted` in one
/// transaction and only then invalidate thread readers.
pub fn acp_conversation_service() -> Result<(
    AcpConversationService,
    std_mpsc::Receiver<AcpConversationEvent>,
)> {
    let (messages, receiver) = mpsc::unbounded_channel();
    let actor_messages = messages.clone();
    let (events, event_rx) = std_mpsc::channel();
    let states = Arc::new(Mutex::new(HashMap::new()));
    let thread_states = Arc::clone(&states);
    std::thread::Builder::new()
        .name("canvasd-acp-conversations".to_string())
        .spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(error) => {
                    tracing::warn!(%error, "failed to start ACP conversation runtime");
                    return;
                }
            };
            runtime.block_on(run_actor(receiver, events, thread_states, actor_messages));
        })?;
    Ok((
        AcpConversationService {
            inner: Arc::new(ServiceInner { messages, states }),
        },
        event_rx,
    ))
}

struct Actor {
    sessions: HashMap<String, ConversationSession>,
    /// Sessions detached from the active map whose ACP child is still closing.
    /// Their identity stays reserved until the runtime reports Closed, so a
    /// replacement cannot overlap the old provider process in the same worktree.
    pending_shutdowns: HashSet<String>,
    states: Arc<Mutex<HashMap<String, SharedSessionState>>>,
    events: std_mpsc::Sender<AcpConversationEvent>,
}

impl Actor {
    fn emit(&self, event: AcpConversationEvent) {
        let _ = self.events.send(event);
    }

    fn set_running(&self, agent_id: &str) {
        if let Some(state) = self.states.lock().unwrap().get_mut(agent_id) {
            if state.phase == SessionPhase::Starting {
                state.phase = SessionPhase::Running;
            }
        }
    }

    fn set_fork_capable(&self, agent_id: &str, capable: bool) {
        if let Some(state) = self.states.lock().unwrap().get_mut(agent_id) {
            state.fork_capable = capable;
        }
    }

    fn set_provider_session_id(&self, agent_id: &str, session_id: &str) {
        if let Some(state) = self.states.lock().unwrap().get_mut(agent_id) {
            state.provider_session_id = Some(session_id.to_string());
        }
    }

    fn clear_prompt(&self, agent_id: &str) {
        if let Some(state) = self.states.lock().unwrap().get_mut(agent_id) {
            state.prompt_active = false;
        }
    }

    fn finish_prompt_state(&self, agent_id: &str) {
        if let Some(state) = self.states.lock().unwrap().get_mut(agent_id) {
            state.prompt_active = false;
            state.pending_durable_turns += 1;
        }
    }

    fn remove_state(&self, agent_id: &str) {
        self.states.lock().unwrap().remove(agent_id);
    }

    fn finish_active_prompt(
        &mut self,
        agent_id: &str,
        stop_reason: Option<String>,
        error: Option<String>,
    ) -> bool {
        let Some(active) = self
            .sessions
            .get_mut(agent_id)
            .and_then(|session| session.active_prompt.take())
        else {
            self.clear_prompt(agent_id);
            return false;
        };
        let drafts = active
            .projection
            .finish(stop_reason.as_deref(), error.as_deref());
        self.finish_prompt_state(agent_id);
        self.emit(AcpConversationEvent::TurnCompleted {
            agent_id: agent_id.to_string(),
            request_id: active.request_id,
            drafts,
            stop_reason,
            error,
        });
        true
    }

    fn fail_session(&mut self, agent_id: &str, message: String) {
        self.finish_active_prompt(
            agent_id,
            None,
            Some(format!("ACP runtime failed before completion: {message}")),
        );
        self.sessions.remove(agent_id);
        self.remove_state(agent_id);
        self.emit(AcpConversationEvent::Fatal {
            agent_id: agent_id.to_string(),
            message,
        });
        self.emit(AcpConversationEvent::Closed {
            agent_id: agent_id.to_string(),
            reason: "fatal".to_string(),
        });
    }

    fn handle_runtime_event(&mut self, agent_id: &str, event: AcpRuntimeEvent) {
        let active = self.sessions.contains_key(agent_id);
        let pending_shutdown = self.pending_shutdowns.contains(agent_id);
        if !active && !pending_shutdown {
            return;
        }
        if pending_shutdown && !matches!(event, AcpRuntimeEvent::Closed { .. }) {
            return;
        }
        match event {
            AcpRuntimeEvent::SessionStarted {
                session_id,
                restore,
                restore_requested,
                agent_capabilities,
                agent_info,
            } => {
                self.set_running(agent_id);
                let fork_capable = agent_capabilities
                    .get("sessionCapabilities")
                    .and_then(|capabilities| capabilities.get("fork"))
                    .is_some_and(|fork| !fork.is_null());
                self.set_fork_capable(agent_id, fork_capable);
                self.set_provider_session_id(agent_id, &session_id);
                self.emit(AcpConversationEvent::SessionStarted {
                    agent_id: agent_id.to_string(),
                    session_id,
                    restore,
                    restore_requested,
                    agent_capabilities,
                    agent_info,
                });
            }
            AcpRuntimeEvent::Update { update, .. } => {
                if let Some(active) = self
                    .sessions
                    .get_mut(agent_id)
                    .and_then(|session| session.active_prompt.as_mut())
                {
                    active.projection.apply(&update);
                }
                // Replay/provider-initiated updates outside an operator prompt
                // are deliberately not durable truth. Canvas already owns its
                // restored history and must not guess turn boundaries.
            }
            AcpRuntimeEvent::PermissionRequested {
                permission_id,
                session_id,
                tool_call,
                options,
            } => {
                self.emit(AcpConversationEvent::PermissionRequested {
                    agent_id: agent_id.to_string(),
                    permission_id,
                    session_id,
                    tool_call,
                    options,
                });
            }
            AcpRuntimeEvent::PermissionResolved {
                permission_id,
                session_id,
                decision,
            } => {
                self.emit(AcpConversationEvent::PermissionResolved {
                    agent_id: agent_id.to_string(),
                    permission_id,
                    session_id,
                    decision,
                });
            }
            AcpRuntimeEvent::PromptFinished {
                stop_reason, error, ..
            } => {
                self.finish_active_prompt(agent_id, stop_reason, error);
            }
            AcpRuntimeEvent::Fatal { message } => {
                self.fail_session(agent_id, message);
            }
            AcpRuntimeEvent::Closed { reason } => {
                if self.pending_shutdowns.remove(agent_id) {
                    self.remove_state(agent_id);
                    self.emit(AcpConversationEvent::Closed {
                        agent_id: agent_id.to_string(),
                        reason,
                    });
                    return;
                }
                self.finish_active_prompt(
                    agent_id,
                    None,
                    Some("ACP runtime closed before completing the turn".to_string()),
                );
                self.sessions.remove(agent_id);
                self.remove_state(agent_id);
                self.emit(AcpConversationEvent::Closed {
                    agent_id: agent_id.to_string(),
                    reason,
                });
            }
        }
    }
}

async fn run_actor(
    mut receiver: mpsc::UnboundedReceiver<ActorMsg>,
    events: std_mpsc::Sender<AcpConversationEvent>,
    states: Arc<Mutex<HashMap<String, SharedSessionState>>>,
    actor_messages: mpsc::UnboundedSender<ActorMsg>,
) {
    let mut actor = Actor {
        sessions: HashMap::new(),
        pending_shutdowns: HashSet::new(),
        states,
        events,
    };

    while let Some(message) = receiver.recv().await {
        match message {
            ActorMsg::Start(start) => {
                let agent_id = start.agent_id.clone();
                let (runtime_events, mut runtime_rx) = mpsc::unbounded_channel();
                match AcpRuntime::start(
                    AcpRuntimeConfig {
                        command: start.command,
                        cwd: start.cwd,
                        restore: start.restore,
                        session_id: start.session_id,
                        startup_timeout: start.startup_timeout,
                        env: start.env,
                    },
                    runtime_events,
                ) {
                    Ok(runtime) => {
                        actor.sessions.insert(
                            agent_id.clone(),
                            ConversationSession {
                                runtime,
                                active_prompt: None,
                            },
                        );
                    }
                    Err(error) => {
                        actor.remove_state(&agent_id);
                        actor.emit(AcpConversationEvent::Fatal {
                            agent_id: agent_id.clone(),
                            message: error.to_string(),
                        });
                        actor.emit(AcpConversationEvent::Closed {
                            agent_id,
                            reason: "fatal".to_string(),
                        });
                        continue;
                    }
                }
                // Forward runtime events into the actor's single ordered queue.
                // This synchronizes projection transitions with prompt commands
                // without creating an OS thread per agent.
                let forward_agent_id = agent_id.clone();
                let forward_messages = actor_messages.clone();
                tokio::spawn(async move {
                    while let Some(event) = runtime_rx.recv().await {
                        if forward_messages
                            .send(ActorMsg::Runtime {
                                agent_id: forward_agent_id.clone(),
                                event: Box::new(event),
                            })
                            .is_err()
                        {
                            break;
                        }
                    }
                });
            }
            ActorMsg::Prompt {
                agent_id,
                text,
                request_id,
            } => {
                if actor.sessions.contains_key(&agent_id) {
                    let session = actor
                        .sessions
                        .get_mut(&agent_id)
                        .expect("session checked above");
                    session.active_prompt = Some(ActivePrompt {
                        request_id: request_id.clone(),
                        projection: AcpTurnProjection::new(),
                    });
                    let runtime = &session.runtime;
                    // The command itself is enqueued synchronously here, before
                    // any later cancel/decision command for this session. Only the
                    // acknowledgement wait happens off the actor loop, so startup
                    // of one provider cannot block every other conversation.
                    match runtime.queue_prompt(text) {
                        Ok(acceptance) => {
                            let acceptance_messages = actor_messages.clone();
                            let acceptance_agent_id = agent_id.clone();
                            let acceptance_request_id = request_id.clone();
                            tokio::spawn(async move {
                                let result = match acceptance.await {
                                    Ok(result) => result,
                                    Err(_) => Err("ACP runtime closed before accepting the prompt"
                                        .to_string()),
                                };
                                let _ = acceptance_messages.send(ActorMsg::PromptAccepted {
                                    agent_id: acceptance_agent_id,
                                    request_id: acceptance_request_id,
                                    result,
                                });
                            });
                        }
                        Err(error) => {
                            actor.finish_active_prompt(
                                &agent_id,
                                None,
                                Some(format!("ACP runtime rejected the prompt: {error}")),
                            );
                        }
                    }
                } else {
                    actor.finish_prompt_state(&agent_id);
                    let projection = AcpTurnProjection::new();
                    let error =
                        "ACP conversation closed before the prompt reached the runtime".to_string();
                    let drafts = projection.finish(None, Some(&error));
                    actor.emit(AcpConversationEvent::TurnCompleted {
                        agent_id,
                        request_id,
                        drafts,
                        stop_reason: None,
                        error: Some(error),
                    });
                }
            }
            ActorMsg::Cancel { agent_id } => {
                if let Some(runtime) = actor
                    .sessions
                    .get(&agent_id)
                    .map(|session| &session.runtime)
                {
                    if let Ok(acknowledgement) = runtime.queue_cancel() {
                        tokio::spawn(async move {
                            let _ = acknowledgement.await;
                        });
                    }
                }
            }
            ActorMsg::ResolvePermission { agent_id, decision } => {
                let permission_id = decision.permission_id;
                let Some(runtime) = actor
                    .sessions
                    .get(&agent_id)
                    .map(|session| &session.runtime)
                else {
                    actor.emit(AcpConversationEvent::PermissionDecisionFailed {
                        agent_id,
                        permission_id,
                        message: "ACP conversation runtime is closed".to_string(),
                    });
                    continue;
                };
                match runtime.queue_permission_decision(decision) {
                    Ok(acknowledgement) => {
                        let events = actor.events.clone();
                        let agent_id = agent_id.clone();
                        tokio::spawn(async move {
                            let failed = match acknowledgement.await {
                                Ok(Ok(())) => None,
                                Ok(Err(message)) => Some(message),
                                Err(_) => Some(
                                    "ACP runtime closed before accepting the permission decision"
                                        .to_string(),
                                ),
                            };
                            if let Some(message) = failed {
                                let _ =
                                    events.send(AcpConversationEvent::PermissionDecisionFailed {
                                        agent_id,
                                        permission_id,
                                        message,
                                    });
                            }
                        });
                    }
                    Err(error) => {
                        actor.emit(AcpConversationEvent::PermissionDecisionFailed {
                            agent_id,
                            permission_id,
                            message: error.to_string(),
                        });
                    }
                }
            }
            ActorMsg::Stop { agent_id } => {
                actor.finish_active_prompt(
                    &agent_id,
                    None,
                    Some("ACP conversation stopped before completing the turn".to_string()),
                );
                if actor.sessions.remove(&agent_id).is_some() {
                    // Dropping the runtime queues its ordered Shutdown command;
                    // the identity remains reserved until the runtime's own
                    // Closed event comes back through the forwarding queue.
                    actor.pending_shutdowns.insert(agent_id);
                } else if !actor.pending_shutdowns.contains(&agent_id) {
                    actor.remove_state(&agent_id);
                    actor.emit(AcpConversationEvent::Closed {
                        agent_id,
                        reason: "shutdown".to_string(),
                    });
                }
            }
            ActorMsg::ShutdownAll => {
                let agent_ids: Vec<String> = actor.sessions.keys().cloned().collect();
                for agent_id in agent_ids {
                    actor.finish_active_prompt(
                        &agent_id,
                        None,
                        Some("ACP service stopped before completing the turn".to_string()),
                    );
                    actor.sessions.remove(&agent_id);
                    actor.remove_state(&agent_id);
                    actor.emit(AcpConversationEvent::Closed {
                        agent_id,
                        reason: "service_shutdown".to_string(),
                    });
                }
                break;
            }
            ActorMsg::Runtime { agent_id, event } => {
                actor.handle_runtime_event(&agent_id, *event);
            }
            ActorMsg::PromptAccepted {
                agent_id,
                request_id,
                result,
            } => {
                if let Err(error) = result {
                    // A fast provider may legally finish before the acceptance
                    // acknowledgement is forwarded. If no prompt remains active,
                    // that completion is already the terminal outcome.
                    let active_matches = actor
                        .sessions
                        .get(&agent_id)
                        .and_then(|session| session.active_prompt.as_ref())
                        .is_some_and(|active| active.request_id == request_id);
                    if active_matches {
                        actor.finish_active_prompt(
                            &agent_id,
                            None,
                            Some(format!("ACP runtime rejected the prompt: {error}")),
                        );
                    }
                }
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::time::Instant;

    fn write_agent(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, body).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn prompt_agent(dir: &Path) -> PathBuf {
        write_agent(
            dir,
            "conversation-acp.py",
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
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"conversation-session"}})
    elif method == "session/prompt":
        send({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId":"conversation-session",
            "update": {"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"answer"}}
        }})
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"stopReason":"end_turn"}})
"#,
        )
    }

    fn cancelling_agent(dir: &Path) -> PathBuf {
        write_agent(
            dir,
            "conversation-cancel-acp.py",
            r#"#!/usr/bin/env python3
import json, sys

pending = None
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    def send(value):
        sys.stdout.write(json.dumps(value) + "\n")
        sys.stdout.flush()
    if method == "initialize":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"protocolVersion":1,"agentCapabilities":{}}})
    elif method == "session/new":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"cancel-conversation"}})
    elif method == "session/prompt":
        pending = msg["id"]
    elif method == "session/cancel" and pending is not None:
        send({"jsonrpc":"2.0","id":"perm-late","method":"session/request_permission","params":{
            "sessionId": msg["params"]["sessionId"],
            "toolCall": {"toolCallId":"late-tool","title":"Late fixture command"},
            "options": [{"optionId":"allow","name":"Allow once","kind":"allow_once"}]
        }})
    elif method is None and msg.get("id") == "perm-late" and pending is not None:
        send({"jsonrpc":"2.0","id":pending,"result":{"stopReason":"cancelled"}})
        pending = None
"#,
        )
    }

    fn start(dir: &Path, command: PathBuf) -> AcpConversationStart {
        AcpConversationStart {
            agent_id: "agent-1".to_string(),
            command: format!("python3 {}", command.to_string_lossy()),
            cwd: dir.to_path_buf(),
            restore: AcpRestoreMode::New,
            session_id: None,
            startup_timeout: Duration::from_secs(5),
            env: Vec::new(),
        }
    }

    fn next_event(rx: &std_mpsc::Receiver<AcpConversationEvent>) -> AcpConversationEvent {
        rx.recv_timeout(Duration::from_secs(5))
            .expect("timed out waiting for ACP conversation event")
    }

    fn wait_for_start(rx: &std_mpsc::Receiver<AcpConversationEvent>) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match rx.recv_timeout(Duration::from_secs(1)).unwrap() {
                AcpConversationEvent::SessionStarted { session_id, .. } => {
                    assert_eq!(session_id, "conversation-session");
                    return;
                }
                _ if Instant::now() < deadline => {}
                event => panic!("unexpected event while waiting for start: {event:?}"),
            }
        }
    }

    #[test]
    fn conversation_projects_prompt_turns_with_request_correlation() {
        let dir = tempfile::tempdir().unwrap();
        let agent = prompt_agent(dir.path());
        let (service, rx) = acp_conversation_service().unwrap();
        service.start_session(start(dir.path(), agent)).unwrap();
        wait_for_start(&rx);

        service
            .send_prompt("agent-1", "hello", Some("req-turn".to_string()))
            .unwrap();
        let completed = loop {
            if let event @ AcpConversationEvent::TurnCompleted { .. } = next_event(&rx) {
                break event;
            }
        };
        let AcpConversationEvent::TurnCompleted {
            request_id,
            drafts,
            stop_reason,
            error,
            ..
        } = completed
        else {
            unreachable!()
        };
        assert_eq!(request_id.as_deref(), Some("req-turn"));
        assert_eq!(stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(error, None);
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].kind, "model_message");
        assert_eq!(drafts[0].body, "answer");

        service.shutdown_session("agent-1").unwrap();
        assert!(matches!(
            next_event(&rx),
            AcpConversationEvent::Closed { ref reason, .. } if reason == "shutdown"
        ));
    }

    #[test]
    fn conversation_enforces_one_prompt_and_projects_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        let agent = cancelling_agent(dir.path());
        let (service, rx) = acp_conversation_service().unwrap();
        service.start_session(start(dir.path(), agent)).unwrap();
        loop {
            if let AcpConversationEvent::SessionStarted { session_id, .. } = next_event(&rx) {
                assert_eq!(session_id, "cancel-conversation");
                break;
            }
        }

        service
            .send_prompt("agent-1", "first", Some("req-cancel".to_string()))
            .unwrap();
        let overlap = service.send_prompt("agent-1", "second", None).unwrap_err();
        assert!(overlap.to_string().contains("already active"));
        service.cancel_prompt("agent-1").unwrap();

        let mut saw_permission = false;
        let mut saw_cancelled_permission = false;
        let completed = loop {
            match next_event(&rx) {
                AcpConversationEvent::PermissionRequested { .. } => saw_permission = true,
                AcpConversationEvent::PermissionResolved { decision, .. } => {
                    saw_cancelled_permission |= decision == "cancelled";
                }
                event @ AcpConversationEvent::TurnCompleted { .. } => break event,
                _ => {}
            }
        };
        assert!(saw_permission);
        assert!(saw_cancelled_permission);
        let AcpConversationEvent::TurnCompleted {
            request_id,
            drafts,
            stop_reason,
            ..
        } = completed
        else {
            unreachable!()
        };
        assert_eq!(request_id.as_deref(), Some("req-cancel"));
        assert_eq!(stop_reason.as_deref(), Some("cancelled"));
        assert!(drafts.iter().any(|draft| draft.kind == "turn_status"));
        assert!(!service.has_session("missing"));
    }

    #[test]
    fn exact_fork_hold_rejects_prompts_until_released() {
        let dir = tempfile::tempdir().unwrap();
        let agent = prompt_agent(dir.path());
        let (service, rx) = acp_conversation_service().unwrap();
        service.start_session(start(dir.path(), agent)).unwrap();
        wait_for_start(&rx);

        let hold = service.try_begin_exact_fork("agent-1").unwrap();
        assert!(service.try_begin_exact_fork("agent-1").is_none());
        let rejected = service.send_prompt("agent-1", "hello", None).unwrap_err();
        assert!(rejected
            .to_string()
            .contains("exact provider fork is in progress"));
        drop(hold);

        service
            .send_prompt("agent-1", "hello", Some("req-after-fork".to_string()))
            .unwrap();
        loop {
            if let AcpConversationEvent::TurnCompleted { request_id, .. } = next_event(&rx) {
                assert_eq!(request_id.as_deref(), Some("req-after-fork"));
                break;
            }
        }
        assert!(service.try_begin_exact_fork("agent-1").is_none());
        service.mark_turn_durable("agent-1");
        assert!(service.try_begin_exact_fork("agent-1").is_some());
        service.shutdown_session("agent-1").unwrap();
    }

    #[test]
    fn startup_failure_releases_the_session_identity() {
        let dir = tempfile::tempdir().unwrap();
        let missing_command = dir.path().join("missing-acp");
        let (service, rx) = acp_conversation_service().unwrap();
        service
            .start_session(start(dir.path(), missing_command))
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match rx.recv_timeout(Duration::from_secs(1)).unwrap() {
                AcpConversationEvent::Fatal { message, .. } => {
                    assert!(!message.is_empty());
                    break;
                }
                AcpConversationEvent::Closed { .. } => break,
                _ if Instant::now() < deadline => {}
                event => panic!("unexpected startup event: {event:?}"),
            }
        }
        for _ in 0..20 {
            if !service.has_session("agent-1") {
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("failed startup kept the ACP session identity reserved");
    }
}
