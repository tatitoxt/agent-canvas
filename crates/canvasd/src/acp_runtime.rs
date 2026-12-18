//! Long-lived Agent Client Protocol v1 session runtime.
//!
//! This module is the runtime counterpart of `acp.rs`'s one-shot probe. It
//! keeps one stable-v1 ACP session alive behind a small command/event seam:
//! callers queue prompts/cancellation/shutdown and consume structured session
//! events. Process lifecycle, newline JSON-RPC framing, session routing, and
//! restore replay ordering stay inside the official ACP SDK.

use crate::acp::{acp_agent_with_env, acp_internal, acp_json, push_stderr_tail, AcpRestoreMode};
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::{
    CancelNotification, Implementation, InitializeRequest, PermissionOption, PermissionOptionKind,
    RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SelectedPermissionOutcome, SessionId, SessionNotification, SessionUpdate, ToolCallUpdate,
};
use agent_client_protocol::v1::{ConnectionTo, SessionMessage};
use agent_client_protocol::{Agent, Client, Dispatch, JsonRpcMessage, LineDirection};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

const MAX_PENDING_PERMISSIONS: usize = 32;
const MAX_PERMISSION_OPTIONS: usize = 16;

#[derive(Debug, Clone)]
pub struct AcpRuntimeConfig {
    pub command: String,
    pub cwd: PathBuf,
    pub restore: AcpRestoreMode,
    pub session_id: Option<String>,
    pub startup_timeout: Duration,
    pub env: Vec<(String, String)>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AcpRuntimeEvent {
    SessionStarted {
        session_id: String,
        restore: String,
        restore_requested: String,
        agent_capabilities: Value,
        agent_info: Option<Value>,
    },
    Update {
        session_id: String,
        update: SessionUpdate,
    },
    PermissionRequested {
        permission_id: u64,
        session_id: String,
        tool_call: ToolCallUpdate,
        options: Vec<PermissionOption>,
    },
    PermissionResolved {
        permission_id: u64,
        session_id: String,
        decision: String,
    },
    PromptFinished {
        session_id: String,
        stop_reason: Option<String>,
        error: Option<String>,
    },
    Fatal {
        message: String,
    },
    Closed {
        reason: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcpPermissionKind {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
}

impl AcpPermissionKind {
    pub(crate) fn from_schema(kind: PermissionOptionKind) -> Option<Self> {
        match kind {
            PermissionOptionKind::AllowOnce => Some(Self::AllowOnce),
            PermissionOptionKind::AllowAlways => Some(Self::AllowAlways),
            PermissionOptionKind::RejectOnce => Some(Self::RejectOnce),
            PermissionOptionKind::RejectAlways => Some(Self::RejectAlways),
            _ => None,
        }
    }

    fn schema_kind(self) -> PermissionOptionKind {
        match self {
            Self::AllowOnce => PermissionOptionKind::AllowOnce,
            Self::AllowAlways => PermissionOptionKind::AllowAlways,
            Self::RejectOnce => PermissionOptionKind::RejectOnce,
            Self::RejectAlways => PermissionOptionKind::RejectAlways,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::AllowOnce => "allow_once",
            Self::AllowAlways => "allow_always",
            Self::RejectOnce => "reject_once",
            Self::RejectAlways => "reject_always",
        }
    }
}

/// Operator-selected permission option. The runtime selects by the advertised
/// option id after verifying that its schema `kind` matches the operator's
/// choice; it never falls back to position, display name, or a broader grant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpPermissionDecision {
    pub permission_id: u64,
    pub option_id: String,
    pub kind: AcpPermissionKind,
}

struct PendingPermission {
    request: RequestPermissionRequest,
    responder: agent_client_protocol::v1::Responder<RequestPermissionResponse>,
}

enum RuntimeCommand {
    Prompt {
        text: String,
        ack: oneshot::Sender<std::result::Result<(), String>>,
    },
    Cancel {
        ack: oneshot::Sender<std::result::Result<(), String>>,
    },
    ResolvePermission {
        decision: AcpPermissionDecision,
        ack: oneshot::Sender<std::result::Result<(), String>>,
    },
    Shutdown,
}

/// Handle for one live ACP runtime. `send_prompt` resolves when the prompt is
/// accepted by the runtime queue, not when the model finishes; completion is
/// reported as `AcpRuntimeEvent::PromptFinished` on the event stream.
pub struct AcpRuntime {
    commands: mpsc::UnboundedSender<RuntimeCommand>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for AcpRuntime {
    fn drop(&mut self) {
        let _ = self.commands.send(RuntimeCommand::Shutdown);
    }
}

impl AcpRuntime {
    pub fn start(
        config: AcpRuntimeConfig,
        events: mpsc::UnboundedSender<AcpRuntimeEvent>,
    ) -> Result<Self> {
        let agent = acp_agent_with_env(&config.command, &config.env)?;
        let stderr_buffer = Arc::new(Mutex::new(Vec::new()));
        let debug_buffer = Arc::clone(&stderr_buffer);
        let agent = agent.with_debug(move |line, direction| {
            if direction == LineDirection::Stderr {
                if let Ok(mut buffer) = debug_buffer.lock() {
                    push_stderr_tail(&mut buffer, line.as_bytes());
                    push_stderr_tail(&mut buffer, b"\n");
                }
            }
        });
        let cwd = if config.cwd.is_absolute() {
            config.cwd.clone()
        } else {
            std::env::current_dir()?.join(&config.cwd)
        };
        let cwd = std::fs::canonicalize(cwd).context("cannot resolve ACP working directory")?;
        ensure!(cwd.is_dir(), "ACP cwd {} is not a directory", cwd.display());
        let (commands, command_rx) = mpsc::unbounded_channel();
        let task = tokio::spawn(run_runtime(
            agent,
            config,
            cwd,
            command_rx,
            events,
            stderr_buffer,
        ));
        Ok(Self { commands, task })
    }

    /// Enqueue a prompt in this runtime's ordered command queue without
    /// awaiting runtime acceptance. The returned receiver is the acceptance
    /// acknowledgement. Splitting send from await lets multi-session owners
    /// preserve per-session ordering without blocking their dispatch loop
    /// behind one provider's startup.
    pub(crate) fn queue_prompt(
        &self,
        text: impl Into<String>,
    ) -> Result<oneshot::Receiver<std::result::Result<(), String>>> {
        let (ack, response) = oneshot::channel();
        self.commands
            .send(RuntimeCommand::Prompt {
                text: text.into(),
                ack,
            })
            .map_err(|_| anyhow::anyhow!("ACP runtime is closed"))?;
        Ok(response)
    }

    pub async fn send_prompt(&self, text: impl Into<String>) -> Result<()> {
        self.queue_prompt(text)?
            .await
            .map_err(|_| anyhow::anyhow!("ACP runtime closed before accepting the prompt"))?
            .map_err(anyhow::Error::msg)
    }

    pub(crate) fn queue_cancel(
        &self,
    ) -> Result<oneshot::Receiver<std::result::Result<(), String>>> {
        let (ack, response) = oneshot::channel();
        self.commands
            .send(RuntimeCommand::Cancel { ack })
            .map_err(|_| anyhow::anyhow!("ACP runtime is closed"))?;
        Ok(response)
    }

    pub async fn cancel_prompt(&self) -> Result<()> {
        self.queue_cancel()?
            .await
            .map_err(|_| anyhow::anyhow!("ACP runtime closed before accepting cancellation"))?
            .map_err(anyhow::Error::msg)
    }

    pub(crate) fn queue_permission_decision(
        &self,
        decision: AcpPermissionDecision,
    ) -> Result<oneshot::Receiver<std::result::Result<(), String>>> {
        let (ack, response) = oneshot::channel();
        self.commands
            .send(RuntimeCommand::ResolvePermission { decision, ack })
            .map_err(|_| anyhow::anyhow!("ACP runtime is closed"))?;
        Ok(response)
    }

    pub async fn decide_permission(&self, decision: AcpPermissionDecision) -> Result<()> {
        self.queue_permission_decision(decision)?
            .await
            .map_err(|_| {
                anyhow::anyhow!("ACP runtime closed before accepting the permission decision")
            })?
            .map_err(anyhow::Error::msg)
    }

    pub async fn shutdown(mut self) {
        let _ = self.commands.send(RuntimeCommand::Shutdown);
        let _ = (&mut self.task).await;
    }
}

fn emit(events: &mpsc::UnboundedSender<AcpRuntimeEvent>, event: AcpRuntimeEvent) {
    let _ = events.send(event);
}

fn decision_option(
    request: &RequestPermissionRequest,
    decision: &AcpPermissionDecision,
) -> std::result::Result<PermissionOption, String> {
    let Some(option) = request
        .options
        .iter()
        .find(|option| option.option_id.0.as_ref() == decision.option_id)
    else {
        return Err(format!(
            "the agent did not offer permission option {}",
            decision.option_id
        ));
    };
    let expected_kind = decision.kind.schema_kind();
    if option.kind != expected_kind {
        return Err(format!(
            "permission option {} is {}, not {}",
            decision.option_id,
            permission_kind_label(option.kind),
            decision.kind.name()
        ));
    }
    Ok(option.clone())
}

fn respond_permission(
    pending: PendingPermission,
    decision: AcpPermissionDecision,
    option: PermissionOption,
) -> std::result::Result<String, String> {
    pending
        .responder
        .respond(RequestPermissionResponse::new(
            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option.option_id)),
        ))
        .map_err(|error| error.to_string())?;
    Ok(format!(
        "selected:{}:{}",
        decision.kind.name(),
        decision.option_id
    ))
}

fn validate_permission_options(
    options: &[PermissionOption],
) -> std::result::Result<(), agent_client_protocol::Error> {
    if options.is_empty() {
        return Err(acp_internal("ACP permission request offered no options"));
    }
    if options.len() > MAX_PERMISSION_OPTIONS {
        return Err(acp_internal(format!(
            "ACP permission request exceeded {MAX_PERMISSION_OPTIONS} options"
        )));
    }
    let mut ids = HashSet::with_capacity(options.len());
    if !options
        .iter()
        .all(|option| ids.insert(option.option_id.0.as_ref().to_string()))
    {
        return Err(acp_internal(
            "ACP permission request offered duplicate option ids",
        ));
    }
    Ok(())
}

fn permission_kind_label(kind: PermissionOptionKind) -> &'static str {
    match kind {
        PermissionOptionKind::AllowOnce => "allow_once",
        PermissionOptionKind::AllowAlways => "allow_always",
        PermissionOptionKind::RejectOnce => "reject_once",
        PermissionOptionKind::RejectAlways => "reject_always",
        _ => "unknown",
    }
}

fn cancel_pending_permissions(
    pending_permissions: &mut HashMap<u64, PendingPermission>,
    events: &mpsc::UnboundedSender<AcpRuntimeEvent>,
) {
    for (permission_id, pending) in pending_permissions.drain() {
        let session_id = pending.request.session_id.0.to_string();
        let decision = match pending.responder.respond(RequestPermissionResponse::new(
            RequestPermissionOutcome::Cancelled,
        )) {
            Ok(()) => "cancelled".to_string(),
            Err(error) => format!("cancel_response_failed:{error}"),
        };
        emit(
            events,
            AcpRuntimeEvent::PermissionResolved {
                permission_id,
                session_id,
                decision,
            },
        );
    }
}

async fn run_session(
    connection: ConnectionTo<Agent>,
    config: AcpRuntimeConfig,
    cwd: PathBuf,
    mut commands: mpsc::UnboundedReceiver<RuntimeCommand>,
    events: mpsc::UnboundedSender<AcpRuntimeEvent>,
) -> agent_client_protocol::Result<()> {
    let startup = async {
        let initialize = connection
            .send_request(InitializeRequest::new(ProtocolVersion::V1).client_info(
                Implementation::new("agent-canvas-acp-runtime", env!("CARGO_PKG_VERSION")),
            ))
            .block_task()
            .await?;
        if initialize.protocol_version != ProtocolVersion::V1 {
            return Err(acp_internal(format!(
                "ACP agent negotiated unsupported protocol {}",
                initialize.protocol_version
            )));
        }

        let mut actual_restore = config.restore;
        let session = match config.restore {
            AcpRestoreMode::New => {
                connection
                    .build_session(cwd.clone())
                    .block_task()
                    .start_session()
                    .await?
                    .session
            }
            AcpRestoreMode::Load => {
                if !initialize.agent_capabilities.load_session {
                    return Err(acp_internal("ACP agent does not advertise loadSession"));
                }
                let session_id = config
                    .session_id
                    .as_deref()
                    .map(SessionId::new)
                    .ok_or_else(|| acp_internal("restore=load requires --session-id"))?;
                connection
                    .load_session(session_id, cwd.clone())
                    .block_task()
                    .start_session()
                    .await?
                    .session
            }
            AcpRestoreMode::Resume => {
                if initialize
                    .agent_capabilities
                    .session_capabilities
                    .resume
                    .is_none()
                {
                    return Err(acp_internal(
                        "ACP agent does not advertise sessionCapabilities.resume",
                    ));
                }
                let session_id = config
                    .session_id
                    .as_deref()
                    .map(SessionId::new)
                    .ok_or_else(|| acp_internal("restore=resume requires --session-id"))?;
                connection
                    .resume_session(session_id, cwd.clone())
                    .block_task()
                    .start_session()
                    .await?
                    .session
            }
            AcpRestoreMode::Auto => {
                let session_id = config
                    .session_id
                    .as_deref()
                    .map(SessionId::new)
                    .ok_or_else(|| acp_internal("restore=auto requires a provider session id"))?;
                if initialize
                    .agent_capabilities
                    .session_capabilities
                    .resume
                    .is_some()
                {
                    actual_restore = AcpRestoreMode::Resume;
                    connection
                        .resume_session(session_id, cwd.clone())
                        .block_task()
                        .start_session()
                        .await?
                        .session
                } else if initialize.agent_capabilities.load_session {
                    actual_restore = AcpRestoreMode::Load;
                    connection
                        .load_session(session_id, cwd.clone())
                        .block_task()
                        .start_session()
                        .await?
                        .session
                } else {
                    // Availability beats a permanent respawn failure for agents
                    // without either stable restoration capability. The actual
                    // mode is reported as `new`, and the control plane records
                    // the provider as non-restorable instead of claiming exact
                    // continuity.
                    actual_restore = AcpRestoreMode::New;
                    connection
                        .build_session(cwd.clone())
                        .block_task()
                        .start_session()
                        .await?
                        .session
                }
            }
        };
        Ok((initialize, session, actual_restore))
    };
    let (initialize, mut session, actual_restore) =
        tokio::time::timeout(config.startup_timeout, startup)
            .await
            .map_err(|_| acp_internal("timed out starting ACP session"))??;

    let session_id = session.session_id().0.to_string();
    emit(
        &events,
        AcpRuntimeEvent::SessionStarted {
            session_id: session_id.clone(),
            restore: actual_restore.as_str().to_string(),
            restore_requested: config.restore.as_str().to_string(),
            agent_capabilities: acp_json(&initialize.agent_capabilities)?,
            agent_info: initialize.agent_info.as_ref().map(acp_json).transpose()?,
        },
    );

    let mut prompt_active = false;
    let mut cancel_active = false;
    let mut pending_permissions: HashMap<u64, PendingPermission> = HashMap::new();
    let mut next_permission_id = 1_u64;
    loop {
        tokio::select! {
            command = commands.recv() => {
                let Some(command) = command else {
                    if prompt_active || !pending_permissions.is_empty() {
                        let _ = session.connection().send_notification(CancelNotification::new(session.session_id().clone()));
                    }
                    cancel_pending_permissions(&mut pending_permissions, &events);
                    return Ok(());
                };
                match command {
                    RuntimeCommand::Prompt { text, ack } => {
                        if prompt_active {
                            let _ = ack.send(Err("an ACP prompt is already active".to_string()));
                        } else {
                            match session.send_prompt(text) {
                                Ok(()) => {
                                    prompt_active = true;
                                    cancel_active = false;
                                    let _ = ack.send(Ok(()));
                                }
                                Err(error) => {
                                    let _ = ack.send(Err(error.to_string()));
                                }
                            }
                        }
                    }
                    RuntimeCommand::Cancel { ack } => {
                        if !prompt_active && pending_permissions.is_empty() {
                            let _ = ack.send(Err("no ACP prompt is active".to_string()));
                        } else {
                            match session.connection().send_notification(CancelNotification::new(session.session_id().clone())) {
                                Ok(_) => {
                                    cancel_active = true;
                                    cancel_pending_permissions(&mut pending_permissions, &events);
                                    let _ = ack.send(Ok(()));
                                }
                                Err(error) => {
                                    let _ = ack.send(Err(error.to_string()));
                                }
                            }
                        }
                    }
                    RuntimeCommand::ResolvePermission { decision, ack } => {
                        let permission_id = decision.permission_id;
                        let Some(pending) = pending_permissions.get(&permission_id) else {
                            let _ = ack.send(Err(format!("ACP permission {permission_id} is not pending")));
                            continue;
                        };
                        let option = match decision_option(&pending.request, &decision) {
                            Ok(option) => option,
                            Err(error) => {
                                let _ = ack.send(Err(error));
                                continue;
                            }
                        };
                        let pending = pending_permissions
                            .remove(&permission_id)
                            .expect("pending permission checked above");
                        let permission_session_id = pending.request.session_id.0.to_string();
                        match respond_permission(pending, decision, option) {
                            Ok(decision_text) => {
                                emit(&events, AcpRuntimeEvent::PermissionResolved {
                                    permission_id,
                                    session_id: permission_session_id,
                                    decision: decision_text,
                                });
                                let _ = ack.send(Ok(()));
                            }
                            Err(error) => {
                                emit(&events, AcpRuntimeEvent::PermissionResolved {
                                    permission_id,
                                    session_id: permission_session_id,
                                    decision: format!("response_failed:{error}"),
                                });
                                let _ = ack.send(Err(error));
                            }
                        }
                    }
                    RuntimeCommand::Shutdown => {
                        if prompt_active || !pending_permissions.is_empty() {
                            let _ = session.connection().send_notification(CancelNotification::new(session.session_id().clone()));
                        }
                        cancel_pending_permissions(&mut pending_permissions, &events);
                        return Ok(());
                    }
                }
            }
            message = session.read_update() => {
                let message = match message {
                    Ok(message) => message,
                    Err(error) => return Err(error),
                };
                match message {
                    SessionMessage::PromptResponse(response) => {
                        cancel_pending_permissions(&mut pending_permissions, &events);
                        prompt_active = false;
                        cancel_active = false;
                        let (stop_reason, error) = match response {
                            Ok(response) => (
                                serde_json::to_value(response.stop_reason)
                                    .ok()
                                    .and_then(|value| value.as_str().map(str::to_string)),
                                None,
                            ),
                            Err(error) => (None, Some(error.to_string())),
                        };
                        emit(&events, AcpRuntimeEvent::PromptFinished {
                            session_id: session_id.clone(),
                            stop_reason,
                            error,
                        });
                    }
                    SessionMessage::Message(dispatch) => match dispatch {
                        Dispatch::Notification(message) if SessionNotification::matches_method(message.method()) => {
                            let notification = SessionNotification::parse_message(message.method(), message.params())?;
                            emit(&events, AcpRuntimeEvent::Update {
                                session_id: notification.session_id.0.to_string(),
                                update: notification.update,
                            });
                        }
                        Dispatch::Request(message, responder) if RequestPermissionRequest::matches_method(message.method()) => {
                            let request = RequestPermissionRequest::parse_message(message.method(), message.params())?;
                            if request.session_id.0.to_string() != session.session_id().0.to_string() {
                                responder.respond_with_error(agent_client_protocol::Error::invalid_params())?;
                                continue;
                            }
                            validate_permission_options(&request.options)?;
                            let permission_id = next_permission_id;
                            next_permission_id = next_permission_id.checked_add(1).unwrap_or(1);
                            let request_session_id = request.session_id.0.to_string();
                            let tool_call = request.tool_call.clone();
                            let options = request.options.clone();
                            emit(&events, AcpRuntimeEvent::PermissionRequested {
                                permission_id,
                                session_id: request_session_id.clone(),
                                tool_call,
                                options,
                            });
                            let pending = PendingPermission {
                                request,
                                responder: responder.cast(),
                            };
                            if cancel_active || !prompt_active {
                                match pending.responder.respond(RequestPermissionResponse::new(
                                    RequestPermissionOutcome::Cancelled,
                                )) {
                                    Ok(()) => {
                                        emit(&events, AcpRuntimeEvent::PermissionResolved {
                                            permission_id,
                                            session_id: request_session_id,
                                            decision: "cancelled".to_string(),
                                        });
                                    }
                                    Err(error) => {
                                        emit(&events, AcpRuntimeEvent::PermissionResolved {
                                            permission_id,
                                            session_id: request_session_id,
                                            decision: format!("cancel_response_failed:{error}"),
                                        });
                                    }
                                }
                            } else {
                                if pending_permissions.len() >= MAX_PENDING_PERMISSIONS {
                                    return Err(acp_internal(format!(
                                        "ACP agent exceeded {MAX_PENDING_PERMISSIONS} pending permission requests"
                                    )));
                                }
                                pending_permissions.insert(permission_id, pending);
                            }
                        }
                        Dispatch::Request(_, responder) => {
                            responder.respond_with_error(agent_client_protocol::Error::method_not_found())?;
                        }
                        Dispatch::Notification(_) | Dispatch::Response(_, _) => {}
                    },
                    _ => {}
                }
            }
        }
    }
}

async fn run_runtime(
    agent: agent_client_protocol::AcpAgent,
    config: AcpRuntimeConfig,
    cwd: PathBuf,
    commands: mpsc::UnboundedReceiver<RuntimeCommand>,
    events: mpsc::UnboundedSender<AcpRuntimeEvent>,
    stderr_buffer: Arc<Mutex<Vec<u8>>>,
) {
    let session_events = events.clone();
    let result = Client
        .v1()
        .connect_with(agent, async move |connection| {
            run_session(connection, config, cwd, commands, session_events).await
        })
        .await;
    match result {
        Ok(()) => emit(
            &events,
            AcpRuntimeEvent::Closed {
                reason: "shutdown".to_string(),
            },
        ),
        Err(error) => {
            let stderr_tail = stderr_buffer
                .lock()
                .map(|buffer| String::from_utf8_lossy(&buffer).to_string())
                .unwrap_or_default();
            let message = if stderr_tail.is_empty() {
                error.to_string()
            } else {
                format!("{error}; ACP agent stderr tail: {stderr_tail}")
            };
            emit(&events, AcpRuntimeEvent::Fatal { message });
            emit(
                &events,
                AcpRuntimeEvent::Closed {
                    reason: "fatal".to_string(),
                },
            );
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::acp_projection::AcpTurnProjection;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::time::Duration;

    fn write_agent(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, body).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn prompt_agent(dir: &Path) -> PathBuf {
        write_agent(
            dir,
            "runtime-acp.py",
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
        send({"jsonrpc":"2.0","id":msg["id"],"result":{
            "protocolVersion":1,
            "agentCapabilities":{"loadSession": True, "sessionCapabilities": {"resume": {}}},
            "agentInfo":{"name":"runtime-fixture","version":"1"}
        }})
    elif method == "session/new":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"runtime-session"}})
    elif method in ("session/load", "session/resume"):
        send({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId": msg["params"]["sessionId"],
            "update": {"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"restored"}}
        }})
        send({"jsonrpc":"2.0","id":msg["id"],"result":{}})
    elif method == "session/prompt":
        pending = msg["id"]
        send({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId": msg["params"]["sessionId"],
            "update": {"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"answer"}}
        }})
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"stopReason":"end_turn"}})
"#,
        )
    }

    fn permission_agent(dir: &Path) -> PathBuf {
        write_agent(
            dir,
            "permission-acp.py",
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
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"permission-runtime"}})
    elif method == "session/prompt":
        pending = msg["id"]
        send({"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{
            "sessionId": msg["params"]["sessionId"],
            "toolCall": {"toolCallId":"tool-1","title":"Run fixture command"},
            "options": [
                {"optionId":"allow","name":"Allow once","kind":"allow_once"},
                {"optionId":"deny","name":"Reject once","kind":"reject_once"}
            ]
        }})
    elif method is None and msg.get("id") == "perm-1" and pending is not None:
        outcome = msg.get("result", {}).get("outcome", {})
        if outcome.get("outcome") != "selected" or outcome.get("optionId") != "deny":
            send({"jsonrpc":"2.0","id":pending,"error":{"code":-32000,"message":"bad permission outcome"}})
        else:
            send({"jsonrpc":"2.0","method":"session/update","params":{
                "sessionId":"permission-runtime",
                "update": {"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"denied"}}
            }})
            send({"jsonrpc":"2.0","id":pending,"result":{"stopReason":"end_turn"}})
        pending = None
"#,
        )
    }

    fn wrong_session_permission_agent(dir: &Path) -> PathBuf {
        write_agent(
            dir,
            "wrong-session-permission-acp.py",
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
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"right-session"}})
    elif method == "session/prompt":
        pending = msg["id"]
        send({"jsonrpc":"2.0","id":"perm-wrong-session","method":"session/request_permission","params":{
            "sessionId": "wrong-session",
            "toolCall": {"toolCallId":"tool-wrong","title":"Wrong session"},
            "options": [{"optionId":"allow","name":"Allow once","kind":"allow_once"}]
        }})
    elif method is None and msg.get("id") == "perm-wrong-session" and pending is not None:
        if "error" not in msg:
            send({"jsonrpc":"2.0","id":pending,"error":{"code":-32000,"message":"wrong-session permission was not rejected"}})
        else:
            send({"jsonrpc":"2.0","method":"session/update","params":{
                "sessionId":"right-session",
                "update": {"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"wrong session rejected"}}
            }})
            send({"jsonrpc":"2.0","id":pending,"result":{"stopReason":"end_turn"}})
        pending = None
"#,
        )
    }

    fn permission_flood_agent(dir: &Path) -> PathBuf {
        write_agent(
            dir,
            "permission-flood-acp.py",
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
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"flood-runtime"}})
    elif method == "session/prompt":
        for index in range(33):
            send({"jsonrpc":"2.0","id":f"perm-{index}","method":"session/request_permission","params":{
                "sessionId": msg["params"]["sessionId"],
                "toolCall": {"toolCallId":f"tool-{index}","title":"Fixture command"},
                "options": [{"optionId":"allow","name":"Allow once","kind":"allow_once"}]
            }})
"#,
        )
    }

    fn late_after_finish_agent(dir: &Path) -> PathBuf {
        write_agent(
            dir,
            "late-after-finish-acp.py",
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
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"late-runtime"}})
    elif method == "session/prompt":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"stopReason":"end_turn"}})
        send({"jsonrpc":"2.0","id":"perm-after-finish","method":"session/request_permission","params":{
            "sessionId": msg["params"]["sessionId"],
            "toolCall": {"toolCallId":"late-tool","title":"Late fixture command"},
            "options": [{"optionId":"allow","name":"Allow once","kind":"allow_once"}]
        }})
"#,
        )
    }

    fn cancelling_agent(dir: &Path) -> PathBuf {
        write_agent(
            dir,
            "cancelling-acp.py",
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
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"cancel-runtime"}})
    elif method == "session/prompt":
        pending = msg["id"]
    elif method == "session/cancel" and pending is not None:
        send({"jsonrpc":"2.0","id":"perm-late","method":"session/request_permission","params":{
            "sessionId": msg["params"]["sessionId"],
            "toolCall": {"toolCallId":"late-tool","title":"Late fixture command"},
            "options": [{"optionId":"allow","name":"Allow once","kind":"allow_once"}]
        }})
    elif method is None and msg.get("id") == "perm-late" and pending is not None:
        outcome = msg.get("result", {}).get("outcome", {})
        if outcome.get("outcome") != "cancelled":
            send({"jsonrpc":"2.0","id":pending,"error":{"code":-32000,"message":"late permission was not cancelled"}})
        else:
            send({"jsonrpc":"2.0","id":pending,"result":{"stopReason":"cancelled"}})
        pending = None
"#,
        )
    }

    fn restore_capability_agent(dir: &Path, name: &str, capabilities: &str) -> PathBuf {
        write_agent(
            dir,
            name,
            &format!(
                r#"#!/usr/bin/env python3
import json, sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    def send(value):
        sys.stdout.write(json.dumps(value) + "\n")
        sys.stdout.flush()
    if method == "initialize":
        send({{"jsonrpc":"2.0","id":msg["id"],"result":{{
            "protocolVersion":1,
            "agentCapabilities":{capabilities}
        }}}})
    elif method == "session/new":
        send({{"jsonrpc":"2.0","id":msg["id"],"result":{{"sessionId":"new-runtime-session"}}}})
    elif method in ("session/load", "session/resume"):
        send({{"jsonrpc":"2.0","method":"session/update","params":{{
            "sessionId": msg["params"]["sessionId"],
            "update": {{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"restored"}}}}
        }}}})
        send({{"jsonrpc":"2.0","id":msg["id"],"result":{{}}}})
"#
            ),
        )
    }

    fn config(command: String, dir: &Path) -> AcpRuntimeConfig {
        AcpRuntimeConfig {
            command,
            cwd: dir.to_path_buf(),
            restore: AcpRestoreMode::New,
            session_id: None,
            startup_timeout: Duration::from_secs(5),
            env: Vec::new(),
        }
    }

    async fn next_event(rx: &mut mpsc::UnboundedReceiver<AcpRuntimeEvent>) -> AcpRuntimeEvent {
        tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timed out waiting for runtime event")
            .expect("runtime event channel closed")
    }

    #[test]
    fn permission_option_validation_rejects_ambiguous_or_excessive_choices() {
        assert!(validate_permission_options(&[]).is_err());
        let duplicate = vec![
            PermissionOption::new("same", "Allow", PermissionOptionKind::AllowOnce),
            PermissionOption::new("same", "Reject", PermissionOptionKind::RejectOnce),
        ];
        assert!(validate_permission_options(&duplicate).is_err());
        let excessive = (0..=MAX_PERMISSION_OPTIONS)
            .map(|index| {
                PermissionOption::new(
                    format!("option-{index}"),
                    "Allow",
                    PermissionOptionKind::AllowOnce,
                )
            })
            .collect::<Vec<_>>();
        assert!(validate_permission_options(&excessive).is_err());
        let valid = vec![
            PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce),
            PermissionOption::new("deny", "Reject", PermissionOptionKind::RejectOnce),
        ];
        assert!(validate_permission_options(&valid).is_ok());
    }

    #[tokio::test]
    async fn runtime_starts_prompts_and_reports_structured_updates() {
        let dir = tempfile::tempdir().unwrap();
        let agent = prompt_agent(dir.path());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let runtime =
            AcpRuntime::start(config(agent.to_string_lossy().to_string(), dir.path()), tx).unwrap();

        match next_event(&mut rx).await {
            AcpRuntimeEvent::SessionStarted { session_id, .. } => {
                assert_eq!(session_id, "runtime-session")
            }
            event => panic!("unexpected first event: {event:?}"),
        }
        runtime.send_prompt("hello").await.unwrap();
        match next_event(&mut rx).await {
            AcpRuntimeEvent::Update { update, .. } => {
                assert_eq!(
                    serde_json::to_value(update).unwrap()["content"]["text"],
                    "answer"
                )
            }
            event => panic!("unexpected update event: {event:?}"),
        }
        match next_event(&mut rx).await {
            AcpRuntimeEvent::PromptFinished {
                stop_reason, error, ..
            } => {
                assert_eq!(stop_reason.as_deref(), Some("end_turn"));
                assert_eq!(error, None);
            }
            event => panic!("unexpected finish event: {event:?}"),
        }
        runtime.shutdown().await;
        match next_event(&mut rx).await {
            AcpRuntimeEvent::Closed { reason } => assert_eq!(reason, "shutdown"),
            event => panic!("unexpected close event: {event:?}"),
        }
    }

    #[tokio::test]
    async fn runtime_updates_project_into_durable_thread_drafts() {
        let dir = tempfile::tempdir().unwrap();
        let agent = prompt_agent(dir.path());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let runtime =
            AcpRuntime::start(config(agent.to_string_lossy().to_string(), dir.path()), tx).unwrap();

        match next_event(&mut rx).await {
            AcpRuntimeEvent::SessionStarted { .. } => {}
            event => panic!("unexpected first event: {event:?}"),
        }
        runtime.send_prompt("hello").await.unwrap();
        let mut turn = AcpTurnProjection::new();
        let (stop_reason, error) = loop {
            match next_event(&mut rx).await {
                AcpRuntimeEvent::Update { update, .. } => turn.apply(&update),
                AcpRuntimeEvent::PromptFinished {
                    stop_reason, error, ..
                } => break (stop_reason, error),
                event => panic!("unexpected runtime event: {event:?}"),
            }
        };
        let drafts = turn.finish(stop_reason.as_deref(), error.as_deref());
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].kind, "model_message");
        assert_eq!(drafts[0].author, "agent");
        assert_eq!(drafts[0].body, "answer");
        assert_eq!(drafts[0].metadata["transport"], serde_json::json!("acp"));
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn runtime_replays_load_and_resume_through_the_session_stream() {
        let dir = tempfile::tempdir().unwrap();
        let agent = prompt_agent(dir.path());
        for restore in [AcpRestoreMode::Load, AcpRestoreMode::Resume] {
            let (tx, mut rx) = mpsc::unbounded_channel();
            let mut cfg = config(agent.to_string_lossy().to_string(), dir.path());
            cfg.restore = restore;
            cfg.session_id = Some("runtime-session".into());
            let runtime = AcpRuntime::start(cfg, tx).unwrap();
            match next_event(&mut rx).await {
                AcpRuntimeEvent::SessionStarted { session_id, .. } => {
                    assert_eq!(session_id, "runtime-session")
                }
                event => panic!("unexpected first event: {event:?}"),
            }
            match next_event(&mut rx).await {
                AcpRuntimeEvent::Update { update, .. } => {
                    assert_eq!(
                        serde_json::to_value(update).unwrap()["content"]["text"],
                        "restored"
                    )
                }
                event => panic!("unexpected replay event: {event:?}"),
            }
            runtime.shutdown().await;
        }
    }

    #[tokio::test]
    async fn runtime_auto_prefers_resume_then_load_and_is_honest_without_restore_support() {
        let dir = tempfile::tempdir().unwrap();
        let both = prompt_agent(dir.path());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut cfg = config(both.to_string_lossy().to_string(), dir.path());
        cfg.restore = AcpRestoreMode::Auto;
        cfg.session_id = Some("runtime-session".into());
        let runtime = AcpRuntime::start(cfg, tx).unwrap();
        match next_event(&mut rx).await {
            AcpRuntimeEvent::SessionStarted {
                session_id,
                restore,
                ..
            } => {
                assert_eq!(session_id, "runtime-session");
                assert_eq!(restore, "resume");
            }
            event => panic!("unexpected auto-resume event: {event:?}"),
        }
        runtime.shutdown().await;

        let load_only =
            restore_capability_agent(dir.path(), "load-only-acp.py", r#"{"loadSession":True}"#);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut cfg = config(load_only.to_string_lossy().to_string(), dir.path());
        cfg.restore = AcpRestoreMode::Auto;
        cfg.session_id = Some("loadable-session".into());
        let runtime = AcpRuntime::start(cfg, tx).unwrap();
        match next_event(&mut rx).await {
            AcpRuntimeEvent::SessionStarted {
                session_id,
                restore,
                ..
            } => {
                assert_eq!(session_id, "loadable-session");
                assert_eq!(restore, "load");
            }
            event => panic!("unexpected auto-load event: {event:?}"),
        }
        runtime.shutdown().await;

        let no_restore = restore_capability_agent(dir.path(), "no-restore-acp.py", r#"{}"#);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut cfg = config(no_restore.to_string_lossy().to_string(), dir.path());
        cfg.restore = AcpRestoreMode::Auto;
        cfg.session_id = Some("unrestorable-session".into());
        let runtime = AcpRuntime::start(cfg, tx).unwrap();
        match next_event(&mut rx).await {
            AcpRuntimeEvent::SessionStarted {
                session_id,
                restore,
                ..
            } => {
                assert_eq!(session_id, "new-runtime-session");
                assert_eq!(restore, "new");
            }
            event => panic!("unexpected no-restore event: {event:?}"),
        }
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn runtime_enforces_one_active_prompt_and_cancels_it() {
        let dir = tempfile::tempdir().unwrap();
        let agent = cancelling_agent(dir.path());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let runtime =
            AcpRuntime::start(config(agent.to_string_lossy().to_string(), dir.path()), tx).unwrap();
        assert!(matches!(
            next_event(&mut rx).await,
            AcpRuntimeEvent::SessionStarted { .. }
        ));
        runtime.send_prompt("first").await.unwrap();
        let overlap = runtime.send_prompt("second").await.unwrap_err();
        assert!(overlap.to_string().contains("already active"));
        runtime.cancel_prompt().await.unwrap();
        let permission_id = match next_event(&mut rx).await {
            AcpRuntimeEvent::PermissionRequested { permission_id, .. } => permission_id,
            event => panic!("unexpected late permission event: {event:?}"),
        };
        match next_event(&mut rx).await {
            AcpRuntimeEvent::PermissionResolved {
                permission_id: resolved,
                decision,
                ..
            } => {
                assert_eq!(resolved, permission_id);
                assert_eq!(decision, "cancelled");
            }
            event => panic!("unexpected late permission resolution: {event:?}"),
        }
        match next_event(&mut rx).await {
            AcpRuntimeEvent::PromptFinished { stop_reason, .. } => {
                assert_eq!(stop_reason.as_deref(), Some("cancelled"))
            }
            event => panic!("unexpected cancellation event: {event:?}"),
        }
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn runtime_holds_permission_for_exact_operator_decision() {
        let dir = tempfile::tempdir().unwrap();
        let agent = permission_agent(dir.path());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let runtime =
            AcpRuntime::start(config(agent.to_string_lossy().to_string(), dir.path()), tx).unwrap();
        assert!(matches!(
            next_event(&mut rx).await,
            AcpRuntimeEvent::SessionStarted { .. }
        ));
        runtime.send_prompt("need permission").await.unwrap();
        let permission_id = match next_event(&mut rx).await {
            AcpRuntimeEvent::PermissionRequested { permission_id, .. } => permission_id,
            event => panic!("unexpected permission request event: {event:?}"),
        };
        let invalid = runtime
            .decide_permission(AcpPermissionDecision {
                permission_id,
                option_id: "deny".into(),
                kind: AcpPermissionKind::AllowAlways,
            })
            .await
            .unwrap_err();
        assert!(invalid.to_string().contains("not allow_always"));
        runtime
            .decide_permission(AcpPermissionDecision {
                permission_id,
                option_id: "deny".into(),
                kind: AcpPermissionKind::RejectOnce,
            })
            .await
            .unwrap();
        match next_event(&mut rx).await {
            AcpRuntimeEvent::PermissionResolved { decision, .. } => {
                assert_eq!(decision, "selected:reject_once:deny")
            }
            event => panic!("unexpected permission resolution event: {event:?}"),
        }
        match next_event(&mut rx).await {
            AcpRuntimeEvent::Update { update, .. } => {
                assert_eq!(
                    serde_json::to_value(update).unwrap()["content"]["text"],
                    "denied"
                )
            }
            event => panic!("unexpected update event: {event:?}"),
        }
        match next_event(&mut rx).await {
            AcpRuntimeEvent::PromptFinished {
                stop_reason, error, ..
            } => {
                assert_eq!(stop_reason.as_deref(), Some("end_turn"));
                assert_eq!(error, None);
            }
            event => panic!("unexpected finish event: {event:?}"),
        }
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn runtime_rejects_permission_requests_for_another_session() {
        let dir = tempfile::tempdir().unwrap();
        let agent = wrong_session_permission_agent(dir.path());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let runtime =
            AcpRuntime::start(config(agent.to_string_lossy().to_string(), dir.path()), tx).unwrap();
        match next_event(&mut rx).await {
            AcpRuntimeEvent::SessionStarted { session_id, .. } => {
                assert_eq!(session_id, "right-session")
            }
            event => panic!("unexpected first event: {event:?}"),
        }
        runtime.send_prompt("hello").await.unwrap();
        match next_event(&mut rx).await {
            AcpRuntimeEvent::Update { update, .. } => assert_eq!(
                serde_json::to_value(update).unwrap()["content"]["text"],
                "wrong session rejected"
            ),
            event => panic!("wrong-session permission must not reach the operator: {event:?}"),
        }
        match next_event(&mut rx).await {
            AcpRuntimeEvent::PromptFinished { error, .. } => assert!(error.is_none()),
            event => panic!("unexpected final event: {event:?}"),
        }
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn runtime_cancels_permission_requests_outside_an_active_turn() {
        let dir = tempfile::tempdir().unwrap();
        let agent = late_after_finish_agent(dir.path());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let runtime =
            AcpRuntime::start(config(agent.to_string_lossy().to_string(), dir.path()), tx).unwrap();
        assert!(matches!(
            next_event(&mut rx).await,
            AcpRuntimeEvent::SessionStarted { .. }
        ));
        runtime.send_prompt("finish first").await.unwrap();
        assert!(matches!(
            next_event(&mut rx).await,
            AcpRuntimeEvent::PromptFinished { .. }
        ));
        let permission_id = match next_event(&mut rx).await {
            AcpRuntimeEvent::PermissionRequested { permission_id, .. } => permission_id,
            event => panic!("unexpected outside-turn permission event: {event:?}"),
        };
        match next_event(&mut rx).await {
            AcpRuntimeEvent::PermissionResolved {
                permission_id: resolved,
                decision,
                ..
            } => {
                assert_eq!(resolved, permission_id);
                assert_eq!(decision, "cancelled");
            }
            event => panic!("unexpected outside-turn permission resolution: {event:?}"),
        }
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn runtime_bounds_pending_permission_requests() {
        let dir = tempfile::tempdir().unwrap();
        let agent = permission_flood_agent(dir.path());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let runtime =
            AcpRuntime::start(config(agent.to_string_lossy().to_string(), dir.path()), tx).unwrap();
        assert!(matches!(
            next_event(&mut rx).await,
            AcpRuntimeEvent::SessionStarted { .. }
        ));
        runtime.send_prompt("flood permissions").await.unwrap();
        loop {
            match next_event(&mut rx).await {
                AcpRuntimeEvent::Fatal { message } => {
                    assert!(
                        message.contains("exceeded 32 pending permission requests"),
                        "{message}"
                    );
                    break;
                }
                AcpRuntimeEvent::PermissionRequested { .. } => {}
                event => panic!("unexpected permission flood event: {event:?}"),
            }
        }
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn runtime_bounds_hung_startup() {
        let dir = tempfile::tempdir().unwrap();
        let agent = write_agent(
            dir.path(),
            "hung-acp.py",
            r#"#!/usr/bin/env python3
import sys
for _line in sys.stdin:
    pass
"#,
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut cfg = config(agent.to_string_lossy().to_string(), dir.path());
        cfg.startup_timeout = Duration::from_millis(200);
        let runtime = AcpRuntime::start(cfg, tx).unwrap();
        match next_event(&mut rx).await {
            AcpRuntimeEvent::Fatal { message } => {
                assert!(
                    message.contains("timed out starting ACP session"),
                    "{message}"
                )
            }
            event => panic!("unexpected startup event: {event:?}"),
        }
        assert!(matches!(
            next_event(&mut rx).await,
            AcpRuntimeEvent::Closed { .. }
        ));
        runtime.shutdown().await;
    }
}
