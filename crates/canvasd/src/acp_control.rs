//! Production control-plane ownership for structured ACP conversations.
//!
//! The conversation service is transport machinery; this module is the single
//! process-local writer that turns its high-level events into SQLite thread
//! rows, provider metadata, process status, and operator invalidation events.

use crate::acp_conversation::AcpConversationEvent;
use crate::acp_runtime::AcpPermissionKind;
use crate::agent::AgentManager;
use crate::cli_session::SessionDescriptor;
use crate::protocol::{
    AcpPermissionOptionSnapshot, AcpPermissionRequestSnapshot, AgentStatus, ServerMsg, StatusSource,
};
use crate::store::Store;
use agent_client_protocol::v1::schema::PermissionOption;
use anyhow::Result;
use std::sync::{Arc, Weak};
use tracing::warn;

fn emit_status(emit: &impl Fn(ServerMsg), agent_id: &str, status: AgentStatus) {
    emit(ServerMsg::Status {
        agent_id: agent_id.to_string(),
        status,
        source: StatusSource::Process,
    });
}

struct BoundedJsonWriter {
    output: Vec<u8>,
    max_bytes: usize,
    truncated: bool,
}

impl BoundedJsonWriter {
    fn new(max_bytes: usize) -> Self {
        Self {
            output: Vec::new(),
            max_bytes,
            truncated: false,
        }
    }
}

impl std::io::Write for BoundedJsonWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let remaining = self.max_bytes.saturating_sub(self.output.len());
        if remaining > 0 {
            self.output
                .extend_from_slice(&bytes[..bytes.len().min(remaining)]);
        }
        if bytes.len() > remaining {
            self.truncated = true;
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn bounded_json_text(
    value: &serde_json::Value,
    max_bytes: usize,
    max_chars: usize,
) -> Option<String> {
    let mut writer = BoundedJsonWriter::new(max_bytes);
    serde_json::to_writer(&mut writer, value).ok()?;
    let mut text = bounded_text(&String::from_utf8_lossy(&writer.output), max_chars);
    if writer.truncated && !text.ends_with('…') {
        text.push('…');
    }
    Some(text)
}

fn bounded_text(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let mut bounded = chars.by_ref().take(max_chars).collect::<String>();
    if chars.next().is_some() {
        bounded.push('…');
    }
    bounded
}

fn permission_snapshot(
    agent_id: String,
    permission_id: u64,
    session_id: String,
    tool_call: &agent_client_protocol::v1::schema::ToolCallUpdate,
    options: &[PermissionOption],
) -> Option<AcpPermissionRequestSnapshot> {
    let mut mapped_options = Vec::with_capacity(options.len());
    for option in options {
        // Option identity is security-critical: never truncate it into a
        // different string, and never hide part of the provider's choice set.
        // An unknown/overlong future option makes the whole request unsupported
        // rather than leaving the operator without the real rejection path.
        if option.option_id.0.len() > 128 {
            return None;
        }
        let kind = AcpPermissionKind::from_schema(option.kind)?;
        mapped_options.push(AcpPermissionOptionSnapshot {
            option_id: option.option_id.0.to_string(),
            name: bounded_text(&option.name, 96),
            kind,
        });
    }
    let options = mapped_options;
    if options.is_empty() || session_id.len() > 160 {
        return None;
    }
    let title = tool_call
        .fields
        .title
        .as_deref()
        .or(tool_call.fields.name.as_deref())
        .unwrap_or("Tool permission")
        .trim();
    let title = bounded_text(
        if title.is_empty() {
            "Tool permission"
        } else {
            title
        },
        180,
    );
    let mut detail_parts = Vec::new();
    if let Some(kind) = tool_call.fields.kind.as_ref() {
        let kind = serde_json::to_string(kind)
            .ok()
            .map(|value| value.trim_matches('"').to_string())
            .unwrap_or_else(|| "other".to_string());
        detail_parts.push(format!("kind: {kind}"));
    }
    if let Some(locations) = tool_call.fields.locations.as_ref() {
        let locations = locations
            .iter()
            .take(3)
            .map(|location| {
                let path = bounded_text(&location.path.display().to_string(), 240);
                location
                    .line
                    .map(|line| format!("{path}:{line}"))
                    .unwrap_or(path)
            })
            .collect::<Vec<_>>()
            .join(", ");
        if !locations.is_empty() {
            detail_parts.push(format!("locations: {locations}"));
        }
    }
    if let Some(raw_input) = tool_call.fields.raw_input.as_ref() {
        if let Some(input) = bounded_json_text(raw_input, 2048, 700) {
            detail_parts.push(format!("input: {input}"));
        }
    }
    let detail = if detail_parts.is_empty() {
        None
    } else {
        Some(bounded_text(&detail_parts.join("\n"), 1200))
    };
    Some(AcpPermissionRequestSnapshot {
        agent_id,
        permission_id,
        session_id,
        tool_call_id: bounded_text(tool_call.tool_call_id.0.as_ref(), 160),
        title,
        detail,
        options,
    })
}

fn acp_restore_supported(agent_capabilities: &serde_json::Value) -> bool {
    agent_capabilities
        .get("loadSession")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
        || agent_capabilities
            .get("sessionCapabilities")
            .and_then(|capabilities| capabilities.get("resume"))
            .is_some_and(|resume| !resume.is_null())
}

fn wait_for_receipt_finalization(store: &Store, request_id: Option<&str>) {
    let Some(request_id) = request_id else {
        return;
    };
    // The model stream and the coordinator receipt live on different threads.
    // A fast provider can complete before the synchronous input path commits
    // operator_input + receipt. The receipt row is the process-local ordering
    // barrier: once it leaves `pending`, both durable input events are already
    // committed in the same SQLite transaction.
    for _ in 0..200 {
        match store.coordinator_input_status(request_id) {
            Ok(Some(status)) if status != "pending" => return,
            Ok(None) => return,
            _ => std::thread::sleep(std::time::Duration::from_millis(5)),
        }
    }
    warn!(
        request_id,
        "timed out waiting for coordinator receipt before ACP turn persistence"
    );
}

fn handle_event(
    event: AcpConversationEvent,
    store: &Store,
    agents: &Weak<AgentManager>,
    emit: &impl Fn(ServerMsg),
) {
    match event {
        AcpConversationEvent::SessionStarted {
            agent_id,
            session_id,
            restore,
            restore_requested,
            agent_capabilities,
            ..
        } => {
            if let Some(agents) = agents.upgrade() {
                agents.acp_session_started(&agent_id, &session_id);
            }
            let mut descriptor =
                store
                    .agent_session(&agent_id)
                    .unwrap_or(None)
                    .unwrap_or(SessionDescriptor {
                        provider: "acp".to_string(),
                        adapter_version: 1,
                        session_id: None,
                        strategy: "acp-v1".to_string(),
                    });
            descriptor.session_id = Some(session_id);
            descriptor.strategy = if acp_restore_supported(&agent_capabilities) {
                "acp-v1-restore".to_string()
            } else {
                "acp-v1-no-restore".to_string()
            };
            if let Err(error) = store.set_agent_session(&agent_id, &descriptor) {
                warn!(%error, agent_id, "failed to persist ACP provider session id");
            } else {
                emit(ServerMsg::SessionUpdated {
                    agent_id: agent_id.clone(),
                    session: descriptor.clone(),
                });
            }
            if let Err(error) = store.ensure_agent_thread(&agent_id) {
                warn!(%error, agent_id, "failed to refresh ACP thread session metadata");
            }
            if restore_requested == "auto" && restore == "new" {
                if let Err(error) = store.append_thread_event(
                    &agent_id,
                    "turn_status",
                    "system",
                    "ACP provider session could not be restored; started a new provider session.",
                    None,
                    serde_json::json!({
                        "transport": "acp",
                        "restore_requested": restore_requested,
                        "restore": restore,
                    }),
                ) {
                    warn!(%error, agent_id, "failed to record ACP restore fallback");
                }
            }
            emit(ServerMsg::ThreadChanged {
                agent_id: agent_id.clone(),
            });
            emit_status(emit, &agent_id, AgentStatus::Idle);
        }
        AcpConversationEvent::TurnCompleted {
            agent_id,
            request_id,
            drafts,
            error,
            ..
        } => {
            if let Some(agents) = agents.upgrade() {
                agents.acp_session_activity(&agent_id);
            }
            let request_id = request_id.as_deref();
            wait_for_receipt_finalization(store, request_id);
            let drafts = drafts
                .into_iter()
                .map(|draft| draft.into_thread_draft(request_id))
                .collect::<Vec<_>>();
            match store.append_thread_events(&agent_id, &drafts) {
                Ok(_) => {
                    if let Some(agents) = agents.upgrade() {
                        agents.acp_mark_turn_durable(&agent_id);
                    }
                    emit(ServerMsg::ThreadChanged {
                        agent_id: agent_id.clone(),
                    });
                }
                Err(error) => {
                    warn!(%error, agent_id, "failed to persist ACP turn");
                    emit(ServerMsg::Error {
                        agent_id: Some(agent_id.clone()),
                        message: format!("failed to persist structured agent turn: {error}"),
                    });
                }
            }
            if let Some(error) = error {
                emit(ServerMsg::Error {
                    agent_id: Some(agent_id.clone()),
                    message: format!("structured agent turn failed: {error}"),
                });
            }
            emit_status(emit, &agent_id, AgentStatus::Idle);
        }
        AcpConversationEvent::PermissionRequested {
            agent_id,
            permission_id,
            session_id,
            tool_call,
            options,
        } => {
            let snapshot = permission_snapshot(
                agent_id.clone(),
                permission_id,
                session_id,
                &tool_call,
                &options,
            );
            let Some(request) = snapshot else {
                warn!(
                    agent_id,
                    permission_id,
                    "ACP permission request offered no supported stable-v1 option kinds"
                );
                if let Some(agents) = agents.upgrade() {
                    if let Err(error) = agents.acp_cancel_prompt(&agent_id) {
                        warn!(%error, agent_id, permission_id, "failed to cancel unsupported ACP permission request");
                    }
                }
                return;
            };
            let Some(agents) = agents.upgrade() else {
                return;
            };
            if !agents.acp_permission_requested(request.clone()) {
                warn!(
                    agent_id,
                    permission_id, "failed to queue ACP permission request for operator review"
                );
                if let Err(error) = agents.acp_cancel_prompt(&agent_id) {
                    warn!(%error, agent_id, permission_id, "failed to cancel unqueueable ACP permission request");
                }
                return;
            }
            if let Err(error) = store.append_thread_event(
                &agent_id,
                "approval",
                "agent",
                &request.title,
                None,
                serde_json::json!({
                    "transport": "acp",
                    "state": "requested",
                    "permission_id": permission_id,
                    "session_id": request.session_id.clone(),
                    "tool_call_id": request.tool_call_id.clone(),
                    "options": request.options.iter().map(|option| serde_json::json!({
                        "option_id": option.option_id.clone(),
                        "name": option.name.clone(),
                        "kind": option.kind,
                    })).collect::<Vec<_>>(),
                }),
            ) {
                warn!(%error, agent_id, permission_id, "failed to record durable ACP permission request");
            } else {
                emit(ServerMsg::ThreadChanged {
                    agent_id: agent_id.clone(),
                });
            }
            emit(ServerMsg::AcpPermissionNeeded { request });
        }
        AcpConversationEvent::PermissionResolved {
            agent_id,
            permission_id,
            session_id,
            decision,
        } => {
            let removed = agents
                .upgrade()
                .and_then(|agents| agents.acp_permission_resolved(&agent_id, permission_id));
            if let Some(request) = removed {
                if let Err(error) = store.append_thread_event(
                    &agent_id,
                    "approval",
                    if decision.starts_with("selected:") {
                        "operator"
                    } else {
                        "system"
                    },
                    &request.title,
                    None,
                    serde_json::json!({
                        "transport": "acp",
                        "state": "resolved",
                        "permission_id": permission_id,
                        "session_id": session_id,
                        "tool_call_id": request.tool_call_id,
                        "decision": decision.clone(),
                    }),
                ) {
                    warn!(%error, agent_id, permission_id, "failed to record durable ACP permission resolution");
                } else {
                    emit(ServerMsg::ThreadChanged {
                        agent_id: agent_id.clone(),
                    });
                }
            }
            emit(ServerMsg::AcpPermissionResolved {
                agent_id,
                permission_id,
                decision,
            });
        }
        AcpConversationEvent::PermissionDecisionFailed {
            agent_id,
            permission_id,
            message,
        } => {
            let pending = agents
                .upgrade()
                .is_some_and(|agents| agents.acp_permission_pending(&agent_id, permission_id));
            emit(ServerMsg::AcpPermissionDecisionFailed {
                agent_id,
                permission_id,
                pending,
                message,
            });
        }
        AcpConversationEvent::Fatal { agent_id, message } => {
            emit(ServerMsg::Error {
                agent_id: Some(agent_id),
                message: format!("structured ACP session failed: {message}"),
            });
        }
        AcpConversationEvent::Closed { agent_id, reason } => {
            if let Some(agents) = agents.upgrade() {
                for request in agents.clear_acp_permissions(&agent_id) {
                    let decision = "session_closed".to_string();
                    if let Err(error) = store.append_thread_event(
                        &agent_id,
                        "approval",
                        "system",
                        &request.title,
                        None,
                        serde_json::json!({
                            "transport": "acp",
                            "state": "resolved",
                            "permission_id": request.permission_id,
                            "session_id": request.session_id,
                            "tool_call_id": request.tool_call_id,
                            "decision": decision.clone(),
                        }),
                    ) {
                        warn!(%error, agent_id, permission_id = request.permission_id, "failed to record closed ACP permission");
                    } else {
                        emit(ServerMsg::ThreadChanged {
                            agent_id: agent_id.clone(),
                        });
                    }
                    emit(ServerMsg::AcpPermissionResolved {
                        agent_id: agent_id.clone(),
                        permission_id: request.permission_id,
                        decision,
                    });
                }
                agents.acp_session_closed(&agent_id);
            }
            if let Err(error) = store.agent_status(&agent_id, "exited") {
                warn!(%error, agent_id, "failed to mark ACP agent exited");
            }
            if reason != "shutdown" {
                emit(ServerMsg::Error {
                    agent_id: Some(agent_id.clone()),
                    message: format!("structured ACP session closed: {reason}"),
                });
            }
            emit_status(emit, &agent_id, AgentStatus::Exited);
        }
    }
}

/// Claim and consume the manager's single ACP event stream. The consumer is a
/// plain OS thread because SQLite writes are synchronous; the service remains
/// non-blocking for websocket and native-control callers.
pub fn start_acp_control_plane(
    store: Arc<Store>,
    agents: &Arc<AgentManager>,
    emit: impl Fn(ServerMsg) + Send + Sync + 'static,
) -> Result<()> {
    let events = agents.take_acp_event_receiver()?;
    let agents = Arc::downgrade(agents);
    std::thread::spawn(move || {
        while let Ok(event) = events.recv() {
            handle_event(event, &store, &agents, &emit);
        }
    });
    Ok(())
}
