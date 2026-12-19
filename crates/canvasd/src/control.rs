//! Transport plumbing and shared wire-shaped snapshots for the canvas control
//! protocol.
//!
//! The daemon serves the protocol from its own binary; the native shell serves
//! the orchestration subset from its embedded localhost server. Both sides use
//! these helpers so token generation/comparison, snapshot shape, and the
//! WebSocket framing contract cannot drift apart.

use crate::agent::{
    dirty_diff, dirty_entries, last_visible_line_for, sensitive_line, usage_for, worktree_branch,
    AgentManager,
};
use crate::connectors::service::{ConnectorService, SlackPostActor, SlackPostCommand};
use crate::orchestrate::{DelegateParams, Orchestrator, SpawnParams};
use crate::protocol::{self, ClientMsg, ServerMsg};
use crate::store::{self, Store};
use anyhow::Result;
use axum::{
    extract::{
        ws::{close_code, CloseFrame, Message, WebSocket},
        Query, State, WebSocketUpgrade,
    },
    http::StatusCode,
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
use std::time::{Duration, Instant};

const WS_CONTROL_BURST_MESSAGES: f64 = 120.0;
const WS_CONTROL_MESSAGES_PER_SECOND: f64 = 10.0;
const WS_CONTROL_BURST_BYTES: f64 = 8.0 * 1024.0 * 1024.0;
const WS_CONTROL_BYTES_PER_SECOND: f64 = 2.0 * 1024.0 * 1024.0;
const WS_PTY_BURST_BYTES: f64 = 8.0 * 1024.0 * 1024.0;
const WS_PTY_BYTES_PER_SECOND: f64 = 1024.0 * 1024.0;
const MAX_PREAUTH_WS_CLIENTS: usize = 8;

struct TokenBucket {
    tokens: f64,
    capacity: f64,
    refill_per_second: f64,
    last_refill: Instant,
}

impl TokenBucket {
    fn new(capacity: f64, refill_per_second: f64, now: Instant) -> Self {
        Self {
            tokens: capacity,
            capacity,
            refill_per_second,
            last_refill: now,
        }
    }

    fn take(&mut self, amount: f64, now: Instant) -> bool {
        self.refill(now);
        if self.tokens < amount {
            return false;
        }
        self.tokens -= amount;
        true
    }

    fn refill(&mut self, now: Instant) {
        let elapsed = now.duration_since(self.last_refill).as_secs_f64();
        self.tokens = (self.tokens + elapsed * self.refill_per_second).min(self.capacity);
        self.last_refill = now;
    }
}

/// Shared daemon-wide input quotas. Control commands and PTY data have
/// separate budgets so a large terminal paste cannot starve canvas actions,
/// while the full 8 MiB WebSocket frame cap remains available as a one-frame
/// burst. Sharing the buckets prevents additional authenticated sockets from
/// multiplying the process's input budget.
pub struct WsIngressLimiter {
    control_messages: TokenBucket,
    control_bytes: TokenBucket,
    pty_bytes: TokenBucket,
}

/// Cloneable handle used by every authenticated WebSocket in this daemon.
#[derive(Clone)]
pub struct SharedWsIngressLimiter(Arc<Mutex<WsIngressLimiter>>);

impl SharedWsIngressLimiter {
    pub fn new() -> Self {
        Self(Arc::new(Mutex::new(WsIngressLimiter::new())))
    }

    pub fn allow_control(&self, bytes: usize) -> bool {
        self.0
            .lock()
            .map(|mut limiter| limiter.allow_control(bytes))
            .unwrap_or(false)
    }

    pub fn allow_pty(&self, bytes: usize) -> bool {
        self.0
            .lock()
            .map(|mut limiter| limiter.allow_pty(bytes))
            .unwrap_or(false)
    }
}

impl Default for SharedWsIngressLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl WsIngressLimiter {
    pub fn new() -> Self {
        Self::at(Instant::now())
    }

    fn at(now: Instant) -> Self {
        Self {
            control_messages: TokenBucket::new(
                WS_CONTROL_BURST_MESSAGES,
                WS_CONTROL_MESSAGES_PER_SECOND,
                now,
            ),
            control_bytes: TokenBucket::new(
                WS_CONTROL_BURST_BYTES,
                WS_CONTROL_BYTES_PER_SECOND,
                now,
            ),
            pty_bytes: TokenBucket::new(WS_PTY_BURST_BYTES, WS_PTY_BYTES_PER_SECOND, now),
        }
    }

    pub fn allow_control(&mut self, bytes: usize) -> bool {
        self.allow_control_at(bytes, Instant::now())
    }

    pub fn allow_pty(&mut self, bytes: usize) -> bool {
        self.allow_pty_at(bytes, Instant::now())
    }

    fn allow_control_at(&mut self, bytes: usize, now: Instant) -> bool {
        self.control_messages.refill(now);
        self.control_bytes.refill(now);
        if self.control_messages.tokens < 1.0 || self.control_bytes.tokens < bytes as f64 {
            return false;
        }
        self.control_messages.tokens -= 1.0;
        self.control_bytes.tokens -= bytes as f64;
        true
    }

    fn allow_pty_at(&mut self, bytes: usize, now: Instant) -> bool {
        self.pty_bytes.take(bytes as f64, now)
    }
}

impl Default for WsIngressLimiter {
    fn default() -> Self {
        Self::new()
    }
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

/// What an authenticated credential may do on the wire. `Operator`
/// exercises every control command; `Observer` receives the snapshot and
/// event stream but may only send read-only commands
/// (`ClientMsg::is_mutation() == false`) and read-only REST calls.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenScope {
    Operator,
    Observer,
}

impl TokenScope {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Operator => "operator",
            Self::Observer => "observer",
        }
    }

    pub fn parse(scope: &str) -> Option<Self> {
        match scope {
            "operator" => Some(Self::Operator),
            "observer" => Some(Self::Observer),
            _ => None,
        }
    }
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
    agent_tokens: std::sync::Arc<Mutex<HashMap<String, (String, std::time::Instant)>>>,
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
        let mut tokens = self.agent_tokens.lock().unwrap();
        // A relaunch or reattach replaces the agent's credential. Keeping the
        // previous bearer token would let a dead or superseded shell keep
        // acting with the same identity.
        tokens.retain(|_, (mapped, _)| mapped != agent_id);
        tokens.insert(
            token.clone(),
            (agent_id.to_string(), std::time::Instant::now()),
        );
        token
    }

    pub fn revoke_agent(&self, agent_id: &str) {
        self.agent_tokens
            .lock()
            .unwrap()
            .retain(|_, (mapped, _)| mapped != agent_id);
    }

    /// Revoke only when the credential predates this process exit. A delayed
    /// exit watcher must not delete a replacement credential issued after the
    /// old PTY died and the operator restarted the same agent id.
    pub fn revoke_agent_exiting_at(&self, agent_id: &str, exited_at: std::time::Instant) {
        self.agent_tokens
            .lock()
            .unwrap()
            .retain(|_, (mapped, issued_at)| mapped != agent_id || *issued_at > exited_at);
    }

    pub fn identity(&self, token: &str) -> Option<ControlIdentity> {
        if token_eq(token, &self.operator_token) {
            return Some(ControlIdentity::Operator);
        }
        self.agent_tokens
            .lock()
            .unwrap()
            .get(token)
            .map(|(agent_id, _)| ControlIdentity::Agent(agent_id.clone()))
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
        account_id,
        model,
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
        account_id,
        model,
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
        max_runs,
        run_count,
        enabled,
        last_fired_at,
        _idle_quiet_secs,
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
        max_runs: max_runs.map(|v| v.max(0) as u32),
        run_count,
        enabled,
        last_fired_at,
    }
}

/// The repo's origin remote normalized to an https URL (None when the board
/// repo has no remote — e.g. a scratch dir). Shared by daemon and shell
/// snapshots; remotes may be proxies embedding the real host in the path, so
/// prefer the innermost github.com/… segment when one is present.
pub fn repo_url(repo_root: &Path) -> Option<String> {
    crate::git::command()
        .ok()?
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

fn canonical_path_string(path: &Path) -> String {
    std::fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .to_string()
}

fn worktree_repo_root(worktree: &Path) -> Option<std::path::PathBuf> {
    let mut root = std::path::PathBuf::new();
    let mut repo = None;
    for component in worktree.components() {
        if component.as_os_str() == ".canvas-worktrees" && !root.as_os_str().is_empty() {
            // A canvas checkout can itself be opened as the project. Use the
            // innermost marker: the repository is the checkout containing the
            // nested `.canvas-worktrees` directory, not the outer parent repo.
            repo = Some(root.clone());
        }
        root.push(component.as_os_str());
    }
    repo
}

/// Restore automation guardrails for a reattached agent after daemon/app
/// handover. Returns false when the agent was not launched by a correlated
/// automation occurrence.
pub fn restore_automation_guardrail(store: &Store, agents: &AgentManager, agent_id: &str) -> bool {
    // This helper is only called after a continuation spawned or a detached
    // shim was reattached. Restart may have made the occurrence interrupted,
    // or an earlier exit may already have closed it as ended; continuing the
    // same agent makes the newest one active again before its policy is read.
    if store.automation_continue_agent(agent_id).is_err() {
        return false;
    }
    let Ok(Some((idle_secs, on_approval))) = store.automation_guardrails_for_agent(agent_id) else {
        return false;
    };
    agents.set_automation(agent_id, idle_secs.max(0) as u64, on_approval == "deny");
    true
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
    let mut approvals = approvals;
    for (agent_id, line) in agents.acp_permission_lines() {
        approvals.entry(agent_id).or_insert(line);
    }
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
                let worktree_repo = wt
                    .as_ref()
                    .and_then(|worktree| worktree_repo_root(worktree))
                    .map(|repo| canonical_path_string(&repo));
                let (files, paths, path_details, branch) = wt
                    .as_ref()
                    .map(|w| {
                        let path_details = dirty_entries(w);
                        let paths = path_details
                            .iter()
                            .map(|entry| entry.path.clone())
                            .collect::<Vec<_>>();
                        (paths.len() as u32, paths, path_details, worktree_branch(w))
                    })
                    .unwrap_or_default();
                // A dead agent is resumable when everything its respawn
                // needs survived: a recorded worktree that still exists on
                // disk and the command it ran. An entry can outlive its
                // shell — it reports "exited" once the process is gone, so
                // only a still-running derived status blocks the resume.
                let running = live.get(&id).map(|s| *s != "exited").unwrap_or(false);
                let repo = store
                    .agent_repo(&id)
                    .ok()
                    .flatten()
                    .map(|repo| canonical_path_string(Path::new(&repo)))
                    .or(worktree_repo)
                    .unwrap_or_else(|| canonical_path_string(repo_root));
                let resumable = !running
                    && status == "exited"
                    && store
                        .agent_worktree_abs(&id, repo_root)
                        .ok()
                        .flatten()
                        .map(|w| w.is_dir())
                        .unwrap_or(false);
                protocol::SnapshotAgent {
                    paused: live.get(&id).copied() == Some("paused"),
                    status_source: live
                        .get(&id)
                        .copied()
                        .map(protocol::StatusSource::for_status)
                        .unwrap_or_default(),
                    status: live
                        .get(&id)
                        .copied()
                        .unwrap_or(status.as_str())
                        .to_string(),
                    agent_id: id.clone(),
                    name,
                    command,
                    worktree,
                    repo: Some(repo),
                    permission,
                    workspace_id,
                    board_id,
                    account_label: account_id.and_then(|a| acct_labels.get(&a).cloned()),
                    output_bytes,
                    usage: agents
                        .tail_text(&id)
                        .and_then(|tail| usage_for(agents.cli_kind(&id), &tail)),
                    files,
                    paths,
                    path_details,
                    branch,
                    resumable,
                    private: store.bot_run_has_agent(&id).unwrap_or(false),
                    session: store.agent_session(&id).ok().flatten(),
                }
            },
        )
        .collect();

    Ok(ServerMsg::Snapshot {
        features: snapshot_features(),
        canvas_id: store.canvas_id().to_string(),
        recovery_backup_file: store.recovery_backup_file(),
        boards: store
            .boards_snapshot()
            .unwrap_or_default()
            .into_iter()
            .map(|(board_id, name)| protocol::SnapshotBoard { board_id, name })
            .collect(),
        agents: snapshot_agents,
        coordinator_input_receipts: store
            .recent_coordinator_inputs()
            .unwrap_or_default()
            .into_iter()
            .map(|record| protocol::SnapshotCoordinatorInputReceipt {
                request_id: record.request_id,
                agent_id: record.agent_id,
                board_id: record.board_id,
                status: record.status,
            })
            .collect(),
        threads: store.threads_snapshot().unwrap_or_default(),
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
        acp_approvals: agents.acp_permission_snapshots(),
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
                |(
                    artifact_id,
                    board_id,
                    agent_id,
                    kind,
                    title,
                    path,
                    text,
                    created_at,
                    mime,
                    has_blob,
                )| {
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
                        mime,
                        has_blob,
                    }
                },
            )
            .collect(),
        plan_tasks: store.plan_tasks_snapshot().unwrap_or_default(),
        loops: store
            .loops_snapshot()
            .unwrap_or_default()
            .into_iter()
            .map(loop_to_snapshot)
            .collect(),
        repo_url,
        git_availability: crate::git::availability(),
        cli_identities: crate::detect::detect_cli_identities(crate::chain::KNOWN_CLIS),
        cli_availability: crate::chain::KNOWN_CLIS
            .iter()
            .map(|cli| (cli.to_string(), crate::paths::binary_on_path(cli)))
            .collect(),
    })
}

fn snapshot_features() -> Vec<String> {
    let mut features = vec![
        "vault_asset_ack".to_string(),
        "vault_write_ack".to_string(),
        "vault_write_conflict_check".to_string(),
        "vault_write_digest".to_string(),
        "vault_write_http".to_string(),
        "vault_read_http".to_string(),
        "vault_peek_digest".to_string(),
        "vault_file_changed".to_string(),
        "vault_create_exclusive".to_string(),
        "vault_mutation_ack".to_string(),
        "vault_list_result".to_string(),
        "memory_write_ack".to_string(),
        "memory_cards".to_string(),
        "approval_ack".to_string(),
        "status_source".to_string(),
        "coordinator_input_ack".to_string(),
        "coordinator_input_recovery".to_string(),
        "acp_prompt_input".to_string(),
        "acp_permission_bridge".to_string(),
        "plan_tasks".to_string(),
        "plan_task_launch".to_string(),
        "plan_task_dependency_edit".to_string(),
        "plan_task_dependency_cas".to_string(),
        "plan_task_visual_evidence".to_string(),
        "agent_threads".to_string(),
        "agent_thread_live".to_string(),
        "obsidian_bridge".to_string(),
        "git_ship".to_string(),
        "git_ship_paths".to_string(),
        "git_status_details".to_string(),
        "fork_output".to_string(),
        "conversation_fork".to_string(),
        "conversation_fork_before_seq".to_string(),
        "conversation_fork_checkpoint_event".to_string(),
        "bot_atomic_launch".to_string(),
        "bot_run_review_cancel".to_string(),
        "bot_runs_all_boards".to_string(),
        "web_preview_capture".to_string(),
    ];
    #[cfg(unix)]
    features.push("process_suspend".to_string());
    features
}

#[derive(Clone)]
struct ControlSocketState {
    orchestrator: Orchestrator,
    auth: ControlAuth,
    connector_service: Option<ConnectorService>,
    preauth_ws_clients: Arc<std::sync::atomic::AtomicUsize>,
}

/// RAII slot for one unauthenticated upgrade while it waits for the first
/// control frame. The count releases when the socket authenticates or closes.
struct PreauthWsClientGuard(Arc<std::sync::atomic::AtomicUsize>);

impl Drop for PreauthWsClientGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
}

fn try_acquire_preauth_ws_slot(
    counter: &Arc<std::sync::atomic::AtomicUsize>,
) -> Option<PreauthWsClientGuard> {
    use std::sync::atomic::Ordering;
    counter
        .try_update(Ordering::Acquire, Ordering::Relaxed, |n| {
            (n < MAX_PREAUTH_WS_CLIENTS).then_some(n + 1)
        })
        .ok()
        .map(|_| PreauthWsClientGuard(counter.clone()))
}

#[derive(Deserialize)]
struct WsQuery {
    /// Legacy upgrade-time credential; preferred clients authenticate with
    /// the first control frame so the token does not appear in URLs.
    token: Option<String>,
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
    router_with_connector_service(orchestrator, auth, None)
}

/// Router variant with connector operations enabled. The service is shared
/// with canvasd so native and daemon runtimes enforce identical grants,
/// secrets and audit privacy.
pub fn router_with_connector_service(
    orchestrator: Orchestrator,
    auth: ControlAuth,
    connector_service: Option<ConnectorService>,
) -> Router {
    {
        let control_events = orchestrator.control_sender();
        if let Err(error) = crate::acp_control::start_acp_control_plane(
            orchestrator.store.clone(),
            &orchestrator.agents,
            move |message| {
                let _ = control_events.send(message);
            },
        ) {
            tracing::warn!(%error, "ACP control plane unavailable");
        }
    }
    Router::new()
        .route("/ws", get(ws_handler))
        .with_state(ControlSocketState {
            orchestrator,
            auth,
            connector_service,
            preauth_ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        })
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(q): Query<WsQuery>,
    State(state): State<ControlSocketState>,
) -> impl IntoResponse {
    let mut preauth_slot = None;
    let identity = match q.token {
        Some(token) => {
            let Some(identity) = state.auth.identity(&token) else {
                return (StatusCode::UNAUTHORIZED, "invalid session token").into_response();
            };
            Some((identity, token))
        }
        None => {
            let Some(slot) = try_acquire_preauth_ws_slot(&state.preauth_ws_clients) else {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "too many unauthenticated websocket clients",
                )
                    .into_response();
            };
            preauth_slot = Some(slot);
            None
        }
    };
    ws.max_message_size(8 * 1024 * 1024)
        // Keep frame == message cap: some browsers (Firefox) send ws payloads
        // as a single frame, so a smaller frame cap rejects valid uploads.
        .max_frame_size(8 * 1024 * 1024)
        .on_upgrade(move |socket| handle_socket(socket, state, identity, preauth_slot))
}

/// Read the first-frame bootstrap credential. Board state is replayed only
/// after this succeeds, so an unauthenticated socket never observes the canvas.
async fn read_bootstrap_token(socket: &mut WebSocket) -> Option<String> {
    let msg = match tokio::time::timeout(Duration::from_secs(10), socket.recv()).await {
        Ok(Some(Ok(msg))) => msg,
        _ => return None,
    };
    match msg {
        Message::Text(text) => match serde_json::from_str::<ClientMsg>(&text) {
            Ok(ClientMsg::Authenticate { token }) => Some(token),
            _ => None,
        },
        _ => None,
    }
}

fn snapshot_for(state: &ControlSocketState, identity: &ControlIdentity) -> Result<ServerMsg> {
    let orchestrator = &state.orchestrator;
    let mut snapshot = snapshot_message(
        &orchestrator.store,
        &orchestrator.agents,
        &orchestrator.repo_root,
        repo_url(&orchestrator.repo_root),
        approval_lines(&orchestrator.pending_inputs),
    )?;
    if state.connector_service.is_some() {
        if let ServerMsg::Snapshot { features, .. } = &mut snapshot {
            features.push("connectors_slack_post".to_string());
            features.push("connectors_slack_grant_delete".to_string());
        }
    }
    if let ControlIdentity::Agent(caller) = identity {
        if let ServerMsg::Snapshot {
            plan_tasks,
            threads,
            acp_approvals,
            ..
        } = &mut snapshot
        {
            filter_plan_tasks_for_agent(&orchestrator.store, caller, plan_tasks);
            threads.clear();
            for request in acp_approvals.iter_mut() {
                request.detail = None;
            }
        }
    }
    Ok(snapshot)
}

async fn handle_socket(
    mut socket: WebSocket,
    state: ControlSocketState,
    preauthenticated: Option<(ControlIdentity, String)>,
    preauth_slot: Option<PreauthWsClientGuard>,
) {
    let (identity, token) = match preauthenticated {
        Some((identity, token)) => (identity, token),
        None => {
            let _preauth_slot = preauth_slot;
            let Some(token) = read_bootstrap_token(&mut socket).await else {
                let close = CloseFrame {
                    code: close_code::POLICY,
                    reason: "first control frame must authenticate".into(),
                };
                let _ = socket.send(Message::Close(Some(close))).await;
                return;
            };
            let Some(identity) = state.auth.identity(&token) else {
                let close = CloseFrame {
                    code: close_code::POLICY,
                    reason: "invalid session token".into(),
                };
                let _ = socket.send(Message::Close(Some(close))).await;
                return;
            };
            (identity, token)
        }
    };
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
    let mut ingress = WsIngressLimiter::new();
    let mut auth_recheck = tokio::time::interval(Duration::from_secs(2));
    loop {
        tokio::select! {
            _ = auth_recheck.tick() => {
                if state.auth.identity(&token) != Some(identity.clone()) {
                    let close = CloseFrame {
                        code: close_code::POLICY,
                        reason: "session token is no longer valid".into(),
                    };
                    let _ = sender.send(Message::Close(Some(close))).await;
                    break;
                }
            }
            control = control_rx.recv() => match control {
                Ok(mut msg) => {
                    if !connector_result_visible(&identity, &msg)
                        || !thread_result_visible(&identity, &msg)
                        || !plan_tasks_result_visible(&identity, &msg)
                    {
                        continue;
                    }
                    if matches!(identity, ControlIdentity::Agent(_)) {
                        if let ServerMsg::AcpPermissionNeeded { request } = &mut msg {
                            request.detail = None;
                        }
                    }
                    if let (ControlIdentity::Agent(caller), ServerMsg::PlanTasksChanged { tasks, .. }) =
                        (&identity, &mut msg)
                    {
                        filter_plan_tasks_for_agent(&state.orchestrator.store, caller, tasks);
                        if tasks.is_empty() {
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
                    // Revalidate before every mutation-shaped control frame:
                    // reissue/revocation replaces the bearer token, and an
                    // already-upgraded socket must not keep the old identity.
                    if state.auth.identity(&token) != Some(identity.clone()) {
                        let close = CloseFrame {
                            code: close_code::POLICY,
                            reason: "session token is no longer valid".into(),
                        };
                        let _ = sender.send(Message::Close(Some(close))).await;
                        break;
                    }
                    if !ingress.allow_control(text.len()) {
                        let close = CloseFrame {
                            code: close_code::POLICY,
                            reason: "control input rate exceeded".into(),
                        };
                        if sender.send(Message::Close(Some(close))).await.is_ok() {
                            let _ = tokio::time::timeout(Duration::from_millis(300), async {
                                while let Some(message) = receiver.next().await {
                                    match message {
                                        Ok(Message::Close(_)) | Err(_) => break,
                                        Ok(_) => continue,
                                    }
                                }
                            })
                            .await;
                        }
                        break;
                    }
                    handle_client_msg(&text, &state, &identity);
                }
                Some(Ok(Message::Binary(frame))) => {
                    if state.auth.identity(&token) != Some(identity.clone()) {
                        let close = CloseFrame {
                            code: close_code::POLICY,
                            reason: "session token is no longer valid".into(),
                        };
                        let _ = sender.send(Message::Close(Some(close))).await;
                        break;
                    }
                    if !ingress.allow_pty(frame.len()) {
                        let close = CloseFrame {
                            code: close_code::POLICY,
                            reason: "terminal input rate exceeded".into(),
                        };
                        if sender.send(Message::Close(Some(close))).await.is_ok() {
                            let _ = tokio::time::timeout(Duration::from_millis(300), async {
                                while let Some(message) = receiver.next().await {
                                    match message {
                                        Ok(Message::Close(_)) | Err(_) => break,
                                        Ok(_) => continue,
                                    }
                                }
                            })
                            .await;
                        }
                        break;
                    }
                    // Agent credentials never carry raw terminal input. Drop
                    // silently after charging quota: broadcasting an error per
                    // frame would amplify the flood the limiter exists to stop.
                    if matches!(identity, ControlIdentity::Agent(_)) {
                        continue;
                    }
                    // [id_len][agent_id][payload] — client typing into a PTY.
                    if let Some((id, payload)) = protocol::decode_pty_frame(&frame) {
                        let _ = state.orchestrator.gated_write(id, payload);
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

fn memory_cards_read(orchestrator: &Orchestrator, scope_id: String) -> Result<(), String> {
    validate_memory_scope(orchestrator, &scope_id)?;
    let cards = orchestrator
        .store
        .memory_cards_snapshot(&scope_id)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|(card_id, scope_id, category, title, content, targets)| {
            Ok(protocol::SnapshotMemoryCard {
                card_id,
                scope_id,
                category,
                title,
                content,
                targets: serde_json::from_str(&targets).map_err(|e| e.to_string())?,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    orchestrator.emit_control(ServerMsg::MemoryCards { scope_id, cards });
    Ok(())
}

fn memory_cards_write(
    orchestrator: &Orchestrator,
    scope_id: String,
    cards: Vec<protocol::SnapshotMemoryCard>,
) -> Result<(), String> {
    validate_memory_scope(orchestrator, &scope_id)?;
    let mut rows = Vec::with_capacity(cards.len());
    for card in cards {
        protocol::validate_memory_card(&card, &scope_id)?;
        let targets = serde_json::to_string(&card.targets).map_err(|e| e.to_string())?;
        rows.push((
            card.card_id,
            card.category,
            card.title,
            card.content,
            targets,
        ));
    }
    orchestrator
        .store
        .memory_cards_replace(&scope_id, &rows)
        .map_err(|e| e.to_string())?;
    memory_cards_read(orchestrator, scope_id)
}

fn validate_memory_scope(orchestrator: &Orchestrator, scope_id: &str) -> Result<(), String> {
    if scope_id == "main"
        || scope_id == "all"
        || orchestrator
            .store
            .workspace_repo(scope_id)
            .ok()
            .flatten()
            .is_some()
    {
        Ok(())
    } else {
        Err("unknown memory scope".into())
    }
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

fn digest(orchestrator: &Orchestrator, board_id: Option<&str>) {
    let board_id = board_id.unwrap_or("main");
    let rows = orchestrator.store.agents_snapshot().unwrap_or_default();
    let mut md = format!("# Session digest — {board_id}\n\n");
    for (id, name, command, _wt, status, _ws, _perm, agent_board, acct) in &rows {
        if agent_board.as_deref().unwrap_or("main") != board_id {
            continue;
        }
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
        let cli = orchestrator.agents.cli_kind(id);
        let lines: Vec<String> = tail
            .lines()
            .filter_map(|l| last_visible_line_for(cli, l))
            .filter(|l| !l.is_empty())
            .collect();
        for l in lines.iter().rev().take(6).rev() {
            md.push_str(&format!("    {l}\n"));
        }
        md.push('\n');
    }
    orchestrator.emit_control(ServerMsg::SessionDigest {
        board_id: board_id.to_string(),
        text: md,
    });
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

/// Connector replies are requester-oriented and can carry workspace metadata.
/// Operators receive all of them; agents receive only the result for the Slack
/// post they themselves requested. The daemon websocket applies the same rule.
fn connector_result_visible(identity: &ControlIdentity, msg: &ServerMsg) -> bool {
    let connector_event = matches!(
        msg,
        ServerMsg::ConnectorListResult { .. }
            | ServerMsg::SlackConnectResult { .. }
            | ServerMsg::ConnectorGrantResult { .. }
            | ServerMsg::SlackPostResult { .. }
    );
    if !connector_event {
        return true;
    }
    match identity {
        ControlIdentity::Operator => true,
        ControlIdentity::Agent(caller) => match msg {
            ServerMsg::SlackPostResult { agent_id, .. } => {
                agent_id.as_deref() == Some(caller.as_str())
            }
            _ => false,
        },
    }
}

fn connector_service(state: &ControlSocketState, cmd: &str) -> Option<ConnectorService> {
    let service = state.connector_service.clone();
    if service.is_none() {
        unsupported(&state.orchestrator, cmd);
    }
    service
}

fn connector_management_allowed(state: &ControlSocketState, identity: &ControlIdentity) -> bool {
    if matches!(identity, ControlIdentity::Operator) {
        return true;
    }
    state
        .orchestrator
        .emit_error(None, "connector management requires operator identity");
    false
}

/// Board/workspace scope a verified agent credential may observe in the
/// Plan-DAG. Board-local tasks are shared with every agent on that board;
/// workspace tasks stay inside their owning workspace.
pub fn agent_plan_scope(store: &Store, caller: &str) -> Option<(String, Option<String>)> {
    let parent = store.agent_record(caller).ok().flatten()?;
    Some((
        parent.7.as_deref().unwrap_or("main").to_string(),
        parent.5.clone(),
    ))
}

pub fn plan_task_visible_in_scope(
    task: &crate::store::tasks::PlanTask,
    board_id: &str,
    workspace_id: Option<&str>,
) -> bool {
    task.board_id == board_id
        && task
            .workspace_id
            .as_deref()
            .is_none_or(|workspace| Some(workspace) == workspace_id)
}

pub fn filter_plan_tasks_for_agent(
    store: &Store,
    caller: &str,
    tasks: &mut Vec<crate::store::tasks::PlanTask>,
) {
    if let Some((board_id, workspace_id)) = agent_plan_scope(store, caller) {
        tasks.retain(|task| plan_task_visible_in_scope(task, &board_id, workspace_id.as_deref()));
    } else {
        tasks.clear();
    }
}

/// Apply the same visibility rules to a direct `plan_tasks` RPC result.
/// Snapshots and broadcast events are filtered at the transport edge; without
/// this, a workspace-scoped agent could still enumerate other workspaces by
/// issuing `list`/`ready` itself.
pub fn filter_plan_task_data_for_agent(
    store: &Store,
    caller: &str,
    data: &mut crate::store::tasks::PlanTaskData,
) {
    filter_plan_tasks_for_agent(store, caller, &mut data.tasks);
    if let Some((board_id, workspace_id)) = agent_plan_scope(store, caller) {
        if data.detail.as_ref().is_some_and(|detail| {
            !plan_task_visible_in_scope(&detail.task, &board_id, workspace_id.as_deref())
        }) {
            data.detail = None;
        }
    } else {
        data.detail = None;
    }
    if data.detail.is_none() {
        data.artifacts.clear();
    }
}

fn thread_result_visible(identity: &ControlIdentity, msg: &ServerMsg) -> bool {
    !matches!(
        msg,
        ServerMsg::ThreadEvents { .. }
            | ServerMsg::ThreadCleared { .. }
            | ServerMsg::ThreadChanged { .. }
            | ServerMsg::SessionUpdated { .. }
    ) || matches!(identity, ControlIdentity::Operator)
}

fn plan_tasks_result_visible(identity: &ControlIdentity, msg: &ServerMsg) -> bool {
    let ServerMsg::PlanTasks { agent_id, .. } = msg else {
        return true;
    };
    match identity {
        ControlIdentity::Operator => true,
        ControlIdentity::Agent(caller) => agent_id.as_deref() == Some(caller.as_str()),
    }
}

/// Authorize and normalize one Plan-DAG action for an agent-bound control
/// credential. Operators are intentionally not handled here: this is the
/// least-privilege seam shared by the daemon transport and the native socket.
pub fn authorize_agent_plan_task(
    store: &Store,
    caller: &str,
    action: crate::store::tasks::PlanTaskAction,
) -> Result<crate::store::tasks::PlanTaskAction, String> {
    use crate::store::tasks::PlanTaskAction;

    let (parent_board, parent_workspace) = agent_plan_scope(store, caller)
        .ok_or_else(|| "authenticated agent is no longer registered".to_string())?;
    let board_error = || "task board does not match the authenticated agent".to_string();

    let scoped_board = match &action {
        PlanTaskAction::List { board_id, .. }
        | PlanTaskAction::Ready { board_id }
        | PlanTaskAction::Propose { board_id, .. }
        | PlanTaskAction::Batch { board_id, .. } => Some(board_id.as_str()),
        _ => None,
    };
    if scoped_board.is_some_and(|board| board != parent_board) {
        return Err(board_error());
    }

    match &action {
        PlanTaskAction::Propose {
            workspace_id,
            autonomy,
            ..
        } => {
            if workspace_id
                .as_ref()
                .is_some_and(|workspace| Some(workspace) != parent_workspace.as_ref())
            {
                return Err("task workspace does not match the authenticated agent".to_string());
            }
            if autonomy != "review" {
                return Err("task autonomy requires operator identity".to_string());
            }
        }
        PlanTaskAction::Batch { tasks, .. } => {
            if tasks.iter().any(|draft| {
                draft
                    .workspace_id
                    .as_ref()
                    .is_some_and(|workspace| Some(workspace) != parent_workspace.as_ref())
            }) {
                return Err("task workspace does not match the authenticated agent".to_string());
            }
            if tasks.iter().any(|draft| draft.autonomy != "review") {
                return Err("task autonomy requires operator identity".to_string());
            }
        }
        PlanTaskAction::Show { task_id }
        | PlanTaskAction::Start { task_id, .. }
        | PlanTaskAction::SetState { task_id, .. }
        | PlanTaskAction::SetAutonomy { task_id, .. }
        | PlanTaskAction::SetDependencies { task_id, .. }
        | PlanTaskAction::AddDependencies { task_id, .. }
        | PlanTaskAction::Note { task_id, .. }
        | PlanTaskAction::Ask { task_id, .. }
        | PlanTaskAction::Answer { task_id, .. }
        | PlanTaskAction::Finish { task_id, .. }
        | PlanTaskAction::Attach { task_id, .. } => {
            let detail = store
                .plan_task_detail(*task_id)
                .map_err(|error| error.to_string())?
                .ok_or_else(|| format!("task {task_id} does not exist"))?;
            if detail.task.board_id != parent_board {
                // Do not turn task ids into a cross-board existence oracle.
                return Err(format!("task {task_id} does not exist"));
            }
            if detail
                .task
                .workspace_id
                .as_ref()
                .is_some_and(|workspace| Some(workspace) != parent_workspace.as_ref())
            {
                return Err("task workspace does not match the authenticated agent".to_string());
            }
            match &action {
                PlanTaskAction::Show { .. } | PlanTaskAction::Start { .. } => {}
                PlanTaskAction::Note { .. }
                | PlanTaskAction::Ask { .. }
                | PlanTaskAction::Finish { .. }
                | PlanTaskAction::Attach { .. } => {
                    if detail.task.agent_id.as_deref() != Some(caller) {
                        return Err("task is not assigned to the authenticated agent".to_string());
                    }
                }
                PlanTaskAction::SetState { .. }
                | PlanTaskAction::SetAutonomy { .. }
                | PlanTaskAction::SetDependencies { .. }
                | PlanTaskAction::AddDependencies { .. }
                | PlanTaskAction::Answer { .. } => {
                    return Err(
                        "task review, dependency and autonomy decisions require operator identity"
                            .to_string(),
                    );
                }
                _ => unreachable!(),
            }
        }
        _ => {}
    }

    match action {
        PlanTaskAction::Start { task_id, .. } => {
            // A worker claiming work from its shell always claims it for itself;
            // it cannot start work in another agent's name.
            Ok(PlanTaskAction::Start {
                task_id,
                agent_id: Some(caller.to_string()),
            })
        }
        PlanTaskAction::Propose {
            board_id,
            title,
            brief,
            task_key,
            depends_on,
            workspace_id,
            priority,
            autonomy,
        } => Ok(PlanTaskAction::Propose {
            board_id,
            title,
            brief,
            task_key,
            depends_on,
            workspace_id: workspace_id.or(parent_workspace),
            priority,
            autonomy,
        }),
        PlanTaskAction::Batch { board_id, tasks } => Ok(PlanTaskAction::Batch {
            board_id,
            tasks: tasks
                .into_iter()
                .map(|mut draft| {
                    if draft.workspace_id.is_none() {
                        draft.workspace_id = parent_workspace.clone();
                    }
                    draft
                })
                .collect(),
        }),
        action => Ok(action),
    }
}

/// Build the broadcast board refresh for a successful Plan-DAG mutation.
/// Read-only actions return no detail/tasks and therefore produce no event.
pub fn plan_tasks_changed_event(
    store: &Store,
    data: &crate::store::tasks::PlanTaskData,
) -> Option<ServerMsg> {
    let board_id = data
        .detail
        .as_ref()
        .map(|detail| detail.task.board_id.clone())
        .or_else(|| data.tasks.first().map(|task| task.board_id.clone()))?;
    let tasks = store
        .plan_task_action(
            crate::store::tasks::PlanTaskAction::List {
                board_id: board_id.clone(),
                state: None,
                include_events: false,
            },
            "operator",
        )
        .ok()?
        .tasks;
    Some(ServerMsg::PlanTasksChanged { board_id, tasks })
}

fn slack_connect_result(
    request_id: String,
    outcome: Result<crate::store::connectors::ConnectorRecord, String>,
) -> ServerMsg {
    match outcome {
        Ok(connector) => ServerMsg::SlackConnectResult {
            request_id,
            success: true,
            connector: Some(connector),
            error: None,
        },
        Err(error) => ServerMsg::SlackConnectResult {
            request_id,
            success: false,
            connector: None,
            error: Some(error),
        },
    }
}

fn connector_grant_result(
    request_id: String,
    outcome: Result<crate::store::connectors::ConnectorGrant, String>,
) -> ServerMsg {
    match outcome {
        Ok(grant) => ServerMsg::ConnectorGrantResult {
            request_id,
            success: true,
            grant: Some(grant),
            error: None,
        },
        Err(error) => ServerMsg::ConnectorGrantResult {
            request_id,
            success: false,
            grant: None,
            error: Some(error),
        },
    }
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

    // Agent credentials are self-orchestration tokens, not ambient operator
    // board power. Keep this surface aligned with the daemon: children may
    // spawn/delegate/report artifacts and use explicitly granted connectors,
    // while board mutation and connector administration remain operator-only.
    if let ControlIdentity::Agent(_) = identity {
        let allowed = matches!(
            msg,
            ClientMsg::SpawnAgent { .. }
                | ClientMsg::Delegate { .. }
                | ClientMsg::ArtifactCreate { .. }
                | ClientMsg::SlackPost { .. }
                | ClientMsg::PlanTasks { .. }
                | ClientMsg::CoordinatorInput(_)
        );
        if !allowed {
            orchestrator.emit_error(None, "control command requires operator identity");
            return;
        }
    }

    match msg {
        ClientMsg::Authenticate { .. } => {
            orchestrator.emit_error(None, "socket is already authenticated");
        }
        ClientMsg::Bots { .. } => unsupported(orchestrator, "bots"),
        ClientMsg::TaskBranches { .. } => unsupported(orchestrator, "task_branches"),
        ClientMsg::PlanTasks { request_id, action } => {
            let mutating = action.is_mutation();
            let actor = match identity {
                ControlIdentity::Operator => "operator".to_string(),
                ControlIdentity::Agent(agent) => format!("agent:{agent}"),
            };
            let response_agent_id = match identity {
                ControlIdentity::Operator => None,
                ControlIdentity::Agent(agent) => Some(agent.clone()),
            };
            let outcome = (|| -> Result<crate::store::tasks::PlanTaskData, String> {
                let action = if let ControlIdentity::Agent(caller) = identity {
                    authorize_agent_plan_task(&orchestrator.store, caller, action)?
                } else {
                    action
                };
                let mut data = orchestrator
                    .store
                    .plan_task_action(action, &actor)
                    .map_err(|error| error.to_string())?;
                if let ControlIdentity::Agent(caller) = identity {
                    filter_plan_task_data_for_agent(&orchestrator.store, caller, &mut data);
                }
                Ok(data)
            })();
            let response = match outcome {
                Ok(data) => ServerMsg::PlanTasks {
                    request_id,
                    agent_id: response_agent_id.clone(),
                    data: Some(data),
                    error: None,
                },
                Err(error) => ServerMsg::PlanTasks {
                    request_id,
                    agent_id: response_agent_id,
                    data: None,
                    error: Some(error),
                },
            };
            let changed = if mutating {
                match &response {
                    ServerMsg::PlanTasks {
                        data: Some(data), ..
                    } => plan_tasks_changed_event(&orchestrator.store, data),
                    _ => None,
                }
            } else {
                None
            };
            let artifacts = match &response {
                ServerMsg::PlanTasks {
                    data: Some(data), ..
                } => data.artifacts.clone(),
                _ => Vec::new(),
            };
            orchestrator.emit_control(response);
            for artifact in artifacts {
                orchestrator.emit_control(ServerMsg::ArtifactCreated { artifact });
            }
            if let Some(event) = changed {
                orchestrator.emit_control(event);
            }
        }
        ClientMsg::SpawnAgent {
            base_ref,
            name,
            command,
            cwd,
            workspace_id,
            permission,
            board_id,
            account_id,
            initial_input,
            bot_task_id,
            bot,
            bot_ticket,
            plan_task_id,
        } => {
            let mut params = SpawnParams {
                base_ref,
                name,
                command,
                cwd,
                workspace_id,
                permission,
                board_id,
                account_id,
                initial_input,
                plan_task_id,
                bot_task_id,
                bot,
                bot_ticket,
                chain_override: None,
                bot_reservation_trusted: matches!(identity, ControlIdentity::Operator),
            };
            if let ControlIdentity::Agent(caller) = identity {
                // A child can never climb above the authenticated caller or
                // move itself into another board/account by spawning. These
                // are the same pins canvasd applies to agent-authenticated
                // spawn frames; native and daemon connectors both rely on the
                // resulting rows for board-scoped grant matching.
                let Some(parent) = orchestrator.store.agent_record(caller).ok().flatten() else {
                    orchestrator.emit_error(
                        Some(caller.clone()),
                        "authenticated agent is no longer registered",
                    );
                    return;
                };
                let parent_board = parent.7.as_deref().unwrap_or("main");
                let mut rejection = None;
                if params.bot.is_some() {
                    rejection = Some("bot launches require operator identity".to_string());
                } else if params.plan_task_id.is_some() {
                    rejection = Some("plan task launches require operator identity".to_string());
                } else if params.base_ref.is_some() {
                    rejection = Some("spawn base refs require operator identity".to_string());
                } else if params
                    .board_id
                    .as_deref()
                    .is_some_and(|id| id != parent_board)
                {
                    rejection =
                        Some("spawn board does not match the authenticated agent".to_string());
                } else if params
                    .account_id
                    .as_deref()
                    .is_some_and(|id| Some(id) != parent.8.as_deref())
                {
                    rejection =
                        Some("spawn account does not match the authenticated agent".to_string());
                }
                if let Some(message) = rejection {
                    orchestrator.emit_error(Some(caller.clone()), message);
                    return;
                }
                params.board_id = Some(parent_board.to_string());
                if params.account_id.is_none() {
                    params.account_id = parent.8.clone();
                }
                // Bot reservations are operator-owned launch state. Even when
                // a child knows a reservation id it must not claim that bot's
                // identity or connector grants through its own spawn.
                params.bot_task_id = None;
                params.bot = None;
                params.bot_ticket = None;
                let requested = protocol::normalize_permission(params.permission.as_deref());
                params.permission =
                    Some(protocol::clamp_to_parent(requested, Some(parent.6.as_str())).to_string());
            }
            report(
                orchestrator,
                orchestrator.spawn_node(params).map(|_| ()),
                None,
            )
        }
        ClientMsg::ResumeAgent { agent_id } => {
            if matches!(identity, ControlIdentity::Agent(_)) {
                orchestrator.emit_error(Some(agent_id), "resume_agent requires operator identity");
            } else if let Err(error) = orchestrator.resume_existing_agent(&agent_id) {
                orchestrator.emit_error(Some(agent_id), error);
            }
        }
        ClientMsg::FreshAgentSession { agent_id } => {
            if matches!(identity, ControlIdentity::Agent(_)) {
                orchestrator.emit_error(
                    Some(agent_id),
                    "fresh_agent_session requires operator identity",
                );
            } else if let Err(error) = orchestrator.fresh_agent_session(&agent_id) {
                orchestrator.emit_error(Some(agent_id), error);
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
            request_id,
        } => {
            let caller_matches = match identity {
                ControlIdentity::Operator => true,
                ControlIdentity::Agent(caller) => caller == &from,
            };
            if !caller_matches {
                if let Some(request_id) = request_id {
                    orchestrator.emit_control(ServerMsg::DelegationRejected {
                        request_id,
                        from,
                        name,
                        message: "delegate parent does not match the authenticated agent".into(),
                    });
                } else {
                    orchestrator.emit_error(
                        None,
                        "delegate parent does not match the authenticated agent",
                    );
                }
            } else {
                let rejected_name = name.clone();
                let rejected_from = from.clone();
                let rejected_request_id = request_id.clone();
                let result = orchestrator.delegate(DelegateParams {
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
                    request_id,
                    allow_unpersisted_parent: matches!(identity, ControlIdentity::Operator),
                });
                if let Err(message) = result {
                    if let Some(request_id) = rejected_request_id {
                        orchestrator.emit_control(ServerMsg::DelegationRejected {
                            request_id,
                            from: rejected_from,
                            name: rejected_name,
                            message,
                        });
                    } else {
                        orchestrator.emit_error(None, message);
                    }
                }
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
                    None,
                    "artifact agent does not match the authenticated agent",
                );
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
            artifact_delete(orchestrator, artifact_id),
            None,
        ),
        ClientMsg::CreateBoard { name } => report(
            orchestrator,
            create_board(orchestrator, name).map(|_| ()),
            None,
        ),
        ClientMsg::MoveToBoard { node_id, board_id } => report(
            orchestrator,
            move_to_board(orchestrator, node_id, board_id),
            None,
        ),
        ClientMsg::RenameNode { node_id, name } => {
            report(orchestrator, rename_node(orchestrator, node_id, name), None)
        }
        ClientMsg::RenameBoard { board_id, name } => report(
            orchestrator,
            rename_board(orchestrator, board_id, name),
            None,
        ),
        ClientMsg::DeleteBoard { board_id } => {
            report(orchestrator, delete_board(orchestrator, board_id), None)
        }
        ClientMsg::DeleteDelegation { edge_id } => {
            report(orchestrator, delete_delegation(orchestrator, edge_id), None)
        }
        ClientMsg::NoteUpsert {
            note_id,
            board_id,
            col,
            text,
            pos,
            due,
        } => report(
            orchestrator,
            note_upsert(orchestrator, note_id, board_id, col, text, pos, due),
            None,
        ),
        ClientMsg::NoteDelete { note_id } => {
            report(orchestrator, note_delete(orchestrator, note_id), None)
        }
        ClientMsg::SetPermission {
            agent_id,
            permission,
        } => {
            if matches!(identity, ControlIdentity::Agent(_)) {
                // Permission is the caller's security ceiling; letting an
                // agent raise it would make spawn/delegation clamping useless.
                orchestrator
                    .emit_error(Some(agent_id), "set_permission requires operator identity");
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
        } => report(
            orchestrator,
            orchestrator
                .store
                .set_workspace_chain(&workspace_id, &chain)
                .map_err(|e| e.to_string()),
            None,
        ),
        ClientMsg::PtyInput { agent_id, data } => {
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
        ClientMsg::CoordinatorInput(request) => {
            let receipt = if matches!(identity, ControlIdentity::Operator) {
                orchestrator.coordinator_input(&request)
            } else {
                protocol::CoordinatorInputReceipt::rejected(
                    "Coordinator input requires operator identity.",
                )
            };
            orchestrator.emit_control(receipt.for_request(request));
        }
        ClientMsg::PtyResize {
            agent_id,
            cols,
            rows,
            request_id,
        } => {
            let id = agent_id.clone();
            match orchestrator.agents.resize(&agent_id, cols, rows) {
                Ok(()) => {
                    if let Some(request_id) = request_id {
                        orchestrator.emit_control(ServerMsg::PtyResized {
                            agent_id: id,
                            request_id,
                        });
                    }
                }
                Err(error) => orchestrator.emit_error(Some(id), error.to_string()),
            }
        }
        ClientMsg::KillAgent { agent_id } => {
            orchestrator.emit_error(Some(agent_id), "kill requires confirm_destructive")
        }
        // Operator confirmations must be a human gesture on the native UI,
        // never something a token-bearing agent can perform for itself or for
        // another terminal. Kill already requires this command, so both sides
        // of the destructive/approval surface stay unavailable here.
        ClientMsg::ConfirmDestructive { .. } => unsupported(orchestrator, "confirm_destructive"),
        ClientMsg::ApproveInput { .. } => unsupported(orchestrator, "approve_input"),
        ClientMsg::DenyInput { .. } => unsupported(orchestrator, "deny_input"),
        ClientMsg::DecideAcpPermission { .. } => unsupported(orchestrator, "decide_acp_permission"),
        ClientMsg::CancelAcpPermission { .. } => unsupported(orchestrator, "cancel_acp_permission"),
        ClientMsg::MoveNode { agent_id, x, y } => report(
            orchestrator,
            orchestrator
                .store
                .save_node_position(&agent_id, x, y)
                .map_err(|e| e.to_string()),
            None,
        ),
        ClientMsg::MemoryRead { node_id } => memory_read(orchestrator, node_id),
        ClientMsg::MemoryWrite {
            node_id,
            text,
            request_id,
        } => {
            let result = memory_write(orchestrator, node_id.clone(), text);
            if let Some(request_id) = request_id {
                let (success, error) = match result {
                    Ok(()) => (true, None),
                    Err(error) => (false, Some(error)),
                };
                orchestrator.emit_control(ServerMsg::MemoryWriteResult {
                    request_id,
                    node_id,
                    success,
                    error,
                });
            } else {
                report(orchestrator, result, None);
            }
        }
        // Respawning is an operator gesture: a token-bearing agent could
        // otherwise relaunch a more-privileged exited session and inherit
        // work it was never cleared to touch.
        ClientMsg::RespawnAgent { agent_id } => {
            if matches!(identity, ControlIdentity::Agent(_)) {
                unsupported(orchestrator, "respawn_agent")
            } else {
                let id = agent_id.clone();
                report(orchestrator, orchestrator.respawn(&agent_id), Some(id))
            }
        }
        ClientMsg::MemoryCardsRead { scope_id } => {
            if matches!(identity, ControlIdentity::Agent(_)) {
                orchestrator.emit_error(None, "memory_cards_read requires operator identity");
            } else {
                report(
                    orchestrator,
                    memory_cards_read(orchestrator, scope_id),
                    None,
                )
            }
        }
        ClientMsg::MemoryCardsWrite {
            scope_id,
            cards,
            request_id,
        } => {
            if matches!(identity, ControlIdentity::Agent(_)) {
                orchestrator.emit_error(None, "memory_cards_write requires operator identity");
            } else {
                let result = memory_cards_write(orchestrator, scope_id.clone(), cards);
                if let Some(request_id) = request_id {
                    let (success, error) = match result {
                        Ok(()) => (true, None),
                        Err(error) => (false, Some(error)),
                    };
                    orchestrator.emit_control(ServerMsg::MemoryCardsWriteResult {
                        request_id,
                        scope_id,
                        success,
                        error,
                    });
                } else {
                    report(orchestrator, result, None);
                }
            }
        }
        ClientMsg::Transcript { agent_id } => {
            let id = agent_id.clone();
            report(orchestrator, transcript(orchestrator, agent_id), Some(id))
        }
        ClientMsg::ThreadEventsRead {
            request_id,
            agent_id,
            after_seq,
            limit,
            thread_id,
            tail,
        } => {
            let result = if tail {
                orchestrator.store.thread_events_tail_scoped(
                    &agent_id,
                    thread_id.as_deref(),
                    limit.unwrap_or(200),
                )
            } else {
                orchestrator.store.thread_events_scoped(
                    &agent_id,
                    thread_id.as_deref(),
                    after_seq,
                    limit.unwrap_or(200),
                )
            };
            let response = match result {
                Ok(data) => ServerMsg::ThreadEvents {
                    request_id,
                    agent_id,
                    data: Some(data),
                    error: None,
                },
                Err(error) => ServerMsg::ThreadEvents {
                    request_id,
                    agent_id,
                    data: None,
                    error: Some(error.to_string()),
                },
            };
            orchestrator.emit_control(response);
        }
        ClientMsg::ThreadClear {
            request_id,
            agent_id,
        } => {
            let thread_agent_id = agent_id.clone();
            let response = match orchestrator.store.clear_thread_events(&agent_id) {
                Ok(Some(deleted)) => ServerMsg::ThreadCleared {
                    request_id,
                    agent_id,
                    deleted,
                    error: None,
                },
                Ok(None) => ServerMsg::ThreadCleared {
                    request_id,
                    agent_id,
                    deleted: 0,
                    error: Some("conversation thread not found".into()),
                },
                Err(error) => ServerMsg::ThreadCleared {
                    request_id,
                    agent_id,
                    deleted: 0,
                    error: Some(error.to_string()),
                },
            };
            let cleared = matches!(&response, ServerMsg::ThreadCleared { error: None, deleted, .. } if *deleted > 0);
            orchestrator.emit_control(response);
            if cleared {
                orchestrator.emit_control(ServerMsg::ThreadChanged {
                    agent_id: thread_agent_id,
                });
            }
        }
        ClientMsg::DiffDetail { agent_id } => {
            let id = agent_id.clone();
            report(orchestrator, diff_detail(orchestrator, agent_id), Some(id))
        }
        ClientMsg::Digest { board_id } => digest(orchestrator, board_id.as_deref()),
        ClientMsg::PauseAgent { agent_id } => {
            if matches!(identity, ControlIdentity::Agent(_)) {
                orchestrator.emit_error(Some(agent_id), "pause_agent requires operator identity");
            } else {
                match orchestrator
                    .agents
                    .suspend_many(std::slice::from_ref(&agent_id))
                {
                    Ok(affected) => orchestrator.emit_control(ServerMsg::AgentControlResult {
                        agent_id: Some(agent_id),
                        action: "paused".into(),
                        affected,
                    }),
                    Err(error) => orchestrator.emit_error(Some(agent_id), error),
                }
            }
        }
        ClientMsg::ContinueAgent { agent_id } => {
            if matches!(identity, ControlIdentity::Agent(_)) {
                orchestrator
                    .emit_error(Some(agent_id), "continue_agent requires operator identity");
            } else {
                match orchestrator
                    .agents
                    .resume_many(std::slice::from_ref(&agent_id))
                {
                    Ok(affected) => orchestrator.emit_control(ServerMsg::AgentControlResult {
                        agent_id: Some(agent_id),
                        action: "resumed".into(),
                        affected,
                    }),
                    Err(error) => orchestrator.emit_error(Some(agent_id), error),
                }
            }
        }
        ClientMsg::PauseAll { board_id } => {
            if matches!(identity, ControlIdentity::Agent(_)) {
                orchestrator.emit_error(None, "pause_all requires operator identity");
            } else {
                let board = board_id.unwrap_or_else(|| "main".to_string());
                let result = orchestrator
                    .agents
                    .suspend_many(&live_targets(orchestrator, &board));
                match result {
                    Ok(n) => {
                        orchestrator.emit_control(ServerMsg::AgentProcessesPaused { count: n })
                    }
                    Err(error) => orchestrator.emit_error(None, error),
                }
            }
        }
        ClientMsg::ResumeAll { board_id } => {
            if matches!(identity, ControlIdentity::Agent(_)) {
                orchestrator.emit_error(None, "resume_all requires operator identity");
            } else {
                let board = board_id.unwrap_or_else(|| "main".to_string());
                let result = orchestrator
                    .agents
                    .resume_many(&live_targets(orchestrator, &board));
                match result {
                    Ok(n) => {
                        orchestrator.emit_control(ServerMsg::AgentProcessesResumed { count: n })
                    }
                    Err(error) => orchestrator.emit_error(None, error),
                }
            }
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
        ClientMsg::ObsidianBridgeInstall { .. } => {
            unsupported(orchestrator, "obsidian_bridge_install")
        }
        ClientMsg::ObsidianBridgeStatus { .. } => {
            unsupported(orchestrator, "obsidian_bridge_status")
        }
        ClientMsg::ObsidianBridgeCommand { .. } => {
            unsupported(orchestrator, "obsidian_bridge_command")
        }
        ClientMsg::GitPush { .. } => unsupported(orchestrator, "git_push"),
        ClientMsg::GitShip { .. } => unsupported(orchestrator, "git_ship"),
        ClientMsg::ForkOutput { .. } => unsupported(orchestrator, "fork_output"),
        ClientMsg::ForkConversation { .. } => unsupported(orchestrator, "fork_conversation"),
        ClientMsg::WebPreviewCapture { .. } => unsupported(orchestrator, "web_preview_capture"),
        ClientMsg::StudioDoc { .. } => unsupported(orchestrator, "studio_doc"),
        ClientMsg::CreateAccount { .. } => unsupported(orchestrator, "create_account"),
        ClientMsg::DeleteAccount { .. } => unsupported(orchestrator, "delete_account"),
        ClientMsg::CreateAutomation { .. } => unsupported(orchestrator, "create_automation"),
        ClientMsg::RunAutomation { .. } => unsupported(orchestrator, "run_automation"),
        ClientMsg::DeleteAutomation { .. } => unsupported(orchestrator, "delete_automation"),
        ClientMsg::SetAutomationEnabled { .. } => {
            unsupported(orchestrator, "set_automation_enabled")
        }
        ClientMsg::CreateLoop { .. } => unsupported(orchestrator, "create_loop"),
        ClientMsg::DeleteLoop { .. } => unsupported(orchestrator, "delete_loop"),
        ClientMsg::SetLoopEnabled { .. } => unsupported(orchestrator, "set_loop_enabled"),
        ClientMsg::RunLoop { .. } => unsupported(orchestrator, "run_loop"),
        ClientMsg::ConnectorList {
            request_id,
            board_id,
        } => {
            if !connector_management_allowed(state, identity) {
                return;
            }
            let Some(service) = connector_service(state, "connector_list") else {
                return;
            };
            let board_id = board_id.unwrap_or_else(|| "main".to_string());
            let (connectors, grants, audit, error) = match service.inventory(&board_id) {
                Ok((connectors, grants, audit)) => (connectors, grants, audit, None),
                Err(error) => (vec![], vec![], vec![], Some(error)),
            };
            orchestrator.emit_control(ServerMsg::ConnectorListResult {
                request_id,
                board_id,
                connectors,
                grants,
                audit,
                error,
            });
        }
        ClientMsg::SlackConnect {
            request_id,
            label,
            token,
            board_id,
        } => {
            if !connector_management_allowed(state, identity) {
                return;
            }
            let Some(service) = connector_service(state, "slack_connect") else {
                return;
            };
            let worker_orchestrator = orchestrator.clone();
            std::thread::spawn(move || {
                let outcome = service.connect_slack(&label, &token, board_id);
                worker_orchestrator.emit_control(slack_connect_result(request_id, outcome));
            });
        }
        ClientMsg::SlackDisconnect {
            request_id,
            connector_id,
            board_id,
        } => {
            if !connector_management_allowed(state, identity) {
                return;
            }
            let Some(service) = connector_service(state, "slack_disconnect") else {
                return;
            };
            let outcome = service.disconnect_slack(&connector_id, board_id);
            orchestrator.emit_control(slack_connect_result(request_id, outcome));
        }
        ClientMsg::SlackGrantCreate {
            request_id,
            connector_id,
            channel,
            holder_kind,
            holder_id,
            board_id,
            mode,
        } => {
            if !connector_management_allowed(state, identity) {
                return;
            }
            let Some(service) = connector_service(state, "slack_grant_create") else {
                return;
            };
            let outcome = service.create_slack_grant(
                &connector_id,
                &channel,
                holder_kind,
                holder_id,
                board_id,
                mode,
            );
            orchestrator.emit_control(connector_grant_result(request_id, outcome));
        }
        ClientMsg::SlackGrantSetEnabled {
            request_id,
            grant_id,
            enabled,
        } => {
            if !connector_management_allowed(state, identity) {
                return;
            }
            let Some(service) = connector_service(state, "slack_grant_set_enabled") else {
                return;
            };
            let outcome = service.set_slack_grant_enabled(&grant_id, enabled);
            orchestrator.emit_control(connector_grant_result(request_id, outcome));
        }
        ClientMsg::SlackGrantDelete {
            request_id,
            grant_id,
        } => {
            if !connector_management_allowed(state, identity) {
                return;
            }
            let Some(service) = connector_service(state, "slack_grant_delete") else {
                return;
            };
            let outcome = service.delete_slack_grant(&grant_id);
            orchestrator.emit_control(connector_grant_result(request_id, outcome));
        }
        ClientMsg::SlackPost {
            request_id,
            connector_id,
            channel,
            text,
            board_id,
        } => {
            let Some(service) = connector_service(state, "slack_post") else {
                return;
            };
            let actor = match identity {
                ControlIdentity::Operator => SlackPostActor::Operator,
                ControlIdentity::Agent(agent_id) => SlackPostActor::Agent(agent_id.clone()),
            };
            let prepared = match service.prepare_slack_post(SlackPostCommand {
                connector_id,
                channel,
                text,
                board_id,
                actor,
            }) {
                Ok(prepared) => prepared,
                Err(failure) => {
                    orchestrator.emit_control(ServerMsg::SlackPostResult {
                        request_id,
                        success: false,
                        connector_id: failure.connector_id,
                        channel: failure.channel,
                        ts: None,
                        agent_id: failure.agent_id,
                        error: Some(failure.message),
                    });
                    return;
                }
            };
            let worker_orchestrator = orchestrator.clone();
            std::thread::spawn(move || {
                let outcome = service.perform_slack_post(prepared);
                let msg = match outcome {
                    Ok(success) => ServerMsg::SlackPostResult {
                        request_id,
                        success: true,
                        connector_id: Some(success.connector_id),
                        channel: success.channel,
                        ts: Some(success.ts),
                        agent_id: success.agent_id,
                        error: None,
                    },
                    Err(failure) => ServerMsg::SlackPostResult {
                        request_id,
                        success: false,
                        connector_id: failure.connector_id,
                        channel: failure.channel,
                        ts: None,
                        agent_id: failure.agent_id,
                        error: Some(failure.message),
                    },
                };
                worker_orchestrator.emit_control(msg);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn snapshot_advertises_process_suspend_only_on_supported_platforms() {
        assert_eq!(
            snapshot_features()
                .iter()
                .any(|feature| feature == "process_suspend"),
            cfg!(unix)
        );
    }

    #[test]
    fn thread_results_are_visible_only_to_operators() {
        let msg = ServerMsg::ThreadCleared {
            request_id: "read".into(),
            agent_id: "agent-1".into(),
            deleted: 2,
            error: None,
        };
        assert!(thread_result_visible(&ControlIdentity::Operator, &msg));
        assert!(!thread_result_visible(
            &ControlIdentity::Agent("agent-1".into()),
            &msg
        ));
        let changed = ServerMsg::ThreadChanged {
            agent_id: "agent-1".into(),
        };
        assert!(thread_result_visible(&ControlIdentity::Operator, &changed));
        assert!(!thread_result_visible(
            &ControlIdentity::Agent("agent-1".into()),
            &changed
        ));
        let session_updated = ServerMsg::SessionUpdated {
            agent_id: "agent-1".into(),
            session: crate::cli_session::prepare_session("acp:fixture-acp")
                .unwrap()
                .descriptor,
        };
        assert!(thread_result_visible(
            &ControlIdentity::Operator,
            &session_updated
        ));
        assert!(!thread_result_visible(
            &ControlIdentity::Agent("agent-1".into()),
            &session_updated
        ));
    }

    #[test]
    fn connector_results_are_visible_only_to_operators_and_the_requesting_agent() {
        let list = ServerMsg::ConnectorListResult {
            request_id: "c1".into(),
            board_id: "main".into(),
            connectors: vec![],
            grants: vec![],
            audit: vec![],
            error: None,
        };
        assert!(connector_result_visible(&ControlIdentity::Operator, &list));
        assert!(!connector_result_visible(
            &ControlIdentity::Agent("agent-1".into()),
            &list
        ));

        let post = ServerMsg::SlackPostResult {
            request_id: "p1".into(),
            success: true,
            connector_id: Some("slack:T1".into()),
            channel: "C0123456789".into(),
            ts: Some("1".into()),
            agent_id: Some("agent-1".into()),
            error: None,
        };
        assert!(connector_result_visible(
            &ControlIdentity::Agent("agent-1".into()),
            &post
        ));
        assert!(!connector_result_visible(
            &ControlIdentity::Agent("agent-2".into()),
            &post
        ));
    }

    #[test]
    fn snapshot_advertises_plan_task_launch() {
        assert!(snapshot_features()
            .iter()
            .any(|feature| feature == "plan_task_launch"));
        assert!(snapshot_features()
            .iter()
            .any(|feature| feature == "plan_task_dependency_edit"));
        assert!(snapshot_features()
            .iter()
            .any(|feature| feature == "plan_task_dependency_cas"));
    }

    #[test]
    fn snapshot_advertises_git_status_details() {
        assert!(snapshot_features()
            .iter()
            .any(|feature| feature == "git_status_details"));
    }

    #[test]
    fn snapshot_advertises_vault_conflict_protection() {
        assert!(snapshot_features()
            .iter()
            .any(|feature| feature == "vault_write_conflict_check"));
        assert!(snapshot_features()
            .iter()
            .any(|feature| feature == "vault_create_exclusive"));
        assert!(snapshot_features()
            .iter()
            .any(|feature| feature == "vault_write_digest"));
        assert!(snapshot_features()
            .iter()
            .any(|feature| feature == "vault_write_http"));
    }

    #[test]
    fn preauth_websocket_slots_cap_and_release() {
        let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut slots = Vec::new();
        for _ in 0..MAX_PREAUTH_WS_CLIENTS {
            slots.push(try_acquire_preauth_ws_slot(&counter).unwrap());
        }
        assert!(try_acquire_preauth_ws_slot(&counter).is_none());
        drop(slots.pop());
        assert!(try_acquire_preauth_ws_slot(&counter).is_some());
    }

    #[test]
    fn websocket_control_input_is_limited_per_bucket_and_refills() {
        let now = Instant::now();
        let mut limiter = WsIngressLimiter::at(now);

        for _ in 0..WS_CONTROL_BURST_MESSAGES as usize {
            assert!(limiter.allow_control_at(32, now));
        }
        assert!(!limiter.allow_control_at(32, now));
        assert!(limiter.allow_control_at(32, now + Duration::from_millis(100)));
    }

    #[test]
    fn shared_websocket_quota_cannot_be_multiplied_by_cloning_connections() {
        let now = Instant::now();
        let shared = SharedWsIngressLimiter(Arc::new(Mutex::new(WsIngressLimiter::at(now))));
        let first_connection = shared.clone();
        let second_connection = shared.clone();

        for _ in 0..WS_CONTROL_BURST_MESSAGES as usize {
            assert!(first_connection.0.lock().unwrap().allow_control_at(32, now));
        }
        assert!(!second_connection
            .0
            .lock()
            .unwrap()
            .allow_control_at(32, now));
        assert!(second_connection
            .0
            .lock()
            .unwrap()
            .allow_control_at(32, now + Duration::from_millis(100)));

        let pty_quota = SharedWsIngressLimiter(Arc::new(Mutex::new(WsIngressLimiter::at(now))));
        let first_connection = pty_quota.clone();
        let second_connection = pty_quota.clone();
        let frame = 1024 * 1024;
        for _ in 0..8 {
            assert!(first_connection.0.lock().unwrap().allow_pty_at(frame, now));
        }
        assert!(!second_connection.0.lock().unwrap().allow_pty_at(frame, now));
        assert!(second_connection
            .0
            .lock()
            .unwrap()
            .allow_pty_at(frame, now + Duration::from_secs(1)));
    }

    #[test]
    fn websocket_pty_and_control_budgets_are_separate_with_full_frame_burst() {
        let now = Instant::now();
        let mut limiter = WsIngressLimiter::at(now);
        let max_frame = 8 * 1024 * 1024;

        assert!(limiter.allow_pty_at(max_frame, now));
        assert!(!limiter.allow_pty_at(1, now));
        assert!(limiter.allow_control_at(64, now));
        assert!(limiter.allow_pty_at(1024 * 1024, now + Duration::from_secs(1)));
    }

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
            connector_service: None,
            preauth_ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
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
            connector_service: None,
            preauth_ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        let mut rx = orchestrator.subscribe_control();

        for (cmd, paused) in [("pause_all", true), ("resume_all", false)] {
            handle_client_msg(
                &serde_json::json!({"cmd": cmd, "board_id": "main"}).to_string(),
                &state,
                &ControlIdentity::Operator,
            );
            match (rx.try_recv(), paused) {
                (Ok(ServerMsg::AgentProcessesPaused { count }), true) => assert_eq!(count, 0),
                (Ok(ServerMsg::AgentProcessesResumed { count }), false) => assert_eq!(count, 0),
                (other, _) => panic!("expected typed process outcome, got {other:?}"),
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
    fn agent_tokens_are_replaced_and_revoked() {
        let auth = ControlAuth::new("operator".to_string());
        let first = auth.issue_agent_token("agent-1");
        assert_eq!(
            auth.identity(&first),
            Some(ControlIdentity::Agent("agent-1".into()))
        );
        let replacement = auth.issue_agent_token("agent-1");
        assert_eq!(auth.identity(&first), None);
        assert_eq!(
            auth.identity(&replacement),
            Some(ControlIdentity::Agent("agent-1".into()))
        );
        auth.revoke_agent("agent-1");
        assert_eq!(auth.identity(&replacement), None);
    }

    #[test]
    fn delayed_exit_revocation_preserves_replacement_tokens() {
        let auth = ControlAuth::new("operator".to_string());
        let first = auth.issue_agent_token("agent-1");
        let exited_at = std::time::Instant::now();
        auth.revoke_agent_exiting_at("agent-1", exited_at);
        assert_eq!(auth.identity(&first), None);

        let first = auth.issue_agent_token("agent-1");
        let exited_at = std::time::Instant::now();
        let replacement = auth.issue_agent_token("agent-1");
        auth.revoke_agent_exiting_at("agent-1", exited_at);
        assert_eq!(auth.identity(&first), None);
        assert_eq!(
            auth.identity(&replacement),
            Some(ControlIdentity::Agent("agent-1".into()))
        );
    }

    #[test]
    fn restore_automation_guardrail_rehydrates_exact_started_policy() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        store
            .automation_created(
                "auto",
                "automation",
                "check",
                "bash",
                None,
                "supervised",
                11,
                "deny",
                Some(60),
                None,
                None,
            )
            .unwrap();
        store
            .automation_manual_started("auto", "worker", 11, "deny")
            .unwrap();
        let agents = crate::agent::AgentManager::new();

        assert!(restore_automation_guardrail(&store, &agents, "worker"));
        let meta = agents.automation("worker").unwrap();
        assert_eq!(meta.idle_secs, 11);
        assert!(meta.deny_approvals);

        agents.clear_automation("worker");
        assert_eq!(store.automation_run_agent_exited("worker").unwrap(), 1);
        assert!(
            restore_automation_guardrail(&store, &agents, "worker"),
            "explicit continuation must restore policy even after the prior process was closed as ended"
        );
        assert!(!restore_automation_guardrail(&store, &agents, "other"));
    }

    #[test]
    fn worktree_repo_root_uses_innermost_canvas_checkout() {
        assert_eq!(
            worktree_repo_root(Path::new(
                "/parent/.canvas-worktrees/agent-checkout/.canvas-worktrees/child-agent"
            )),
            Some(std::path::PathBuf::from(
                "/parent/.canvas-worktrees/agent-checkout"
            ))
        );
        assert_eq!(
            worktree_repo_root(Path::new("/repo/.canvas-worktrees/agent")),
            Some(std::path::PathBuf::from("/repo"))
        );
    }

    #[test]
    fn snapshot_reports_known_cli_availability_separately_from_identity() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        let snapshot = snapshot_message(
            &store,
            &AgentManager::new(),
            root.path(),
            None,
            HashMap::new(),
        )
        .unwrap();
        let json = serde_json::to_value(snapshot).unwrap();
        let availability = json["cli_availability"].as_object().unwrap();
        for cli in crate::chain::KNOWN_CLIS {
            assert!(
                availability.contains_key(*cli),
                "missing availability for {cli}"
            );
            assert!(availability[*cli].is_boolean());
        }
    }

    #[test]
    fn snapshot_carries_authoritative_agent_repo_scope() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        store
            .workspace_created("w1", "Workspace", "/workspace-repo", None)
            .unwrap();
        store
            .agent_spawned(
                "workspace-agent",
                "Workspace task",
                "bash",
                ".canvas-worktrees/workspace-agent",
                Some("w1"),
                "supervised",
                None,
                None,
            )
            .unwrap();
        store
            .agent_spawned(
                "board-agent",
                "Board task",
                "bash",
                ".canvas-worktrees/board-agent",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();

        let snapshot = snapshot_message(
            &store,
            &AgentManager::new(),
            root.path(),
            None,
            HashMap::new(),
        )
        .unwrap();
        let json = serde_json::to_value(snapshot).unwrap();
        let agents = json["agents"].as_array().unwrap();
        let repo_for = |id: &str| {
            agents
                .iter()
                .find(|agent| agent["agent_id"] == id)
                .and_then(|agent| agent["repo"].as_str())
                .unwrap()
                .to_string()
        };
        assert_eq!(repo_for("workspace-agent"), "/workspace-repo");
        assert_eq!(
            repo_for("board-agent"),
            std::fs::canonicalize(root.path())
                .unwrap()
                .to_string_lossy()
                .to_string()
        );
    }

    #[test]
    fn snapshot_keeps_detached_agent_repo_from_its_worktree() {
        let root = tempfile::tempdir().unwrap();
        let workspace_root = tempfile::tempdir().unwrap();
        let worktree = workspace_root
            .path()
            .join(".canvas-worktrees")
            .join("detached-agent");
        std::fs::create_dir_all(&worktree).unwrap();
        let store = Store::open(root.path()).unwrap();
        store
            .workspace_created(
                "w1",
                "Workspace",
                &workspace_root.path().to_string_lossy(),
                None,
            )
            .unwrap();
        store
            .agent_spawned(
                "detached-agent",
                "Detached task",
                "bash",
                &worktree.to_string_lossy(),
                Some("w1"),
                "supervised",
                None,
                None,
            )
            .unwrap();
        store.agent_status("detached-agent", "exited").unwrap();
        assert!(store.workspace_deleted("w1").unwrap());

        let snapshot = snapshot_message(
            &store,
            &AgentManager::new(),
            root.path(),
            None,
            HashMap::new(),
        )
        .unwrap();
        let json = serde_json::to_value(snapshot).unwrap();
        let agent = json["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|agent| agent["agent_id"] == "detached-agent")
            .unwrap();
        assert_eq!(
            agent["repo"].as_str().unwrap(),
            std::fs::canonicalize(workspace_root.path())
                .unwrap()
                .to_string_lossy()
        );
    }

    #[test]
    fn snapshot_recovers_coordinator_receipts_without_prompt_data() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        store
            .reserve_coordinator_input("earlier", "agent-1", "main")
            .unwrap();
        store
            .finish_coordinator_input("earlier", "written")
            .unwrap();
        store
            .reserve_coordinator_input("interrupted", "agent-2", "main")
            .unwrap();

        let snapshot = snapshot_message(
            &store,
            &AgentManager::new(),
            root.path(),
            None,
            HashMap::new(),
        )
        .unwrap();
        let json = serde_json::to_value(snapshot).unwrap();
        assert!(json["features"]
            .as_array()
            .unwrap()
            .iter()
            .any(|feature| feature == "coordinator_input_recovery"));
        let receipts = json["coordinator_input_receipts"].as_array().unwrap();
        assert_eq!(receipts.len(), 2);
        assert!(receipts.contains(&serde_json::json!({
            "request_id": "earlier", "agent_id": "agent-1", "board_id": "main", "status": "written",
        })));
        assert!(receipts.contains(&serde_json::json!({
            "request_id": "interrupted", "agent_id": "agent-2", "board_id": "main", "status": "pending",
        })));
    }
    #[test]
    fn coordinator_input_requires_operator_on_native_socket() {
        let tmp = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(Store::open(tmp.path()).unwrap());
        let orchestrator = Orchestrator::new(
            store,
            std::sync::Arc::new(crate::agent::AgentManager::new()),
            tmp.path().to_path_buf(),
            crate::orchestrate::tokio_task_spawner(),
        );
        let state = ControlSocketState {
            orchestrator: orchestrator.clone(),
            auth: ControlAuth::new("operator-token".to_string()),
            connector_service: None,
            preauth_ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        let mut rx = orchestrator.subscribe_control();
        let msg = serde_json::json!({
            "cmd": "coordinator_input", "request_id": "r1", "canvas_id": orchestrator.store.canvas_id(),
            "board_id": "main", "agent_id": "agent-1", "data": "aGkN",
        });
        handle_client_msg(
            &serde_json::to_string(&msg).unwrap(),
            &state,
            &ControlIdentity::Agent("agent-1".into()),
        );
        match rx.try_recv() {
            Ok(ServerMsg::CoordinatorInputResult { receipt, .. }) => {
                assert_eq!(receipt.status, protocol::CoordinatorInputStatus::Rejected);
            }
            other => panic!("expected coordinator receipt, got {other:?}"),
        }
    }
}
