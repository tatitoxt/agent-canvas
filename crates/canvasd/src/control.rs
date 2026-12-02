//! Transport plumbing and shared wire-shaped snapshots for the canvas control
//! protocol.
//!
//! The daemon serves the protocol from its own binary; the native shell serves
//! the orchestration subset from its embedded localhost server. Both sides use
//! these helpers so token generation/comparison, snapshot shape, and the
//! WebSocket framing contract cannot drift apart.

use crate::agent::{
    dirty_diff, dirty_files, last_visible_line, sensitive_line, worktree_branch, AgentManager,
};
use crate::orchestrate::{DelegateParams, Orchestrator, SpawnParams};
use crate::protocol::{self, ClientMsg, ServerMsg};
use crate::store::{self, Store};
use anyhow::Result;
use axum::{
    extract::{
        ws::{Message, WebSocket},
        Query, State, WebSocketUpgrade,
    },
    http::{header, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Maximum simultaneous authenticated control sockets per server instance.
pub const MAX_CONTROL_WS_CONNECTIONS: usize = 64;
/// Keep some control capacity available to the operator and cap each agent's
/// ability to consume sockets when it opens concurrent CLI requests.
pub const MAX_OPERATOR_CONTROL_WS_CONNECTIONS: usize = 8;
pub const MAX_AGENT_CONTROL_WS_CONNECTIONS: usize = 4;
pub const MAX_AGENT_CONTROL_WS_TOTAL: usize =
    MAX_CONTROL_WS_CONNECTIONS - MAX_OPERATOR_CONTROL_WS_CONNECTIONS;

#[derive(Clone)]
pub struct ControlWsSlots {
    operator: Arc<Semaphore>,
    agents: Arc<Semaphore>,
    agent_counts: Arc<Mutex<HashMap<String, usize>>>,
    per_agent_limit: usize,
}

pub struct ControlWsPermit {
    _global: OwnedSemaphorePermit,
    identity: ControlIdentity,
    agent_counts: Arc<Mutex<HashMap<String, usize>>>,
}

impl Drop for ControlWsPermit {
    fn drop(&mut self) {
        if let ControlIdentity::Agent(agent_id) = &self.identity {
            let mut counts = self.agent_counts.lock().unwrap();
            if let Some(count) = counts.get_mut(agent_id) {
                *count -= 1;
                if *count == 0 {
                    counts.remove(agent_id);
                }
            }
        }
    }
}

pub fn new_control_ws_slots() -> ControlWsSlots {
    new_control_ws_slots_with_limits(
        MAX_OPERATOR_CONTROL_WS_CONNECTIONS,
        MAX_AGENT_CONTROL_WS_TOTAL,
        MAX_AGENT_CONTROL_WS_CONNECTIONS,
    )
}

pub fn new_control_ws_slots_with_limits(
    operator_limit: usize,
    agent_total_limit: usize,
    per_agent_limit: usize,
) -> ControlWsSlots {
    ControlWsSlots {
        operator: Arc::new(Semaphore::new(operator_limit)),
        agents: Arc::new(Semaphore::new(agent_total_limit)),
        agent_counts: Arc::new(Mutex::new(HashMap::new())),
        per_agent_limit,
    }
}

pub fn try_control_ws_slot(
    slots: &ControlWsSlots,
    identity: ControlIdentity,
) -> Result<ControlWsPermit, StatusCode> {
    let global = match &identity {
        ControlIdentity::Operator => slots.operator.clone().try_acquire_owned(),
        ControlIdentity::Agent(_) => slots.agents.clone().try_acquire_owned(),
    }
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;

    if let ControlIdentity::Agent(agent_id) = &identity {
        let mut counts = slots.agent_counts.lock().unwrap();
        let count = counts.entry(agent_id.clone()).or_default();
        if *count >= slots.per_agent_limit {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        *count += 1;
    }

    Ok(ControlWsPermit {
        _global: global,
        identity,
        agent_counts: slots.agent_counts.clone(),
    })
}

/// Constant-time token compare — avoids early-exit leaks on the auth path.
pub fn token_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

pub fn generate_token() -> String {
    use rand::RngCore;
    let mut buf = [0u8; 32];
    rand::rng().fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// Who authenticated to the native control socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlIdentity {
    /// The per-launch operator/test token. This is intentionally not injected
    /// into PTYs by the native shell.
    Operator,
    /// A per-agent credential issued when that agent's PTY was spawned.
    Agent(String),
}

/// Token issuer/verifier for the native control socket. The operator token
/// remains useful for tests and debugging, while each spawned PTY receives a
/// distinct agent credential. That makes delegation parents verifiable instead
/// of trusting a self-declared CANVAS_AGENT_ID over a shared bearer token.
#[derive(Clone)]
pub struct ControlAuth {
    operator_token: String,
    agent_tokens: std::sync::Arc<Mutex<HashMap<String, String>>>,
}

impl ControlAuth {
    pub fn new(operator_token: String) -> Self {
        Self {
            operator_token,
            agent_tokens: std::sync::Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn operator_token(&self) -> &str {
        &self.operator_token
    }

    pub fn issue_agent_token(&self, agent_id: &str) -> String {
        let token = generate_token();
        self.agent_tokens
            .lock()
            .unwrap()
            .insert(token.clone(), agent_id.to_string());
        token
    }

    pub fn identity(&self, token: &str) -> Option<ControlIdentity> {
        if token_eq(token, &self.operator_token) {
            return Some(ControlIdentity::Operator);
        }
        self.agent_tokens
            .lock()
            .unwrap()
            .get(token)
            .cloned()
            .map(ControlIdentity::Agent)
    }
}

pub fn uuid_like() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_string()
}

/// DB row → wire shape for the automations snapshot.
pub fn automation_to_snapshot(
    (
        id,
        name,
        prompt,
        command,
        workspace_id,
        permission,
        idle_secs,
        on_approval,
        last_run_at,
        interval_secs,
        next_run_at,
    ): store::AutomationRow,
) -> protocol::SnapshotAutomation {
    protocol::SnapshotAutomation {
        id,
        name,
        prompt,
        command,
        workspace_id,
        permission,
        idle_secs: idle_secs.max(0) as u64,
        on_approval,
        last_run_at,
        interval_secs: interval_secs.map(|v| v.max(0) as u64),
        next_run_at,
    }
}

/// DB row → wire shape for the autopilot-loop snapshot.
pub fn loop_to_snapshot(
    (
        loop_id,
        board_id,
        target,
        instruction,
        trigger,
        interval_secs,
        pattern,
        enabled,
        last_fired_at,
    ): store::LoopRow,
) -> protocol::SnapshotLoop {
    protocol::SnapshotLoop {
        loop_id,
        board_id,
        target,
        instruction,
        trigger,
        interval_secs: interval_secs.map(|v| v.max(0) as u64),
        pattern,
        enabled,
        last_fired_at,
    }
}

/// The repo's origin remote normalized to an https URL (None when the board
/// repo has no remote — e.g. a scratch dir). Shared by daemon and shell
/// snapshots; remotes may be proxies embedding the real host in the path, so
/// prefer the innermost github.com/… segment when one is present.
pub fn repo_url(repo_root: &Path) -> Option<String> {
    std::process::Command::new("git")
        .args([
            "-C",
            &repo_root.to_string_lossy(),
            "remote",
            "get-url",
            "origin",
        ])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|u| !u.is_empty())
        .map(|u| {
            let inner = u
                .rfind("github.com/")
                .map(|i| format!("https://{}", &u[i..]));
            let u = inner.unwrap_or_else(|| {
                u.replace("git@github.com:", "https://github.com/")
                    .replace("ssh://git@", "https://")
            });
            u.strip_suffix(".git").unwrap_or(&u).to_string()
        })
}

/// Held supervised inputs as the snapshot's approval map.
pub fn approval_lines(pending_inputs: &Mutex<HashMap<String, Vec<u8>>>) -> HashMap<String, String> {
    pending_inputs
        .lock()
        .unwrap()
        .iter()
        .filter_map(|(id, bytes)| sensitive_line(bytes).map(|line| (id.clone(), line)))
        .collect()
}

/// Build the versioned Snapshot server message exactly once for both
/// runtimes. Everything in this shape is store-derived except live statuses,
/// transcript sizes, diff summaries, detected CLI identities, and the repo
/// remote — those need the agent manager / filesystem and are passed in.
pub fn snapshot_message(
    store: &Store,
    agents: &AgentManager,
    repo_root: &Path,
    repo_url: Option<String>,
    approvals: HashMap<String, String>,
) -> Result<ServerMsg> {
    let rows = store.agents_snapshot()?;
    let live: HashMap<String, &str> = agents.statuses().into_iter().collect();
    let agent_names: HashMap<String, String> =
        rows.iter().map(|a| (a.0.clone(), a.1.clone())).collect();
    let acct_rows = store.accounts_snapshot().unwrap_or_default();
    let acct_labels: HashMap<String, String> = acct_rows
        .iter()
        .map(|(id, _cli, label, _env)| (id.clone(), label.clone()))
        .collect();

    let snapshot_agents = rows
        .into_iter()
        .map(
            |(
                id,
                name,
                command,
                worktree,
                status,
                workspace_id,
                permission,
                board_id,
                account_id,
            )| {
                let output_bytes = repo_root
                    .join(".canvas")
                    .join("transcripts")
                    .join(format!("{id}.bin"))
                    .metadata()
                    .map(|m| m.len())
                    .unwrap_or(0);
                // Replay diff state too: a fresh client shouldn't show a
                // dirty worktree as clean until the diff ticker next fires.
                let wt = agents
                    .worktree(&id)
                    .or_else(|| store.agent_worktree_abs(&id, repo_root).ok().flatten());
                let (files, paths, branch) = wt
                    .map(|w| {
                        let paths = dirty_files(&w);
                        (paths.len() as u32, paths, worktree_branch(&w))
                    })
                    .unwrap_or_default();
                protocol::SnapshotAgent {
                    status: live
                        .get(&id)
                        .copied()
                        .unwrap_or(status.as_str())
                        .to_string(),
                    agent_id: id,
                    name,
                    command,
                    worktree,
                    permission,
                    workspace_id,
                    board_id,
                    account_label: account_id.and_then(|a| acct_labels.get(&a).cloned()),
                    output_bytes,
                    files,
                    paths,
                    branch,
                }
            },
        )
        .collect();

    Ok(ServerMsg::Snapshot {
        canvas_id: store.canvas_id().to_string(),
        boards: store
            .boards_snapshot()
            .unwrap_or_default()
            .into_iter()
            .map(|(board_id, name)| protocol::SnapshotBoard { board_id, name })
            .collect(),
        agents: snapshot_agents,
        delegations: store
            .delegations_snapshot()
            .unwrap_or_default()
            .into_iter()
            .map(
                |(edge_id, from, to, task, result, state, files, created_at, resolved_at)| {
                    protocol::SnapshotDelegation {
                        edge_id,
                        from,
                        to,
                        task,
                        result,
                        files: files.unwrap_or(0) as u32,
                        state,
                        created_at,
                        resolved_at,
                    }
                },
            )
            .collect(),
        workspaces: store
            .workspaces_snapshot()
            .unwrap_or_default()
            .into_iter()
            .map(|(workspace_id, name, repo, board_id)| {
                let agent_chain = store.workspace_chain(&workspace_id).ok().flatten();
                protocol::SnapshotWorkspace {
                    workspace_id,
                    name,
                    repo,
                    board_id,
                    agent_chain,
                }
            })
            .collect(),
        layout: store.layout_map().unwrap_or_default(),
        approvals,
        automations: store
            .automations_snapshot()
            .unwrap_or_default()
            .into_iter()
            .map(automation_to_snapshot)
            .collect(),
        accounts: acct_rows
            .into_iter()
            .map(|(account_id, cli, label, env)| protocol::SnapshotAccount {
                account_id,
                cli,
                label,
                env,
            })
            .collect(),
        notes: store
            .all_notes()
            .unwrap_or_default()
            .into_iter()
            .map(
                |(note_id, board_id, col, text, pos, due)| protocol::SnapshotNote {
                    note_id,
                    board_id,
                    col,
                    text,
                    pos,
                    due,
                },
            )
            .collect(),
        artifacts: store
            .artifacts_snapshot()
            .unwrap_or_default()
            .into_iter()
            .map(
                |(artifact_id, board_id, agent_id, kind, title, path, text, created_at)| {
                    let agent_name = agent_id.as_ref().and_then(|a| agent_names.get(a).cloned());
                    protocol::SnapshotArtifact {
                        artifact_id,
                        board_id,
                        agent_id,
                        agent_name,
                        kind,
                        title,
                        path,
                        text,
                        created_at,
                    }
                },
            )
            .collect(),
        loops: store
            .loops_snapshot()
            .unwrap_or_default()
            .into_iter()
            .map(loop_to_snapshot)
            .collect(),
        repo_url,
        cli_identities: crate::detect::detect_cli_identities(crate::chain::KNOWN_CLIS),
    })
}

#[derive(Clone)]
struct ControlSocketState {
    orchestrator: Orchestrator,
    auth: ControlAuth,
    ws_slots: ControlWsSlots,
}

#[derive(Deserialize)]
struct WsQuery {
    token: String,
}

/// Axum router exposing the native orchestration control socket at `/ws`.
///
/// This is intentionally the daemon's wire protocol rather than a second
/// native-only transport: `canvasctl` already speaks it, and agents should
/// not care which runtime owns the board.
pub fn router(orchestrator: Orchestrator, token: String) -> Router {
    router_with_auth(orchestrator, ControlAuth::new(token))
}

/// Router variant backed by per-agent credentials. The plain `router` helper
/// keeps tests/simple embedding unchanged; the Tauri shell uses this one.
pub fn router_with_auth(orchestrator: Orchestrator, auth: ControlAuth) -> Router {
    Router::new()
        .route("/ws", get(ws_handler))
        .with_state(ControlSocketState {
            orchestrator,
            auth,
            ws_slots: new_control_ws_slots(),
        })
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(q): Query<WsQuery>,
    State(state): State<ControlSocketState>,
) -> impl IntoResponse {
    let Some(identity) = state.auth.identity(&q.token) else {
        return (StatusCode::UNAUTHORIZED, "invalid session token").into_response();
    };
    let permit = match try_control_ws_slot(&state.ws_slots, identity.clone()) {
        Ok(permit) => permit,
        Err(status) => {
            return (
                status,
                [(header::RETRY_AFTER, "1")],
                "too many active control connections",
            )
                .into_response();
        }
    };
    ws.max_message_size(8 * 1024 * 1024)
        // Keep frame == message cap: some browsers (Firefox) send ws payloads
        // as a single frame, so a smaller frame cap rejects valid uploads.
        .max_frame_size(8 * 1024 * 1024)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            handle_socket(socket, state, identity).await;
        })
}

fn snapshot_for(state: &ControlSocketState, identity: &ControlIdentity) -> Result<ServerMsg> {
    let orchestrator = &state.orchestrator;
    let snapshot = snapshot_message(
        &orchestrator.store,
        &orchestrator.agents,
        &orchestrator.repo_root,
        repo_url(&orchestrator.repo_root),
        approval_lines(&orchestrator.pending_inputs),
    )?;
    match identity {
        ControlIdentity::Operator => Ok(snapshot),
        ControlIdentity::Agent(agent_id) => Ok(scope_snapshot_to_agent(snapshot, agent_id)),
    }
}

fn scope_snapshot_to_agent(snapshot: ServerMsg, agent_id: &str) -> ServerMsg {
    let ServerMsg::Snapshot {
        canvas_id,
        boards,
        agents,
        delegations,
        workspaces,
        layout,
        approvals,
        artifacts,
        ..
    } = snapshot
    else {
        return snapshot;
    };

    let child_ids = delegations
        .iter()
        .filter(|edge| edge.from == agent_id)
        .map(|edge| edge.to.as_str())
        .collect::<std::collections::HashSet<_>>();
    let mut visible_agents = agents
        .into_iter()
        .filter(|agent| agent.agent_id == agent_id || child_ids.contains(agent.agent_id.as_str()))
        .collect::<Vec<_>>();
    let board_ids = visible_agents
        .iter()
        .filter_map(|agent| agent.board_id.clone())
        .collect::<std::collections::HashSet<_>>();
    let workspace_ids = visible_agents
        .iter()
        .filter_map(|agent| agent.workspace_id.clone())
        .collect::<std::collections::HashSet<_>>();
    for agent in &mut visible_agents {
        agent.account_label = None;
    }

    ServerMsg::Snapshot {
        canvas_id,
        boards: boards
            .into_iter()
            .filter(|board| board_ids.contains(&board.board_id))
            .collect(),
        agents: visible_agents,
        delegations: delegations
            .into_iter()
            .filter(|edge| edge.from == agent_id || edge.to == agent_id)
            .collect(),
        workspaces: workspaces
            .into_iter()
            .filter(|workspace| workspace_ids.contains(&workspace.workspace_id))
            .collect(),
        layout: layout
            .into_iter()
            .filter(|(node_id, _)| node_id == agent_id || workspace_ids.contains(node_id))
            .collect(),
        approvals: approvals
            .into_iter()
            .filter(|(target, _)| target == agent_id)
            .collect(),
        automations: Vec::new(),
        accounts: Vec::new(),
        notes: Vec::new(),
        artifacts: artifacts
            .into_iter()
            .filter(|artifact| artifact.agent_id.as_deref() == Some(agent_id))
            .collect(),
        loops: Vec::new(),
        repo_url: None,
        cli_identities: HashMap::new(),
    }
}

fn agent_owns_delegation(orchestrator: &Orchestrator, agent_id: &str, edge_id: &str) -> bool {
    orchestrator
        .store
        .delegations_snapshot()
        .unwrap_or_default()
        .into_iter()
        .any(|edge| edge.0 == edge_id && (edge.1 == agent_id || edge.2 == agent_id))
}

fn agent_may_receive(orchestrator: &Orchestrator, agent_id: &str, msg: &ServerMsg) -> bool {
    match msg {
        ServerMsg::Spawned {
            agent_id: child, ..
        } => agent_owns_delegated_agent(orchestrator, agent_id, child),
        ServerMsg::ArtifactCreated { artifact } => artifact.agent_id.as_deref() == Some(agent_id),
        ServerMsg::Status {
            agent_id: target, ..
        }
        | ServerMsg::Activity {
            agent_id: target, ..
        }
        | ServerMsg::Diff {
            agent_id: target, ..
        }
        | ServerMsg::NeedsApproval {
            agent_id: target, ..
        }
        | ServerMsg::NeedsAttention {
            agent_id: target, ..
        }
        | ServerMsg::PermissionChanged {
            agent_id: target, ..
        }
        | ServerMsg::DiffDetail {
            agent_id: target, ..
        }
        | ServerMsg::GitPushed {
            agent_id: target, ..
        } => target == agent_id,
        ServerMsg::Delegation { from, to, .. } => from == agent_id || to == agent_id,
        ServerMsg::Result { edge_id, .. } | ServerMsg::DelegationFailed { edge_id } => {
            agent_owns_delegation(orchestrator, agent_id, edge_id)
        }
        ServerMsg::Error {
            agent_id: Some(target),
            ..
        } => target == agent_id,
        _ => false,
    }
}

fn agent_owns_delegated_agent(orchestrator: &Orchestrator, agent_id: &str, child_id: &str) -> bool {
    orchestrator
        .store
        .delegations_snapshot()
        .unwrap_or_default()
        .iter()
        .any(|(_, from, to, ..)| from == agent_id && to == child_id)
}

async fn handle_socket(
    mut socket: WebSocket,
    state: ControlSocketState,
    identity: ControlIdentity,
) {
    let mut control_rx = state.orchestrator.subscribe_control();
    let mut pty_rx = state.orchestrator.subscribe_pty();

    // Replay board state first — canvasctl's `agents` and `boards` commands
    // are snapshot-only clients and never send a request frame.
    match snapshot_for(&state, &identity) {
        Ok(snapshot) => {
            if let Ok(text) = serde_json::to_string(&snapshot) {
                if socket.send(Message::Text(text.into())).await.is_err() {
                    return;
                }
            }
        }
        Err(e) => {
            let err = ServerMsg::Error {
                agent_id: None,
                message: format!("snapshot failed: {e}"),
            };
            if let Ok(text) = serde_json::to_string(&err) {
                let _ = socket.send(Message::Text(text.into())).await;
            }
        }
    }
    // Transcript replay: buffered PTY scrollback so a reconnected terminal
    // shows history instead of a blank screen.
    for id in state.orchestrator.agents.list() {
        if !agent_target_allowed(&identity, &id) {
            continue;
        }
        if let Some(buf) = state.orchestrator.agents.scrollback(&id) {
            if !buf.is_empty() {
                let _ = socket
                    .send(Message::Binary(
                        protocol::encode_pty_frame(&id, &buf).into(),
                    ))
                    .await;
            }
        }
    }

    // Split instead of spawning per-direction forwarding tasks: after the
    // client disconnects, a quiet task parked on broadcast.recv would otherwise
    // leak for the lifetime of the process.
    let (mut sender, mut receiver) = socket.split();
    let mut ingress = crate::websocket_limits::WsIngressLimiter::default();
    loop {
        tokio::select! {
            control = control_rx.recv() => match control {
                Ok(msg) => {
                    if let ControlIdentity::Agent(agent_id) = &identity {
                        if !agent_may_receive(&state.orchestrator, agent_id, &msg) {
                            continue;
                        }
                    }
                    let Ok(text) = serde_json::to_string(&msg) else {
                        continue;
                    };
                    if sender.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            },
            pty = pty_rx.recv() => match pty {
                Ok((id, bytes)) => {
                    if !agent_target_allowed(&identity, &id) {
                        continue;
                    }
                    if sender
                        .send(Message::Binary(protocol::encode_pty_frame(&id, &bytes).into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            },
            msg = receiver.next() => match msg {
                Some(Ok(Message::Text(text))) => {
                    if !ingress.admit_control(text.len()) {
                        tracing::warn!("closing native control socket that exceeded its control ingress budget");
                        break;
                    }
                    handle_client_msg(&text, &state, &identity);
                }
                Some(Ok(Message::Binary(frame))) => {
                    if !ingress.admit_pty(frame.len()) {
                        tracing::warn!("closing native control socket that exceeded its PTY ingress budget");
                        break;
                    }
                    // [id_len][agent_id][payload] — client typing into a PTY.
                    if let Some((id, payload)) = protocol::decode_pty_frame(&frame) {
                        if agent_target_allowed(&identity, id) {
                            let _ = state.orchestrator.gated_write(id, payload);
                        } else if let ControlIdentity::Agent(agent_id) = &identity {
                            state.orchestrator.emit_error(
                                Some(agent_id.clone()),
                                "agent token may only write to its own agent PTY",
                            );
                        }
                    }
                }
                Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {}
                Some(Ok(Message::Close(_))) | None => break,
                Some(Err(_)) => break,
            },
        }
    }
}

fn report<T>(orchestrator: &Orchestrator, result: Result<T, String>, agent_id: Option<String>) {
    if let Err(message) = result {
        orchestrator.emit_error(agent_id, message);
    }
}

fn create_board(orchestrator: &Orchestrator, name: String) -> Result<String, String> {
    let id = uuid_like();
    orchestrator
        .store
        .board_created(&id, &name)
        .map_err(|e| e.to_string())?;
    orchestrator.emit_control(ServerMsg::BoardCreated {
        board_id: id.clone(),
        name,
    });
    Ok(id)
}

fn move_to_board(
    orchestrator: &Orchestrator,
    node_id: String,
    board_id: String,
) -> Result<(), String> {
    match orchestrator.store.node_moved_to_board(&node_id, &board_id) {
        Ok(true) => {
            orchestrator.emit_control(ServerMsg::BoardMoved { node_id, board_id });
            Ok(())
        }
        Ok(false) => Err("no such node".to_string()),
        Err(e) => Err(e.to_string()),
    }
}

fn rename_node(orchestrator: &Orchestrator, node_id: String, name: String) -> Result<(), String> {
    match orchestrator.store.node_renamed(&node_id, &name) {
        Ok(true) => {
            orchestrator.emit_control(ServerMsg::NodeRenamed { node_id, name });
            Ok(())
        }
        _ => Err("no such node".to_string()),
    }
}

fn rename_board(orchestrator: &Orchestrator, board_id: String, name: String) -> Result<(), String> {
    match orchestrator.store.board_renamed(&board_id, &name) {
        Ok(true) => {
            orchestrator.emit_control(ServerMsg::BoardRenamed { board_id, name });
            Ok(())
        }
        _ => Err("no such board".to_string()),
    }
}

fn delete_board(orchestrator: &Orchestrator, board_id: String) -> Result<(), String> {
    match orchestrator.store.board_deleted(&board_id) {
        Ok(true) => {
            orchestrator.emit_control(ServerMsg::BoardDeleted { board_id });
            Ok(())
        }
        _ => Err("board not empty or is main".to_string()),
    }
}

fn delete_delegation(orchestrator: &Orchestrator, edge_id: String) -> Result<(), String> {
    match orchestrator.store.delegation_delete(&edge_id) {
        Ok(true) => {
            orchestrator.emit_control(ServerMsg::DelegationRemoved { edge_id });
            Ok(())
        }
        _ => Err("no such delegation".to_string()),
    }
}

fn artifact_delete(orchestrator: &Orchestrator, artifact_id: String) -> Result<(), String> {
    orchestrator
        .store
        .artifact_deleted(&artifact_id)
        .map_err(|e| e.to_string())?;
    orchestrator.emit_control(ServerMsg::ArtifactDeleted { artifact_id });
    Ok(())
}

fn note_upsert(
    orchestrator: &Orchestrator,
    note_id: Option<String>,
    board_id: Option<String>,
    col: String,
    text: String,
    pos: Option<i64>,
    due: Option<String>,
) -> Result<(), String> {
    let id = note_id.unwrap_or_else(|| format!("note-{}", &uuid_like()[..8]));
    let board = board_id.unwrap_or_else(|| "main".to_string());
    let p = match pos {
        Some(p) => p,
        None => orchestrator
            .store
            .note_next_pos(&board, &col)
            .map_err(|e| e.to_string())?,
    };
    orchestrator
        .store
        .note_upsert(&id, &board, &col, &text, p, due.as_deref())
        .map_err(|e| e.to_string())?;
    orchestrator.emit_control(ServerMsg::NoteUpserted {
        note: protocol::SnapshotNote {
            note_id: id,
            board_id: board,
            col,
            text,
            pos: p,
            due,
        },
    });
    Ok(())
}

fn note_delete(orchestrator: &Orchestrator, note_id: String) -> Result<(), String> {
    orchestrator
        .store
        .note_deleted(&note_id)
        .map_err(|e| e.to_string())?;
    orchestrator.emit_control(ServerMsg::NoteDeleted { note_id });
    Ok(())
}

fn set_permission(
    orchestrator: &Orchestrator,
    agent_id: String,
    permission: String,
) -> Result<(), String> {
    let level = protocol::normalize_permission(Some(&permission));
    orchestrator.agents.set_permission(&agent_id, level);
    orchestrator
        .store
        .set_agent_permission(&agent_id, level)
        .map_err(|e| e.to_string())?;
    orchestrator.emit_control(ServerMsg::PermissionChanged {
        agent_id,
        permission: level.to_string(),
    });
    Ok(())
}

fn memory_read(orchestrator: &Orchestrator, node_id: String) {
    let path = orchestrator.memory_path(&node_id);
    let text = std::fs::read_to_string(&path).unwrap_or_default();
    orchestrator.emit_control(ServerMsg::Memory { node_id, text });
}

fn memory_write(orchestrator: &Orchestrator, node_id: String, text: String) -> Result<(), String> {
    let path = orchestrator.memory_path(&node_id);
    if let Some(p) = path.parent() {
        let _ = std::fs::create_dir_all(p);
    }
    std::fs::write(&path, &text).map_err(|e| e.to_string())?;
    orchestrator.emit_control(ServerMsg::Memory { node_id, text });
    Ok(())
}

fn transcript(orchestrator: &Orchestrator, agent_id: String) -> Result<(), String> {
    match orchestrator.agents.scrollback(&agent_id) {
        Some(buf) if !buf.is_empty() => {
            orchestrator.emit_pty(&agent_id, &buf);
            Ok(())
        }
        _ => Err("no transcript for agent".into()),
    }
}

fn diff_detail(orchestrator: &Orchestrator, agent_id: String) -> Result<(), String> {
    let wt = orchestrator.agents.worktree(&agent_id).or_else(|| {
        orchestrator
            .store
            .agent_worktree_abs(&agent_id, &orchestrator.repo_root)
            .ok()
            .flatten()
    });
    match wt {
        Some(wt) => {
            orchestrator.emit_control(ServerMsg::DiffDetail {
                agent_id,
                diff: dirty_diff(&wt),
            });
            Ok(())
        }
        None => Err("no such agent".into()),
    }
}

fn digest(orchestrator: &Orchestrator) {
    let rows = orchestrator.store.agents_snapshot().unwrap_or_default();
    let mut md = String::from("# Session digest\n\n");
    for (id, name, command, _wt, status, _ws, _perm, _bd, acct) in &rows {
        md.push_str(&format!("## {name} (`{command}`) — {status}"));
        if let Some(l) = acct {
            md.push_str(&format!(" · @{l}"));
        }
        md.push('\n');
        let tail = orchestrator
            .agents
            .scrollback(id)
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .unwrap_or_default();
        let lines: Vec<String> = tail
            .lines()
            .filter_map(last_visible_line)
            .filter(|l| !l.is_empty())
            .collect();
        for l in lines.iter().rev().take(6).rev() {
            md.push_str(&format!("    {l}\n"));
        }
        md.push('\n');
    }
    orchestrator.emit_control(ServerMsg::SessionDigest { text: md });
}

/// Resolve a pause/resume board target to live agent ids.
fn live_targets(orchestrator: &Orchestrator, board_id: &str) -> Vec<String> {
    let live: std::collections::HashSet<String> = orchestrator.agents.ids().into_iter().collect();
    orchestrator
        .store
        .agents_snapshot()
        .unwrap_or_default()
        .into_iter()
        .filter(|a| a.7.as_deref() == Some(board_id) && live.contains(&a.0))
        .map(|a| a.0)
        .collect()
}

fn unsupported(orchestrator: &Orchestrator, cmd: &str) {
    orchestrator.emit_error(
        None,
        format!("{cmd} is outside the native control socket scope"),
    );
}

fn agent_target_allowed(identity: &ControlIdentity, target: &str) -> bool {
    match identity {
        ControlIdentity::Operator => true,
        ControlIdentity::Agent(agent_id) => agent_id == target,
    }
}

fn require_agent_target(
    orchestrator: &Orchestrator,
    identity: &ControlIdentity,
    target: &str,
) -> bool {
    if agent_target_allowed(identity, target) {
        return true;
    }
    orchestrator.emit_error(
        match identity {
            ControlIdentity::Operator => Some(target.to_string()),
            ControlIdentity::Agent(agent_id) => Some(agent_id.clone()),
        },
        "agent token may only access its own agent data",
    );
    false
}

fn require_operator(
    orchestrator: &Orchestrator,
    identity: &ControlIdentity,
    command: &str,
) -> bool {
    if matches!(identity, ControlIdentity::Operator) {
        return true;
    }
    let agent_id = match identity {
        ControlIdentity::Operator => None,
        ControlIdentity::Agent(agent_id) => Some(agent_id.clone()),
    };
    orchestrator.emit_error(agent_id, format!("{command} requires operator identity"));
    false
}

/// Handle one JSON control frame. The implemented surface is deliberately
/// the orchestration/core board subset an in-PTY agent needs; heavy UI file
/// browsers and daemon scheduling surfaces stay on their existing native or
/// daemon transports rather than being reimplemented behind agent tokens.
fn handle_client_msg(text: &str, state: &ControlSocketState, identity: &ControlIdentity) {
    let orchestrator = &state.orchestrator;
    let msg: ClientMsg = match serde_json::from_str(text) {
        Ok(m) => m,
        Err(e) => {
            orchestrator.emit_error(None, format!("bad message: {e}"));
            return;
        }
    };

    match msg {
        ClientMsg::SpawnAgent {
            name,
            command,
            cwd,
            workspace_id,
            permission,
            board_id,
            account_id,
            initial_input,
        } => {
            let mut params = SpawnParams {
                name,
                command,
                cwd,
                workspace_id,
                permission,
                board_id,
                account_id,
                initial_input,
            };
            if let ControlIdentity::Agent(caller) = identity {
                // Native agents may spawn within their own project scope so
                // they can orchestrate work. They cannot move children to a
                // different board/workspace or select another account.
                let parent = match orchestrator
                    .store
                    .agents_snapshot()
                    .ok()
                    .and_then(|rows| rows.into_iter().find(|row| row.0 == *caller))
                {
                    Some(parent) => parent,
                    None => {
                        orchestrator.emit_error(
                            Some(caller.clone()),
                            "spawn_agent requires a live authenticated agent",
                        );
                        return;
                    }
                };
                let parent_workspace = parent.5;
                let parent_board = parent.7.unwrap_or_else(|| "main".to_string());
                let parent_account = parent.8;
                if params
                    .workspace_id
                    .as_deref()
                    .is_some_and(|id| parent_workspace.as_deref() != Some(id))
                    || params
                        .board_id
                        .as_deref()
                        .is_some_and(|id| id != parent_board)
                    || params
                        .account_id
                        .as_deref()
                        .is_some_and(|id| parent_account.as_deref() != Some(id))
                {
                    orchestrator.emit_error(
                        Some(caller.clone()),
                        "spawn_agent may only use the caller's board, workspace, and account",
                    );
                    return;
                }
                params.workspace_id = parent_workspace;
                params.board_id = Some(parent_board);
                params.account_id = parent_account;
                // A child can never receive a broader permission level than
                // its caller. Missing caller data fails closed.
                let parent_permission = orchestrator
                    .store
                    .agent_permission(caller)
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| "supervised".to_string());
                let requested = protocol::normalize_permission(params.permission.as_deref());
                params.permission = Some(
                    protocol::clamp_to_parent(requested, Some(&parent_permission)).to_string(),
                );
            }
            if let ControlIdentity::Agent(caller) = identity {
                // Record agent-created children as delegation edges so the
                // parent can see their status and receive their result.
                let task = params
                    .initial_input
                    .clone()
                    .filter(|task| !task.trim().is_empty())
                    .unwrap_or_else(|| format!("Subtask delegated by {caller}"));
                report(
                    orchestrator,
                    orchestrator
                        .delegate(DelegateParams {
                            from: caller.clone(),
                            name: params.name,
                            command: params.command,
                            task,
                            cwd: params.cwd,
                            workspace_id: params.workspace_id,
                            permission: params.permission,
                            account_id: params.account_id,
                            board_id: params.board_id,
                            initial_input: params.initial_input,
                            allow_unpersisted_parent: false,
                        })
                        .map(|_| ()),
                    Some(caller.clone()),
                )
            } else {
                report(
                    orchestrator,
                    orchestrator.spawn_node(params).map(|_| ()),
                    None,
                )
            }
        }
        ClientMsg::Delegate {
            from,
            name,
            command,
            task,
            cwd,
            workspace_id,
            permission,
            account_id,
            board_id,
            initial_input,
        } => {
            let caller_matches = match identity {
                ControlIdentity::Operator => true,
                ControlIdentity::Agent(caller) => caller == &from,
            };
            if !caller_matches {
                orchestrator.emit_error(
                    match identity {
                        ControlIdentity::Operator => None,
                        ControlIdentity::Agent(caller) => Some(caller.clone()),
                    },
                    "delegate parent does not match the authenticated agent",
                );
            } else {
                let error_target = match identity {
                    ControlIdentity::Operator => None,
                    ControlIdentity::Agent(caller) => Some(caller.clone()),
                };
                report(
                    orchestrator,
                    orchestrator
                        .delegate(DelegateParams {
                            from,
                            name,
                            command,
                            task,
                            cwd,
                            workspace_id,
                            permission,
                            account_id,
                            board_id,
                            initial_input,
                            allow_unpersisted_parent: matches!(identity, ControlIdentity::Operator),
                        })
                        .map(|_| ()),
                    error_target,
                )
            }
        }
        ClientMsg::ArtifactCreate {
            board_id,
            agent_id,
            kind,
            title,
            path,
            text,
        } => {
            let mut agent_id = agent_id;
            let attribution_matches = match identity {
                ControlIdentity::Operator => true,
                ControlIdentity::Agent(caller) => {
                    let claimed = agent_id.as_deref();
                    if claimed.is_none_or(|id| id == caller) {
                        agent_id = Some(caller.clone());
                        true
                    } else {
                        false
                    }
                }
            };
            if !attribution_matches {
                orchestrator.emit_error(
                    match identity {
                        ControlIdentity::Operator => None,
                        ControlIdentity::Agent(caller) => Some(caller.clone()),
                    },
                    "artifact agent does not match the authenticated agent",
                );
            } else if let ControlIdentity::Agent(caller) = identity {
                let own_board = orchestrator
                    .store
                    .agent_board(caller)
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| "main".to_string());
                if board_id.as_deref().is_some_and(|board| board != own_board) {
                    orchestrator.emit_error(
                        Some(caller.clone()),
                        "agent token may only create artifacts on its own board",
                    );
                    return;
                }
                report(
                    orchestrator,
                    orchestrator
                        .artifact_create(board_id, agent_id, kind, title, path, text)
                        .map(|_| ()),
                    Some(caller.clone()),
                )
            } else {
                report(
                    orchestrator,
                    orchestrator
                        .artifact_create(board_id, agent_id, kind, title, path, text)
                        .map(|_| ()),
                    None,
                )
            }
        }
        ClientMsg::ArtifactDelete { artifact_id } => report(
            orchestrator,
            if require_operator(orchestrator, identity, "artifact_delete") {
                artifact_delete(orchestrator, artifact_id)
            } else {
                Ok(())
            },
            None,
        ),
        ClientMsg::CreateBoard { name } => {
            if require_operator(orchestrator, identity, "create_board") {
                report(
                    orchestrator,
                    create_board(orchestrator, name).map(|_| ()),
                    None,
                )
            }
        }
        ClientMsg::MoveToBoard { node_id, board_id } => {
            if require_operator(orchestrator, identity, "move_to_board") {
                report(
                    orchestrator,
                    move_to_board(orchestrator, node_id, board_id),
                    None,
                )
            }
        }
        ClientMsg::RenameNode { node_id, name } => {
            if require_operator(orchestrator, identity, "rename_node") {
                report(orchestrator, rename_node(orchestrator, node_id, name), None)
            }
        }
        ClientMsg::RenameBoard { board_id, name } => {
            if require_operator(orchestrator, identity, "rename_board") {
                report(
                    orchestrator,
                    rename_board(orchestrator, board_id, name),
                    None,
                )
            }
        }
        ClientMsg::DeleteBoard { board_id } => {
            if require_operator(orchestrator, identity, "delete_board") {
                report(orchestrator, delete_board(orchestrator, board_id), None)
            }
        }
        ClientMsg::DeleteDelegation { edge_id } => {
            if require_operator(orchestrator, identity, "delete_delegation") {
                report(orchestrator, delete_delegation(orchestrator, edge_id), None)
            }
        }
        ClientMsg::NoteUpsert {
            note_id,
            board_id,
            col,
            text,
            pos,
            due,
        } => {
            if require_operator(orchestrator, identity, "note_upsert") {
                report(
                    orchestrator,
                    note_upsert(orchestrator, note_id, board_id, col, text, pos, due),
                    None,
                )
            }
        }
        ClientMsg::NoteDelete { note_id } => {
            if require_operator(orchestrator, identity, "note_delete") {
                report(orchestrator, note_delete(orchestrator, note_id), None)
            }
        }
        ClientMsg::SetPermission {
            agent_id,
            permission,
        } => {
            if matches!(identity, ControlIdentity::Agent(_)) {
                // Permission is the caller's security ceiling; letting an
                // agent raise it would make spawn/delegation clamping useless.
                let ControlIdentity::Agent(caller) = identity else {
                    unreachable!();
                };
                orchestrator.emit_error(
                    Some(caller.clone()),
                    format!("set_permission for {agent_id} requires operator identity"),
                );
            } else {
                let id = agent_id.clone();
                report(
                    orchestrator,
                    set_permission(orchestrator, agent_id, permission),
                    Some(id),
                )
            }
        }
        ClientMsg::SetAgentChain {
            workspace_id,
            chain,
        } => {
            if require_operator(orchestrator, identity, "set_agent_chain") {
                report(
                    orchestrator,
                    orchestrator
                        .store
                        .set_workspace_chain(&workspace_id, &chain)
                        .map_err(|e| e.to_string()),
                    None,
                )
            }
        }
        ClientMsg::PtyInput { agent_id, data } => {
            if !require_agent_target(orchestrator, identity, &agent_id) {
                return;
            }
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(&data)
                .map_err(|e| format!("bad base64: {e}"));
            match decoded {
                Ok(bytes) => {
                    if !orchestrator.gated_write(&agent_id, &bytes) {
                        orchestrator.emit_error(Some(agent_id), "pty write failed");
                    }
                }
                Err(message) => orchestrator.emit_error(Some(agent_id), message),
            }
        }
        ClientMsg::PtyResize {
            agent_id,
            cols,
            rows,
        } => {
            if !require_agent_target(orchestrator, identity, &agent_id) {
                return;
            }
            let id = agent_id.clone();
            report(
                orchestrator,
                orchestrator
                    .agents
                    .resize(&agent_id, cols, rows)
                    .map_err(|e| e.to_string()),
                Some(id),
            )
        }
        ClientMsg::KillAgent { agent_id } => {
            let error_target = match identity {
                ControlIdentity::Operator => Some(agent_id),
                ControlIdentity::Agent(caller) => Some(caller.clone()),
            };
            orchestrator.emit_error(error_target, "kill requires confirm_destructive")
        }
        // Operator confirmations must be a human gesture on the native UI,
        // never something a token-bearing agent can perform for itself or for
        // another terminal. Kill already requires this command, so both sides
        // of the destructive/approval surface stay unavailable here.
        ClientMsg::ConfirmDestructive { .. } => unsupported(orchestrator, "confirm_destructive"),
        ClientMsg::ApproveInput { .. } => unsupported(orchestrator, "approve_input"),
        ClientMsg::DenyInput { .. } => unsupported(orchestrator, "deny_input"),
        ClientMsg::MoveNode { agent_id, x, y } => {
            if require_operator(orchestrator, identity, "move_node") {
                report(
                    orchestrator,
                    orchestrator
                        .store
                        .save_node_position(&agent_id, x, y)
                        .map_err(|e| e.to_string()),
                    None,
                )
            }
        }
        ClientMsg::MemoryRead { node_id } => {
            if require_operator(orchestrator, identity, "memory_read") {
                memory_read(orchestrator, node_id)
            }
        }
        ClientMsg::MemoryWrite { node_id, text } => {
            if require_operator(orchestrator, identity, "memory_write") {
                report(
                    orchestrator,
                    memory_write(orchestrator, node_id, text),
                    None,
                )
            }
        }
        ClientMsg::Transcript { agent_id } => {
            if require_agent_target(orchestrator, identity, &agent_id) {
                let id = agent_id.clone();
                report(orchestrator, transcript(orchestrator, agent_id), Some(id))
            }
        }
        ClientMsg::DiffDetail { agent_id } => {
            if require_agent_target(orchestrator, identity, &agent_id) {
                let id = agent_id.clone();
                report(orchestrator, diff_detail(orchestrator, agent_id), Some(id))
            }
        }
        ClientMsg::Digest => {
            if require_operator(orchestrator, identity, "digest") {
                digest(orchestrator)
            }
        }
        ClientMsg::PauseAll { board_id } => {
            if !require_operator(orchestrator, identity, "pause_all") {
                return;
            }
            let board = board_id.unwrap_or_else(|| "main".to_string());
            let n = orchestrator
                .agents
                .suspend_many(&live_targets(orchestrator, &board));
            orchestrator.emit_notice(format!("paused {n} agents"));
        }
        ClientMsg::ResumeAll { board_id } => {
            if !require_operator(orchestrator, identity, "resume_all") {
                return;
            }
            let board = board_id.unwrap_or_else(|| "main".to_string());
            let n = orchestrator
                .agents
                .resume_many(&live_targets(orchestrator, &board));
            orchestrator.emit_notice(format!("resumed {n} agents"));
        }

        // Deliberately out of the native control-socket v1 scope. These are
        // either UI file-browser surfaces (vault/repo), operator account and
        // automation management, or daemon-specific scheduling surfaces. They
        // remain available through the native Tauri commands or the daemon's
        // full control socket; agent self-orchestration does not need them.
        ClientMsg::CreateWorkspace { .. } => unsupported(orchestrator, "create_workspace"),
        ClientMsg::DeleteWorkspace { .. } => unsupported(orchestrator, "delete_workspace"),
        ClientMsg::VaultList { .. } => unsupported(orchestrator, "vault_list"),
        ClientMsg::RepoTree { .. } => unsupported(orchestrator, "repo_tree"),
        ClientMsg::RepoRead { .. } => unsupported(orchestrator, "repo_read"),
        ClientMsg::RepoWrite { .. } => unsupported(orchestrator, "repo_write"),
        ClientMsg::VaultRead { .. } => unsupported(orchestrator, "vault_read"),
        ClientMsg::VaultPeek { .. } => unsupported(orchestrator, "vault_peek"),
        ClientMsg::VaultAsset { .. } => unsupported(orchestrator, "vault_asset"),
        ClientMsg::VaultAppend { .. } => unsupported(orchestrator, "vault_append"),
        ClientMsg::VaultWrite { .. } => unsupported(orchestrator, "vault_write"),
        ClientMsg::VaultWriteAsset { .. } => unsupported(orchestrator, "vault_write_asset"),
        ClientMsg::VaultDelete { .. } => unsupported(orchestrator, "vault_delete"),
        ClientMsg::VaultRename { .. } => unsupported(orchestrator, "vault_rename"),
        ClientMsg::VaultGraph { .. } => unsupported(orchestrator, "vault_graph"),
        ClientMsg::VaultSearch { .. } => unsupported(orchestrator, "vault_search"),
        ClientMsg::VaultDiscover => unsupported(orchestrator, "vault_discover"),
        ClientMsg::VaultRegister { .. } => unsupported(orchestrator, "vault_register"),
        ClientMsg::GitPush { .. } => unsupported(orchestrator, "git_push"),
        ClientMsg::StudioDoc { .. } => unsupported(orchestrator, "studio_doc"),
        ClientMsg::CreateAccount { .. } => unsupported(orchestrator, "create_account"),
        ClientMsg::DeleteAccount { .. } => unsupported(orchestrator, "delete_account"),
        ClientMsg::CreateAutomation { .. } => unsupported(orchestrator, "create_automation"),
        ClientMsg::RunAutomation { .. } => unsupported(orchestrator, "run_automation"),
        ClientMsg::DeleteAutomation { .. } => unsupported(orchestrator, "delete_automation"),
        ClientMsg::CreateLoop { .. } => unsupported(orchestrator, "create_loop"),
        ClientMsg::DeleteLoop { .. } => unsupported(orchestrator, "delete_loop"),
        ClientMsg::SetLoopEnabled { .. } => unsupported(orchestrator, "set_loop_enabled"),
        ClientMsg::RunLoop { .. } => unsupported(orchestrator, "run_loop"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_compare_is_exact_and_constant_shape() {
        assert!(token_eq("abc", "abc"));
        assert!(!token_eq("abc", "abd"));
        assert!(!token_eq("abc", "abcd"));
        assert!(!token_eq("", "x"));
    }

    #[test]
    fn control_auth_distinguishes_operator_and_issued_agent_tokens() {
        let auth = ControlAuth::new("operator-token".to_string());
        let agent_token = auth.issue_agent_token("agent-1");
        assert_eq!(
            auth.identity("operator-token"),
            Some(ControlIdentity::Operator)
        );
        assert_eq!(
            auth.identity(&agent_token),
            Some(ControlIdentity::Agent("agent-1".to_string()))
        );
        assert_eq!(auth.identity("other"), None);
    }

    #[test]
    fn agent_target_scope_allows_operator_and_only_the_authenticated_agent() {
        let agent = ControlIdentity::Agent("agent-1".to_string());
        assert!(agent_target_allowed(&ControlIdentity::Operator, "agent-2"));
        assert!(agent_target_allowed(&agent, "agent-1"));
        assert!(!agent_target_allowed(&agent, "agent-2"));
    }

    #[test]
    fn agent_snapshot_contains_only_its_own_private_project_data() {
        let snapshot_agent =
            |agent_id: &str, workspace_id: &str, board_id: &str| protocol::SnapshotAgent {
                agent_id: agent_id.to_string(),
                name: format!("{agent_id} name"),
                command: "claude".to_string(),
                worktree: format!("/private/{agent_id}"),
                status: "working".to_string(),
                permission: "supervised".to_string(),
                workspace_id: Some(workspace_id.to_string()),
                board_id: Some(board_id.to_string()),
                account_label: Some("private account".to_string()),
                output_bytes: 123,
                files: 1,
                paths: vec!["private.md".to_string()],
                branch: format!("branch-{agent_id}"),
            };
        let snapshot = ServerMsg::Snapshot {
            canvas_id: "canvas".to_string(),
            boards: vec![
                protocol::SnapshotBoard {
                    board_id: "board-self".to_string(),
                    name: "Own".to_string(),
                },
                protocol::SnapshotBoard {
                    board_id: "board-other".to_string(),
                    name: "Other".to_string(),
                },
            ],
            agents: vec![
                snapshot_agent("agent-self", "workspace-self", "board-self"),
                snapshot_agent("agent-other", "workspace-other", "board-other"),
            ],
            delegations: vec![
                protocol::SnapshotDelegation {
                    edge_id: "edge-self".to_string(),
                    from: "agent-self".to_string(),
                    to: "agent-child".to_string(),
                    task: "own task".to_string(),
                    result: None,
                    files: 0,
                    state: "delegated".to_string(),
                    created_at: None,
                    resolved_at: None,
                },
                protocol::SnapshotDelegation {
                    edge_id: "edge-other".to_string(),
                    from: "agent-other".to_string(),
                    to: "agent-third".to_string(),
                    task: "private task".to_string(),
                    result: None,
                    files: 0,
                    state: "delegated".to_string(),
                    created_at: None,
                    resolved_at: None,
                },
            ],
            workspaces: vec![
                protocol::SnapshotWorkspace {
                    workspace_id: "workspace-self".to_string(),
                    name: "Own project".to_string(),
                    repo: "/private/own-repo".to_string(),
                    board_id: Some("board-self".to_string()),
                    agent_chain: None,
                },
                protocol::SnapshotWorkspace {
                    workspace_id: "workspace-other".to_string(),
                    name: "Other project".to_string(),
                    repo: "/private/other-repo".to_string(),
                    board_id: Some("board-other".to_string()),
                    agent_chain: None,
                },
            ],
            layout: HashMap::from([
                ("agent-self".to_string(), (1.0, 2.0)),
                ("agent-other".to_string(), (3.0, 4.0)),
                ("workspace-self".to_string(), (5.0, 6.0)),
            ]),
            approvals: HashMap::from([
                ("agent-self".to_string(), "own approval".to_string()),
                ("agent-other".to_string(), "private approval".to_string()),
            ]),
            automations: vec![automation_to_snapshot((
                "a".to_string(),
                "private".to_string(),
                "prompt".to_string(),
                "claude".to_string(),
                None,
                "supervised".to_string(),
                5,
                "ask".to_string(),
                None,
                None,
                None,
            ))],
            accounts: vec![protocol::SnapshotAccount {
                account_id: "account".to_string(),
                cli: "claude".to_string(),
                label: "private".to_string(),
                env: Some("SECRET=value".to_string()),
            }],
            notes: vec![protocol::SnapshotNote {
                note_id: "note".to_string(),
                board_id: "board-other".to_string(),
                col: "todo".to_string(),
                text: "private note".to_string(),
                pos: 0,
                due: None,
            }],
            artifacts: vec![
                protocol::SnapshotArtifact {
                    artifact_id: "artifact-self".to_string(),
                    board_id: "board-self".to_string(),
                    agent_id: Some("agent-self".to_string()),
                    agent_name: Some("self".to_string()),
                    kind: "note".to_string(),
                    title: "own".to_string(),
                    path: None,
                    text: None,
                    created_at: "now".to_string(),
                },
                protocol::SnapshotArtifact {
                    artifact_id: "artifact-other".to_string(),
                    board_id: "board-other".to_string(),
                    agent_id: Some("agent-other".to_string()),
                    agent_name: Some("other".to_string()),
                    kind: "note".to_string(),
                    title: "private".to_string(),
                    path: None,
                    text: Some("secret".to_string()),
                    created_at: "now".to_string(),
                },
            ],
            loops: Vec::new(),
            repo_url: Some("https://private.example/repo".to_string()),
            cli_identities: HashMap::new(),
        };

        let ServerMsg::Snapshot {
            agents,
            boards,
            delegations,
            workspaces,
            layout,
            approvals,
            automations,
            accounts,
            notes,
            artifacts,
            repo_url,
            ..
        } = scope_snapshot_to_agent(snapshot, "agent-self")
        else {
            panic!("expected a scoped snapshot");
        };
        assert_eq!(
            agents
                .iter()
                .map(|a| a.agent_id.as_str())
                .collect::<Vec<_>>(),
            vec!["agent-self"]
        );
        assert_eq!(agents[0].account_label, None);
        assert_eq!(boards.len(), 1);
        assert_eq!(
            delegations
                .iter()
                .map(|e| e.edge_id.as_str())
                .collect::<Vec<_>>(),
            vec!["edge-self"]
        );
        assert_eq!(workspaces.len(), 1);
        assert_eq!(layout.len(), 2);
        assert_eq!(approvals.len(), 1);
        assert!(automations.is_empty() && accounts.is_empty() && notes.is_empty());
        assert_eq!(
            artifacts
                .iter()
                .map(|a| a.artifact_id.as_str())
                .collect::<Vec<_>>(),
            vec!["artifact-self"]
        );
        assert_eq!(repo_url, None);
    }

    #[test]
    fn agent_control_stream_filters_other_agents_and_global_private_events() {
        let tmp = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(Store::open(&tmp.path().join("c.db")).unwrap());
        store
            .delegation_created("edge-self", "agent-self", "agent-child", "own task")
            .unwrap();
        let orchestrator = Orchestrator::new(
            store,
            std::sync::Arc::new(crate::agent::AgentManager::new()),
            tmp.path().to_path_buf(),
            crate::orchestrate::tokio_task_spawner(),
        );
        assert!(agent_may_receive(
            &orchestrator,
            "agent-self",
            &ServerMsg::Spawned {
                agent_id: "agent-child".to_string(),
                name: "child".to_string(),
                command: "claude".to_string(),
                permission: "auto".to_string(),
                workspace_id: None,
                board_id: Some("main".to_string()),
                fallback_from: None,
                worktree: None,
            }
        ));
        assert!(!agent_may_receive(
            &orchestrator,
            "agent-self",
            &ServerMsg::Spawned {
                agent_id: "agent-other".to_string(),
                name: "other".to_string(),
                command: "claude".to_string(),
                permission: "auto".to_string(),
                workspace_id: None,
                board_id: Some("main".to_string()),
                fallback_from: None,
                worktree: None,
            }
        ));
        let artifact = |agent_id: &str| protocol::SnapshotArtifact {
            artifact_id: "art-1".to_string(),
            board_id: "main".to_string(),
            agent_id: Some(agent_id.to_string()),
            agent_name: None,
            kind: "report".to_string(),
            title: "report".to_string(),
            path: None,
            text: None,
            created_at: String::new(),
        };
        assert!(agent_may_receive(
            &orchestrator,
            "agent-self",
            &ServerMsg::ArtifactCreated {
                artifact: artifact("agent-self")
            }
        ));
        assert!(!agent_may_receive(
            &orchestrator,
            "agent-self",
            &ServerMsg::ArtifactCreated {
                artifact: artifact("agent-other")
            }
        ));
        assert!(agent_may_receive(
            &orchestrator,
            "agent-self",
            &ServerMsg::Activity {
                agent_id: "agent-self".to_string(),
                line: "own".to_string()
            }
        ));
        assert!(!agent_may_receive(
            &orchestrator,
            "agent-self",
            &ServerMsg::Activity {
                agent_id: "agent-other".to_string(),
                line: "private".to_string()
            }
        ));
        assert!(agent_may_receive(
            &orchestrator,
            "agent-self",
            &ServerMsg::Result {
                edge_id: "edge-self".to_string(),
                summary: "own result".to_string(),
                files: 1
            }
        ));
        assert!(!agent_may_receive(
            &orchestrator,
            "agent-self",
            &ServerMsg::Result {
                edge_id: "edge-other".to_string(),
                summary: "private result".to_string(),
                files: 1
            }
        ));
        assert!(!agent_may_receive(
            &orchestrator,
            "agent-self",
            &ServerMsg::Memory {
                node_id: "agent-self".to_string(),
                text: "shared memory".to_string()
            }
        ));
        assert!(!agent_may_receive(
            &orchestrator,
            "agent-self",
            &ServerMsg::SessionDigest {
                text: "all sessions".to_string()
            }
        ));
    }

    #[test]
    fn agent_token_cannot_read_or_control_another_agents_private_state() {
        let tmp = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(Store::open(&tmp.path().join("c.db")).unwrap());
        let orchestrator = Orchestrator::new(
            store,
            std::sync::Arc::new(crate::agent::AgentManager::new()),
            tmp.path().to_path_buf(),
            crate::orchestrate::tokio_task_spawner(),
        );
        let state = ControlSocketState {
            orchestrator: orchestrator.clone(),
            auth: ControlAuth::new("operator-token".to_string()),
            ws_slots: new_control_ws_slots(),
        };
        let identity = ControlIdentity::Agent("agent-self".to_string());
        let messages = [
            (
                serde_json::json!({"cmd":"pty_input","agent_id":"agent-other","data":"ZWNobyBoaWphY2s="}),
                "own agent data",
            ),
            (
                serde_json::json!({"cmd":"pty_resize","agent_id":"agent-other","cols":120,"rows":40}),
                "own agent data",
            ),
            (
                serde_json::json!({"cmd":"transcript","agent_id":"agent-other"}),
                "own agent data",
            ),
            (
                serde_json::json!({"cmd":"diff_detail","agent_id":"agent-other"}),
                "own agent data",
            ),
            (
                serde_json::json!({"cmd":"memory_read","node_id":"agent-other"}),
                "requires operator identity",
            ),
            (
                serde_json::json!({"cmd":"memory_write","node_id":"agent-other","text":"overwritten"}),
                "requires operator identity",
            ),
        ];

        for (message, expected) in messages {
            let mut rx = orchestrator.subscribe_control();
            handle_client_msg(&message.to_string(), &state, &identity);
            match rx.try_recv() {
                Ok(ServerMsg::Error { message, .. }) => assert!(
                    message.contains(expected),
                    "unexpected authorization response: {message}"
                ),
                other => panic!("expected cross-agent authorization error, got {other:?}"),
            }
        }

        assert!(!orchestrator.memory_path("agent-other").exists());
    }

    #[test]
    fn agent_token_cannot_mutate_global_board_or_control_state() {
        let tmp = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(Store::open(&tmp.path().join("c.db")).unwrap());
        let orchestrator = Orchestrator::new(
            store,
            std::sync::Arc::new(crate::agent::AgentManager::new()),
            tmp.path().to_path_buf(),
            crate::orchestrate::tokio_task_spawner(),
        );
        let state = ControlSocketState {
            orchestrator: orchestrator.clone(),
            auth: ControlAuth::new("operator-token".to_string()),
            ws_slots: new_control_ws_slots(),
        };
        let identity = ControlIdentity::Agent("agent-self".to_string());
        let messages = [
            serde_json::json!({"cmd":"create_board","name":"unauthorized"}),
            serde_json::json!({"cmd":"move_to_board","node_id":"agent-other","board_id":"main"}),
            serde_json::json!({"cmd":"rename_node","node_id":"agent-other","name":"renamed"}),
            serde_json::json!({"cmd":"rename_board","board_id":"main","name":"renamed"}),
            serde_json::json!({"cmd":"delete_board","board_id":"main"}),
            serde_json::json!({"cmd":"delete_delegation","edge_id":"edge-other"}),
            serde_json::json!({"cmd":"note_upsert","note_id":"note-other","board_id":"main","col":"todo","text":"overwritten"}),
            serde_json::json!({"cmd":"note_delete","note_id":"note-other"}),
            serde_json::json!({"cmd":"move_node","agent_id":"agent-other","x":1.0,"y":1.0}),
            serde_json::json!({"cmd":"set_agent_chain","workspace_id":"workspace-other","chain":["claude"]}),
            serde_json::json!({"cmd":"artifact_delete","artifact_id":"artifact-other"}),
            serde_json::json!({"cmd":"digest"}),
            serde_json::json!({"cmd":"pause_all","board_id":"main"}),
            serde_json::json!({"cmd":"resume_all","board_id":"main"}),
        ];

        for message in messages {
            let mut rx = orchestrator.subscribe_control();
            handle_client_msg(&message.to_string(), &state, &identity);
            match rx.try_recv() {
                Ok(ServerMsg::Error { message, .. }) => assert!(
                    message.contains("requires operator identity"),
                    "unexpected authorization response: {message}"
                ),
                other => panic!("expected operator authorization error, got {other:?}"),
            }
        }

        // A stale/unknown agent credential cannot spawn without a persisted
        // parent row to derive its board, workspace, account, and permission.
        let mut rx = orchestrator.subscribe_control();
        handle_client_msg(
            &serde_json::json!({"cmd":"spawn_agent","name":"unauthorized","command":"sh","cwd":"/tmp"}).to_string(),
            &state,
            &identity,
        );
        assert!(matches!(
            rx.try_recv(),
            Ok(ServerMsg::Error { message, .. }) if message.contains("live authenticated agent")
        ));

        assert_eq!(
            orchestrator.store.boards_snapshot().unwrap(),
            vec![("main".to_string(), "Main".to_string())]
        );
        assert!(orchestrator.store.all_notes().unwrap().is_empty());
    }

    #[test]
    fn operator_confirmation_messages_are_rejected_on_the_agent_socket() {
        let tmp = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(Store::open(&tmp.path().join("c.db")).unwrap());
        let orchestrator = Orchestrator::new(
            store,
            std::sync::Arc::new(crate::agent::AgentManager::new()),
            tmp.path().to_path_buf(),
            crate::orchestrate::tokio_task_spawner(),
        );
        let auth = ControlAuth::new("operator-token".to_string());
        let state = ControlSocketState {
            orchestrator: orchestrator.clone(),
            auth,
            ws_slots: new_control_ws_slots(),
        };
        let mut rx = orchestrator.subscribe_control();
        for msg in [
            serde_json::json!({"cmd":"confirm_destructive","agent_id":"a","action":"kill"}),
            serde_json::json!({"cmd":"approve_input","agent_id":"a"}),
            serde_json::json!({"cmd":"deny_input","agent_id":"a"}),
        ] {
            handle_client_msg(
                &serde_json::to_string(&msg).unwrap(),
                &state,
                &ControlIdentity::Operator,
            );
            match rx.try_recv() {
                Ok(ServerMsg::Error { message, .. }) => {
                    assert!(
                        message.contains("outside the native control socket scope"),
                        "unexpected error: {message}"
                    );
                }
                other => panic!("expected unsupported error, got {other:?}"),
            }
        }
    }

    #[test]
    fn pause_and_resume_successes_emit_neutral_notices() {
        let tmp = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(Store::open(&tmp.path().join("c.db")).unwrap());
        let orchestrator = Orchestrator::new(
            store,
            std::sync::Arc::new(crate::agent::AgentManager::new()),
            tmp.path().to_path_buf(),
            crate::orchestrate::tokio_task_spawner(),
        );
        let state = ControlSocketState {
            orchestrator: orchestrator.clone(),
            auth: ControlAuth::new("operator-token".to_string()),
            ws_slots: new_control_ws_slots(),
        };
        let mut rx = orchestrator.subscribe_control();

        for (cmd, expected) in [
            ("pause_all", "paused 0 agents"),
            ("resume_all", "resumed 0 agents"),
        ] {
            handle_client_msg(
                &serde_json::json!({"cmd": cmd, "board_id": "main"}).to_string(),
                &state,
                &ControlIdentity::Operator,
            );
            match rx.try_recv() {
                Ok(ServerMsg::Notice { message }) => assert_eq!(message, expected),
                other => panic!("expected neutral notice, got {other:?}"),
            }
        }
    }

    #[test]
    fn generated_tokens_are_64_hex_chars_and_unique() {
        let a = generate_token();
        let b = generate_token();
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn websocket_admission_releases_capacity_when_a_client_disconnects() {
        let slots = new_control_ws_slots_with_limits(1, 1, 1);
        let permit = try_control_ws_slot(&slots, ControlIdentity::Operator).unwrap();
        assert!(matches!(
            try_control_ws_slot(&slots, ControlIdentity::Operator),
            Err(StatusCode::SERVICE_UNAVAILABLE)
        ));
        drop(permit);
        assert!(try_control_ws_slot(&slots, ControlIdentity::Operator).is_ok());
    }

    #[test]
    fn one_agent_cannot_consume_other_agents_or_operator_socket_capacity() {
        let slots = new_control_ws_slots_with_limits(1, 2, 1);
        let agent = try_control_ws_slot(&slots, ControlIdentity::Agent("a".into())).unwrap();
        assert!(matches!(
            try_control_ws_slot(&slots, ControlIdentity::Agent("a".into())),
            Err(StatusCode::SERVICE_UNAVAILABLE)
        ));
        let other_agent = try_control_ws_slot(&slots, ControlIdentity::Agent("b".into())).unwrap();
        let operator = try_control_ws_slot(&slots, ControlIdentity::Operator).unwrap();
        drop(agent);
        assert!(try_control_ws_slot(&slots, ControlIdentity::Agent("a".into())).is_ok());
        drop((other_agent, operator));
    }
}
