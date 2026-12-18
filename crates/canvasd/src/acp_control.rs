//! Production control-plane ownership for structured ACP conversations.
//!
//! The conversation service is transport machinery; this module is the single
//! process-local writer that turns its high-level events into SQLite thread
//! rows, provider metadata, process status, and operator invalidation events.

use crate::acp_conversation::AcpConversationEvent;
use crate::acp_runtime::{AcpPermissionDecision, AcpPermissionKind};
use crate::agent::AgentManager;
use crate::cli_session::SessionDescriptor;
use crate::protocol::{AgentStatus, ServerMsg, StatusSource};
use crate::store::Store;
use agent_client_protocol::v1::schema::{PermissionOption, PermissionOptionKind};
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

fn rejection_decision(
    permission_id: u64,
    options: &[PermissionOption],
) -> Option<AcpPermissionDecision> {
    [
        (
            PermissionOptionKind::RejectOnce,
            AcpPermissionKind::RejectOnce,
        ),
        (
            PermissionOptionKind::RejectAlways,
            AcpPermissionKind::RejectAlways,
        ),
    ]
    .into_iter()
    .find_map(|(schema_kind, kind)| {
        options
            .iter()
            .find(|option| option.kind == schema_kind)
            .map(|option| AcpPermissionDecision {
                permission_id,
                option_id: option.option_id.0.to_string(),
                kind,
            })
    })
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
            if let Err(error) = store.set_agent_session(&agent_id, &descriptor) {
                warn!(%error, agent_id, "failed to persist ACP provider session id");
            }
            if let Err(error) = store.ensure_agent_thread(&agent_id) {
                warn!(%error, agent_id, "failed to refresh ACP thread session metadata");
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
            options,
            ..
        } => {
            // Until the approval UI bridge lands, fail closed. Select only an
            // exact advertised reject option; if the agent does not offer one,
            // cancel the turn rather than widening into an allow decision.
            if let Some(agents) = agents.upgrade() {
                let result = if let Some(decision) = rejection_decision(permission_id, &options) {
                    agents.acp_decide_permission(&agent_id, decision)
                } else {
                    agents.acp_cancel_prompt(&agent_id)
                };
                if let Err(error) = result {
                    warn!(%error, agent_id, permission_id, "failed to deny ACP permission request");
                }
            }
        }
        AcpConversationEvent::PermissionResolved { .. } => {}
        AcpConversationEvent::Fatal { agent_id, message } => {
            emit(ServerMsg::Error {
                agent_id: Some(agent_id),
                message: format!("structured ACP session failed: {message}"),
            });
        }
        AcpConversationEvent::Closed { agent_id, reason } => {
            if let Some(agents) = agents.upgrade() {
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
