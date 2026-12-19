//! Minimal Agent Client Protocol v1 client probe.
//!
//! The wire protocol is handled by the official ACP Rust SDK. Canvas keeps
//! only probe policy here: conservative client capabilities, permission
//! selection by option kind, report capture, session cwd validation, and
//! timeout. This is not a replacement PTY runtime yet; it proves the adapter
//! contract without pretending terminal output is structured model output.

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::{
    CancelNotification, ContentBlock, ForkSessionRequest, Implementation, InitializeRequest,
    LoadSessionRequest, NewSessionRequest, PermissionOption, PermissionOptionId,
    PermissionOptionKind, PromptRequest, RequestPermissionOutcome, RequestPermissionRequest,
    RequestPermissionResponse, ResumeSessionRequest, SelectedPermissionOutcome, SessionId,
    SessionNotification, TextContent,
};
use agent_client_protocol::{
    AcpAgent, Client, Error as AcpError, ErrorCode as AcpErrorCode, LineDirection,
};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpRestoreMode {
    New,
    Load,
    Resume,
    /// Prefer provider-native resume, fall back to load-with-replay, and
    /// finally to a new session when the agent advertises neither stable
    /// restoration capability. Runtime/probe reports expose the actual mode.
    Auto,
}

impl AcpRestoreMode {
    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "new" => Ok(Self::New),
            "load" => Ok(Self::Load),
            "resume" => Ok(Self::Resume),
            "auto" => Ok(Self::Auto),
            _ => bail!("restore must be new, load, resume, or auto"),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Load => "load",
            Self::Resume => "resume",
            Self::Auto => "auto",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpPermissionPolicy {
    Reject,
    AllowOnce,
    AllowAlways,
}

impl AcpPermissionPolicy {
    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "reject" => Ok(Self::Reject),
            "allow-once" => Ok(Self::AllowOnce),
            "allow-always" => Ok(Self::AllowAlways),
            _ => bail!("permission must be reject, allow-once, or allow-always"),
        }
    }
}

#[derive(Debug, Clone)]
pub struct AcpProbeOptions {
    pub command: String,
    pub cwd: PathBuf,
    pub prompt: Option<String>,
    pub restore: AcpRestoreMode,
    pub session_id: Option<String>,
    pub permission: AcpPermissionPolicy,
    pub timeout: Duration,
}

#[derive(Debug, Clone, serde::Serialize, PartialEq)]
pub struct AcpProbeReport {
    pub protocol_version: u64,
    pub agent_capabilities: Value,
    pub agent_info: Option<Value>,
    pub restore: String,
    pub restore_requested: String,
    pub session_id: String,
    pub updates: Vec<Value>,
    pub permission_requests: Vec<Value>,
    pub stop_reason: Option<String>,
    pub stderr_tail: String,
}

#[derive(Default)]
struct ProbeCapture {
    updates: Vec<Value>,
    permission_requests: Vec<Value>,
}

struct ProbeExchange {
    protocol_version: u64,
    capabilities: Value,
    agent_info: Option<Value>,
    restore: String,
    restore_requested: String,
    session_id: String,
    stop_reason: Option<String>,
}

pub(crate) fn acp_agent(command: &str) -> Result<AcpAgent> {
    AcpAgent::from_str(command).map_err(|error| anyhow::anyhow!("invalid agent command: {error}"))
}

pub(crate) fn acp_agent_with_env(command: &str, env: &[(String, String)]) -> Result<AcpAgent> {
    let agent = acp_agent(command)?;
    let config = agent.config().clone().envs(env.iter().cloned());
    Ok(AcpAgent::new(config))
}

pub(crate) fn acp_internal(message: impl Into<String>) -> AcpError {
    AcpError::new(AcpErrorCode::INTERNAL_ERROR, message)
}

pub(crate) fn acp_json(value: &impl serde::Serialize) -> std::result::Result<Value, AcpError> {
    serde_json::to_value(value)
        .map_err(|error| acp_internal(format!("cannot serialize ACP value: {error}")))
}

fn permission_choice(
    options: &[PermissionOption],
    policy: AcpPermissionPolicy,
) -> Option<(PermissionOptionKind, PermissionOptionId)> {
    let wanted: &[PermissionOptionKind] = match policy {
        AcpPermissionPolicy::Reject => &[
            PermissionOptionKind::RejectOnce,
            PermissionOptionKind::RejectAlways,
        ],
        // Never widen a one-time grant into an always grant. If the exact
        // allow shape is absent, fall back to denial rather than escalating.
        AcpPermissionPolicy::AllowOnce => &[
            PermissionOptionKind::AllowOnce,
            PermissionOptionKind::RejectOnce,
            PermissionOptionKind::RejectAlways,
        ],
        AcpPermissionPolicy::AllowAlways => &[
            PermissionOptionKind::AllowAlways,
            PermissionOptionKind::AllowOnce,
            PermissionOptionKind::RejectOnce,
            PermissionOptionKind::RejectAlways,
        ],
    };
    wanted.iter().find_map(|kind| {
        options
            .iter()
            .find(|option| option.kind == *kind)
            .map(|option| (*kind, option.option_id.clone()))
    })
}

fn permission_kind_name(kind: PermissionOptionKind) -> &'static str {
    match kind {
        PermissionOptionKind::AllowOnce => "allow_once",
        PermissionOptionKind::AllowAlways => "allow_always",
        PermissionOptionKind::RejectOnce => "reject_once",
        PermissionOptionKind::RejectAlways => "reject_always",
        _ => "unknown",
    }
}

pub(crate) fn push_stderr_tail(buffer: &mut Vec<u8>, chunk: &[u8]) {
    const MAX_STDERR_BYTES: usize = 8 * 1024;
    buffer.extend_from_slice(chunk);
    if buffer.len() > MAX_STDERR_BYTES {
        let excess = buffer.len() - MAX_STDERR_BYTES;
        buffer.drain(..excess);
    }
}

async fn probe_exchange(
    agent: AcpAgent,
    options: &AcpProbeOptions,
    cwd: &Path,
    stderr_buffer: Arc<Mutex<Vec<u8>>>,
) -> Result<(ProbeExchange, Arc<Mutex<ProbeCapture>>)> {
    let capture = Arc::new(Mutex::new(ProbeCapture::default()));
    let notification_capture = Arc::clone(&capture);
    let permission_capture = Arc::clone(&capture);
    let permission_policy = options.permission;
    let agent = agent.with_debug(move |line, direction| {
        if direction == LineDirection::Stderr {
            if let Ok(mut buffer) = stderr_buffer.lock() {
                push_stderr_tail(&mut buffer, line.as_bytes());
                push_stderr_tail(&mut buffer, b"\n");
            }
        }
    });
    let restore = options.restore;
    let requested_session_id = options.session_id.clone();
    let prompt = options.prompt.clone();
    let cwd = cwd.to_path_buf();

    let exchange = Client
        .v1()
        .on_receive_notification(
            async move |notification: SessionNotification, _connection| {
                let update = acp_json(&notification.update)?;
                if let Ok(mut capture) = notification_capture.lock() {
                    capture.updates.push(update);
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |request: RequestPermissionRequest, responder, connection| {
                let session_id = request.session_id.clone();
                let tool_call = acp_json(&request.tool_call)?;
                let request_options = acp_json(&request.options)?;
                let selected = permission_choice(&request.options, permission_policy);
                let (outcome, decision) = if let Some((kind, option_id)) = selected {
                    (
                        RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
                            option_id.clone(),
                        )),
                        format!("selected:{}:{}", permission_kind_name(kind), option_id.0),
                    )
                } else {
                    connection.send_notification(CancelNotification::new(session_id.clone()))?;
                    (RequestPermissionOutcome::Cancelled, "cancelled".to_string())
                };
                if let Ok(mut capture) = permission_capture.lock() {
                    capture.permission_requests.push(json!({
                        "sessionId": session_id.0,
                        "toolCall": tool_call,
                        "options": request_options,
                        "decision": decision,
                    }));
                }
                responder.respond(RequestPermissionResponse::new(outcome))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(agent, async move |connection| {
            let initialize = connection
                .send_request(InitializeRequest::new(ProtocolVersion::V1).client_info(
                    Implementation::new("agent-canvas-acp-probe", env!("CARGO_PKG_VERSION")),
                ))
                .block_task()
                .await?;
            if initialize.protocol_version != ProtocolVersion::V1 {
                return Err(acp_internal(format!(
                    "ACP agent negotiated unsupported protocol {}",
                    initialize.protocol_version
                )));
            }

            let mut actual_restore = restore;
            let session_id = match restore {
                AcpRestoreMode::New => {
                    connection
                        .send_request(NewSessionRequest::new(cwd.clone()))
                        .block_task()
                        .await?
                        .session_id
                }
                AcpRestoreMode::Load => {
                    if !initialize.agent_capabilities.load_session {
                        return Err(acp_internal("ACP agent does not advertise loadSession"));
                    }
                    let session_id = requested_session_id
                        .as_deref()
                        .map(SessionId::new)
                        .ok_or_else(|| acp_internal("restore=load requires --session-id"))?;
                    connection
                        .send_request(LoadSessionRequest::new(session_id.clone(), cwd.clone()))
                        .block_task()
                        .await?;
                    session_id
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
                    let session_id = requested_session_id
                        .as_deref()
                        .map(SessionId::new)
                        .ok_or_else(|| acp_internal("restore=resume requires --session-id"))?;
                    connection
                        .send_request(ResumeSessionRequest::new(session_id.clone(), cwd.clone()))
                        .block_task()
                        .await?;
                    session_id
                }
                AcpRestoreMode::Auto => {
                    let session_id = requested_session_id
                        .as_deref()
                        .map(SessionId::new)
                        .ok_or_else(|| acp_internal("restore=auto requires --session-id"))?;
                    if initialize
                        .agent_capabilities
                        .session_capabilities
                        .resume
                        .is_some()
                    {
                        actual_restore = AcpRestoreMode::Resume;
                        connection
                            .send_request(ResumeSessionRequest::new(
                                session_id.clone(),
                                cwd.clone(),
                            ))
                            .block_task()
                            .await?;
                        session_id
                    } else if initialize.agent_capabilities.load_session {
                        actual_restore = AcpRestoreMode::Load;
                        connection
                            .send_request(LoadSessionRequest::new(session_id.clone(), cwd.clone()))
                            .block_task()
                            .await?;
                        session_id
                    } else {
                        actual_restore = AcpRestoreMode::New;
                        connection
                            .send_request(NewSessionRequest::new(cwd.clone()))
                            .block_task()
                            .await?
                            .session_id
                    }
                }
            };

            let mut stop_reason = None;
            if let Some(prompt) = prompt {
                let response = connection
                    .send_request(PromptRequest::new(
                        session_id.clone(),
                        vec![ContentBlock::Text(TextContent::new(prompt))],
                    ))
                    .block_task()
                    .await?;
                stop_reason = serde_json::to_value(response.stop_reason)
                    .ok()
                    .and_then(|value| value.as_str().map(str::to_string));
            }

            Ok(ProbeExchange {
                protocol_version: u64::from(initialize.protocol_version.as_u16()),
                capabilities: acp_json(&initialize.agent_capabilities)?,
                agent_info: initialize.agent_info.as_ref().map(acp_json).transpose()?,
                restore: actual_restore.as_str().to_string(),
                restore_requested: restore.as_str().to_string(),
                session_id: session_id.0.to_string(),
                stop_reason,
            })
        })
        .await
        .context("ACP exchange failed")?;

    Ok((exchange, capture))
}

/// Fork an ACP provider session in a short-lived capability-checked exchange.
///
/// The returned provider session id is then owned by the target runtime, which
/// reopens it through the ordinary exact restore path. Keeping the fork as a
/// pre-launch exchange lets spawn fail before registering a misleading agent
/// when the provider cannot copy the session into the prepared worktree.
pub fn fork_session_blocking(
    command: &str,
    cwd: &Path,
    source_session_id: &str,
    env: &[(String, String)],
    timeout: Duration,
) -> Result<String> {
    ensure!(
        !source_session_id.is_empty() && source_session_id.len() <= 512,
        "ACP source session id is invalid"
    );
    let command = command.to_string();
    let cwd = cwd.to_path_buf();
    let source_session_id = source_session_id.to_string();
    let env = env.to_vec();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .context("failed to create ACP fork runtime")?;
        runtime.block_on(async move {
            let forked = tokio::time::timeout(
                timeout,
                fork_session_inner(&command, &cwd, &source_session_id, &env),
            )
            .await
            .map_err(|_| anyhow::anyhow!("timed out forking ACP provider session"))??;
            // A fork response alone is not enough evidence for Canvas: some
            // adapters materialize the copy in their live process. Reopen it
            // once from a fresh exchange before registering the target agent,
            // so process-local copies fail cleanly instead of being labeled
            // exact provider history.
            tokio::time::timeout(
                timeout,
                validate_forked_session_inner(&command, &cwd, &forked, &env),
            )
            .await
            .map_err(|_| anyhow::anyhow!("timed out validating the forked ACP session"))??;
            Ok(forked)
        })
    })
    .join()
    .map_err(|_| anyhow::anyhow!("ACP fork worker panicked"))?
}

async fn fork_session_inner(
    command: &str,
    cwd: &Path,
    source_session_id: &str,
    env: &[(String, String)],
) -> Result<String> {
    let stderr_buffer = Arc::new(Mutex::new(Vec::new()));
    let debug_buffer = Arc::clone(&stderr_buffer);
    let agent = acp_agent_with_env(command, env)?.with_debug(move |line, direction| {
        if direction == LineDirection::Stderr {
            if let Ok(mut buffer) = debug_buffer.lock() {
                push_stderr_tail(&mut buffer, line.as_bytes());
                push_stderr_tail(&mut buffer, b"\n");
            }
        }
    });
    let cwd = if cwd.is_absolute() {
        cwd.to_path_buf()
    } else {
        std::env::current_dir()?.join(cwd)
    };
    let cwd = std::fs::canonicalize(cwd).context("cannot resolve ACP fork working directory")?;
    ensure!(
        cwd.is_dir(),
        "ACP fork cwd {} is not a directory",
        cwd.display()
    );
    let source_session_id = SessionId::new(source_session_id);
    let result = Client
        .v1()
        .on_receive_notification(
            async move |_notification: SessionNotification, _connection| Ok(()),
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_with(agent, async move |connection| {
            let initialize = connection
                .send_request(InitializeRequest::new(ProtocolVersion::V1).client_info(
                    Implementation::new("agent-canvas-acp-fork", env!("CARGO_PKG_VERSION")),
                ))
                .block_task()
                .await?;
            if initialize.protocol_version != ProtocolVersion::V1 {
                return Err(acp_internal(format!(
                    "ACP agent negotiated unsupported protocol {}",
                    initialize.protocol_version
                )));
            }
            if initialize
                .agent_capabilities
                .session_capabilities
                .fork
                .is_none()
            {
                return Err(acp_internal(
                    "ACP agent does not advertise sessionCapabilities.fork",
                ));
            }
            let response = connection
                .send_request(ForkSessionRequest::new(source_session_id, cwd.clone()))
                .block_task()
                .await?;
            Ok(response.session_id.0.to_string())
        })
        .await;
    match result {
        Ok(session_id) => {
            ensure!(
                !session_id.is_empty() && session_id.len() <= 512,
                "ACP agent returned an invalid forked session id"
            );
            Ok(session_id)
        }
        Err(error) => {
            let stderr_tail = stderr_buffer
                .lock()
                .map(|buffer| String::from_utf8_lossy(&buffer).to_string())
                .unwrap_or_default();
            if stderr_tail.is_empty() {
                Err(error).context("ACP session fork failed")
            } else {
                Err(error).context(format!(
                    "ACP session fork failed; agent stderr tail: {stderr_tail}"
                ))
            }
        }
    }
}

async fn validate_forked_session_inner(
    command: &str,
    cwd: &Path,
    session_id: &str,
    env: &[(String, String)],
) -> Result<()> {
    let stderr_buffer = Arc::new(Mutex::new(Vec::new()));
    let debug_buffer = Arc::clone(&stderr_buffer);
    let agent = acp_agent_with_env(command, env)?.with_debug(move |line, direction| {
        if direction == LineDirection::Stderr {
            if let Ok(mut buffer) = debug_buffer.lock() {
                push_stderr_tail(&mut buffer, line.as_bytes());
                push_stderr_tail(&mut buffer, b"\n");
            }
        }
    });
    let session_id = SessionId::new(session_id);
    let cwd = if cwd.is_absolute() {
        cwd.to_path_buf()
    } else {
        std::env::current_dir()?.join(cwd)
    };
    let cwd = std::fs::canonicalize(cwd)
        .context("cannot resolve forked ACP validation working directory")?;
    ensure!(
        cwd.is_dir(),
        "forked ACP validation cwd {} is not a directory",
        cwd.display()
    );
    let result = Client
        .v1()
        .on_receive_notification(
            async move |_notification: SessionNotification, _connection| Ok(()),
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_with(agent, async move |connection| {
            let initialize = connection
                .send_request(InitializeRequest::new(ProtocolVersion::V1).client_info(
                    Implementation::new(
                        "agent-canvas-acp-fork-validation",
                        env!("CARGO_PKG_VERSION"),
                    ),
                ))
                .block_task()
                .await?;
            if initialize.protocol_version != ProtocolVersion::V1 {
                return Err(acp_internal(format!(
                    "ACP agent negotiated unsupported protocol {}",
                    initialize.protocol_version
                )));
            }
            if initialize
                .agent_capabilities
                .session_capabilities
                .resume
                .is_some()
            {
                connection
                    .send_request(ResumeSessionRequest::new(session_id, cwd.clone()))
                    .block_task()
                    .await?;
                return Ok(());
            }
            if initialize.agent_capabilities.load_session {
                connection
                    .send_request(LoadSessionRequest::new(session_id, cwd.clone()))
                    .block_task()
                    .await?;
                return Ok(());
            }
            Err(acp_internal(
                "ACP agent forks sessions but advertises neither resume nor load for validation",
            ))
        })
        .await;
    result.map_err(|error| {
        let stderr_tail = stderr_buffer
            .lock()
            .map(|buffer| String::from_utf8_lossy(&buffer).to_string())
            .unwrap_or_default();
        if stderr_tail.is_empty() {
            anyhow::Error::new(error).context("forked ACP session did not survive a fresh restore")
        } else {
            anyhow::Error::new(error).context(format!(
                "forked ACP session did not survive a fresh restore; agent stderr tail: {stderr_tail}"
            ))
        }
    })
}

async fn probe_inner(options: &AcpProbeOptions) -> Result<AcpProbeReport> {
    let agent = acp_agent(&options.command)?;
    let cwd = if options.cwd.is_absolute() {
        options.cwd.clone()
    } else {
        std::env::current_dir()?.join(&options.cwd)
    };
    let cwd = std::fs::canonicalize(cwd).context("cannot resolve ACP working directory")?;
    ensure!(cwd.is_dir(), "ACP cwd {} is not a directory", cwd.display());
    let stderr_buffer = Arc::new(Mutex::new(Vec::new()));

    // AcpAgent owns process lifecycle. Normal completion closes stdin and
    // waits briefly before escalating; cancellation/timeout drops the active
    // connection, which kills the process group on Unix. ACP session cwd is
    // the project directory on the wire, while command resolution remains the
    // operator's normal process PATH/cwd semantics.
    let exchange = match tokio::time::timeout(
        options.timeout,
        probe_exchange(agent, options, &cwd, Arc::clone(&stderr_buffer)),
    )
    .await
    {
        Ok(exchange) => exchange,
        Err(_) => Err(anyhow::anyhow!("timed out probing ACP agent")),
    };

    let stderr_tail = stderr_buffer
        .lock()
        .map(|buffer| String::from_utf8_lossy(&buffer).to_string())
        .unwrap_or_default();

    let (exchange, capture) = match exchange {
        Ok(exchange) => exchange,
        Err(error) => {
            if stderr_tail.is_empty() {
                return Err(error);
            }
            return Err(error.context(format!("ACP agent stderr tail: {stderr_tail}")));
        }
    };
    let capture = capture
        .lock()
        .map_err(|_| anyhow::anyhow!("ACP capture poisoned"))?;

    Ok(AcpProbeReport {
        protocol_version: exchange.protocol_version,
        agent_capabilities: exchange.capabilities,
        agent_info: exchange.agent_info,
        restore: exchange.restore,
        restore_requested: exchange.restore_requested,
        session_id: exchange.session_id,
        updates: capture.updates.clone(),
        permission_requests: capture.permission_requests.clone(),
        stop_reason: exchange.stop_reason,
        stderr_tail,
    })
}

pub async fn probe_acp_agent(options: &AcpProbeOptions) -> Result<AcpProbeReport> {
    probe_inner(options).await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    fn fake_agent(dir: &Path) -> PathBuf {
        let path = dir.join("fake-acp.py");
        std::fs::write(
            &path,
            r#"#!/usr/bin/env python3
import json, sys

pending_prompt = None
for line in sys.stdin:
    try:
        msg = json.loads(line)
    except Exception:
        continue
    method = msg.get("method")
    def send(value):
        sys.stdout.write(json.dumps(value) + "\n")
        sys.stdout.flush()
    if method == "initialize":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{
            "protocolVersion":1,
            "agentCapabilities":{
                "loadSession": True,
                "sessionCapabilities": {"resume": {}}
            },
            "agentInfo": {"name":"fake-acp","version":"1"}
        }})
    elif method == "session/new":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"fake-session"}})
    elif method in ("session/load", "session/resume"):
        send({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId": msg["params"]["sessionId"],
            "update": {"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"restored "}}
        }})
        send({"jsonrpc":"2.0","id":msg["id"],"result":{}})
    elif method == "session/prompt":
        pending_prompt = msg["id"]
        send({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId": msg["params"]["sessionId"],
            "update": {"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"structured "}}
        }})
        send({"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{
            "sessionId": msg["params"]["sessionId"],
            "toolCall": {"toolCallId":"tool-1","title":"Run fixture command"},
            "options": [
                {"optionId":"allow","name":"Allow once","kind":"allow_once"},
                {"optionId":"deny","name":"Reject once","kind":"reject_once"}
            ]
        }})
    elif method is None and msg.get("id") == "perm-1" and pending_prompt is not None:
        outcome = msg.get("result", {}).get("outcome", {})
        if outcome.get("outcome") != "selected" or outcome.get("optionId") != "allow":
            send({"jsonrpc":"2.0","id":pending_prompt,"error":{"code":-32000,"message":"bad permission outcome"}})
            pending_prompt = None
            continue
        send({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId":"fake-session",
            "update": {"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"output"}}
        }})
        send({"jsonrpc":"2.0","id":pending_prompt,"result":{"stopReason":"end_turn"}})
        pending_prompt = None
"#,
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn cancel_only_agent(dir: &Path) -> PathBuf {
        let path = dir.join("cancel-only-acp.py");
        std::fs::write(
            &path,
            r#"#!/usr/bin/env python3
import json, sys

pending_prompt = None
cancel_seen = False
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    def send(value):
        sys.stdout.write(json.dumps(value) + "\n")
        sys.stdout.flush()
    if method == "initialize":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"protocolVersion":1,"agentCapabilities":{}}})
    elif method == "session/new":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"cancel-session"}})
    elif method == "session/prompt":
        pending_prompt = msg["id"]
        send({"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{
            "sessionId": msg["params"]["sessionId"],
            "toolCall": {"toolCallId":"tool-1","title":"Run fixture command"},
            "options": [{"optionId":"always","name":"Allow always","kind":"allow_always"}]
        }})
    elif method == "session/cancel":
        cancel_seen = True
    elif method is None and msg.get("id") == "perm-1" and pending_prompt is not None:
        outcome = msg.get("result", {}).get("outcome", {})
        if not cancel_seen or outcome.get("outcome") != "cancelled":
            send({"jsonrpc":"2.0","id":pending_prompt,"error":{"code":-32000,"message":"permission was not cancelled"}})
        else:
            send({"jsonrpc":"2.0","id":pending_prompt,"result":{"stopReason":"cancelled"}})
        pending_prompt = None
"#,
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    // Invoke the fixture through the interpreter instead of executing the
    // just-written script in place. Parallel test runs can otherwise race the
    // filesystem close/exec transition and fail before the ACP exchange with
    // ETXTBSY, which tells us nothing about protocol behavior.
    fn python_command(path: &Path) -> String {
        format!("python3 {}", path.to_string_lossy())
    }

    fn options(command: String, dir: &Path) -> AcpProbeOptions {
        AcpProbeOptions {
            command,
            cwd: dir.to_path_buf(),
            prompt: Some("hello".into()),
            restore: AcpRestoreMode::New,
            session_id: None,
            permission: AcpPermissionPolicy::AllowOnce,
            timeout: Duration::from_secs(5),
        }
    }

    #[tokio::test]
    async fn probe_initializes_prompts_and_selects_permission_by_kind() {
        let dir = tempfile::tempdir().unwrap();
        let agent = fake_agent(dir.path());
        let report = probe_acp_agent(&options(
            format!("{} --ignored", python_command(&agent)),
            dir.path(),
        ))
        .await
        .unwrap();
        assert_eq!(report.protocol_version, 1);
        assert_eq!(report.session_id, "fake-session");
        assert_eq!(report.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(report.permission_requests.len(), 1);
        assert_eq!(
            report.permission_requests[0]["decision"],
            "selected:allow_once:allow"
        );
        let text = report
            .updates
            .iter()
            .filter_map(|update| update["content"]["text"].as_str())
            .collect::<String>();
        assert_eq!(text, "structured output");
    }

    #[test]
    fn allow_once_never_escalates_to_allow_always() {
        use agent_client_protocol::v1::schema::{
            PermissionOption, ToolCallUpdate, ToolCallUpdateFields,
        };

        let request = RequestPermissionRequest::new(
            "session",
            ToolCallUpdate::new("tool", ToolCallUpdateFields::new()),
            vec![
                PermissionOption::new("always", "Allow always", PermissionOptionKind::AllowAlways),
                PermissionOption::new("deny", "Reject once", PermissionOptionKind::RejectOnce),
            ],
        );
        let (kind, option_id) =
            permission_choice(&request.options, AcpPermissionPolicy::AllowOnce).unwrap();
        assert_eq!(kind, PermissionOptionKind::RejectOnce);
        assert_eq!(option_id.0.as_ref(), "deny");
    }

    #[tokio::test]
    async fn allow_once_cancels_when_only_allow_always_is_offered() {
        let dir = tempfile::tempdir().unwrap();
        let agent = cancel_only_agent(dir.path());
        let report = probe_acp_agent(&options(python_command(&agent), dir.path()))
            .await
            .unwrap();
        assert_eq!(report.stop_reason.as_deref(), Some("cancelled"));
        assert_eq!(report.permission_requests.len(), 1);
        assert_eq!(report.permission_requests[0]["decision"], "cancelled");
    }

    #[tokio::test]
    async fn probe_load_and_resume_collect_replayed_updates() {
        let dir = tempfile::tempdir().unwrap();
        let agent = fake_agent(dir.path());
        for restore in [AcpRestoreMode::Load, AcpRestoreMode::Resume] {
            let mut opts = options(python_command(&agent), dir.path());
            opts.restore = restore;
            opts.session_id = Some("fake-session".into());
            opts.prompt = None;
            let report = probe_acp_agent(&opts).await.unwrap();
            assert_eq!(report.session_id, "fake-session");
            assert_eq!(report.updates.len(), 1);
            assert_eq!(report.updates[0]["content"]["text"], "restored ");
        }
    }

    #[tokio::test]
    async fn probe_auto_prefers_resume_and_reports_actual_restore_mode() {
        let dir = tempfile::tempdir().unwrap();
        let agent = fake_agent(dir.path());
        let mut opts = options(python_command(&agent), dir.path());
        opts.restore = AcpRestoreMode::Auto;
        opts.session_id = Some("fake-session".into());
        opts.prompt = None;
        let report = probe_acp_agent(&opts).await.unwrap();
        assert_eq!(report.restore, "resume");
        assert_eq!(report.restore_requested, "auto");
        assert_eq!(report.session_id, "fake-session");
    }

    #[tokio::test]
    async fn probe_includes_early_stderr_in_startup_errors() {
        let dir = tempfile::tempdir().unwrap();
        let agent = dir.path().join("stderr-acp.py");
        std::fs::write(
            &agent,
            r#"#!/usr/bin/env python3
import json, sys
print("early diagnostic", file=sys.stderr, flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"error":{"code":-32000,"message":"init boom"}}), flush=True)
"#,
        )
        .unwrap();
        std::fs::set_permissions(&agent, std::fs::Permissions::from_mode(0o755)).unwrap();
        let error = probe_acp_agent(&options(python_command(&agent), dir.path()))
            .await
            .unwrap_err();
        let rendered = format!("{error:#}");
        assert!(rendered.contains("early diagnostic"), "{rendered}");
        assert!(rendered.contains("init boom"), "{rendered}");
    }

    #[tokio::test]
    async fn probe_rejects_unknown_command_quoting() {
        assert!(acp_agent("unterminated '").is_err());
        assert!(acp_agent("").is_err());
    }
}
