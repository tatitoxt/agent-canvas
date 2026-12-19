//! Canvas — Tauri shell.
//!
//! Same frontend as the web client, same core as canvasd: the Tauri app
//! replaces the WebSocket transport with native commands + events.
//! Control events → `canvas://control` (the same ServerMsg JSON as the WS
//! protocol); PTY output → `canvas://pty` { agent_id, data(base64) }.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::Engine;
use canvasd::agent::{
    canvas_result_line, canvas_result_line_for, dirty_diff, dirty_entries, dirty_file_count,
    worktree_branch, AgentManager,
};
use canvasd::connectors::secrets::ConnectorSecretStore;
use canvasd::connectors::service::{ConnectorService, SlackPostActor, SlackPostCommand};
use canvasd::orchestrate::{
    DelegateParams, InputDisposition, Orchestrator, SpawnParams, TaskSpawner,
};
use canvasd::protocol::{
    AgentStatus, CoordinatorInputReceipt, CoordinatorInputRequest, ServerMsg, StatusSource,
};
use canvasd::store::Store;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::broadcast;
use tracing::warn;

mod workspace_launch;

struct WorkspaceLaunchReport(PathBuf);

struct WorkspaceLock {
    path: PathBuf,
    contents: String,
    #[cfg(unix)]
    inode: u64,
}

impl WorkspaceLock {
    fn owns_current_file(&self) -> bool {
        std::fs::metadata(&self.path)
            .map(|metadata| {
                metadata.is_file()
                    && std::fs::read_to_string(&self.path).ok().as_deref()
                        == Some(self.contents.as_str())
                    && self.matches_inode(&metadata)
            })
            .unwrap_or(false)
    }

    #[cfg(unix)]
    fn matches_inode(&self, metadata: &std::fs::Metadata) -> bool {
        use std::os::unix::fs::MetadataExt;
        metadata.ino() == self.inode
    }

    #[cfg(not(unix))]
    fn matches_inode(&self, _metadata: &std::fs::Metadata) -> bool {
        true
    }

    fn acquire(path: PathBuf) -> std::io::Result<Self> {
        use std::io::ErrorKind;
        // A fresh Git project has no `.canvas` folder yet: the lock is the
        // first write there, ahead of `Store::open`.
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let create = || {
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
        };
        let create_lock = |file: &mut std::fs::File| -> std::io::Result<Self> {
            use std::io::Write;
            let contents = format!("{}\n", std::process::id());
            write!(file, "{contents}")?;
            #[cfg(unix)]
            let inode = {
                use std::os::unix::fs::MetadataExt;
                file.metadata()?.ino()
            };
            Ok(Self {
                path: path.clone(),
                contents,
                #[cfg(unix)]
                inode,
            })
        };
        match create() {
            Ok(mut file) => create_lock(&mut file),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                let stale_metadata = std::fs::symlink_metadata(&path).ok().and_then(|metadata| {
                    if !metadata.is_file() {
                        return Some(());
                    }
                    let pid = std::fs::read_to_string(&path)
                        .ok()?
                        .trim()
                        .parse::<u32>()
                        .ok()?;
                    (!workspace_process_exists(pid)).then_some(())
                });
                if stale_metadata.is_none() {
                    return Err(error);
                }
                let reclaim = path.with_file_name(format!(
                    ".{}-reclaim-{}",
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or("workspace-open"),
                    std::process::id()
                ));
                match std::fs::rename(&path, &reclaim) {
                    Ok(()) => {
                        let result = match create() {
                            Ok(mut file) => create_lock(&mut file),
                            Err(create_error) => {
                                let _ = std::fs::rename(&reclaim, &path);
                                Err(create_error)
                            }
                        };
                        if result.is_ok() {
                            let _ = std::fs::remove_file(&reclaim);
                        }
                        result
                    }
                    Err(rename_error) if rename_error.kind() == ErrorKind::NotFound => {
                        match create() {
                            Ok(mut file) => create_lock(&mut file),
                            Err(create_error) => Err(create_error),
                        }
                    }
                    Err(rename_error) => Err(rename_error),
                }
            }
            Err(error) => Err(error),
        }
    }
}

#[cfg(unix)]
fn workspace_process_exists(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .status()
        .map(|status| status.success())
        .unwrap_or(true)
}

#[cfg(windows)]
fn workspace_process_exists(pid: u32) -> bool {
    std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}")])
        .output()
        .map(|output| String::from_utf8_lossy(&output.stdout).contains(&pid.to_string()))
        .unwrap_or(true)
}

impl Drop for WorkspaceLock {
    fn drop(&mut self) {
        if self.owns_current_file() {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

impl WorkspaceLaunchReport {
    fn from_path(path: PathBuf) -> Option<Self> {
        (path.is_absolute() && path.file_name().is_some_and(|name| name == "ready"))
            .then_some(Self(path))
    }

    fn acknowledge(&self) -> std::io::Result<()> {
        use std::io::ErrorKind;

        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&self.0)
        {
            Ok(_) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                match std::fs::symlink_metadata(&self.0) {
                    Ok(marker) if marker.is_file() && marker.len() == 0 => Ok(()),
                    Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
                    Ok(_) => Err(error),
                    Err(error) => Err(error),
                }
            }
            Err(error) => Err(error),
        }
    }
}

/// Published artifacts: share id → (title, mime, bytes). Same shape as the
/// daemon's — one contract, two serving runtimes.
type ShareMap = Arc<Mutex<HashMap<String, (String, String, Vec<u8>)>>>;

const MAX_EMBEDDED_ASSET_BYTES: u64 = 64 * 1024 * 1024;
const EMBEDDED_ASSET_TICKET_TTL: std::time::Duration = std::time::Duration::from_secs(60);

/// One-time, short-lived capability for a single vault attachment. The webview
/// is already trusted, but binding the embedded localhost stream to a random
/// ticket avoids exposing the operator control token just to render media.
struct EmbeddedAssetTicket {
    file: PathBuf,
    root: PathBuf,
    mime: String,
    expires: std::time::Instant,
}

struct EmbeddedWriteTicket {
    file: PathBuf,
    root: PathBuf,
    dir: String,
    path: String,
    base_sha256: Option<String>,
    create_only: bool,
    recreate_missing: bool,
    expires: std::time::Instant,
}

type EmbeddedAssetTickets = Arc<Mutex<HashMap<String, EmbeddedAssetTicket>>>;
type EmbeddedWriteTickets = Arc<Mutex<HashMap<String, EmbeddedWriteTicket>>>;

struct CanvasState {
    agents: Arc<AgentManager>,
    store: Arc<Store>,
    repo_root: PathBuf,
    // Arc'd like the daemon's: exit-watcher and input-injection tasks
    // outlive the spawning call, so they clone these instead of borrowing
    // the managed state.
    pending_results: Arc<Mutex<HashMap<String, String>>>, // agent_id → edge_id
    pending_inputs: Arc<Mutex<HashMap<String, Vec<u8>>>>, // agent_id → held PTY input
    /// agent_id → chain-retry state: a fresh PTY dying within seconds
    /// respawns as the next fallback CLI instead of dying silently.
    pending_fallbacks: Arc<Mutex<HashMap<String, canvasd::orchestrate::FallbackState>>>,
    /// Canonicalized roots vault file operations may touch — the board repo
    /// plus user-granted vault/workspace roots. Mutex because mounting a
    /// vault from the UI appends at runtime.
    allowed_roots: Arc<Mutex<Vec<PathBuf>>>,
    /// In-memory published artifacts behind the embedded share server.
    shares: ShareMap,
    /// Port the embedded localhost server bound (share links + control WS).
    /// None when the bind failed — share_create and agent orchestration then
    /// error instead of minting dead links/dead environment variables.
    share_port: Option<u16>,
    /// Single-use attachment tickets handed only to the native webview.
    asset_tickets: EmbeddedAssetTickets,
    /// Single-use large-markdown write tickets handed only to the native webview.
    write_tickets: EmbeddedWriteTickets,
    /// Transport-independent orchestration core. The Arc fields above are
    /// shared with it; keeping them mirrored preserves the existing command
    /// code while all spawn/delegate logic lives in one place.
    orchestrator: Orchestrator,
    connector_service: ConnectorService,
    control_events: broadcast::Sender<ServerMsg>,
    pty_events: broadcast::Sender<(String, Vec<u8>)>,
}

fn build_connector_service(store: Arc<Store>) -> ConnectorService {
    let force_file_backend = matches!(
        std::env::var("CANVASD_CONNECTOR_SECRET_BACKEND").as_deref(),
        Ok("file") | Ok("config-file")
    ) || matches!(
        std::env::var("CANVAS_CONNECTOR_SECRET_BACKEND").as_deref(),
        Ok("file") | Ok("config-file")
    );
    let connector_store = if force_file_backend {
        canvasd::paths::canvas_config_dir()
            .map(|dir| ConnectorSecretStore::config_file(&dir))
            .ok_or_else(|| anyhow::anyhow!("cannot resolve the user config directory"))
    } else {
        ConnectorSecretStore::detect()
    };
    let connector_secrets = match connector_store {
        Ok(store) => Some(Arc::new(store)),
        Err(error) => {
            warn!(%error, "connector secret storage is unavailable");
            None
        }
    };
    let slack_api_base = std::env::var("CANVAS_SLACK_API_BASE")
        .ok()
        .or_else(|| std::env::var("CANVASD_SLACK_API_BASE").ok())
        .filter(|base| !base.trim().is_empty())
        .unwrap_or_else(|| canvasd::connectors::slack::DEFAULT_API_BASE.to_string());
    ConnectorService::new(
        store,
        connector_secrets,
        Arc::new(Mutex::new(slack_api_base)),
    )
}

fn emit_control(app: &AppHandle, msg: &ServerMsg) {
    // The control bus is the single event source: one subscription feeds the
    // webview, another feeds `/ws` clients. Before state management (or in
    // minimal tests) fall back to direct emission rather than dropping.
    if let Some(state) = app.try_state::<CanvasState>() {
        let _ = state.control_events.send(msg.clone());
    } else if let Err(e) = app.emit("canvas://control", msg) {
        warn!(error = %e, "emit control failed");
    }
}

fn emit_pty(app: &AppHandle, agent_id: &str, bytes: &[u8]) {
    if let Some(state) = app.try_state::<CanvasState>() {
        let _ = state
            .pty_events
            .send((agent_id.to_string(), bytes.to_vec()));
        return;
    }
    let payload = serde_json::json!({
        "agent_id": agent_id,
        "data": base64::engine::general_purpose::STANDARD.encode(bytes),
    });
    if let Err(e) = app.emit("canvas://pty", payload) {
        warn!(error = %e, "emit pty failed");
    }
}

/// Write PTY input through the shared orchestration core's permission gate.
/// The Tauri-shaped helper remains because loop firing and automation prompt
/// injection predate the transport-independent core.
fn gated_write(state: &CanvasState, agent_id: &str, bytes: &[u8]) -> bool {
    state.orchestrator.gated_write(agent_id, bytes)
}

#[tauri::command]
fn bots(
    state: State<'_, CanvasState>,
    board: String,
    action: canvasd::store::bots::BotAction,
) -> Result<canvasd::store::bots::BotData, String> {
    let mutating = !matches!(
        &action,
        canvasd::store::bots::BotAction::List
            | canvasd::store::bots::BotAction::ListRuns
            | canvasd::store::bots::BotAction::Due
    );
    let result = match action {
        canvasd::store::bots::BotAction::Cancel { execution_id } => {
            canvasd::orchestrate::cancel_bot_run_execution(
                &state.store,
                &state.orchestrator.agents,
                &*state.orchestrator.pending_fallbacks,
                &board,
                &execution_id,
                |msg| state.orchestrator.emit_control(msg),
            )
        }
        action => state
            .store
            .bot_action(&board, action)
            .map_err(|e| e.to_string()),
    };
    if mutating && result.is_ok() {
        state
            .orchestrator
            .emit_control(ServerMsg::BotsChanged { board_id: board });
    }
    result
}

#[tauri::command]
fn plan_tasks(
    app: AppHandle,
    state: State<'_, CanvasState>,
    action: canvasd::store::tasks::PlanTaskAction,
) -> Result<canvasd::store::tasks::PlanTaskData, String> {
    let mutating = action.is_mutation();
    let data = state
        .store
        .plan_task_action(action, "operator")
        .map_err(|e| e.to_string())?;
    if mutating {
        for artifact in &data.artifacts {
            emit_control(
                &app,
                &ServerMsg::ArtifactCreated {
                    artifact: artifact.clone(),
                },
            );
        }
        if let Some(event) = canvasd::control::plan_tasks_changed_event(&state.store, &data) {
            emit_control(&app, &event);
        }
    }
    Ok(data)
}

#[tauri::command]
fn thread_events(
    state: State<'_, CanvasState>,
    agent_id: String,
    after_seq: Option<i64>,
    limit: Option<usize>,
    thread_id: Option<String>,
    tail: Option<bool>,
) -> Result<canvasd::store::threads::ThreadEventsData, String> {
    let result = if tail.unwrap_or(false) {
        state
            .store
            .thread_events_tail_scoped(&agent_id, thread_id.as_deref(), limit.unwrap_or(200))
    } else {
        state.store.thread_events_scoped(
            &agent_id,
            thread_id.as_deref(),
            after_seq,
            limit.unwrap_or(200),
        )
    };
    result.map_err(|error| error.to_string())
}

#[tauri::command]
fn thread_clear(state: State<'_, CanvasState>, agent_id: String) -> Result<u64, String> {
    state
        .store
        .clear_thread_events(&agent_id)
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "conversation thread not found".to_string())
}

#[tauri::command]
fn task_branches(
    state: State<'_, CanvasState>,
    workspace_id: Option<String>,
) -> Result<Vec<String>, String> {
    canvasd::agent::task_root(&state.store, &state.repo_root, workspace_id.as_deref())
        .and_then(|root| canvasd::agent::task_branches(&root))
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn spawn_agent(
    state: State<'_, CanvasState>,
    name: String,
    command: String,
    cwd: String,
    workspace_id: Option<String>,
    permission: Option<String>,
    board_id: Option<String>,
    account_id: Option<String>,
    initial_input: Option<String>,
    base_ref: Option<String>,
    bot_task_id: Option<String>,
    bot: Option<canvasd::store::bots::Bot>,
    bot_ticket: Option<String>,
    plan_task_id: Option<i64>,
) -> Result<String, String> {
    let orchestrator = state.orchestrator.clone();
    tauri::async_runtime::spawn_blocking(move || {
        orchestrator.spawn_node(SpawnParams {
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
            bot_reservation_trusted: true,
        })
    })
    .await
    .map_err(|e| format!("spawn worker failed: {e}"))?
}

/// Re-launch an exited agent in its saved worktree — the durable-session
/// path after an app restart. Same id, transcript and uncommitted work.
#[tauri::command]
fn respawn_agent(state: State<'_, CanvasState>, agent_id: String) -> Result<(), String> {
    state.orchestrator.respawn(&agent_id)
}

#[tauri::command]
fn resume_agent(state: State<'_, CanvasState>, agent_id: String) -> Result<String, String> {
    state.orchestrator.resume_existing_agent(&agent_id)
}

#[tauri::command]
fn fresh_agent_session(state: State<'_, CanvasState>, agent_id: String) -> Result<String, String> {
    state.orchestrator.fresh_agent_session(&agent_id)
}

#[tauri::command]
fn create_board(
    app: AppHandle,
    state: State<'_, CanvasState>,
    name: String,
) -> Result<String, String> {
    let id = uuid_v4ish();
    state
        .store
        .board_created(&id, &name)
        .map_err(|e| e.to_string())?;
    emit_control(
        &app,
        &ServerMsg::BoardCreated {
            board_id: id.clone(),
            name,
        },
    );
    Ok(id)
}

#[tauri::command]
fn create_account(
    app: AppHandle,
    state: State<'_, CanvasState>,
    cli: String,
    label: String,
    env: Option<String>,
) -> Result<String, String> {
    let account_id = format!("acct-{}", &uuid_v4ish()[..8]);
    let dir = format!(".canvas/accounts/{account_id}");
    let _ = std::fs::create_dir_all(state.repo_root.join(&dir));
    state
        .store
        .account_created(&account_id, &cli, &label, &dir, env.as_deref())
        .map_err(|e| e.to_string())?;
    emit_control(
        &app,
        &ServerMsg::AccountCreated {
            account_id: account_id.clone(),
            cli,
            label,
            env,
        },
    );
    Ok(account_id)
}

#[tauri::command]
fn delete_account(
    app: AppHandle,
    state: State<'_, CanvasState>,
    account_id: String,
) -> Result<(), String> {
    state
        .store
        .account_deleted(&account_id)
        .map_err(|e| e.to_string())?;
    emit_control(&app, &ServerMsg::AccountDeleted { account_id });
    Ok(())
}

#[tauri::command]
fn move_to_board(
    app: AppHandle,
    state: State<'_, CanvasState>,
    node_id: String,
    board_id: String,
) -> Result<(), String> {
    match state.store.node_moved_to_board(&node_id, &board_id) {
        Ok(true) => {
            emit_control(&app, &ServerMsg::BoardMoved { node_id, board_id });
            Ok(())
        }
        Ok(false) => Err("no such node".to_string()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn rename_node(
    app: AppHandle,
    state: State<'_, CanvasState>,
    node_id: String,
    name: String,
) -> Result<(), String> {
    match state.store.node_renamed(&node_id, &name) {
        Ok(true) => {
            emit_control(&app, &ServerMsg::NodeRenamed { node_id, name });
            Ok(())
        }
        _ => Err("no such node".to_string()),
    }
}

#[tauri::command]
fn rename_board(
    app: AppHandle,
    state: State<'_, CanvasState>,
    board_id: String,
    name: String,
) -> Result<(), String> {
    match state.store.board_renamed(&board_id, &name) {
        Ok(true) => {
            emit_control(&app, &ServerMsg::BoardRenamed { board_id, name });
            Ok(())
        }
        _ => Err("no such board".to_string()),
    }
}

#[tauri::command]
fn delete_board(
    app: AppHandle,
    state: State<'_, CanvasState>,
    board_id: String,
) -> Result<(), String> {
    match state.store.board_deleted(&board_id) {
        Ok(true) => {
            emit_control(&app, &ServerMsg::BoardDeleted { board_id });
            Ok(())
        }
        _ => Err("board not empty or is main".to_string()),
    }
}

#[tauri::command]
fn delete_delegation(
    app: AppHandle,
    state: State<'_, CanvasState>,
    edge_id: String,
) -> Result<(), String> {
    match state.store.delegation_delete(&edge_id) {
        Ok(true) => {
            emit_control(&app, &ServerMsg::DelegationRemoved { edge_id });
            Ok(())
        }
        _ => Err("no such delegation".to_string()),
    }
}

#[tauri::command]
fn studio_doc(
    app: AppHandle,
    state: State<'_, CanvasState>,
    board_id: Option<String>,
) -> Result<(), String> {
    let board = board_id.unwrap_or_else(|| "main".to_string());
    let mut md = String::from(
        "# Studio — repo dossier

",
    );
    let repo = &state.repo_root;
    md.push_str(&format!("## Tree — {}\n\n```\n", repo.display()));
    fn walk(d: &std::path::Path, depth: usize, prefix: &str, out: &mut String) {
        if depth > 2 {
            return;
        }
        let mut entries: Vec<_> = std::fs::read_dir(d)
            .map(|rd| rd.flatten().collect())
            .unwrap_or_default();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.')
                || matches!(name.as_str(), "node_modules" | "target" | "dist" | "build")
            {
                continue;
            }
            out.push_str(&format!(
                "{prefix}{name}{}\n",
                if e.path().is_dir() { "/" } else { "" }
            ));
            if e.path().is_dir() {
                walk(&e.path(), depth + 1, &format!("{prefix}  "), out);
            }
        }
    }
    walk(repo, 0, "", &mut md);
    md.push_str("```\n\n");
    if let Ok(readme) = std::fs::read_to_string(repo.join("README.md")) {
        let head: String = readme.lines().take(40).collect::<Vec<_>>().join("\n");
        md.push_str(&format!("## README (head)\n\n{head}\n\n"));
    }
    let agents = state.store.agents_snapshot().unwrap_or_default();
    md.push_str("## Agents\n\n");
    for (_id, name, command, _wt, status, _ws, _perm, bd, acct) in &agents {
        if bd.as_deref().unwrap_or("main") != board {
            continue;
        }
        md.push_str(&format!(
            "- **{name}** (`{command}`) — {status}{}\n",
            acct.as_ref()
                .map(|l| format!(" · @{l}"))
                .unwrap_or_default()
        ));
    }
    let notes = state.store.all_notes().unwrap_or_default();
    let board_notes: Vec<_> = notes.iter().filter(|n| n.1 == board).collect();
    if !board_notes.is_empty() {
        md.push_str("\n## Notes\n\n");
        for (_id, _b, col, text, _pos, due) in &board_notes {
            md.push_str(&format!(
                "- [{col}] {text}{}\n",
                due.as_ref()
                    .map(|d| format!(" (due {d})"))
                    .unwrap_or_default()
            ));
        }
    }
    let arts = state.store.artifacts_snapshot().unwrap_or_default();
    let board_arts: Vec<_> = arts.iter().filter(|a| a.1 == board).collect();
    if !board_arts.is_empty() {
        md.push_str("\n## Artifacts\n\n");
        for (id, _bd, agent, kind, title, _p, _t, at, _mime, _has_blob) in &board_arts {
            md.push_str(&format!(
                "- `{kind}` **{title}** — {} ({at}, `{id}`)\n",
                agent.as_deref().unwrap_or("-")
            ));
        }
    }
    emit_control(&app, &ServerMsg::StudioDocMd { text: md });
    Ok(())
}

fn vault_list_entries(root: &PathBuf) -> std::io::Result<Vec<String>> {
    canvasd::repo::vault_list_entries(root)
}

/// Flat repository file list for the Code Editor. Repositories must already
/// be registered as workspaces; don't let a renderer-provided path grant
/// itself access to arbitrary files on the host.
fn repo_tree_entries(root: &PathBuf) -> Vec<String> {
    canvasd::repo::tree_entries(root)
}

fn read_repo_file(root: &Path, path: &str) -> Result<String, String> {
    let file = canvasd::repo::resolve_within(root, path)?;
    canvasd::repo::read_viewable_text(&file, path)
}

fn write_repo_file(root: &Path, path: &str, text: &str, base_text: &str) -> Result<(), String> {
    let file = canvasd::repo::resolve_within(root, path)?;
    canvasd::repo::write_text_if_base_matches(&file, path, text, base_text)
}

fn expand_home_path(path: &str) -> PathBuf {
    canvasd::paths::expand_tilde(path)
}

/// Canonicalize a path that may not fully exist yet: canonicalize the
/// deepest existing ancestor and re-append the missing tail. New vault
/// folders inside an allowed root therefore initialize fine, while a
/// missing ancestor outside every root still fails the caller's
/// allowed-roots check.
fn canon_through_missing(path: &Path) -> Option<PathBuf> {
    canvasd::sandbox::canon_through_missing(path)
}

fn root_allowed(allowed_roots: &Mutex<Vec<PathBuf>>, canon_root: &Path) -> bool {
    canvasd::sandbox::root_allowed(allowed_roots, canon_root)
}

fn push_allowed_root(roots: &mut Vec<PathBuf>, canon_root: PathBuf) {
    if !roots.iter().any(|root| canon_root.starts_with(root)) {
        roots.push(canon_root);
    }
}

/// Persist a newly mounted vault root in the same user-level grant file the
/// daemon uses (`allowed-roots` under Canvas's config dir). The native app
/// keeps its own in-memory copy — there is no live shared state with a
/// running canvasd — but both processes converge on the same user grants.
///
/// Unlike the daemon's legacy fallback, this deliberately never reads or
/// writes a repo-local grant file: a cloned repository must not be able to
/// grant itself access to the operator's disk.
fn persist_allowed_root(allowed_roots: &Mutex<Vec<PathBuf>>, canon_root: &Path) {
    {
        let mut roots = allowed_roots.lock().unwrap();
        if roots.iter().any(|root| canon_root.starts_with(root)) {
            return;
        }
        roots.push(canon_root.to_path_buf());
    }

    let Some(config) = canvasd::paths::canvas_config_dir() else {
        return;
    };
    // A newline in the path would smuggle extra grant lines into the config
    // on the next boot — pathological, but cheap to refuse.
    let line = canon_root.to_string_lossy().to_string();
    if line.contains('\n') || line.contains('\r') {
        return;
    }
    let list = config.join("allowed-roots");
    if let Some(parent) = list.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let prev = std::fs::read_to_string(&list).unwrap_or_default();
    if prev.lines().any(|l| l.trim() == line) {
        return;
    }
    // Append rather than rewrite the whole file: canvasd may be holding the
    // same user-level grant list, and a read/modify/write race must not drop
    // a grant the daemon just appended. Duplicate lines are harmless.
    use std::io::Write;
    let mut addition = String::new();
    if !prev.is_empty() && !prev.ends_with('\n') {
        addition.push('\n');
    }
    addition.push_str(&line);
    addition.push('\n');
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&list)
    {
        let _ = file.write_all(addition.as_bytes());
    }
}

/// Initial sandbox roots: the board repo, operator-written lines in the
/// user-level `allowed-roots` file, and repos already registered as
/// workspaces (those were explicit operator gestures when created).
fn initial_allowed_roots(repo_root: &Path, store: &Store) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(canon) = std::fs::canonicalize(repo_root) {
        push_allowed_root(&mut roots, canon);
    }
    if let Some(list) = canvasd::paths::canvas_config_dir().map(|dir| dir.join("allowed-roots")) {
        if let Ok(text) = std::fs::read_to_string(&list) {
            for line in text.lines() {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                let expanded = canvasd::paths::expand_tilde(line);
                if let Ok(canon) = std::fs::canonicalize(&expanded) {
                    push_allowed_root(&mut roots, canon);
                }
            }
        }
    }
    if let Ok(workspaces) = store.workspaces_snapshot() {
        for (_, _, repo, _) in workspaces {
            let expanded = canvasd::paths::expand_tilde(&repo);
            if let Some(canon) = canon_through_missing(&expanded) {
                push_allowed_root(&mut roots, canon);
            }
        }
    }
    roots
}

/// Deska-style sandbox implementation shared with the daemon.
fn vault_sandbox_resolve(
    allowed_roots: &Mutex<Vec<PathBuf>>,
    dir: &str,
    path: &str,
) -> Result<PathBuf, String> {
    canvasd::sandbox::resolve(allowed_roots, dir, path)
}

fn vault_sandbox_dir(allowed_roots: &Mutex<Vec<PathBuf>>, dir: &str) -> Result<PathBuf, String> {
    canvasd::sandbox::dir(allowed_roots, dir)
}

fn resolve_registered_repo_dir(dir: &str, roots: &[PathBuf]) -> Result<PathBuf, String> {
    let requested_path = expand_home_path(dir);
    for root_path in roots {
        let Ok(root) = std::fs::canonicalize(root_path) else {
            continue;
        };
        let candidate = if requested_path.is_absolute() {
            requested_path.clone()
        } else {
            root.join(&requested_path)
        };
        let Ok(requested) = std::fs::canonicalize(candidate) else {
            continue;
        };
        if requested.starts_with(&root) && requested.is_dir() {
            return Ok(requested);
        }
    }
    Err(format!(
        "access denied: repository is not registered or not found: {dir}"
    ))
}

fn registered_repo_root(state: &CanvasState, dir: &str) -> Result<PathBuf, String> {
    let mut registered = vec![state.repo_root.clone()];
    let workspaces = state
        .store
        .workspaces_snapshot()
        .map_err(|e| e.to_string())?;
    registered.extend(
        workspaces
            .into_iter()
            .map(|(_, _, repo, _)| expand_home_path(&repo)),
    );
    // Restored snapshots can carry a repository-relative worktree such as
    // `.canvas-worktrees/<id>`. Resolve it against each registered workspace,
    // then canonicalize before checking containment so symlinks cannot escape.
    resolve_registered_repo_dir(dir, &registered)
}

#[tauri::command]
fn repo_tree(app: AppHandle, state: State<'_, CanvasState>, dir: String) -> Result<(), String> {
    let root = match registered_repo_root(state.inner(), &dir) {
        Ok(root) => root,
        Err(message) => {
            emit_control(
                &app,
                &ServerMsg::Error {
                    agent_id: None,
                    message,
                },
            );
            return Ok(());
        }
    };
    let mut entries = repo_tree_entries(&root);
    entries.truncate(4000);
    emit_control(&app, &ServerMsg::RepoListing { dir, entries });
    Ok(())
}

#[tauri::command]
fn repo_read(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
) -> Result<(), String> {
    let result =
        registered_repo_root(state.inner(), &dir).and_then(|root| read_repo_file(&root, &path));
    let text = match result {
        Ok(text) => text,
        Err(message) => {
            emit_control(
                &app,
                &ServerMsg::Error {
                    agent_id: None,
                    message,
                },
            );
            return Ok(());
        }
    };
    emit_control(&app, &ServerMsg::RepoFile { dir, path, text });
    Ok(())
}

#[tauri::command]
fn repo_write(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
    text: String,
    base_text: String,
) -> Result<(), String> {
    let result = registered_repo_root(state.inner(), &dir)
        .and_then(|root| write_repo_file(&root, &path, &text, &base_text));
    if let Err(message) = result {
        emit_control(
            &app,
            &ServerMsg::Error {
                agent_id: None,
                message,
            },
        );
        return Ok(());
    }
    emit_control(&app, &ServerMsg::RepoFile { dir, path, text });
    Ok(())
}

#[cfg(test)]
mod repo_explorer_tests {
    use super::{
        existing_default_vault, expand_home_path, obsidian_open_uri, read_repo_file,
        repo_tree_entries, resolve_registered_repo_dir, uri_component, write_repo_file,
    };
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

    fn temp_root() -> PathBuf {
        loop {
            let root = std::env::temp_dir().join(format!(
                "canvas-repo-explorer-{}-{}",
                std::process::id(),
                NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
            ));
            match std::fs::create_dir(&root) {
                Ok(()) => return root,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("could not create test repo: {e}"),
            }
        }
    }

    #[test]
    fn lists_source_files_and_skips_hidden_and_dependency_directories() {
        let root = temp_root();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("src/main.ts"), "export {};").unwrap();
        std::fs::write(root.join("node_modules/pkg/index.js"), "ignored").unwrap();
        std::fs::write(root.join(".git/config"), "ignored").unwrap();

        assert_eq!(repo_tree_entries(&root), vec!["src/main.ts"]);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_text_but_rejects_traversal_binary_and_oversized_files() {
        let root = temp_root();
        std::fs::write(root.join("README.md"), "hello").unwrap();
        std::fs::write(root.join("binary.dat"), [0, 1, 2]).unwrap();
        std::fs::write(root.join("large.txt"), vec![b'x'; 256 * 1024 + 1]).unwrap();

        assert_eq!(read_repo_file(&root, "README.md").unwrap(), "hello");
        assert!(read_repo_file(&root, "../outside")
            .unwrap_err()
            .contains("access denied"));
        assert!(read_repo_file(&root, "binary.dat")
            .unwrap_err()
            .contains("binary"));
        assert!(read_repo_file(&root, "large.txt")
            .unwrap_err()
            .contains("too large"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn writes_existing_repo_text_and_rejects_stale_drafts_and_traversal() {
        let root = temp_root();
        std::fs::write(root.join("README.md"), "before").unwrap();
        write_repo_file(&root, "README.md", "after", "before").unwrap();
        assert_eq!(read_repo_file(&root, "README.md").unwrap(), "after");
        assert!(write_repo_file(&root, "README.md", "clobber", "before")
            .unwrap_err()
            .contains("changed on disk"));
        assert!(write_repo_file(&root, "../outside", "x", "")
            .unwrap_err()
            .contains("access denied"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refuses_invalid_utf8_without_changing_original_bytes() {
        let root = temp_root();
        let original = [0x66, 0x80, 0x6f];
        std::fs::write(root.join("README.md"), original).unwrap();
        assert!(read_repo_file(&root, "README.md")
            .unwrap_err()
            .contains("UTF-8"));
        assert!(write_repo_file(&root, "README.md", "replacement", "foo").is_err());
        assert_eq!(std::fs::read(root.join("README.md")).unwrap(), original);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn expands_home_workspace_paths_and_keeps_relative_paths_relative() {
        let home = canvasd::paths::home_dir().expect("user home directory");
        assert_eq!(
            expand_home_path("~/projects/demo"),
            PathBuf::from(home).join("projects/demo")
        );
        assert_eq!(
            expand_home_path("relative/worktree"),
            PathBuf::from("relative/worktree")
        );
    }

    #[test]
    fn default_vault_prefers_known_documents_and_falls_back_to_home() {
        let root = temp_root();
        let home = root.join("profile");
        let redirected_documents = root.join("OneDrive").join("Documents");
        std::fs::create_dir_all(home.join("Documents").join("Orkelya-Memory")).unwrap();
        std::fs::create_dir_all(redirected_documents.join("Orkelya-Memory")).unwrap();
        assert_eq!(
            existing_default_vault(&home, Some(&redirected_documents)),
            Some(redirected_documents.join("Orkelya-Memory"))
        );

        std::fs::remove_dir_all(redirected_documents.join("Orkelya-Memory")).unwrap();
        assert_eq!(
            existing_default_vault(&home, Some(&redirected_documents)),
            Some(home.join("Documents").join("Orkelya-Memory"))
        );
        std::fs::remove_dir_all(home.join("Documents")).unwrap();
        assert_eq!(
            existing_default_vault(&home, Some(&redirected_documents)),
            Some(redirected_documents.clone())
        );
        std::fs::remove_dir_all(root.join("OneDrive")).unwrap();
        assert_eq!(
            existing_default_vault(&home, Some(&redirected_documents)),
            Some(home)
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn expands_backslash_home_workspace_paths_on_windows() {
        let home = canvasd::paths::home_dir().expect("user profile directory");
        assert_eq!(
            expand_home_path("~\\projects\\demo"),
            home.join("projects").join("demo")
        );
    }

    #[test]
    fn repo_root_prefers_canvas_repo_then_board_cwd_then_user_default() {
        use super::pick_repo_root;
        let home = PathBuf::from("/home/tester");

        // CANVAS_REPO always wins — even over a board-looking cwd.
        let cwd = temp_root();
        std::fs::create_dir(cwd.join(".git")).unwrap();
        assert_eq!(
            pick_repo_root(Some("/elsewhere/board"), &cwd, &home),
            PathBuf::from("/elsewhere/board")
        );
        // Blank values count as unset.
        assert_eq!(pick_repo_root(Some("  "), &cwd, &home), cwd);

        // A cwd with board evidence (.git or .canvas) stays the cwd, as the
        // daemon always did for terminal launches.
        std::fs::remove_dir_all(cwd.join(".git")).unwrap();
        std::fs::create_dir(cwd.join(".canvas")).unwrap();
        assert_eq!(pick_repo_root(None, &cwd, &home), cwd);
        std::fs::remove_dir_all(cwd).unwrap();

        // Finder/launchd launches (cwd is the filesystem root) and random
        // folders fall to the per-user default — the launch crash this
        // resolution order prevents.
        assert_eq!(
            pick_repo_root(None, Path::new("/"), &home),
            home.join("Canvas")
        );
        assert_eq!(
            pick_repo_root(None, Path::new("/usr/local/bin"), &home),
            home.join("Canvas")
        );
    }

    #[test]
    fn obsidian_uri_components_encode_spaces_unicode_and_query_delimiters() {
        assert_eq!(
            uri_component("Team Notes/visión & plan"),
            "Team%20Notes%2Fvisi%C3%B3n%20%26%20plan"
        );
    }

    #[test]
    fn obsidian_open_uri_uses_the_absolute_note_path() {
        assert_eq!(
            obsidian_open_uri(Path::new("/home/tester/Team Notes/folder/visión & plan.md")),
            "obsidian://open?path=%2Fhome%2Ftester%2FTeam%20Notes%2Ffolder%2Fvisi%C3%B3n%20%26%20plan.md"
        );
    }

    #[test]
    fn resolves_relative_worktrees_only_inside_registered_roots() {
        let root = temp_root();
        let worktree = root.join(".canvas-worktrees/agent-1");
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::write(worktree.join("README.md"), "worktree").unwrap();

        let canonical_root = std::fs::canonicalize(&root).unwrap();
        let candidate =
            resolve_registered_repo_dir(".canvas-worktrees/agent-1", std::slice::from_ref(&root))
                .unwrap();
        assert!(candidate.starts_with(&canonical_root));
        assert!(candidate.is_dir());
        assert!(resolve_registered_repo_dir("../", std::slice::from_ref(&root)).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinks_that_escape_the_repository() {
        let root = temp_root();
        let outside = temp_root();
        std::fs::write(outside.join("secret.txt"), "secret").unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("secret.txt")).unwrap();

        assert!(read_repo_file(&root, "secret.txt")
            .unwrap_err()
            .contains("access denied"));
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(outside).unwrap();
    }
}

fn vault_links(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("[[") {
        let inner = &rest[start + 2..];
        let Some(end) = inner.find("]]") else { break };
        let name = inner[..end].split('|').next().unwrap_or("").trim();
        if !name.is_empty() {
            out.push(name.to_string());
        }
        rest = &inner[end + 2..];
    }
    let mut rest = text;
    while let Some(pos) = rest.find("](") {
        let inner = &rest[pos + 2..];
        let Some(end) = inner.find(')') else { break };
        let target = inner[..end].trim();
        if target.ends_with(".md") {
            out.push(target.to_string());
        }
        rest = &inner[end..];
    }
    out
}

/// Default vault to auto-mount on first run: Orkelya-Memory under the
/// known Documents folder, then Documents, then the user's home directory.
#[tauri::command]
fn default_vault_dir() -> Option<String> {
    let home = canvasd::paths::home_dir()?;
    let documents = canvasd::paths::documents_dir();
    existing_default_vault(&home, documents.as_deref())
        .map(|path| path.to_string_lossy().into_owned())
}

fn existing_default_vault(home: &Path, known_documents: Option<&Path>) -> Option<PathBuf> {
    let mut documents = Vec::new();
    if let Some(path) = known_documents {
        documents.push(path.to_path_buf());
    }
    let home_documents = home.join("Documents");
    if !documents.contains(&home_documents) {
        documents.push(home_documents);
    }

    let vaults: Vec<_> = documents
        .iter()
        .map(|path| path.join("Orkelya-Memory"))
        .collect();
    let candidates = vaults
        .into_iter()
        .chain(documents)
        .chain(std::iter::once(home.to_path_buf()));
    candidates.into_iter().find(|path| path.is_dir())
}

#[tauri::command]
fn vault_discover(app: AppHandle) -> Result<(), String> {
    emit_control(
        &app,
        &ServerMsg::VaultDiscovered {
            vaults: canvasd::vault::discover(),
        },
    );
    Ok(())
}

#[tauri::command]
fn vault_register(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
) -> Result<(), String> {
    // Registration creates `.obsidian` inside the target folder, so it is a
    // filesystem write and must not become a way to write into an ungranted
    // directory. The Vault panel mount gesture (`vault_list`) is what grants
    // the root; this command only registers an already-mounted vault.
    let root = vault_sandbox_dir(&state.allowed_roots, &dir)?;
    let root = root.to_string_lossy().to_string();
    let vaults = canvasd::vault::register(&root)?;
    emit_control(&app, &ServerMsg::VaultDiscovered { vaults });
    Ok(())
}

fn uri_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~".contains(byte) {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn obsidian_open_uri(path: &Path) -> String {
    format!(
        "obsidian://open?path={}",
        uri_component(&path.to_string_lossy())
    )
}

#[tauri::command]
fn obsidian_bridge_install(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
) -> Result<(), String> {
    let root = vault_sandbox_dir(&state.allowed_roots, &dir)?;
    let version = canvasd::vault::install_bridge(&root)?;
    emit_control(&app, &ServerMsg::ObsidianBridgeInstalled { dir, version });
    Ok(())
}

#[tauri::command]
fn obsidian_bridge_status(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
) -> Result<(), String> {
    let root = vault_sandbox_dir(&state.allowed_roots, &dir)?;
    let status = canvasd::vault::bridge_status(&root);
    emit_control(
        &app,
        &ServerMsg::ObsidianBridgeStatus {
            dir,
            installed: status
                .get("installed")
                .and_then(|value| value.as_bool())
                .unwrap_or(false),
            version: status
                .get("version")
                .and_then(|value| value.as_str())
                .map(str::to_string),
            state: status
                .get("state")
                .cloned()
                .filter(|value| !value.is_null()),
            graph: status
                .get("graph")
                .cloned()
                .filter(|value| !value.is_null()),
            outbox: status
                .get("outbox")
                .and_then(|value| value.as_array())
                .cloned()
                .unwrap_or_default(),
        },
    );
    Ok(())
}

#[tauri::command]
fn obsidian_bridge_command(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    id: String,
    command_type: String,
    path: Option<String>,
    create: bool,
) -> Result<(), String> {
    let root = vault_sandbox_dir(&state.allowed_roots, &dir)?;
    if let Some(path) = path.as_deref() {
        vault_sandbox_resolve(&state.allowed_roots, &dir, path)?;
    }
    canvasd::vault::queue_bridge_command(&root, &id, &command_type, path.as_deref(), create)?;
    emit_control(
        &app,
        &ServerMsg::ObsidianBridgeCommandQueued {
            dir,
            id,
            command_type,
            path,
        },
    );
    Ok(())
}

#[tauri::command]
fn open_obsidian(
    state: State<'_, CanvasState>,
    vault_dir: String,
    path: String,
) -> Result<(), String> {
    let root = vault_sandbox_dir(&state.allowed_roots, &vault_dir)
        .map_err(|_| "Obsidian vault folder is unavailable or not mounted".to_string())?;
    if !root.is_dir() {
        return Err("Obsidian vault folder is unavailable".into());
    }
    let target = if path.trim().is_empty() {
        root
    } else {
        let target = vault_sandbox_resolve(&state.allowed_roots, &vault_dir, &path)?;
        if !target.is_file() {
            return Err("note path must stay inside the selected vault".into());
        }
        target
    };
    // The absolute-path form lets Obsidian pick the most specific registered
    // vault containing the file, so duplicate vault folder names cannot open
    // the wrong note.
    let uri = obsidian_open_uri(&target);

    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(&uri).spawn();
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("explorer.exe").arg(&uri).spawn();
    #[cfg(target_os = "linux")]
    let result = std::process::Command::new("xdg-open").arg(&uri).spawn();
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    let result: std::io::Result<std::process::Child> = Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "opening Obsidian links is unsupported on this platform",
    ));
    result
        .map(|_| ())
        .map_err(|e| format!("could not open Obsidian: {e}"))
}

/// Emit a vault listing after treating the list request as the Vault panel's
/// mount gesture. This mirrors canvasd: opening a directory in the panel is
/// what grants that canonical root to the sandbox and persists the grant in
/// the user-level `allowed-roots` file.
fn emit_vault_listing(app: &AppHandle, state: &CanvasState, dir: String) {
    if let Ok(entries) = collect_vault_listing(state, &dir) {
        emit_control(app, &ServerMsg::VaultListing { dir, entries });
    }
}

fn collect_vault_listing(state: &CanvasState, dir: &str) -> Result<Vec<String>, String> {
    if let Some(canon) = canon_through_missing(Path::new(dir)) {
        if !root_allowed(&state.allowed_roots, &canon) {
            persist_allowed_root(&state.allowed_roots, &canon);
        }
    }
    let root = vault_sandbox_dir(&state.allowed_roots, dir)?;
    let mut entries =
        vault_list_entries(&root).map_err(|e| format!("Could not list vault {dir}: {e}"))?;
    entries.truncate(2000);
    Ok(entries)
}

#[tauri::command]
fn vault_list(state: State<'_, CanvasState>, dir: String) -> Result<Vec<String>, String> {
    collect_vault_listing(state.inner(), &dir)
}

#[tauri::command]
fn vault_graph(app: AppHandle, state: State<'_, CanvasState>, dir: String) -> Result<(), String> {
    let root = match vault_sandbox_dir(&state.allowed_roots, &dir) {
        Ok(root) => root,
        Err(message) => {
            emit_control(
                &app,
                &ServerMsg::Error {
                    agent_id: None,
                    message,
                },
            );
            return Ok(());
        }
    };
    let nodes = vault_list_entries(&root)
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| entry.ends_with(".md"))
        .collect::<Vec<_>>();
    let resolve = |name: &str| -> Option<String> {
        let n = name.trim();
        nodes
            .iter()
            .find(|e| {
                e.as_str() == n
                    || **e == format!("{n}.md")
                    || e.ends_with(&format!("/{n}.md"))
                    || e.trim_end_matches(".md") == n
            })
            .cloned()
    };
    let mut edges: Vec<(String, String)> = Vec::new();
    for e in &nodes {
        if let Ok(text) = std::fs::read_to_string(root.join(e)) {
            for name in vault_links(&text) {
                if let Some(t) = resolve(&name) {
                    if t != *e {
                        edges.push((e.clone(), t));
                    }
                }
            }
        }
    }
    edges.sort();
    edges.dedup();
    emit_control(&app, &ServerMsg::VaultGraph { dir, nodes, edges });
    Ok(())
}

#[tauri::command]
fn vault_search(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    query: String,
) -> Result<(), String> {
    let root = match vault_sandbox_dir(&state.allowed_roots, &dir) {
        Ok(root) => root,
        Err(message) => {
            emit_control(
                &app,
                &ServerMsg::Error {
                    agent_id: None,
                    message,
                },
            );
            return Ok(());
        }
    };
    let needle = query.to_lowercase();
    let mut hits = Vec::new();
    let mut scanned = 0usize;
    if needle.len() >= 2 {
        let mut stack = vec![root.clone()];
        while let Some(d) = stack.pop() {
            if hits.len() >= 60 || scanned >= 500 {
                break;
            }
            if let Ok(rd) = std::fs::read_dir(&d) {
                for e in rd.flatten() {
                    if hits.len() >= 60 {
                        break;
                    }
                    let p = e.path();
                    let name = e.file_name().to_string_lossy().to_string();
                    if name.starts_with('.')
                        || matches!(name.as_str(), "node_modules" | "target" | "dist" | "build")
                    {
                        continue;
                    }
                    if e.file_type().map(|t| t.is_symlink()).unwrap_or(true) {
                        continue;
                    }
                    if p.is_dir() {
                        stack.push(p);
                        continue;
                    }
                    if !name.ends_with(".md") {
                        continue;
                    }
                    scanned += 1;
                    let Ok(text) = std::fs::read_to_string(&p) else {
                        continue;
                    };
                    let Ok(rel) = p.strip_prefix(&root) else {
                        continue;
                    };
                    let rel = rel.to_string_lossy().to_string();
                    for (i, line) in text.lines().enumerate() {
                        if line.to_lowercase().contains(&needle) {
                            hits.push(canvasd::protocol::VaultHit {
                                path: rel.clone(),
                                line: (i + 1) as u32,
                                text: line.trim().chars().take(160).collect(),
                            });
                            if hits.len() >= 60 {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
    emit_control(&app, &ServerMsg::VaultHits { dir, query, hits });
    Ok(())
}

#[tauri::command]
fn vault_read(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
    request_id: Option<String>,
) -> Result<(), String> {
    if !path.ends_with(".md") {
        return Err("not a markdown file in the vault".into());
    }
    let file = vault_sandbox_resolve(&state.allowed_roots, &dir, &path)?;
    if !file.is_file() {
        return Err("not a markdown file in the vault".into());
    }
    let text = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    let response = if let Some(request_id) = request_id {
        ServerMsg::VaultReadResult {
            request_id,
            dir,
            path,
            text: Some(text),
            error: None,
        }
    } else {
        ServerMsg::VaultFile {
            dir: Some(dir),
            path,
            text,
        }
    };
    emit_control(&app, &response);
    Ok(())
}

/// Read a vault file without making it the open note — powers `![[embeds]]`.
#[tauri::command]
fn vault_peek(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
    base_sha256: Option<String>,
) -> Result<(), String> {
    if !path.ends_with(".md") {
        return Err("not a markdown file in the vault".into());
    }
    let file = vault_sandbox_resolve(&state.allowed_roots, &dir, &path)?;
    if !file.is_file() {
        return Err("not a markdown file in the vault".into());
    }
    let text = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    use sha2::{Digest, Sha256};
    let sha256 = format!("{:x}", Sha256::digest(text.as_bytes()));
    if base_sha256.as_deref() == Some(sha256.as_str()) {
        return Ok(());
    }
    emit_control(
        &app,
        &ServerMsg::VaultPeeked {
            dir: Some(dir),
            path,
            text,
            sha256: Some(sha256),
        },
    );
    Ok(())
}

/// Read a binary vault asset as base64 — powers image, PDF, audio and video embeds.
#[tauri::command]
fn vault_asset(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
) -> Result<(), String> {
    let mime = canvasd::vault::asset_mime(&path);
    let file = vault_sandbox_resolve(&state.allowed_roots, &dir, &path)?;
    if !file.is_file() {
        return Err("not a file in the vault".into());
    }
    if std::fs::metadata(&file)
        .map(|m| m.len() > 8 * 1024 * 1024)
        .unwrap_or(false)
    {
        return Err("asset too large".into());
    }
    let bytes = std::fs::read(&file).map_err(|e| e.to_string())?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("asset too large".into());
    }
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    emit_control(
        &app,
        &ServerMsg::VaultAssetData {
            dir: Some(dir),
            path,
            mime: mime.to_string(),
            data,
        },
    );
    Ok(())
}

#[derive(serde::Serialize)]
struct VaultAssetTicketResponse {
    port: u16,
    token: String,
}

/// Mint a one-time localhost stream ticket for a sandboxed vault attachment.
/// Binary media then uses HTTP + object URLs like the browser client instead
/// of multiplying bytes through base64/IPC.
#[tauri::command]
fn vault_asset_ticket(
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
) -> Result<VaultAssetTicketResponse, String> {
    let port = state
        .share_port
        .ok_or_else(|| "embedded vault asset server unavailable — restart the app".to_string())?;
    let root = vault_sandbox_dir(&state.allowed_roots, &dir)?;
    let file = vault_sandbox_resolve(&state.allowed_roots, &dir, &path)?;
    let metadata = std::fs::metadata(&file).map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("not a file in the vault".into());
    }
    if metadata.len() > MAX_EMBEDDED_ASSET_BYTES {
        return Err("asset too large".into());
    }
    let token = canvasd::control::generate_token();
    let now = std::time::Instant::now();
    let mut tickets = state.asset_tickets.lock().unwrap();
    tickets.retain(|_, ticket| ticket.expires > now);
    tickets.insert(
        token.clone(),
        EmbeddedAssetTicket {
            file,
            root,
            mime: canvasd::vault::asset_mime(&path).to_string(),
            expires: now + EMBEDDED_ASSET_TICKET_TTL,
        },
    );
    Ok(VaultAssetTicketResponse { port, token })
}

/// Mint a one-time localhost read ticket for a markdown note. Large notes
/// then travel over the embedded HTTP server instead of Tauri invoke JSON.
#[tauri::command]
fn vault_read_ticket(
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
) -> Result<VaultAssetTicketResponse, String> {
    if !path.ends_with(".md") {
        return Err("not a markdown file in the vault".into());
    }
    let port = state
        .share_port
        .ok_or_else(|| "embedded vault asset server unavailable — restart the app".to_string())?;
    let root = vault_sandbox_dir(&state.allowed_roots, &dir)?;
    let file = vault_sandbox_resolve(&state.allowed_roots, &dir, &path)?;
    let metadata = std::fs::metadata(&file).map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("not a markdown file in the vault".into());
    }
    if metadata.len() > MAX_EMBEDDED_ASSET_BYTES {
        return Err("vault note too large".into());
    }
    let token = canvasd::control::generate_token();
    let now = std::time::Instant::now();
    let mut tickets = state.asset_tickets.lock().unwrap();
    tickets.retain(|_, ticket| ticket.expires > now);
    tickets.insert(
        token.clone(),
        EmbeddedAssetTicket {
            file,
            root,
            mime: "text/plain; charset=utf-8".to_string(),
            expires: now + EMBEDDED_ASSET_TICKET_TTL,
        },
    );
    Ok(VaultAssetTicketResponse { port, token })
}

/// Mint a one-time localhost write ticket for a markdown note. The raw note
/// body then posts directly to the embedded server; conflict protection uses
/// a compact base digest rather than a second copy of a potentially large note.
#[tauri::command]
fn vault_write_ticket(
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
    base_sha256: Option<String>,
    create_only: Option<bool>,
    recreate_missing: Option<bool>,
) -> Result<VaultAssetTicketResponse, String> {
    if !path.ends_with(".md") {
        return Err(format!("vault write refused: {path}"));
    }
    let port = state
        .share_port
        .ok_or_else(|| "embedded vault asset server unavailable — restart the app".to_string())?;
    let root = vault_sandbox_dir(&state.allowed_roots, &dir)?;
    let file = vault_sandbox_resolve(&state.allowed_roots, &dir, &path)?;
    let token = canvasd::control::generate_token();
    let now = std::time::Instant::now();
    let mut tickets = state.write_tickets.lock().unwrap();
    tickets.retain(|_, ticket| ticket.expires > now);
    tickets.insert(
        token.clone(),
        EmbeddedWriteTicket {
            file,
            root,
            dir,
            path,
            base_sha256,
            create_only: create_only.unwrap_or(false),
            recreate_missing: recreate_missing.unwrap_or(false),
            expires: now + EMBEDDED_ASSET_TICKET_TTL,
        },
    );
    Ok(VaultAssetTicketResponse { port, token })
}

#[tauri::command]
fn vault_append(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
    text: String,
) -> Result<(), String> {
    if !path.ends_with(".md") {
        return Err("vault append refused".into());
    }
    let file = vault_sandbox_resolve(&state.allowed_roots, &dir, &path)?;
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
        .map_err(|e| e.to_string())?;
    writeln!(f, "{text}").map_err(|e| e.to_string())?;
    let text = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    emit_control(
        &app,
        &ServerMsg::VaultFile {
            dir: Some(dir),
            path,
            text,
        },
    );
    Ok(())
}

#[tauri::command]
fn vault_delete(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
) -> Result<(), String> {
    let file = vault_sandbox_resolve(&state.allowed_roots, &dir, &path)?;
    let root = vault_sandbox_dir(&state.allowed_roots, &dir)?;
    if !file.is_file() {
        return Err("vault delete refused".into());
    }
    // Obsidian-style trash: move to <vault>/.trash/, recoverable always.
    // A `.trash` symlink would move notes outside the vault — refuse the
    // delete rather than follow it.
    let trash = root.join(".trash");
    if std::fs::symlink_metadata(&trash)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("vault delete refused: .trash is a symlink".into());
    }
    canvasd::vault::move_note_to_trash(&file, &trash)
        .map_err(|error| format!("vault delete failed: {error}"))?;
    emit_vault_listing(&app, state.inner(), dir);
    Ok(())
}

#[tauri::command]
fn vault_rename(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
    new_path: String,
) -> Result<(), String> {
    if !path.ends_with(".md") || !new_path.ends_with(".md") {
        return Err("vault rename refused".into());
    }
    let from = vault_sandbox_resolve(&state.allowed_roots, &dir, &path)?;
    let to = vault_sandbox_resolve(&state.allowed_roots, &dir, &new_path)?;
    if !from.is_file() {
        return Err("vault rename refused".into());
    }
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    canvasd::vault::rename_note_noreplace(&from, &to).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            format!("vault rename refused: {new_path} already exists")
        } else {
            format!("vault rename failed: {error}")
        }
    })?;
    let text = std::fs::read_to_string(&to).map_err(|e| e.to_string())?;
    emit_control(
        &app,
        &ServerMsg::VaultFile {
            dir: Some(dir.clone()),
            path: new_path,
            text,
        },
    );
    emit_vault_listing(&app, state.inner(), dir);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn vault_write(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
    text: String,
    base_text: Option<String>,
    create_only: Option<bool>,
    recreate_missing: Option<bool>,
) -> Result<(), String> {
    if !path.ends_with(".md") {
        return Err(format!("vault write refused: {path}"));
    }
    let file = vault_sandbox_resolve(&state.allowed_roots, &dir, &path)?;
    if create_only.unwrap_or(false) {
        canvasd::vault::create_text_if_absent(&file, &text)?;
    } else if recreate_missing.unwrap_or(false) {
        canvasd::vault::write_snapshot_text(&file, &text, base_text.as_deref())?;
    } else {
        canvasd::vault::write_text_if_unchanged(&file, &text, base_text.as_deref())?;
    }
    emit_control(
        &app,
        &ServerMsg::VaultFile {
            dir: Some(dir),
            path,
            text,
        },
    );
    Ok(())
}

/// Sandbox and write a base64-encoded vault asset. Split from the Tauri
/// command so the traversal/symlink/dedupe behavior is directly unit-testable
/// without constructing an AppHandle.
fn write_vault_asset_sandboxed(
    allowed_roots: &Mutex<Vec<PathBuf>>,
    dir: &str,
    path: &str,
    data: &str,
) -> Result<(), String> {
    canvasd::sandbox::write_asset_sandboxed(allowed_roots, dir, path, data)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn vault_write_asset(
    app: AppHandle,
    state: State<'_, CanvasState>,
    dir: String,
    path: String,
    data: String,
) -> Result<(), String> {
    write_vault_asset_sandboxed(&state.allowed_roots, &dir, &path, &data)?;
    emit_vault_listing(&app, state.inner(), dir);
    Ok(())
}

#[cfg(test)]
mod vault_write_asset_sandbox_tests {
    use super::write_vault_asset_sandboxed;
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    struct Fixture {
        allowed_roots: Mutex<Vec<PathBuf>>,
        vault: PathBuf,
        tmp: tempfile::TempDir,
    }

    /// A vault two levels below the temp root: `../../etc/passwd` from it
    /// lands at `<tmp>/etc/passwd`, so a vulnerable write is observable
    /// without ever touching the host's real `/etc`.
    fn fixture(allow_vault: bool) -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let vault = tmp.path().join("sandbox").join("vault");
        std::fs::create_dir_all(&vault).unwrap();
        let mut roots = vec![std::fs::canonicalize(repo).unwrap()];
        if allow_vault {
            roots.push(std::fs::canonicalize(&vault).unwrap());
        }
        Fixture {
            allowed_roots: Mutex::new(roots),
            vault,
            tmp,
        }
    }

    /// `cG5n` is the base64 for the bytes `png`; using one payload keeps the
    /// filesystem assertions focused on path handling rather than encoding.
    fn write_asset(fixture: &Fixture, path: &str) -> Result<(), String> {
        let dir = fixture.vault.to_string_lossy().to_string();
        write_vault_asset_sandboxed(&fixture.allowed_roots, &dir, path, "cG5n")
    }

    fn assert_access_denied(result: Result<(), String>, needle: &str) {
        let error = result.expect_err("the sandboxed write should have been refused");
        assert!(
            error.contains(needle),
            "expected an access-denied error containing {needle:?}; got {error:?}"
        );
    }

    #[test]
    fn rejects_parent_traversal_before_creating_anything() {
        let fixture = fixture(true);
        let result = write_asset(&fixture, "../../etc/passwd");
        assert_access_denied(result, "path escapes the vault");
        assert!(
            !fixture.tmp.path().join("etc").join("passwd").exists(),
            "parent traversal must not create a file outside the vault"
        );
    }

    #[test]
    fn rejects_absolute_paths_even_inside_the_scratch_area() {
        let fixture = fixture(true);
        let target = fixture.tmp.path().join("outside").join("absolute.png");
        let absolute = target.to_string_lossy().to_string();
        let result = write_asset(&fixture, &absolute);
        assert_access_denied(result, "absolute paths are not allowed");
        assert!(
            !target.exists(),
            "an absolute target outside the vault must not be written"
        );
    }

    #[test]
    fn rejects_the_vault_root_itself_as_a_file_target() {
        let fixture = fixture(true);
        let sibling_escape = fixture.vault.parent().unwrap().join("vault-2");
        let error = write_asset(&fixture, ".").expect_err("the vault root is not a file target");
        assert!(
            error.contains("vault write-asset refused"),
            "expected the root target to be refused; got {error:?}"
        );
        assert!(
            !sibling_escape.exists(),
            "dedupe must never invent a sibling outside the vault root"
        );
    }

    #[cfg(unix)]
    fn symlink_dir(target: &Path, link: &Path) -> std::io::Result<()> {
        std::os::unix::fs::symlink(target, link)
    }

    #[cfg(windows)]
    fn symlink_dir(target: &Path, link: &Path) -> std::io::Result<()> {
        std::os::windows::fs::symlink_dir(target, link)
    }

    #[cfg(not(any(unix, windows)))]
    fn symlink_dir(_target: &Path, _link: &Path) -> std::io::Result<()> {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "directory symlinks are unsupported on this platform",
        ))
    }

    #[test]
    fn rejects_symlinked_directories_that_escape_the_vault() {
        let fixture = fixture(true);
        let outside = fixture.tmp.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let link = fixture.vault.join("linked");
        if let Err(e) = symlink_dir(&outside, &link) {
            // Windows may require Developer Mode or elevation for symlink
            // creation. That does not weaken coverage where symlinks exist;
            // it only keeps the portable test suite runnable in restricted CI.
            assert!(
                matches!(
                    e.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::Unsupported
                ),
                "test symlink setup failed unexpectedly: {e}"
            );
            eprintln!("skipping symlink assertion: {e}");
            return;
        }

        let result = write_asset(&fixture, "linked/escape.png");
        assert_access_denied(result, "outside allowed directories");
        assert!(
            !outside.join("escape.png").exists(),
            "a symlinked directory must not carry the write outside the vault"
        );

        // A link back to the vault root is containment-valid as a path, but it
        // is not a file target: without a root-target guard the dedupe step
        // would look for `vault-2` beside the vault, outside the sandbox.
        let root_link = fixture.vault.join("root-link");
        symlink_dir(&fixture.vault, &root_link).unwrap();
        let error = write_asset(&fixture, "root-link")
            .expect_err("a symlink resolving to the vault root must be refused as a file target");
        assert!(
            error.contains("vault write-asset refused"),
            "expected a root-resolving symlink to be refused; got {error:?}"
        );
        assert!(
            !fixture.vault.parent().unwrap().join("vault-2").exists(),
            "root-resolving symlink must not create a sibling outside the vault"
        );
    }

    #[test]
    fn rejects_a_vault_root_that_was_never_granted() {
        let fixture = fixture(false);
        let result = write_asset(&fixture, "pic.png");
        assert_access_denied(result, "outside allowed directories");
        assert!(
            !fixture.vault.join("pic.png").exists(),
            "an ungranted vault root must not become writable just because it exists"
        );
    }

    #[test]
    fn legitimate_nested_write_still_lands_in_the_vault_and_dedupes() {
        let fixture = fixture(true);
        write_asset(&fixture, "attachments/pic.png").unwrap();
        assert_eq!(
            std::fs::read(fixture.vault.join("attachments").join("pic.png")).unwrap(),
            b"png"
        );

        write_asset(&fixture, "attachments/pic.png").unwrap();
        assert_eq!(
            std::fs::read(fixture.vault.join("attachments").join("pic-2.png")).unwrap(),
            b"png"
        );
        assert_eq!(
            std::fs::read(fixture.vault.join("attachments").join("pic.png")).unwrap(),
            b"png",
            "the original file must never be clobbered"
        );
    }
}

fn tauri_agent_worktree(state: &State<'_, CanvasState>, agent_id: &str) -> Result<PathBuf, String> {
    let repo = state
        .store
        .agent_repo(agent_id)
        .map_err(|e| e.to_string())?;
    let worktree = state
        .store
        .agent_worktree(agent_id)
        .map_err(|e| e.to_string())?;
    canvasd::gitship::worktree_for_agent(&state.repo_root, repo, worktree)
        .ok_or_else(|| "no worktree for agent".to_string())
}

#[tauri::command]
fn fork_output(
    app: AppHandle,
    state: State<'_, CanvasState>,
    agent_id: String,
) -> Result<serde_json::Value, String> {
    let failure = |message: String| {
        Ok(serde_json::json!({
            "success": false,
            "forked_agent_id": null,
            "output": "",
            "error": message,
        }))
    };
    let row = match state.store.agent_record(&agent_id) {
        Ok(Some(row)) => row,
        Ok(None) => return failure("agent session not found".to_string()),
        Err(error) => return failure(error.to_string()),
    };
    let (_, source_name, command, _, _, workspace_id, permission, board_id, account_id) = row;
    let source_cwd = match state.store.agent_cwd(&agent_id) {
        Ok(cwd) => cwd,
        Err(error) => return failure(error.to_string()),
    };
    let Some(source_worktree) = canvasd::gitship::worktree_for_agent(
        &state.repo_root,
        state
            .store
            .agent_repo(&agent_id)
            .map_err(|error| error.to_string())?,
        state
            .store
            .agent_worktree(&agent_id)
            .map_err(|error| error.to_string())?,
    ) else {
        return failure("no worktree for agent".to_string());
    };
    let repo_root = workspace_id
        .as_deref()
        .and_then(|workspace| state.store.workspace_repo(workspace).ok().flatten())
        .map(PathBuf::from)
        .unwrap_or_else(|| state.repo_root.clone());
    let fork_name = format!("{source_name} fork");
    let prepared = match canvasd::fork::prepare_copy(
        &state.orchestrator.agents,
        &repo_root,
        &source_worktree,
        &fork_name,
    ) {
        Ok(prepared) => prepared,
        Err(error) => {
            emit_control(
                &app,
                &ServerMsg::ForkOutputResult {
                    request_id: None,
                    agent_id: agent_id.clone(),
                    forked_agent_id: None,
                    success: false,
                    output: String::new(),
                    error: Some(error.to_string()),
                },
            );
            return failure(error.to_string());
        }
    };
    let target_worktree = prepared.target_worktree.clone();
    let spawned = state.orchestrator.spawn_preallocated(
        &prepared.agent_id,
        &fork_name,
        &command,
        &source_cwd,
        workspace_id.as_deref(),
        &permission,
        board_id.as_deref(),
        account_id.as_deref(),
        None,
        None,
        None,
    );
    let (forked_id, board, ready) = match spawned {
        Ok(spawned) => spawned,
        Err(error) => {
            let _ = state.orchestrator.agents.kill(&prepared.agent_id);
            let _ = canvasd::fork::discard_prepared(&repo_root, &prepared);
            return failure(error);
        }
    };
    let _ = ready.send(());
    emit_control(
        &app,
        &ServerMsg::Spawned {
            agent_id: forked_id.clone(),
            name: fork_name,
            command,
            permission,
            workspace_id,
            board_id: board,
            fallback_from: None,
            worktree: Some(target_worktree.to_string_lossy().to_string()),
            private: state.store.bot_run_has_agent(&forked_id).unwrap_or(false),
            session: state.store.agent_session(&forked_id).ok().flatten(),
        },
    );
    let path_details = dirty_entries(&target_worktree);
    let paths = path_details
        .iter()
        .map(|entry| entry.path.clone())
        .collect::<Vec<_>>();
    emit_control(
        &app,
        &ServerMsg::Diff {
            agent_id: forked_id.clone(),
            files: paths.len() as u32,
            paths,
            path_details,
            branch: worktree_branch(&target_worktree),
        },
    );
    Ok(serde_json::json!({
        "success": true,
        "forked_agent_id": forked_id,
        "output": prepared.outcome.output,
        "error": null,
    }))
}

#[tauri::command]
fn fork_conversation(
    app: AppHandle,
    state: State<'_, CanvasState>,
    agent_id: String,
    goal: Option<String>,
    include_terminal: Option<bool>,
    before_seq: Option<i64>,
    checkpoint_event_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let failure = |message: String| {
        Ok(serde_json::json!({
            "success": false,
            "forked_agent_id": null,
            "output": "",
            "error": message,
        }))
    };
    let row = match state.store.agent_record(&agent_id) {
        Ok(Some(row)) => row,
        Ok(None) => return failure("agent session not found".to_string()),
        Err(error) => return failure(error.to_string()),
    };
    let (_, source_name, command, _, _, workspace_id, permission, board_id, account_id) = row;
    let source_cwd = match state.store.agent_cwd(&agent_id) {
        Ok(cwd) => cwd,
        Err(error) => return failure(error.to_string()),
    };
    let Some(source_worktree) = canvasd::gitship::worktree_for_agent(
        &state.repo_root,
        state
            .store
            .agent_repo(&agent_id)
            .map_err(|error| error.to_string())?,
        state
            .store
            .agent_worktree(&agent_id)
            .map_err(|error| error.to_string())?,
    ) else {
        return failure("no worktree for agent".to_string());
    };
    let checkpoint = match canvasd::conversation_fork::resolve_conversation_fork_checkpoint(
        &state.store,
        &agent_id,
        before_seq,
        checkpoint_event_id.as_deref(),
    ) {
        Ok(checkpoint) => checkpoint,
        Err(error) => return failure(error.to_string()),
    };
    let terminal_tail = if include_terminal.unwrap_or(false) {
        state
            .orchestrator
            .agents
            .scrollback(&agent_id)
            .map(|bytes| {
                canvasd::agent::strip_ansi(&String::from_utf8_lossy(&bytes)).replace('\r', "")
            })
    } else {
        None
    };
    let seed = match canvasd::conversation_fork::build_conversation_fork_seed(
        &state.store,
        &agent_id,
        &source_name,
        goal.as_deref().unwrap_or(""),
        terminal_tail.as_deref(),
        checkpoint.before_seq,
        checkpoint.thread_id.as_deref(),
    ) {
        Ok(seed) => seed,
        Err(error) => return failure(error.to_string()),
    };
    let mut exact_fork_hold = state
        .orchestrator
        .agents
        .acp_try_begin_exact_fork(&agent_id);
    let exact_source_session_id = if exact_fork_hold.is_some() {
        match canvasd::conversation_fork::exact_provider_fork_source_session(
            &state.store,
            &agent_id,
            checkpoint.before_seq,
            checkpoint_event_id.as_deref(),
            state.orchestrator.agents.acp_fork_capable(&agent_id),
            state
                .orchestrator
                .agents
                .acp_provider_session_id(&agent_id)
                .as_deref(),
        ) {
            Ok(session_id) => session_id,
            Err(error) => {
                return failure(error.to_string());
            }
        }
    } else {
        None
    };
    if exact_source_session_id.is_none() {
        drop(exact_fork_hold.take());
    }
    let (prompt, fork_mode) = if exact_source_session_id.is_some() {
        (
            canvasd::conversation_fork::render_exact_conversation_fork_prompt(
                goal.as_deref().unwrap_or(""),
            ),
            "provider_exact",
        )
    } else {
        (seed.prompt.clone(), "context_seed")
    };
    let repo_root = workspace_id
        .as_deref()
        .and_then(|workspace| state.store.workspace_repo(workspace).ok().flatten())
        .map(PathBuf::from)
        .unwrap_or_else(|| state.repo_root.clone());
    let fork_name = format!("{source_name} fork");
    let prepared = match canvasd::fork::prepare_copy(
        &state.orchestrator.agents,
        &repo_root,
        &source_worktree,
        &fork_name,
    ) {
        Ok(prepared) => prepared,
        Err(error) => return failure(error.to_string()),
    };
    let target_worktree = prepared.target_worktree.clone();
    let spawned = state.orchestrator.spawn_preallocated(
        &prepared.agent_id,
        &fork_name,
        &command,
        &source_cwd,
        workspace_id.as_deref(),
        &permission,
        board_id.as_deref(),
        account_id.as_deref(),
        Some(prompt.as_str()),
        None,
        exact_source_session_id.as_deref(),
    );
    let (forked_id, board, ready) = match spawned {
        Ok(spawned) => spawned,
        Err(error) => {
            let _ = state.orchestrator.agents.kill(&prepared.agent_id);
            let _ = canvasd::fork::discard_prepared(&repo_root, &prepared);
            return failure(error);
        }
    };
    let _ = ready.send(());
    if let Some(origin_thread_id) = seed.origin_thread_id {
        if let Err(error) = state
            .store
            .mark_agent_thread_origin(&forked_id, &origin_thread_id)
        {
            tracing::warn!(%error, agent_id = %forked_id, "failed to record conversation fork provenance");
        }
    }
    let delayed = state.orchestrator.clone();
    let target = forked_id.clone();
    let text = prompt.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        if delayed.agents.is_acp(&target) {
            let _ = delayed.agents.write_prompt(&target, &text, None);
        } else {
            let mut data = text.into_bytes();
            data.push(b'\r');
            let _ = delayed.gated_write(&target, &data);
        }
    });
    emit_control(
        &app,
        &ServerMsg::Spawned {
            agent_id: forked_id.clone(),
            name: fork_name,
            command,
            permission,
            workspace_id,
            board_id: board,
            fallback_from: None,
            worktree: Some(target_worktree.to_string_lossy().to_string()),
            private: state.store.bot_run_has_agent(&forked_id).unwrap_or(false),
            session: state.store.agent_session(&forked_id).ok().flatten(),
        },
    );
    let path_details = dirty_entries(&target_worktree);
    let paths = path_details
        .iter()
        .map(|entry| entry.path.clone())
        .collect::<Vec<_>>();
    emit_control(
        &app,
        &ServerMsg::Diff {
            agent_id: forked_id.clone(),
            files: paths.len() as u32,
            paths,
            path_details,
            branch: worktree_branch(&target_worktree),
        },
    );
    emit_control(
        &app,
        &ServerMsg::ForkConversationResult {
            request_id: None,
            agent_id: agent_id.clone(),
            forked_agent_id: Some(forked_id.clone()),
            success: true,
            output: prepared.outcome.output.clone(),
            error: None,
            fork_mode: Some(fork_mode.to_string()),
        },
    );
    Ok(serde_json::json!({
        "success": true,
        "forked_agent_id": forked_id,
        "output": prepared.outcome.output,
        "error": null,
        "fork_mode": fork_mode,
    }))
}

#[tauri::command]
fn git_ship(
    state: State<'_, CanvasState>,
    agent_id: String,
    target: String,
    message: Option<String>,
    title: Option<String>,
    body: Option<String>,
    paths: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    let target = canvasd::gitship::ShipTarget::parse(&target).map_err(|e| e.to_string())?;
    let wt = tauri_agent_worktree(&state, &agent_id)?;
    let request = canvasd::gitship::ShipRequest {
        target,
        message,
        title,
        body,
        paths,
    };
    match canvasd::gitship::ship(&wt, &request) {
        Ok(outcome) => Ok(serde_json::json!({
            "success": true,
            "stage": target.as_str(),
            "committed": outcome.committed,
            "pushed": outcome.pushed,
            "output": outcome.output,
            "commit_sha": outcome.commit_sha,
            "pr_url": outcome.pr_url,
            "remaining_paths": outcome.remaining_paths,
        })),
        Err(error) => Ok(serde_json::json!({
            "success": false,
            "stage": error.stage,
            "committed": error.committed,
            "pushed": error.pushed,
            "output": error.output,
            "commit_sha": error.commit_sha,
            "pr_url": null,
            "error": error.message,
        })),
    }
}

#[tauri::command]
fn git_push(app: AppHandle, state: State<'_, CanvasState>, agent_id: String) -> Result<(), String> {
    let wt = tauri_agent_worktree(&state, &agent_id)?;
    let out = canvasd::git::command()
        .and_then(|mut command| {
            command
                .args(["-C"])
                .arg(&wt)
                .args(["push", "-u", "origin", "HEAD"])
                .output()
                .map_err(anyhow::Error::from)
        })
        .map_err(|e| format!("{e:#}"))?;
    if out.status.success() {
        emit_control(
            &app,
            &ServerMsg::GitPushed {
                agent_id,
                output: String::from_utf8_lossy(&out.stderr).trim().to_string(),
            },
        );
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn artifact_create(
    state: State<'_, CanvasState>,
    board_id: Option<String>,
    agent_id: Option<String>,
    kind: String,
    title: String,
    path: Option<String>,
    text: Option<String>,
) -> Result<(), String> {
    state
        .orchestrator
        .artifact_create(board_id, agent_id, kind, title, path, text)
        .map(|_| ())
}

#[tauri::command]
async fn web_preview_capture(
    app: AppHandle,
    state: State<'_, CanvasState>,
    board_id: Option<String>,
    url: String,
    width: u32,
    height: u32,
) -> Result<serde_json::Value, String> {
    let store = state.store.clone();
    let repo_root = state.repo_root.clone();
    let capture_url = url.clone();
    let registered = tauri::async_runtime::spawn_blocking(move || {
        let canvas_dir = store
            .database_path()
            .parent()
            .map(std::path::Path::to_path_buf)
            .unwrap_or_else(|| repo_root.join(".canvas"));
        let capture = canvasd::preview_capture::capture_preview_screenshot(
            canvasd::preview_capture::PreviewCaptureRequest {
                url: capture_url.clone(),
                width,
                height,
                artifact_dir: canvas_dir.join("preview-captures"),
                browser: None,
            },
        )?;
        canvasd::preview_capture::register_preview_capture(&store, capture, board_id, &capture_url)
    })
    .await
    .map_err(|error| format!("controlled browser capture worker failed: {error}"))??;

    emit_control(
        &app,
        &ServerMsg::ArtifactCreated {
            artifact: registered.artifact.clone(),
        },
    );
    serde_json::to_value(serde_json::json!({
        "success": true,
        "artifact_id": registered.artifact.artifact_id,
        "path": registered.artifact.path,
        "width": registered.width,
        "height": registered.height,
        "byte_len": registered.byte_len,
    }))
    .map_err(|error| error.to_string())
}

#[derive(serde::Serialize)]
struct ArtifactAssetResponse {
    mime: String,
    data_base64: String,
}

/// Lazy image evidence payload for native Plan detail rendering. This IPC is
/// capped to the same 5 MiB artifact evidence contract used by the daemon;
/// larger vault media still uses the streaming ticket path.
#[tauri::command]
fn artifact_asset(
    state: State<'_, CanvasState>,
    artifact_id: String,
) -> Result<ArtifactAssetResponse, String> {
    let Some((_title, mime, bytes)) = state
        .store
        .artifact_blob(&artifact_id)
        .map_err(|error| error.to_string())?
    else {
        return Err("artifact asset not found".into());
    };
    if !canvasd::store::artifact_image_mime_allowed(&mime) {
        return Err("unsupported artifact type".into());
    }
    if bytes.len() > canvasd::store::MAX_IMAGE_ARTIFACT_BYTES {
        return Err("artifact asset too large".into());
    }
    Ok(ArtifactAssetResponse {
        mime,
        data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

#[tauri::command]
fn artifact_delete(
    app: AppHandle,
    state: State<'_, CanvasState>,
    artifact_id: String,
) -> Result<(), String> {
    state
        .store
        .artifact_deleted(&artifact_id)
        .map_err(|e| e.to_string())?;
    emit_control(&app, &ServerMsg::ArtifactDeleted { artifact_id });
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn note_upsert(
    app: AppHandle,
    state: State<'_, CanvasState>,
    note_id: Option<String>,
    board_id: Option<String>,
    col: String,
    text: String,
    pos: Option<i64>,
    due: Option<String>,
) -> Result<(), String> {
    let id = note_id.unwrap_or_else(|| format!("note-{}", &uuid_v4ish()[..8]));
    let board = board_id.unwrap_or_else(|| "main".to_string());
    let p = match pos {
        Some(p) => p,
        None => state
            .store
            .note_next_pos(&board, &col)
            .map_err(|e| e.to_string())?,
    };
    state
        .store
        .note_upsert(&id, &board, &col, &text, p, due.as_deref())
        .map_err(|e| e.to_string())?;
    emit_control(
        &app,
        &ServerMsg::NoteUpserted {
            note: canvasd::protocol::SnapshotNote {
                note_id: id,
                board_id: board,
                col,
                text,
                pos: p,
                due,
            },
        },
    );
    Ok(())
}

#[tauri::command]
fn note_delete(
    app: AppHandle,
    state: State<'_, CanvasState>,
    note_id: String,
) -> Result<(), String> {
    state
        .store
        .note_deleted(&note_id)
        .map_err(|e| e.to_string())?;
    emit_control(&app, &ServerMsg::NoteDeleted { note_id });
    Ok(())
}

#[tauri::command]
fn session_digest(
    app: AppHandle,
    state: State<'_, CanvasState>,
    board_id: Option<String>,
) -> Result<(), String> {
    let board_id = board_id.as_deref().unwrap_or("main");
    let rows = state.store.agents_snapshot().map_err(|e| e.to_string())?;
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
        let tail = state
            .agents
            .scrollback(id)
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .unwrap_or_default();
        let lines: Vec<String> = tail
            .lines()
            .filter_map(canvasd::agent::last_visible_line)
            .filter(|l| !l.is_empty())
            .collect();
        for l in lines.iter().rev().take(6).rev() {
            md.push_str(&format!("    {l}\n"));
        }
        md.push('\n');
    }
    emit_control(
        &app,
        &ServerMsg::SessionDigest {
            board_id: board_id.to_string(),
            text: md,
        },
    );
    Ok(())
}

const MAX_DIAGNOSTICS_REPORT_BYTES: usize = 1024 * 1024;

fn valid_diagnostics_destination(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension == "json")
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("siurana-diagnostics-"))
}

#[tauri::command]
fn write_diagnostics_report(destination: String, text: String) -> Result<(), String> {
    if text.len() > MAX_DIAGNOSTICS_REPORT_BYTES {
        return Err("diagnostics report is too large to write".to_string());
    }
    let path = PathBuf::from(destination);
    if !valid_diagnostics_destination(&path) {
        return Err("choose a siurana-diagnostics-*.json destination".to_string());
    }
    std::fs::write(&path, text).map_err(|error| error.to_string())
}

#[cfg(test)]
mod diagnostics_report_tests {
    use super::*;

    #[test]
    fn diagnostics_destination_requires_the_report_name_and_json_extension() {
        assert!(valid_diagnostics_destination(Path::new(
            "/tmp/siurana-diagnostics-2026-12-15.json"
        )));
        assert!(!valid_diagnostics_destination(Path::new("/tmp/other.json")));
        assert!(!valid_diagnostics_destination(Path::new(
            "/tmp/siurana-diagnostics-report.txt"
        )));
    }
}

#[tauri::command]
fn memory_read(state: State<'_, CanvasState>, node_id: String) -> Result<String, String> {
    Ok(std::fs::read_to_string(state.orchestrator.memory_path(&node_id)).unwrap_or_default())
}

#[tauri::command]
fn memory_write(
    app: AppHandle,
    state: State<'_, CanvasState>,
    node_id: String,
    text: String,
) -> Result<(), String> {
    let path = state.orchestrator.memory_path(&node_id);
    if let Some(p) = path.parent() {
        let _ = std::fs::create_dir_all(p);
    }
    std::fs::write(&path, &text).map_err(|e| e.to_string())?;
    emit_control(&app, &ServerMsg::Memory { node_id, text });
    Ok(())
}

#[tauri::command]
fn memory_cards_read(
    app: AppHandle,
    state: State<'_, CanvasState>,
    scope_id: String,
) -> Result<(), String> {
    if scope_id != "main"
        && scope_id != "all"
        && state
            .store
            .workspace_repo(&scope_id)
            .ok()
            .flatten()
            .is_none()
    {
        return Err("unknown memory scope".to_string());
    }
    let cards = state
        .store
        .memory_cards_snapshot(&scope_id)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|(card_id, scope_id, category, title, content, targets)| {
            Ok(canvasd::protocol::SnapshotMemoryCard {
                card_id,
                scope_id,
                category,
                title,
                content,
                targets: serde_json::from_str(&targets).map_err(|e| e.to_string())?,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    emit_control(&app, &ServerMsg::MemoryCards { scope_id, cards });
    Ok(())
}

#[tauri::command]
fn memory_cards_write(
    app: AppHandle,
    state: State<'_, CanvasState>,
    scope_id: String,
    cards: Vec<canvasd::protocol::SnapshotMemoryCard>,
) -> Result<(), String> {
    if scope_id != "main"
        && scope_id != "all"
        && state
            .store
            .workspace_repo(&scope_id)
            .ok()
            .flatten()
            .is_none()
    {
        return Err("unknown memory scope".to_string());
    }
    let mut rows = Vec::with_capacity(cards.len());
    for card in cards {
        canvasd::protocol::validate_memory_card(&card, &scope_id)?;
        let targets = serde_json::to_string(&card.targets).map_err(|e| e.to_string())?;
        rows.push((
            card.card_id,
            card.category,
            card.title,
            card.content,
            targets,
        ));
    }
    state
        .store
        .memory_cards_replace(&scope_id, &rows)
        .map_err(|e| e.to_string())?;
    let cards = state
        .store
        .memory_cards_snapshot(&scope_id)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|(card_id, scope_id, category, title, content, targets)| {
            Ok(canvasd::protocol::SnapshotMemoryCard {
                card_id,
                scope_id,
                category,
                title,
                content,
                targets: serde_json::from_str(&targets).map_err(|e| e.to_string())?,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    emit_control(&app, &ServerMsg::MemoryCards { scope_id, cards });
    Ok(())
}

#[tauri::command]
fn delete_workspace(
    app: AppHandle,
    state: State<'_, CanvasState>,
    workspace_id: String,
) -> Result<(), String> {
    match state.store.workspace_deleted(&workspace_id) {
        Ok(true) => {
            emit_control(&app, &ServerMsg::WorkspaceDeleted { workspace_id });
            Ok(())
        }
        _ => Err("workspace has live agents".to_string()),
    }
}

#[tauri::command]
fn create_workspace(
    app: AppHandle,
    state: State<'_, CanvasState>,
    name: String,
    repo: String,
    board_id: Option<String>,
) -> Result<String, String> {
    // Registering a workspace is an explicit operator gesture — its repo joins
    // the sandbox so the explorer and vault operations can browse it later.
    let expanded_repo = canvasd::paths::expand_tilde(&repo);
    if let Some(canon) = canon_through_missing(&expanded_repo) {
        if !root_allowed(&state.allowed_roots, &canon) {
            persist_allowed_root(&state.allowed_roots, &canon);
        }
    }
    let id = uuid_v4ish();
    state
        .store
        .workspace_created(&id, &name, &repo, board_id.as_deref())
        .map_err(|e| e.to_string())?;
    emit_control(
        &app,
        &ServerMsg::WorkspaceCreated {
            workspace_id: id.clone(),
            name,
            repo,
            board_id,
        },
    );
    Ok(id)
}

/// Set the ordered CLI fallback chain for a workspace — spawned agents
/// whose CLI dies at launch retry with the next entry automatically.
/// Empty means "back to auto" (the machine's auto-detected chain). The
/// board store updates optimistically, so — like the daemon's handler —
/// a success emits nothing; the next snapshot carries the chain either way.
#[tauri::command]
fn set_agent_chain(
    state: State<'_, CanvasState>,
    workspace_id: String,
    chain: Vec<String>,
) -> Result<(), String> {
    state
        .store
        .set_workspace_chain(&workspace_id, &chain)
        .map_err(|e| e.to_string())
}

fn uuid_v4ish() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let rand: u64 = rand::random();
    format!("{:x}{:x}", nanos, rand)[..12].to_string()
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn delegate(
    state: State<'_, CanvasState>,
    from: String,
    name: String,
    command: String,
    task: String,
    cwd: String,
    workspace_id: Option<String>,
    permission: Option<String>,
    account_id: Option<String>,
    board_id: Option<String>,
    initial_input: Option<String>,
    request_id: Option<String>,
) -> Result<String, String> {
    let orchestrator = state.orchestrator.clone();
    tauri::async_runtime::spawn_blocking(move || {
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
                request_id,
                // The desktop UI can delegate from orchestrator cards. Those cards
                // are operator-owned board objects, not agent rows.
                allow_unpersisted_parent: true,
            })
            .map(|child| child.ok_or_else(|| "delegation dispatch is unconfirmed".to_string()))
    })
    .await
    .map_err(|e| format!("delegate worker failed: {e}"))??
}

fn loop_targets(state: &CanvasState, board_id: &str, target: &str) -> Vec<String> {
    let live: HashSet<String> = state.agents.ids().into_iter().collect();
    if target == "*" {
        state
            .store
            .agents_snapshot()
            .unwrap_or_default()
            .into_iter()
            .filter(|a| a.7.as_deref() == Some(board_id) && live.contains(&a.0))
            .map(|a| a.0)
            .collect()
    } else {
        live.contains(target)
            .then(|| target.to_string())
            .into_iter()
            .collect()
    }
}

/// Fire a loop: write its instruction to every resolved target — gated
/// exactly like the automation prompt (supervised + sensitive → held).
fn fire_loop(
    state: &CanvasState,
    row: &canvasd::store::LoopRow,
    manual: bool,
) -> Vec<(String, String)> {
    let (loop_id, board_id, target, instruction, trigger, _, _, _, _, _, _, _) = row;
    let idle = trigger == "idle" && !manual;
    let quiet_window_secs = row.11.unwrap_or(30).max(0) as u64;
    let ids = loop_targets(state, board_id, target)
        .into_iter()
        .filter(|id| !state.pending_inputs.lock().unwrap().contains_key(id))
        .filter(|id| {
            !idle
                || (state.agents.status(id) == Some("idle")
                    && state.agents.silent_for(id).unwrap_or(0) >= quiet_window_secs)
        })
        .collect::<Vec<_>>();
    if ids.is_empty() {
        return Vec::new();
    }
    let claimed = if manual {
        state.store.loop_claim_manual_run(loop_id)
    } else if idle {
        state.store.loop_idle_fired(loop_id, quiet_window_secs)
    } else {
        state.store.loop_fired(loop_id)
    };
    if !claimed.unwrap_or(false) {
        return Vec::new();
    }
    let mut dispatched = Vec::new();
    for id in ids {
        let bytes = format!("{instruction}\n");
        let baseline = state.agents.tail_text(&id).unwrap_or_default();
        // Same supervised-input gate as operator input and automation prompts.
        if !gated_write(state, &id, bytes.as_bytes()) {
            warn!(agent_id = %id, "loop instruction write failed");
            let _ = state.control_events.send(ServerMsg::Error {
                agent_id: Some(id),
                message: "loop prompt dispatch failed; the firing still consumed one attempt"
                    .into(),
            });
        } else {
            dispatched.push((id, baseline));
        }
    }
    dispatched
}

fn workspace_trust_file(repo_root: &std::path::Path) -> Option<PathBuf> {
    use std::hash::{Hash, Hasher};
    let canon = std::fs::canonicalize(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
    let mut first = std::collections::hash_map::DefaultHasher::new();
    canon.hash(&mut first);
    let mut second = std::collections::hash_map::DefaultHasher::new();
    "canvas-workspace-trust".hash(&mut second);
    canon.hash(&mut second);
    Some(
        canvasd::paths::canvas_config_dir()?
            .join("trusted-workspaces")
            .join(format!("{:016x}{:016x}", first.finish(), second.finish())),
    )
}

/// Untrusted workspaces start with every persisted schedule paused until the
/// user explicitly creates or enables one there; that opt-in is remembered
/// outside the workspace so reopening it keeps the user's choice. The marker
/// records the workspace's canvas id so a replacement folder at the same path
/// does not inherit the original workspace's execution trust.
fn workspace_trust_valid(repo_root: &std::path::Path, canvas_id: &str) -> bool {
    workspace_trust_file(repo_root)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .map(|recorded| recorded.trim() == canvas_id)
        .unwrap_or(false)
}
fn mark_workspace_trusted(state: &CanvasState) {
    if std::env::var_os(workspace_launch::UNTRUSTED_WORKSPACE_ENV).is_none() {
        return;
    }
    if let Some(path) = workspace_trust_file(&state.repo_root) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(path, state.store.canvas_id().as_bytes());
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn create_loop(
    app: AppHandle,
    state: State<'_, CanvasState>,
    board_id: String,
    target: String,
    instruction: String,
    trigger: String,
    interval_secs: Option<u64>,
    pattern: Option<String>,
    max_runs: Option<u32>,
) -> Result<String, String> {
    mark_workspace_trusted(&state);
    let trigger = match trigger.as_str() {
        "idle" | "match" => trigger.as_str(),
        _ => "interval",
    };
    let interval = interval_secs.map(|v| v.clamp(30, 86_400));
    let max_runs = max_runs.map(|v| v.clamp(1, 1_000));
    let id = uuid_v4ish();
    state
        .store
        .loop_insert(
            &id,
            &board_id,
            &target,
            &instruction,
            trigger,
            interval,
            pattern.as_deref(),
            max_runs,
        )
        .map_err(|e| e.to_string())?;
    emit_control(
        &app,
        &ServerMsg::LoopSaved {
            l: canvasd::protocol::SnapshotLoop {
                loop_id: id.clone(),
                board_id,
                target,
                instruction,
                trigger: trigger.to_string(),
                interval_secs: interval,
                pattern,
                max_runs,
                run_count: 0,
                enabled: true,
                last_fired_at: None,
            },
        },
    );
    Ok(id)
}

#[tauri::command]
fn run_loop(app: AppHandle, state: State<'_, CanvasState>, loop_id: String) -> Result<(), String> {
    let row = state
        .store
        .loops_snapshot()
        .unwrap_or_default()
        .into_iter()
        .find(|r| r.0 == loop_id)
        .ok_or_else(|| format!("loop not found: {loop_id}"))?;
    fire_loop(&state, &row, true);
    if let Some(l) = state
        .store
        .loops_snapshot()
        .unwrap_or_default()
        .into_iter()
        .find(|r| r.0 == loop_id)
        .map(canvasd::control::loop_to_snapshot)
    {
        emit_control(&app, &ServerMsg::LoopSaved { l });
    }
    Ok(())
}

#[tauri::command]
fn delete_loop(
    app: AppHandle,
    state: State<'_, CanvasState>,
    loop_id: String,
) -> Result<(), String> {
    state
        .store
        .loop_deleted(&loop_id)
        .map_err(|e| e.to_string())?;
    emit_control(&app, &ServerMsg::LoopDeleted { loop_id });
    Ok(())
}

#[tauri::command]
fn pause_all(state: State<'_, CanvasState>, board_id: Option<String>) -> Result<usize, String> {
    let board = board_id.unwrap_or_else(|| "main".to_string());
    let ids = loop_targets(&state, &board, "*");
    state.agents.suspend_many(&ids)
}

#[tauri::command]
fn pause_agent(state: State<'_, CanvasState>, agent_id: String) -> Result<usize, String> {
    state.agents.suspend_many(std::slice::from_ref(&agent_id))
}

#[tauri::command]
fn resume_all(state: State<'_, CanvasState>, board_id: Option<String>) -> Result<usize, String> {
    let board = board_id.unwrap_or_else(|| "main".to_string());
    let ids = loop_targets(&state, &board, "*");
    state.agents.resume_many(&ids)
}

#[tauri::command]
fn continue_agent(state: State<'_, CanvasState>, agent_id: String) -> Result<usize, String> {
    state.agents.resume_many(std::slice::from_ref(&agent_id))
}

#[tauri::command]
fn set_loop_enabled(
    app: AppHandle,
    state: State<'_, CanvasState>,
    loop_id: String,
    enabled: bool,
) -> Result<(), String> {
    if enabled {
        mark_workspace_trusted(&state);
    }
    let changed = state
        .store
        .loop_set_enabled(&loop_id, enabled)
        .map_err(|e| e.to_string())?;
    if !changed {
        return Err("loop missing or prompt-attempt limit reached".into());
    }
    if let Some(l) = state
        .store
        .loops_snapshot()
        .unwrap_or_default()
        .into_iter()
        .find(|r| r.0 == loop_id)
        .map(canvasd::control::loop_to_snapshot)
    {
        emit_control(&app, &ServerMsg::LoopSaved { l });
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn create_automation(
    app: AppHandle,
    state: State<'_, CanvasState>,
    name: String,
    prompt: String,
    command: String,
    workspace_id: Option<String>,
    permission: Option<String>,
    idle_secs: Option<u64>,
    on_approval: Option<String>,
    interval_secs: Option<u64>,
    account_id: Option<String>,
    model: Option<String>,
) -> Result<String, String> {
    mark_workspace_trusted(&state);
    let level = canvasd::protocol::normalize_permission(permission.as_deref());
    let policy = if on_approval.as_deref() == Some("deny") {
        "deny"
    } else {
        "hold"
    };
    let idle = idle_secs.unwrap_or(300).clamp(10, 86_400);
    let interval = interval_secs.map(|v| v.clamp(60, 86_400));
    let id = uuid_v4ish();
    state
        .store
        .automation_created(
            &id,
            &name,
            &prompt,
            &command,
            workspace_id.as_deref(),
            level,
            idle,
            policy,
            interval,
            account_id.as_deref(),
            model.as_deref(),
        )
        .map_err(|e| e.to_string())?;
    if let Ok(Some(row)) = state.store.automation_row(&id) {
        emit_control(
            &app,
            &ServerMsg::AutomationSaved {
                automation: canvasd::control::automation_to_snapshot(row),
            },
        );
    }
    Ok(id)
}

#[tauri::command]
fn run_automation(
    app: AppHandle,
    state: State<'_, CanvasState>,
    automation_id: String,
) -> Result<String, String> {
    let row = state
        .store
        .automation_row(&automation_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "no such automation".to_string())?;
    run_automation_row(&app, &state, row, false, None)
}

/// Shared by the manual run_automation command and the schedule ticker.
fn run_automation_row(
    app: &AppHandle,
    state: &CanvasState,
    row: canvasd::store::AutomationRow,
    scheduled: bool,
    preallocated_agent_id: Option<String>,
) -> Result<String, String> {
    let due = if scheduled { row.10.clone() } else { None };
    let (
        automation_id,
        name,
        prompt,
        command,
        workspace_id,
        permission,
        idle_secs,
        on_approval,
        _,
        _,
        _,
        account_id,
        model,
    ) = row;
    let launch_command = model
        .as_deref()
        .map(|model| format!("{command} --model {model}"))
        .unwrap_or_else(|| command.clone());
    let launch_agent_id = preallocated_agent_id.unwrap_or_else(canvasd::agent::new_agent_id);
    if due.is_none() {
        state
            .store
            .automation_manual_reserved(&automation_id, &launch_agent_id, idle_secs, &on_approval)
            .map_err(|error| format!("automation launch reservation failed: {error}"))?;
    }
    let (id, run_board, ready) = state
        .orchestrator
        .spawn_fresh_with_id(
            &launch_agent_id,
            &name,
            &launch_command,
            ".",
            workspace_id.as_deref(),
            &permission,
            None,
            account_id.as_deref(),
            // The prompt rides the fallback state: a chain fallback before
            // injection re-runs the automation on the replacement CLI.
            Some(&prompt),
            None,
            None,
            // Guardrails attach inside the spawn — before the registration
            // gate fires — and ride the fallback state, so a replacement keeps
            // the idle alert and approval policy of the original run.
            Some((idle_secs.max(0) as u64, on_approval == "deny")),
            false,
            false,
        )
        .inspect_err(|_| {
            if let Some(at) = &due {
                if let Err(e) = state.store.automation_record_tick(&automation_id, at, None) {
                    eprintln!("automation failure receipt unavailable {e}");
                }
            } else if let Err(e) = state
                .store
                .automation_manual_spawn_failed(&automation_id, &launch_agent_id)
            {
                eprintln!("manual automation failure receipt unavailable {e}");
            }
        })?;
    let receipt = match due {
        Some(at) => state
            .store
            .automation_record_tick(&automation_id, &at, Some(&id)),
        None => state
            .store
            .automation_manual_started(&automation_id, &id, idle_secs, &on_approval),
    };
    if let Err(e) = receipt {
        eprintln!("automation receipt unavailable {e}");
    }
    if let Ok(Some((_, _, _, _, _, _, _, _, last_run_at, _, next_run_at, _, _))) =
        state.store.automation_row(&automation_id)
    {
        emit_control(
            app,
            &ServerMsg::AutomationRan {
                automation_id: automation_id.clone(),
                last_run_at,
                next_run_at,
            },
        );
    }
    let wt = state
        .agents
        .worktree(&id)
        .map(|p| p.to_string_lossy().to_string());
    emit_control(
        app,
        &ServerMsg::Spawned {
            agent_id: id.clone(),
            name,
            command: launch_command.clone(),
            permission,
            workspace_id,
            board_id: run_board,
            fallback_from: None,
            worktree: wt,
            private: state
                .orchestrator
                .store
                .bot_run_has_agent(&id)
                .unwrap_or(false),
            session: state.orchestrator.store.agent_session(&id).ok().flatten(),
        },
    );
    // Inject the saved prompt — the kernel PTY buffer holds it until the
    // CLI reads stdin, through the same supervised-input gate as operator input.
    let bytes = format!("{prompt}\n");
    let disposition = state
        .orchestrator
        .gated_write_disposition(&id, bytes.as_bytes());
    // Prompt disposition vs. fallback retry:
    // - written or held: the fallback-state copy STAYS — fallback only
    //   fires when the original died within seconds of launch, so its copy
    //   of the prompt never completed (a write into the kernel PTY buffer
    //   of a dying CLI delivers nothing); the replacement re-runs it.
    // - dropped by deny-policy: a deliberate drop must NOT retry on the
    //   replacement — clear the copy so fallback skips re-injection.
    if matches!(disposition, Ok(InputDisposition::Denied)) {
        if let Some(fb) = state.pending_fallbacks.lock().unwrap().get_mut(&id) {
            fb.initial_input = None;
        }
    }
    // Registration for this run is complete (guardrails inside orchestrator spawn,
    // prompt disposition above) — release the exit watcher before surfacing a
    // write error, so even that path cannot strand the exit watcher.
    let _ = ready.send(());
    disposition?;
    Ok(id)
}

#[tauri::command]
fn set_automation_enabled(
    app: AppHandle,
    state: State<'_, CanvasState>,
    automation_id: String,
    enabled: bool,
) -> Result<(), String> {
    if enabled {
        mark_workspace_trusted(&state);
    }
    let changed = state
        .store
        .automation_set_enabled(&automation_id, enabled)
        .map_err(|error| error.to_string())?;
    if !changed {
        return Err("automation missing or has no repeating schedule".into());
    }
    if let Ok(Some(row)) = state.store.automation_row(&automation_id) {
        emit_control(
            &app,
            &ServerMsg::AutomationSaved {
                automation: canvasd::control::automation_to_snapshot(row),
            },
        );
    }
    Ok(())
}

#[tauri::command]
fn delete_automation(
    app: AppHandle,
    state: State<'_, CanvasState>,
    automation_id: String,
) -> Result<(), String> {
    state
        .store
        .automation_deleted(&automation_id)
        .map_err(|e| e.to_string())?;
    emit_control(&app, &ServerMsg::AutomationDeleted { automation_id });
    Ok(())
}

#[tauri::command]
fn pty_input(
    app: AppHandle,
    state: State<'_, CanvasState>,
    agent_id: String,
    data: String,
) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&data)
        .map_err(|e| e.to_string())?;
    match state
        .orchestrator
        .gated_write_disposition(&agent_id, &bytes)
    {
        Ok(_) => Ok(()),
        Err(message) => {
            emit_control(
                &app,
                &ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: message.clone(),
                },
            );
            Err(message)
        }
    }
}

#[tauri::command]
fn coordinator_input(
    state: State<'_, CanvasState>,
    canvas_id: String,
    board_id: String,
    agent_id: String,
    request_id: String,
    data: String,
    input_mode: Option<canvasd::protocol::CoordinatorInputMode>,
) -> CoordinatorInputReceipt {
    state
        .orchestrator
        .coordinator_input(&CoordinatorInputRequest {
            canvas_id,
            board_id,
            agent_id,
            request_id,
            data,
            input_mode: input_mode.unwrap_or_default(),
        })
}

#[tauri::command]
fn approve_input(state: State<'_, CanvasState>, agent_id: String) -> Result<(), String> {
    state.orchestrator.approve_input(&agent_id)
}

#[tauri::command]
fn deny_input(state: State<'_, CanvasState>, agent_id: String) -> Result<(), String> {
    state.orchestrator.deny_input(&agent_id)
}

#[tauri::command]
fn decide_acp_permission(
    state: State<'_, CanvasState>,
    agent_id: String,
    permission_id: u64,
    option_id: String,
    kind: canvasd::acp_runtime::AcpPermissionKind,
) -> Result<(), String> {
    state
        .orchestrator
        .agents
        .decide_acp_permission(&agent_id, permission_id, &option_id, kind)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn cancel_acp_permission(
    state: State<'_, CanvasState>,
    agent_id: String,
    permission_id: u64,
) -> Result<(), String> {
    state
        .orchestrator
        .agents
        .cancel_acp_permission(&agent_id, permission_id)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_permission(
    app: AppHandle,
    state: State<'_, CanvasState>,
    agent_id: String,
    permission: String,
) -> Result<(), String> {
    let level = canvasd::protocol::normalize_permission(Some(&permission));
    state.agents.set_permission(&agent_id, level);
    state
        .store
        .set_agent_permission(&agent_id, level)
        .map_err(|e| e.to_string())?;
    emit_control(
        &app,
        &ServerMsg::PermissionChanged {
            agent_id,
            permission: level.to_string(),
        },
    );
    Ok(())
}

#[tauri::command]
fn pty_resize(
    state: State<'_, CanvasState>,
    agent_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state
        .agents
        .resize(&agent_id, cols, rows)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn confirm_destructive(
    state: State<'_, CanvasState>,
    agent_id: String,
    action: String,
) -> Result<(), String> {
    state.orchestrator.confirm_destructive(&agent_id, &action)
}

#[tauri::command]
fn move_node(
    state: State<'_, CanvasState>,
    agent_id: String,
    x: f64,
    y: f64,
) -> Result<(), String> {
    state
        .store
        .save_node_position(&agent_id, x, y)
        .map_err(|e| e.to_string())
}

/// Stream an exited agent's on-disk transcript back as PTY frames —
/// opening a dead node's terminal shows its history, not a blank screen.
#[tauri::command]
fn transcript(
    app: AppHandle,
    state: State<'_, CanvasState>,
    agent_id: String,
) -> Result<(), String> {
    match state.agents.scrollback(&agent_id) {
        Some(buf) if !buf.is_empty() => {
            emit_pty(&app, &agent_id, &buf);
            Ok(())
        }
        _ => Err("no transcript for agent".into()),
    }
}

#[tauri::command]
fn diff_detail(
    app: AppHandle,
    state: State<'_, CanvasState>,
    agent_id: String,
) -> Result<(), String> {
    let wt = state.agents.worktree(&agent_id).or_else(|| {
        state
            .store
            .agent_worktree(&agent_id)
            .ok()
            .flatten()
            .map(std::path::PathBuf::from)
    });
    match wt {
        Some(wt) => {
            emit_control(
                &app,
                &ServerMsg::DiffDetail {
                    agent_id,
                    diff: dirty_diff(&wt),
                },
            );
            Ok(())
        }
        None => Err("no such agent".into()),
    }
}

#[tauri::command]
fn connector_list(
    state: State<'_, CanvasState>,
    board_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let board_id = board_id.unwrap_or_else(|| "main".to_string());
    let (connectors, grants, audit) = state.connector_service.inventory(&board_id)?;
    serde_json::to_value(serde_json::json!({
        "connectors": connectors,
        "grants": grants,
        "audit": audit,
    }))
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn slack_connect(
    state: State<'_, CanvasState>,
    label: String,
    token: String,
    board_id: Option<String>,
) -> Result<canvasd::store::connectors::ConnectorRecord, String> {
    let service = state.connector_service.clone();
    tauri::async_runtime::spawn_blocking(move || service.connect_slack(&label, &token, board_id))
        .await
        .map_err(|e| format!("connector worker failed: {e}"))?
}

#[tauri::command]
fn slack_disconnect(
    state: State<'_, CanvasState>,
    connector_id: String,
    board_id: Option<String>,
) -> Result<canvasd::store::connectors::ConnectorRecord, String> {
    state
        .connector_service
        .disconnect_slack(&connector_id, board_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn slack_grant_create(
    state: State<'_, CanvasState>,
    connector_id: String,
    channel: String,
    holder_kind: String,
    holder_id: String,
    board_id: Option<String>,
    mode: String,
) -> Result<canvasd::store::connectors::ConnectorGrant, String> {
    state.connector_service.create_slack_grant(
        &connector_id,
        &channel,
        holder_kind,
        holder_id,
        board_id,
        mode,
    )
}

#[tauri::command]
fn slack_grant_set_enabled(
    state: State<'_, CanvasState>,
    grant_id: String,
    enabled: bool,
) -> Result<canvasd::store::connectors::ConnectorGrant, String> {
    state
        .connector_service
        .set_slack_grant_enabled(&grant_id, enabled)
}

#[tauri::command]
fn slack_grant_delete(
    state: State<'_, CanvasState>,
    grant_id: String,
) -> Result<canvasd::store::connectors::ConnectorGrant, String> {
    state.connector_service.delete_slack_grant(&grant_id)
}

#[tauri::command]
async fn slack_post(
    state: State<'_, CanvasState>,
    connector_id: Option<String>,
    channel: String,
    text: String,
    board_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let service = state.connector_service.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        service.slack_post(SlackPostCommand {
            connector_id,
            channel,
            text,
            board_id,
            actor: SlackPostActor::Operator,
        })
    })
    .await
    .map_err(|e| format!("connector worker failed: {e}"))?;
    let success = outcome.map_err(|failure| failure.message)?;
    serde_json::to_value(serde_json::json!({
        "connector_id": success.connector_id,
        "channel": success.channel,
        "ts": success.ts,
        "agent_id": success.agent_id,
    }))
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn snapshot(app: AppHandle, state: State<'_, CanvasState>) -> Result<serde_json::Value, String> {
    // Transcript replay stays a Tauri-only transport concern: buffered PTY
    // scrollback is emitted before the snapshot so a reopened terminal shows
    // history instead of a blank screen. The snapshot payload itself is the
    // exact shared ServerMsg construction used by both WS control sockets.
    for id in state.agents.list() {
        if let Some(buf) = state.agents.scrollback(&id) {
            if !buf.is_empty() {
                emit_pty(&app, &id, &buf);
            }
        }
    }
    let approvals = canvasd::control::approval_lines(&state.pending_inputs);
    let mut msg = canvasd::control::snapshot_message(
        &state.store,
        &state.agents,
        &state.repo_root,
        canvasd::control::repo_url(&state.repo_root),
        approvals,
    )
    .map_err(|e| e.to_string())?;
    if let ServerMsg::Snapshot { features, .. } = &mut msg {
        features.push("connectors_slack_post".to_string());
        features.push("connectors_slack_grant_delete".to_string());
    }
    serde_json::to_value(msg).map_err(|e| e.to_string())
}

/// One bookmark-bar entry for the web launcher's bookmarks section.
#[derive(serde::Serialize)]
struct ChromeBookmark {
    name: String,
    url: String,
    /// Name of the bookmark_bar folder it sits in (None = loose on the bar).
    folder: Option<String>,
}

fn collect_bookmarks(
    node: &serde_json::Value,
    folder: Option<&str>,
    out: &mut Vec<ChromeBookmark>,
) {
    if out.len() >= 40 {
        return;
    }
    match node.get("type").and_then(|t| t.as_str()) {
        Some("url") => {
            if let (Some(name), Some(url)) = (
                node.get("name").and_then(|v| v.as_str()),
                node.get("url").and_then(|v| v.as_str()),
            ) {
                out.push(ChromeBookmark {
                    name: name.to_string(),
                    url: url.to_string(),
                    folder: folder.map(String::from),
                });
            }
        }
        Some("folder") => {
            let name = node
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("bookmarks")
                .to_string();
            if let Some(children) = node.get("children").and_then(|c| c.as_array()) {
                for c in children {
                    collect_bookmarks(c, Some(&name), out);
                }
            }
        }
        _ => {}
    }
}

/// Local Chrome bookmark bar — the web launcher renders these as chips.
/// Desktop-only: the daemon client hides the section entirely.
#[tauri::command]
fn chrome_bookmarks() -> Vec<ChromeBookmark> {
    let Some(home) = std::env::var_os("HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
    else {
        return Vec::new();
    };
    let roots = [
        home.join(".config/google-chrome"),
        home.join(".config/chromium"),
        home.join("Library/Application Support/Google/Chrome"),
        home.join("AppData/Local/Google/Chrome/User Data"),
    ];
    // Every profile holds its own Bookmarks file — users browsing from a
    // secondary profile would otherwise see nothing (or the wrong bar).
    let mut paths: Vec<PathBuf> = Vec::new();
    for root in roots.iter().filter(|r| r.is_dir()) {
        let mut profiles: Vec<PathBuf> = std::fs::read_dir(root)
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| e.path())
                    .filter(|p| {
                        p.file_name()
                            .and_then(|n| n.to_str())
                            .map(|n| n == "Default" || n.starts_with("Profile "))
                            .unwrap_or(false)
                    })
                    .collect()
            })
            .unwrap_or_default();
        profiles.sort();
        paths.extend(profiles.into_iter().map(|p| p.join("Bookmarks")));
    }
    let mut out = Vec::new();
    for path in paths {
        if out.len() >= 40 {
            break;
        }
        let Some(json) = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        else {
            continue;
        };
        if let Some(children) = json
            .get("roots")
            .and_then(|r| r.get("bookmark_bar"))
            .and_then(|b| b.get("children"))
            .and_then(|c| c.as_array())
        {
            for c in children {
                collect_bookmarks(c, None, &mut out);
            }
        }
    }
    out
}

// GitHub proxy fallback and its tests live in `canvasd::github`, so the
// desktop command and daemon route cannot drift.

#[cfg(test)]
type ProcResult = canvasd::github::ProcResult;
#[cfg(test)]
type ProcRunner = canvasd::github::ProcRunner;

#[cfg(test)]
async fn github_body(path: &str, run: &mut ProcRunner) -> Vec<u8> {
    canvasd::github::body(path, run).await
}

/// GET /api/github's native answer — the panel's fetch goes through this
/// command instead of a daemon route. Returns the upstream body verbatim
/// (it is always JSON), exactly like the daemon's proxy.
#[tauri::command]
async fn github_proxy(path: String) -> Result<String, String> {
    let body = canvasd::github::fetch_body(&path).await;
    Ok(String::from_utf8_lossy(&body).to_string())
}

#[cfg(test)]
mod github_proxy_tests {
    use super::{github_body, ProcResult};
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    /// Every process invocation the fallback chain made, in order.
    type RecordedCalls = Arc<Mutex<Vec<(String, Vec<String>)>>>;

    /// Scripted runner: records every (cmd, args) invocation and answers
    /// from a queue of canned results keyed in call order.
    struct Scripted {
        calls: RecordedCalls,
        answers: VecDeque<ProcResult>,
    }

    impl Scripted {
        fn new(answers: Vec<ProcResult>) -> (Self, RecordedCalls) {
            let calls = Arc::new(Mutex::new(Vec::new()));
            (
                Scripted {
                    calls: calls.clone(),
                    answers: answers.into(),
                },
                calls,
            )
        }

        fn runner(
            mut self,
        ) -> impl FnMut(
            String,
            Vec<String>,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = ProcResult> + Send>>
               + Send {
            move |cmd, args| {
                self.calls.lock().unwrap().push((cmd, args));
                let answer = self.answers.pop_front().unwrap_or(None);
                Box::pin(async move { answer })
            }
        }
    }

    fn ok(body: &str) -> ProcResult {
        Some((true, body.as_bytes().to_vec()))
    }

    fn failed() -> ProcResult {
        Some((false, Vec::new()))
    }

    #[tokio::test]
    async fn gh_success_short_circuits_curl() {
        let (scripted, calls) = Scripted::new(vec![ok("[{\"number\":1}]")]);
        let mut runner = scripted.runner();
        let body = github_body("repos/o/r/pulls?state=open", &mut runner).await;
        assert_eq!(body, b"[{\"number\":1}]");
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 1, "curl must not run when gh succeeds");
        assert_eq!(
            calls[0],
            (
                "gh".to_string(),
                vec!["api".to_string(), "repos/o/r/pulls?state=open".to_string()]
            )
        );
    }

    #[tokio::test]
    async fn gh_failure_falls_back_to_anonymous_curl() {
        let (scripted, calls) = Scripted::new(vec![failed(), ok("{\"items\":[]}")]);
        let mut runner = scripted.runner();
        let body = github_body("repos/o/r/issues", &mut runner).await;
        assert_eq!(body, b"{\"items\":[]}");
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[1].0, "curl");
        assert_eq!(
            calls[1].1,
            vec![
                "-sf".to_string(),
                "-H".to_string(),
                "Accept: application/vnd.github+json".to_string(),
                "https://api.github.com/repos/o/r/issues".to_string()
            ]
        );
    }

    #[tokio::test]
    async fn missing_gh_and_curl_serve_the_unavailable_message() {
        // None = the binary never even spawned (not installed).
        let (scripted, _) = Scripted::new(vec![None, None]);
        let mut runner = scripted.runner();
        let body = github_body("repos/o/r/pulls", &mut runner).await;
        let text = String::from_utf8(body).unwrap();
        assert!(text.contains("github unavailable"));
    }

    #[tokio::test]
    async fn gh_success_with_empty_stdout_wins_over_curl() {
        // `gh api` success is authoritative even when the body is empty —
        // matching the daemon, which returns gh's stdout verbatim on exit 0.
        let (scripted, calls) = Scripted::new(vec![Some((true, Vec::new()))]);
        let mut runner = scripted.runner();
        let body = github_body("user", &mut runner).await;
        assert!(body.is_empty());
        assert_eq!(calls.lock().unwrap().len(), 1);
    }
}

/// State for the embedded share server: the published bytes plus the store
/// the export endpoint reads from.
#[derive(Clone)]
struct ShareServerState {
    shares: ShareMap,
    store: Arc<Store>,
}

#[derive(Clone)]
struct EmbeddedAssetState {
    tickets: EmbeddedAssetTickets,
    write_tickets: EmbeddedWriteTickets,
    allowed_roots: Arc<Mutex<Vec<PathBuf>>>,
    control_events: broadcast::Sender<ServerMsg>,
}

#[derive(serde::Deserialize)]
struct EmbeddedAssetQuery {
    ticket: String,
}

/// GET /api/vault-asset?ticket=… — one-time binary stream for native webview
/// media. The ticket already binds a canonical sandboxed path, so the endpoint
/// accepts no caller-controlled dir/path pair at all.
async fn embedded_vault_asset(
    axum::extract::State(state): axum::extract::State<EmbeddedAssetState>,
    axum::extract::Query(query): axum::extract::Query<EmbeddedAssetQuery>,
) -> axum::response::Response {
    use axum::response::IntoResponse;

    let ticket = {
        let mut tickets = state.tickets.lock().unwrap();
        tickets
            .remove(&query.ticket)
            .filter(|ticket| ticket.expires > std::time::Instant::now())
    };
    let Some(ticket) = ticket else {
        return (
            axum::http::StatusCode::NOT_FOUND,
            "vault asset ticket not found",
        )
            .into_response();
    };
    // Revalidate containment at read time, not only when the ticket was
    // minted: a symlink swap inside the vault must not turn a valid 60s
    // ticket into a read primitive for files outside the granted roots.
    let canonical = match tokio::fs::canonicalize(&ticket.file).await {
        Ok(path) => path,
        Err(_) => {
            return (axum::http::StatusCode::NOT_FOUND, "vault asset not found").into_response()
        }
    };
    if !canonical.starts_with(&ticket.root)
        || !canvasd::sandbox::root_allowed(&state.allowed_roots, &canonical)
    {
        return (axum::http::StatusCode::NOT_FOUND, "vault asset not found").into_response();
    }
    let metadata = match tokio::fs::metadata(&canonical).await {
        Ok(metadata) if metadata.is_file() => metadata,
        _ => return (axum::http::StatusCode::NOT_FOUND, "vault asset not found").into_response(),
    };
    if metadata.len() > MAX_EMBEDDED_ASSET_BYTES {
        return (
            axum::http::StatusCode::PAYLOAD_TOO_LARGE,
            "vault asset too large",
        )
            .into_response();
    }
    let file = match tokio::fs::File::open(&canonical).await {
        Ok(file) => file,
        Err(error) => {
            return (
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                error.to_string(),
            )
                .into_response()
        }
    };
    let body = axum::body::Body::from_stream(tokio_util::io::ReaderStream::new(file));
    axum::response::Response::builder()
        .status(axum::http::StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, ticket.mime)
        .header(axum::http::header::CONTENT_LENGTH, metadata.len())
        .header(axum::http::header::CONTENT_DISPOSITION, "attachment")
        .header(axum::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(body)
        .unwrap_or_else(|_| {
            (
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                "could not stream vault asset",
            )
                .into_response()
        })
}

/// GET /api/vault-read?ticket=… — one-time raw markdown read for the native
/// webview. Unlike generic assets, markdown must prove valid UTF-8 before the
/// reader adopts it as text.
async fn embedded_vault_read(
    axum::extract::State(state): axum::extract::State<EmbeddedAssetState>,
    axum::extract::Query(query): axum::extract::Query<EmbeddedAssetQuery>,
) -> axum::response::Response {
    use axum::response::IntoResponse;

    let ticket = {
        let mut tickets = state.tickets.lock().unwrap();
        tickets
            .remove(&query.ticket)
            .filter(|ticket| ticket.expires > std::time::Instant::now())
    };
    let Some(ticket) = ticket else {
        return (
            axum::http::StatusCode::NOT_FOUND,
            "vault read ticket not found",
        )
            .into_response();
    };
    let canonical = match tokio::fs::canonicalize(&ticket.file).await {
        Ok(path) => path,
        Err(_) => {
            return (axum::http::StatusCode::NOT_FOUND, "vault note not found").into_response()
        }
    };
    if !canonical.starts_with(&ticket.root)
        || !canvasd::sandbox::root_allowed(&state.allowed_roots, &canonical)
    {
        return (axum::http::StatusCode::NOT_FOUND, "vault note not found").into_response();
    }
    let metadata = match tokio::fs::metadata(&canonical).await {
        Ok(metadata) if metadata.is_file() => metadata,
        _ => return (axum::http::StatusCode::NOT_FOUND, "vault note not found").into_response(),
    };
    if metadata.len() > MAX_EMBEDDED_ASSET_BYTES {
        return (
            axum::http::StatusCode::PAYLOAD_TOO_LARGE,
            "vault note too large",
        )
            .into_response();
    }
    let bytes = match tokio::fs::read(&canonical).await {
        Ok(bytes) => bytes,
        Err(error) => {
            return (
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                error.to_string(),
            )
                .into_response()
        }
    };
    if std::str::from_utf8(&bytes).is_err() {
        return (
            axum::http::StatusCode::UNPROCESSABLE_ENTITY,
            "vault note is not valid UTF-8",
        )
            .into_response();
    }
    use sha2::{Digest, Sha256};
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    let len = bytes.len() as u64;
    axum::response::Response::builder()
        .status(axum::http::StatusCode::OK)
        .header(
            axum::http::header::CONTENT_TYPE,
            "text/plain; charset=utf-8",
        )
        .header(axum::http::header::CONTENT_LENGTH, len)
        .header("x-canvas-vault-sha256", sha256)
        .header(axum::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(axum::body::Body::from(bytes))
        .unwrap_or_else(|_| {
            (
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                "could not stream vault note",
            )
                .into_response()
        })
}

/// POST /api/vault-write?ticket=… — one-time raw markdown write for the
/// native webview. The ticket binds the sandboxed target and write mode; the
/// body carries only the note bytes, never a JSON/base64 copy.
async fn embedded_vault_write(
    axum::extract::State(state): axum::extract::State<EmbeddedAssetState>,
    axum::extract::Query(query): axum::extract::Query<EmbeddedAssetQuery>,
    text: String,
) -> axum::response::Response {
    use axum::response::IntoResponse;

    if text.len() > MAX_EMBEDDED_ASSET_BYTES as usize {
        return (
            axum::http::StatusCode::PAYLOAD_TOO_LARGE,
            "vault note exceeds the 64 MiB write limit",
        )
            .into_response();
    }
    let ticket = {
        let mut tickets = state.write_tickets.lock().unwrap();
        tickets
            .remove(&query.ticket)
            .filter(|ticket| ticket.expires > std::time::Instant::now())
    };
    let Some(ticket) = ticket else {
        return (
            axum::http::StatusCode::NOT_FOUND,
            "vault write ticket not found",
        )
            .into_response();
    };
    let Some(canonical) = canvasd::sandbox::canon_through_missing(&ticket.file) else {
        return (axum::http::StatusCode::NOT_FOUND, "vault note not found").into_response();
    };
    if !canonical.starts_with(&ticket.root)
        || !canvasd::sandbox::root_allowed(&state.allowed_roots, &canonical)
    {
        return (axum::http::StatusCode::NOT_FOUND, "vault note not found").into_response();
    }

    let result = if ticket.create_only {
        canvasd::vault::create_text_if_absent(&canonical, &text)
    } else if ticket.recreate_missing {
        match ticket.base_sha256.as_deref() {
            Some(digest) => canvasd::vault::write_snapshot_text_digest(&canonical, &text, digest),
            None => canvasd::vault::write_snapshot_text(&canonical, &text, None),
        }
    } else {
        match ticket.base_sha256.as_deref() {
            Some(digest) => canvasd::vault::write_text_if_digest_matches(&canonical, &text, digest),
            None => canvasd::vault::write_text_if_unchanged(&canonical, &text, None),
        }
    };
    match result {
        Ok(()) => {
            use sha2::{Digest, Sha256};
            let sha256 = format!("{:x}", Sha256::digest(text.as_bytes()));
            let size = text.len() as u64;
            let _ = state.control_events.send(ServerMsg::VaultFileChanged {
                dir: Some(ticket.dir),
                path: ticket.path,
                size,
                sha256,
            });
            axum::Json(serde_json::json!({ "success": true })).into_response()
        }
        Err(error) => {
            let conflict = error.contains("file changed on disk")
                || error.contains("already exists")
                || error.contains("invalid vault base digest");
            let status = if conflict {
                axum::http::StatusCode::CONFLICT
            } else {
                axum::http::StatusCode::BAD_REQUEST
            };
            (status, error).into_response()
        }
    }
}

fn embedded_vault_asset_router(
    tickets: EmbeddedAssetTickets,
    write_tickets: EmbeddedWriteTickets,
    allowed_roots: Arc<Mutex<Vec<PathBuf>>>,
    control_events: broadcast::Sender<ServerMsg>,
) -> axum::Router {
    axum::Router::new()
        .route("/api/vault-asset", axum::routing::get(embedded_vault_asset))
        .route("/api/vault-read", axum::routing::get(embedded_vault_read))
        .route(
            "/api/vault-write",
            axum::routing::post(embedded_vault_write)
                .layer(axum::extract::DefaultBodyLimit::max(68 * 1024 * 1024)),
        )
        .with_state(EmbeddedAssetState {
            tickets,
            write_tickets,
            allowed_roots,
            control_events,
        })
        .layer(tower_http::cors::CorsLayer::permissive())
}

/// GET /share/{id} — same contract as the daemon's: public (the unguessable
/// id is the capability), bytes streamed inline with their mime type.
async fn share_server_get(
    axum::extract::State(state): axum::extract::State<ShareServerState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let doc = state.shares.lock().unwrap().get(&id).cloned();
    match doc {
        Some((title, mime, body)) => {
            // Same policy as the daemon: active content never executes in
            // the share server's origin — it degrades to an attachment.
            let (ctype, disp) = canvasd::share::serve_as(&title, &mime);
            (
                [
                    (axum::http::header::CONTENT_TYPE, ctype),
                    (axum::http::header::CONTENT_DISPOSITION, disp),
                    (
                        axum::http::header::X_CONTENT_TYPE_OPTIONS,
                        "nosniff".to_string(),
                    ),
                ],
                axum::body::Body::from(body),
            )
                .into_response()
        }
        None => (
            axum::http::StatusCode::NOT_FOUND,
            "share not found — it lives only while the app runs",
        )
            .into_response(),
    }
}

/// GET /api/export — the same store dump the daemon serves. Localhost-only
/// exposure: this reveals nothing a local process can't already read from
/// `.canvas/board.db` on disk (unlike the daemon, which can be LAN-bound
/// and therefore keeps it behind the session token).
async fn share_server_export(
    axum::extract::State(state): axum::extract::State<ShareServerState>,
) -> axum::Json<serde_json::Value> {
    axum::Json(canvasd::export::state_json(&state.store))
}

/// The share server's routes, factored out so tests can serve the real
/// router over a real socket — axum 0.8's `{id}` path syntax is exactly
/// the kind of wiring detail a handler-level test never exercises.
fn share_router(shares: ShareMap, store: Arc<Store>) -> axum::Router {
    axum::Router::new()
        .route("/share/{id}", axum::routing::get(share_server_get))
        .route("/api/export", axum::routing::get(share_server_export))
        .with_state(ShareServerState { shares, store })
}

/// Embedded HTTP server behind share-by-link. The native shell runs no
/// daemon, but a share link is only useful when a browser can open it —
/// the webview's `tauri://` origin can't serve anything. Binds 127.0.0.1 on
/// an ephemeral port: never a fixed one, because the daemon owns 4242 and
/// two coexisting Canvas runtimes must not fight over a well-known port.
/// The share URL handed to the user carries the actual port, so the
/// ephemerality is invisible to the copy-paste flow.
fn embedded_router(
    shares: ShareMap,
    store: Arc<Store>,
    orchestrator: Orchestrator,
    control_auth: canvasd::control::ControlAuth,
    connector_service: ConnectorService,
    asset_tickets: EmbeddedAssetTickets,
    write_tickets: EmbeddedWriteTickets,
    allowed_roots: Arc<Mutex<Vec<PathBuf>>>,
) -> axum::Router {
    // One localhost ephemeral server, three surfaces: public unguessable share
    // links, the token-authenticated agent control socket, and one-ticket
    // vault-media streams for the native webview.
    let control_events = orchestrator.control_sender();
    share_router(shares, store)
        .merge(canvasd::control::router_with_connector_service(
            orchestrator,
            control_auth,
            Some(connector_service),
        ))
        .merge(embedded_vault_asset_router(
            asset_tickets,
            write_tickets,
            allowed_roots,
            control_events,
        ))
}

#[allow(clippy::too_many_arguments)]
fn spawn_share_server(
    listener: std::net::TcpListener,
    shares: ShareMap,
    store: Arc<Store>,
    orchestrator: Orchestrator,
    control_auth: canvasd::control::ControlAuth,
    connector_service: ConnectorService,
    asset_tickets: EmbeddedAssetTickets,
    write_tickets: EmbeddedWriteTickets,
    allowed_roots: Arc<Mutex<Vec<PathBuf>>>,
) {
    if let Err(e) = listener.set_nonblocking(true) {
        warn!(error = %e, "share server could not go non-blocking — sharing disabled");
        return;
    }
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(listener) {
            Ok(l) => l,
            Err(e) => {
                warn!(error = %e, "share server listener conversion failed");
                return;
            }
        };
        if let Err(e) = axum::serve(
            listener,
            embedded_router(
                shares,
                store,
                orchestrator,
                control_auth,
                connector_service,
                asset_tickets,
                write_tickets,
                allowed_roots,
            ),
        )
        .await
        {
            warn!(error = %e, "embedded server stopped");
        }
    });
}

/// What the daemon's POST /api/share answers, but with an absolute URL:
/// there is no web origin in the native shell, so the copied link has to
/// carry host and port with it.
#[derive(serde::Serialize)]
struct ShareCreated {
    id: String,
    url: String,
}

/// POST /api/share's native answer — publish artifact bytes in memory and
/// hand back the browser-openable link. Lives exactly as long as the app
/// does, same as the daemon's version.
#[tauri::command]
fn share_create(
    state: State<'_, CanvasState>,
    title: String,
    mime: String,
    b64: String,
) -> Result<ShareCreated, String> {
    let port = state
        .share_port
        .ok_or_else(|| "share server unavailable — restart the app".to_string())?;
    let mut shares = state.shares.lock().unwrap();
    let stored_bytes = shares
        .values()
        .map(|(_, _, bytes)| bytes.len())
        .fold(0usize, usize::saturating_add);
    let prepared = canvasd::share::prepare(&title, &mime, &b64, shares.len(), stored_bytes)
        .map_err(|error| error.message().to_string())?;
    let id = prepared.id;
    shares.insert(id.clone(), (prepared.title, prepared.mime, prepared.body));
    Ok(ShareCreated {
        url: format!("http://127.0.0.1:{port}/share/{id}"),
        id,
    })
}

/// GET /api/export's native answer as a command — the same JSON the
/// embedded server answers over HTTP for curl-driven workflows. Full
/// board-state dump: boards, layout, agents, workspaces, delegations.
#[tauri::command]
fn export_state(state: State<'_, CanvasState>) -> Result<serde_json::Value, String> {
    Ok(canvasd::export::state_json(&state.store))
}

/// Export a transactionally consistent copy of local SQLite board state.
#[tauri::command]
fn backup_database(destination: String, state: State<'_, CanvasState>) -> Result<(), String> {
    state
        .store
        .backup_database(std::path::Path::new(&destination))
        .map_err(|error| format!("could not export database snapshot: {error:#}"))
}

#[tauri::command]
fn inspect_database_snapshot(
    path: String,
    state: State<'_, CanvasState>,
) -> Result<canvasd::store::DatabaseSnapshotPreview, String> {
    state
        .store
        .inspect_database_snapshot(std::path::Path::new(&path))
        .map_err(|error| format!("could not inspect database snapshot: {error:#}"))
}

#[tauri::command]
fn database_restore_pending(state: State<'_, CanvasState>) -> Result<bool, String> {
    state
        .store
        .database_restore_pending()
        .map_err(|error| format!("could not check for a scheduled restore: {error:#}"))
}

#[tauri::command]
async fn schedule_database_restore(
    state: State<'_, CanvasState>,
    path: String,
    canvas_id: String,
) -> Result<(), String> {
    let store = Arc::clone(&state.store);
    tauri::async_runtime::spawn_blocking(move || {
        store.schedule_database_restore(Path::new(&path), &canvas_id)
    })
    .await
    .map_err(|error| format!("restore preparation could not finish: {error}"))?
    .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
fn cancel_database_restore(state: State<'_, CanvasState>) -> Result<(), String> {
    state
        .store
        .cancel_database_restore()
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
fn backup_export_pending(state: State<'_, CanvasState>) -> Result<Option<String>, String> {
    canvasd::backup_package::pending_export(&state.store)
        .map(|destination| destination.map(|path| path.to_string_lossy().into_owned()))
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
fn schedule_backup_export(
    state: State<'_, CanvasState>,
    destination: String,
) -> Result<(), String> {
    canvasd::backup_package::schedule_export(&state.store, Path::new(&destination))
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
fn cancel_backup_export(state: State<'_, CanvasState>) -> Result<(), String> {
    canvasd::backup_package::cancel_export(&state.store).map_err(|error| format!("{error:#}"))
}

#[tauri::command]
async fn restore_backup_package(source: String, destination: String) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        canvasd::backup_package::restore(Path::new(&destination), Path::new(&source))
    })
    .await
    .map_err(|error| format!("backup recovery could not finish: {error}"))?
    .map_err(|error| format!("{error:#}"))
}

fn separate_workspace_root(current: &Path, workspace: &Path) -> anyhow::Result<PathBuf> {
    use anyhow::Context;

    let workspace = workspace
        .canonicalize()
        .context("find the workspace folder")?;
    anyhow::ensure!(
        workspace
            != current
                .canonicalize()
                .context("find the current workspace")?,
        "this workspace is already open"
    );
    anyhow::ensure!(workspace.is_dir(), "choose a workspace folder");
    Ok(workspace)
}

fn backup_workspace_root(current: &Path, workspace: &Path) -> anyhow::Result<PathBuf> {
    use anyhow::Context;

    let workspace = separate_workspace_root(current, workspace)?;
    let metadata = std::fs::symlink_metadata(workspace.join(".canvas/board.db"))
        .context("the selected folder has no Canvas board database")?;
    anyhow::ensure!(
        metadata.is_file(),
        "the selected folder has no regular board database"
    );
    Ok(workspace)
}

fn project_workspace_root(current: &Path, workspace: &Path) -> anyhow::Result<PathBuf> {
    use anyhow::Context;
    use std::io::ErrorKind;

    let workspace = separate_workspace_root(current, workspace)?;
    anyhow::ensure!(
        workspace.join(".git").exists(),
        "choose the root folder of an existing Git checkout"
    );
    let mut git = canvasd::git::command()?;
    let head = git
        .args(["rev-parse", "--verify", "HEAD"])
        .current_dir(&workspace)
        .output()
        .context("could not inspect the project's Git history")?;
    anyhow::ensure!(
        head.status.success(),
        "the Git checkout has no commits yet; commit something before opening it"
    );

    let data = workspace.join(".canvas");
    match std::fs::symlink_metadata(&data) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => anyhow::bail!("the project's .canvas path must be a local folder"),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(workspace),
        Err(error) => return Err(error).context("could not inspect the project's Canvas data"),
    }
    match std::fs::symlink_metadata(data.join("board.db")) {
        Ok(metadata) if metadata.is_file() => {}
        Ok(_) => anyhow::bail!("the project's Canvas database must be a regular file"),
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("could not inspect the project's Canvas database"),
    }
    Ok(workspace)
}

#[tauri::command]
async fn open_project_workspace(
    state: State<'_, CanvasState>,
    workspace: String,
) -> Result<workspace_launch::LaunchOutcome, String> {
    let current = state.repo_root.clone();
    let workspace = tauri::async_runtime::spawn_blocking(move || {
        project_workspace_root(&current, Path::new(&workspace))
    })
    .await
    .map_err(|error| format!("workspace inspection could not finish: {error}"))?
    .map_err(|error| format!("{error:#}"))?;
    launch_workspace_window(&workspace).await
}

#[tauri::command]
async fn open_backup_workspace(
    state: State<'_, CanvasState>,
    workspace: String,
) -> Result<workspace_launch::LaunchOutcome, String> {
    let current = state.repo_root.clone();
    let store = Arc::clone(&state.store);
    let workspace = tauri::async_runtime::spawn_blocking(move || {
        use anyhow::Context;

        let workspace = backup_workspace_root(&current, Path::new(&workspace))?;
        store
            .inspect_database_snapshot(&workspace.join(".canvas/board.db"))
            .context("could not read the selected Canvas workspace")?;
        Ok::<_, anyhow::Error>(workspace)
    })
    .await
    .map_err(|error| format!("workspace inspection could not finish: {error}"))?
    .map_err(|error| format!("{error:#}"))?;
    launch_workspace_window(&workspace).await
}

async fn launch_workspace_window(
    workspace: &Path,
) -> Result<workspace_launch::LaunchOutcome, String> {
    let executable = std::env::current_exe()
        .map_err(|error| format!("could not find the Canvas executable: {error}"))?;
    workspace_launch::launch_workspace(&executable, workspace)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
fn workspace_view_ready(
    app: AppHandle,
    state: State<'_, CanvasState>,
    canvas_id: String,
) -> Result<(), String> {
    let Some(report) = app.try_state::<WorkspaceLaunchReport>() else {
        return Ok(());
    };
    if canvas_id != state.store.canvas_id() {
        return Err("the window loaded a different Canvas board".into());
    }
    report.acknowledge().map_err(|error| {
        warn!(%error, "could not report workspace readiness");
        "could not confirm that the workspace opened".to_string()
    })
}

fn show_backup_export_result(
    app: &AppHandle,
    result: anyhow::Result<Option<canvasd::backup_package::ScheduledExport>>,
) {
    use canvasd::backup_package::ScheduledExport;
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let (kind, title, message) = match result {
        Ok(None) => return,
        Ok(Some(ScheduledExport::Exported {
            destination,
            transcripts,
        })) => (
            MessageDialogKind::Info,
            "Backup saved",
            format!(
                "Canvas saved the board and {transcripts} terminal transcripts to:\n{}",
                destination.display()
            ),
        ),
        Ok(Some(ScheduledExport::Deferred)) => (
            MessageDialogKind::Warning,
            "Backup still pending",
            "Quit every copy of Canvas and canvasd using this workspace, then reopen Canvas to export the backup.".into(),
        ),
        Ok(Some(ScheduledExport::Interrupted { destination })) => (
            MessageDialogKind::Warning,
            "Backup was interrupted",
            format!(
                "Check the destination before scheduling another backup:\n{}",
                destination.display()
            ),
        ),
        Err(error) => (
            MessageDialogKind::Error,
            "Backup could not finish",
            format!("{error:#}"),
        ),
    };
    app.dialog()
        .message(message)
        .title(title)
        .kind(kind)
        .show(|_| {});
}

fn show_database_restore_result(
    app: &AppHandle,
    result: anyhow::Result<Option<canvasd::store::ScheduledDatabaseRestore>>,
) {
    use canvasd::store::ScheduledDatabaseRestore;
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let (kind, title, message) = match result {
        Ok(None) => return,
        Ok(Some(ScheduledDatabaseRestore::Restored { rollback })) => {
            let mut message =
                "Your board database was restored. Scheduled automations and loops are paused."
                    .to_string();
            if let Some(path) = rollback {
                message.push_str(&format!(
                    "\n\nPrevious database snapshot:\n{}",
                    path.display()
                ));
            }
            (MessageDialogKind::Info, "Board restored", message)
        }
        Ok(Some(ScheduledDatabaseRestore::Deferred)) => (
            MessageDialogKind::Warning,
            "Board restore still pending",
            "Another Canvas or canvasd process is using the board. Quit every process using this board, then reopen Canvas to apply the restore.".into(),
        ),
        Ok(Some(ScheduledDatabaseRestore::Interrupted { snapshot })) => (
            MessageDialogKind::Warning,
            "Board restore was interrupted",
            format!(
                "Review the current boards before retrying. Canvas preserved the selected snapshot at:\n{}",
                snapshot.display()
            ),
        ),
        Err(error) => (
            MessageDialogKind::Error,
            "Board restore could not finish",
            format!("{error:#}"),
        ),
    };
    app.dialog()
        .message(message)
        .title(title)
        .kind(kind)
        .show(|_| {});
}

#[tauri::command]
async fn recover_snapshot_content(
    app: AppHandle,
    state: State<'_, CanvasState>,
    path: String,
    canvas_id: String,
) -> Result<(usize, usize, usize), String> {
    let store = Arc::clone(&state.store);
    let canvasd::store::RecoveredBoardContent {
        boards,
        notes,
        artifacts,
    } = tauri::async_runtime::spawn_blocking(move || {
        store.recover_snapshot_content(Path::new(&path), &canvas_id)
    })
    .await
    .map_err(|error| format!("board recovery could not finish: {error}"))?
    .map_err(|error| format!("could not recover board content: {error:#}"))?;
    let counts = (boards.len(), notes.len(), artifacts.len());
    emit_control(
        &app,
        &ServerMsg::SnapshotNotesRecovered {
            boards,
            notes,
            artifacts,
        },
    );
    Ok(counts)
}

#[tauri::command]
fn local_data_location(state: State<'_, CanvasState>) -> String {
    state.store.database_path().display().to_string()
}

#[cfg(test)]
mod workspace_launch_tests {
    use super::{
        backup_workspace_root, project_workspace_root, WorkspaceLaunchReport, WorkspaceLock,
    };

    #[test]
    fn workspace_lock_creates_the_canvas_folder_for_fresh_projects() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(".canvas/.workspace-open");
        let lock = WorkspaceLock::acquire(path.clone()).unwrap();
        assert!(path.is_file());
        drop(lock);
        assert!(!path.exists());
    }

    fn git(folder: &std::path::Path, args: &[&str]) {
        let result = canvasd::git::command()
            .unwrap()
            .args(args)
            .current_dir(folder)
            .output()
            .unwrap();
        assert!(result.status.success(), "git {args:?} failed");
    }

    #[test]
    fn project_workspace_requires_a_committed_git_checkout() {
        let current = tempfile::tempdir().unwrap();
        let selected = tempfile::tempdir().unwrap();
        assert!(project_workspace_root(current.path(), selected.path()).is_err());

        git(selected.path(), &["init"]);
        assert!(project_workspace_root(current.path(), selected.path()).is_err());

        git(
            selected.path(),
            &[
                "-c",
                "user.email=test@example.com",
                "-c",
                "user.name=test",
                "commit",
                "--allow-empty",
                "-m",
                "init",
            ],
        );
        assert_eq!(
            project_workspace_root(current.path(), selected.path()).unwrap(),
            selected.path().canonicalize().unwrap()
        );
        assert!(project_workspace_root(current.path(), current.path()).is_err());
    }

    #[test]
    fn project_workspace_rejects_a_symlinked_canvas_database() {
        let current = tempfile::tempdir().unwrap();
        let selected = tempfile::tempdir().unwrap();
        git(selected.path(), &["init"]);
        git(
            selected.path(),
            &[
                "-c",
                "user.email=test@example.com",
                "-c",
                "user.name=test",
                "commit",
                "--allow-empty",
                "-m",
                "init",
            ],
        );
        std::fs::create_dir_all(selected.path().join(".canvas")).unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("board.db"), b"db").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                outside.path().join("board.db"),
                selected.path().join(".canvas/board.db"),
            )
            .unwrap();
            assert!(project_workspace_root(current.path(), selected.path()).is_err());
        }
    }

    #[test]
    fn backup_workspace_requires_a_separate_canvas_database() {
        let current = tempfile::tempdir().unwrap();
        let selected = tempfile::tempdir().unwrap();
        assert!(backup_workspace_root(current.path(), selected.path()).is_err());
        std::fs::create_dir_all(selected.path().join(".canvas")).unwrap();
        std::fs::write(selected.path().join(".canvas/board.db"), b"db").unwrap();
        assert_eq!(
            backup_workspace_root(current.path(), selected.path()).unwrap(),
            selected.path().canonicalize().unwrap()
        );
        assert!(backup_workspace_root(current.path(), current.path()).is_err());
    }

    #[test]
    fn workspace_readiness_marker_is_idempotent_and_preserves_existing_content() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("ready");
        assert!(WorkspaceLaunchReport::from_path("ready".into()).is_none());
        let report = WorkspaceLaunchReport::from_path(path.clone()).unwrap();
        report.acknowledge().unwrap();
        report.acknowledge().unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
        std::fs::write(&path, b"existing").unwrap();
        assert!(report.acknowledge().is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"existing");
    }
}

#[cfg(test)]
mod share_server_tests {
    use super::{share_server_export, share_server_get, ShareMap, ShareServerState};
    use axum::extract::{Path, State as AxumState};
    use axum::response::IntoResponse;
    use canvasd::store::Store;
    use std::sync::{Arc, Mutex};

    fn fixture() -> (ShareServerState, ShareMap, tempfile::TempDir) {
        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(tmp.path()).unwrap());
        let shares: ShareMap = Arc::new(Mutex::new(std::collections::HashMap::new()));
        let state = ShareServerState {
            shares: shares.clone(),
            store,
        };
        (state, shares, tmp)
    }

    #[tokio::test]
    async fn serves_stored_bytes_with_mime_and_pdf_disposition() {
        let (state, shares, _tmp) = fixture();
        shares.lock().unwrap().insert(
            "abcdef0123456789".to_string(),
            (
                "digest".to_string(),
                "application/pdf".to_string(),
                b"%PDF".to_vec(),
            ),
        );
        let response = share_server_get(AxumState(state), Path("abcdef0123456789".to_string()))
            .await
            .into_response();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_eq!(response.headers()["content-type"], "application/pdf");
        assert_eq!(
            response.headers()["content-disposition"],
            "inline; filename=\"digest.pdf\""
        );
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"%PDF");
    }

    #[tokio::test]
    async fn unknown_share_ids_are_a_plain_404() {
        let (state, _, _tmp) = fixture();
        let response = share_server_get(AxumState(state), Path("0000000000000000".to_string()))
            .await
            .into_response();
        assert_eq!(response.status(), axum::http::StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn vault_asset_ticket_streams_bytes_once_with_mime() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("clip.mp4");
        std::fs::write(&file, b"video-bytes").unwrap();
        let tickets: super::EmbeddedAssetTickets =
            Arc::new(Mutex::new(std::collections::HashMap::new()));
        tickets.lock().unwrap().insert(
            "ticket-1".to_string(),
            super::EmbeddedAssetTicket {
                file,
                root: std::fs::canonicalize(tmp.path()).unwrap(),
                mime: "video/mp4".to_string(),
                expires: std::time::Instant::now() + std::time::Duration::from_secs(30),
            },
        );
        let (control_events, _) = tokio::sync::broadcast::channel(4);
        let state = super::EmbeddedAssetState {
            tickets,
            write_tickets: Arc::new(Mutex::new(std::collections::HashMap::new())),
            allowed_roots: Arc::new(Mutex::new(vec![std::fs::canonicalize(tmp.path()).unwrap()])),
            control_events,
        };
        let response = super::embedded_vault_asset(
            AxumState(state.clone()),
            axum::extract::Query(super::EmbeddedAssetQuery {
                ticket: "ticket-1".to_string(),
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_eq!(response.headers()["content-type"], "video/mp4");
        assert_eq!(response.headers()["content-length"], "11");
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"video-bytes");

        let second = super::embedded_vault_asset(
            AxumState(state),
            axum::extract::Query(super::EmbeddedAssetQuery {
                ticket: "ticket-1".to_string(),
            }),
        )
        .await
        .into_response();
        assert_eq!(second.status(), axum::http::StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn vault_read_ticket_streams_valid_utf8_once() {
        let tmp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        let file = tmp.path().join("note.md");
        std::fs::write(&file, "# note\n\nbody\n").unwrap();
        let tickets: super::EmbeddedAssetTickets =
            Arc::new(Mutex::new(std::collections::HashMap::new()));
        tickets.lock().unwrap().insert(
            "read-ticket".to_string(),
            super::EmbeddedAssetTicket {
                file,
                root: root.clone(),
                mime: "text/plain; charset=utf-8".to_string(),
                expires: std::time::Instant::now() + std::time::Duration::from_secs(30),
            },
        );
        let (control_events, _) = tokio::sync::broadcast::channel(4);
        let state = super::EmbeddedAssetState {
            tickets,
            write_tickets: Arc::new(Mutex::new(std::collections::HashMap::new())),
            allowed_roots: Arc::new(Mutex::new(vec![root])),
            control_events,
        };
        let response = super::embedded_vault_read(
            AxumState(state.clone()),
            axum::extract::Query(super::EmbeddedAssetQuery {
                ticket: "read-ticket".to_string(),
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&body[..], b"# note\n\nbody\n");

        let second = super::embedded_vault_read(
            AxumState(state),
            axum::extract::Query(super::EmbeddedAssetQuery {
                ticket: "read-ticket".to_string(),
            }),
        )
        .await
        .into_response();
        assert_eq!(second.status(), axum::http::StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn vault_write_ticket_writes_large_body_once_and_broadcasts_metadata() {
        use sha2::{Digest, Sha256};
        let tmp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        let file = tmp.path().join("large.md");
        std::fs::write(&file, "original").unwrap();
        let digest = format!("{:x}", Sha256::digest(b"original"));
        let write_tickets: super::EmbeddedWriteTickets =
            Arc::new(Mutex::new(std::collections::HashMap::new()));
        write_tickets.lock().unwrap().insert(
            "write-ticket".to_string(),
            super::EmbeddedWriteTicket {
                file: file.clone(),
                root: root.clone(),
                dir: tmp.path().to_string_lossy().to_string(),
                path: "large.md".to_string(),
                base_sha256: Some(digest),
                create_only: false,
                recreate_missing: false,
                expires: std::time::Instant::now() + std::time::Duration::from_secs(30),
            },
        );
        let (control_events, mut events) = tokio::sync::broadcast::channel(4);
        let state = super::EmbeddedAssetState {
            tickets: Arc::new(Mutex::new(std::collections::HashMap::new())),
            write_tickets,
            allowed_roots: Arc::new(Mutex::new(vec![root])),
            control_events,
        };
        let large = format!("{}\n", "x".repeat(1024 * 1024 + 17));
        let response = super::embedded_vault_write(
            AxumState(state.clone()),
            axum::extract::Query(super::EmbeddedAssetQuery {
                ticket: "write-ticket".to_string(),
            }),
            large.clone(),
        )
        .await
        .into_response();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), large);
        match events.try_recv().unwrap() {
            canvasd::protocol::ServerMsg::VaultFileChanged {
                path, size, sha256, ..
            } => {
                assert_eq!(path, "large.md");
                assert_eq!(size, large.len() as u64);
                assert_eq!(sha256, format!("{:x}", Sha256::digest(large.as_bytes())));
            }
            other => panic!("expected vault file change event, got {other:?}"),
        }

        let second = super::embedded_vault_write(
            AxumState(state),
            axum::extract::Query(super::EmbeddedAssetQuery {
                ticket: "write-ticket".to_string(),
            }),
            large,
        )
        .await
        .into_response();
        assert_eq!(second.status(), axum::http::StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn vault_write_ticket_enforces_digest_conflicts() {
        use sha2::{Digest, Sha256};
        let tmp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        let file = tmp.path().join("note.md");
        std::fs::write(&file, "current-on-disk").unwrap();
        let write_tickets: super::EmbeddedWriteTickets =
            Arc::new(Mutex::new(std::collections::HashMap::new()));
        write_tickets.lock().unwrap().insert(
            "conflict-ticket".to_string(),
            super::EmbeddedWriteTicket {
                file,
                root: root.clone(),
                dir: tmp.path().to_string_lossy().to_string(),
                path: "note.md".to_string(),
                base_sha256: Some(format!("{:x}", Sha256::digest(b"stale-base"))),
                create_only: false,
                recreate_missing: false,
                expires: std::time::Instant::now() + std::time::Duration::from_secs(30),
            },
        );
        let (control_events, _) = tokio::sync::broadcast::channel(4);
        let state = super::EmbeddedAssetState {
            tickets: Arc::new(Mutex::new(std::collections::HashMap::new())),
            write_tickets,
            allowed_roots: Arc::new(Mutex::new(vec![root])),
            control_events,
        };
        let response = super::embedded_vault_write(
            AxumState(state),
            axum::extract::Query(super::EmbeddedAssetQuery {
                ticket: "conflict-ticket".to_string(),
            }),
            "draft".to_string(),
        )
        .await
        .into_response();
        assert_eq!(response.status(), axum::http::StatusCode::CONFLICT);
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("note.md")).unwrap(),
            "current-on-disk"
        );
    }

    #[tokio::test]
    async fn export_answers_the_versioned_state_dump() {
        let (state, _, _tmp) = fixture();
        let axum::Json(dump) = share_server_export(AxumState(state)).await;
        assert_eq!(dump["version"], 1);
        assert!(!dump["boards"].as_array().unwrap().is_empty());
    }

    /// Raw HTTP/1.0 GET over a real TCP stream — no client dependency, and
    /// the response is assertable as plain text.
    async fn raw_get(port: u16, path: &str) -> String {
        raw_request(port, path, "Connection: close\r\n").await
    }

    /// Raw websocket-upgrade GET. The auth decision lives after axum's
    /// upgrade extractor, so a plain GET would fail earlier with a generic
    /// 400 and prove nothing about the token gate. Reads only headers: a
    /// rejected upgrade keeps the HTTP connection alive, so read_to_end hangs.
    async fn raw_ws_upgrade_get(port: u16, path: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        stream
            .write_all(
                format!(
                    "GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut out = Vec::new();
        let mut buf = [0u8; 1024];
        while !out.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = tokio::time::timeout(std::time::Duration::from_secs(2), stream.read(&mut buf))
                .await
                .expect("timed out waiting for upgrade response headers")
                .unwrap();
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
        }
        String::from_utf8_lossy(&out).to_string()
    }

    async fn raw_request(port: u16, path: &str, headers: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        stream
            .write_all(
                format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n{headers}\r\n").as_bytes(),
            )
            .await
            .unwrap();
        let mut out = Vec::new();
        stream.read_to_end(&mut out).await.unwrap();
        String::from_utf8_lossy(&out).to_string()
    }

    #[tokio::test]
    async fn share_routes_roundtrip_over_a_real_socket() {
        let (state, shares, _tmp) = fixture();
        shares.lock().unwrap().insert(
            "0123456789abcdef".to_string(),
            (
                "digest".to_string(),
                "application/pdf".to_string(),
                b"%PDF-1.4".to_vec(),
            ),
        );
        let router = super::share_router(state.shares.clone(), state.store.clone());
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0u16))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });

        // The share link itself: exact bytes, mime, inline disposition.
        let res = raw_get(port, "/share/0123456789abcdef").await;
        assert!(res.starts_with("HTTP/1.1 200"), "got: {res}");
        assert!(res.contains("content-type: application/pdf"));
        assert!(res.contains("content-disposition: inline; filename=\"digest.pdf\""));
        assert!(res.ends_with("%PDF-1.4"));

        // Unknown ids are the same 404 the daemon answers.
        let res = raw_get(port, "/share/ffffffffffffffff").await;
        assert!(res.starts_with("HTTP/1.1 404"), "got: {res}");
        assert!(res.contains("share not found"));

        // The export route answers the versioned dump as JSON.
        let res = raw_get(port, "/api/export").await;
        assert!(res.starts_with("HTTP/1.1 200"), "got: {res}");
        assert!(res.contains("\"version\":1"), "got: {res}");
    }

    #[tokio::test]
    async fn embedded_asset_route_roundtrips_over_a_real_socket() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("voice.m4a");
        std::fs::write(&file, b"audio-bytes").unwrap();
        let tickets: super::EmbeddedAssetTickets =
            Arc::new(Mutex::new(std::collections::HashMap::new()));
        tickets.lock().unwrap().insert(
            "socket-ticket".to_string(),
            super::EmbeddedAssetTicket {
                file,
                root: std::fs::canonicalize(tmp.path()).unwrap(),
                mime: "audio/mp4".to_string(),
                expires: std::time::Instant::now() + std::time::Duration::from_secs(30),
            },
        );
        let (control_events, _) = tokio::sync::broadcast::channel(4);
        let router = super::embedded_vault_asset_router(
            tickets,
            Arc::new(Mutex::new(std::collections::HashMap::new())),
            Arc::new(Mutex::new(vec![std::fs::canonicalize(tmp.path()).unwrap()])),
            control_events,
        );
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0u16))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });

        let res = raw_get(port, "/api/vault-asset?ticket=socket-ticket").await;
        assert!(res.starts_with("HTTP/1.1 200"), "got: {res}");
        assert!(res.contains("content-type: audio/mp4"), "got: {res}");
        assert!(res.contains("access-control-allow-origin: *"), "got: {res}");
        assert!(res.ends_with("audio-bytes"), "got: {res}");

        let res = raw_get(port, "/api/vault-asset?ticket=socket-ticket").await;
        assert!(res.starts_with("HTTP/1.1 404"), "got: {res}");
    }

    #[tokio::test]
    async fn embedded_router_mounts_share_and_control_socket_together() {
        let (state, shares, tmp) = fixture();
        shares.lock().unwrap().insert(
            "0123456789abcdef".to_string(),
            (
                "digest".to_string(),
                "application/pdf".to_string(),
                b"%PDF-1.4".to_vec(),
            ),
        );
        let agents = Arc::new(canvasd::agent::AgentManager::new());
        agents.set_transcript_dir(tmp.path().join(".canvas").join("transcripts"));
        let orchestrator = canvasd::orchestrate::Orchestrator::new(
            state.store.clone(),
            agents,
            tmp.path().to_path_buf(),
            canvasd::orchestrate::tokio_task_spawner(),
        );
        let router = super::embedded_router(
            state.shares.clone(),
            state.store.clone(),
            orchestrator,
            canvasd::control::ControlAuth::new("secret".to_string()),
            canvasd::connectors::service::ConnectorService::new(
                state.store.clone(),
                Some(Arc::new(
                    canvasd::connectors::secrets::ConnectorSecretStore::config_file(tmp.path()),
                )),
                Arc::new(Mutex::new(
                    canvasd::connectors::slack::DEFAULT_API_BASE.to_string(),
                )),
            ),
            Arc::new(Mutex::new(std::collections::HashMap::new())),
            Arc::new(Mutex::new(std::collections::HashMap::new())),
            Arc::new(Mutex::new(vec![std::fs::canonicalize(tmp.path()).unwrap()])),
        );
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0u16))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });

        // The public share route survived the merge.
        let res = raw_get(port, "/share/0123456789abcdef").await;
        assert!(res.starts_with("HTTP/1.1 200"), "got: {res}");
        // And /ws exists on the same port, gated before the upgrade. Without
        // the merge this path would be a router 404 rather than an auth 401.
        let res = raw_ws_upgrade_get(port, "/ws?token=wrong").await;
        assert!(res.starts_with("HTTP/1.1 401"), "got: {res}");
    }
}

/// Where the board lives when nothing points anywhere else.
///
/// - `CANVAS_REPO` wins (dev / power-user override).
/// - A terminal launch inside a canvas-looking directory (one that already
///   has `.canvas` state or is a git repo) keeps the cwd behavior the
///   daemon always had.
/// - Everything else — a Finder/launchd launch, whose cwd is `/` and where
///   `Store::open` dies trying to create `/.canvas` (the launch crash), or
///   a random folder — lands in the per-user default `~/Canvas`.
fn pick_repo_root(canvas_repo: Option<&str>, cwd: &Path, home: &Path) -> PathBuf {
    if let Some(dir) = canvas_repo.map(str::trim).filter(|dir| !dir.is_empty()) {
        return PathBuf::from(dir);
    }
    let looks_like_board = cwd.join(".canvas").is_dir() || cwd.join(".git").exists();
    if looks_like_board && cwd.parent().is_some() {
        return cwd.to_path_buf();
    }
    home.join("Canvas")
}

/// Quote one path for POSIX `/bin/sh` single-quote syntax.
fn posix_shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

/// Contents of the generated Unix canvasctl shim. The native app cannot rely
/// on a sibling canvasctl binary (the Tauri executable lives in a different
/// target/install layout), so the shim re-enters this same executable through
/// its hidden CLI mode. The implementation is the shared `canvasd::ctl` one,
/// not a divergent copy.
#[cfg(not(windows))]
fn canvasctl_shim_contents(exe: &Path) -> String {
    format!(
        "#!/bin/sh\n# Generated by Canvas; overwritten when the app path changes.\nexec {} --canvasctl \"$@\"\n",
        posix_shell_quote(&exe.to_string_lossy())
    )
}

/// Windows command-file equivalent. `%*` preserves the original argument
/// splitting closely enough for canvasctl's simple flag/value surface.
#[cfg(windows)]
fn canvasctl_shim_contents(exe: &Path) -> String {
    format!(
        "@echo off\r\nrem Generated by Canvas; overwritten when the app path changes.\r\n\"{}\" --canvasctl %*\r\n",
        exe.to_string_lossy()
    )
}

/// GUI-subsystem Windows binaries do not automatically own a console when a
/// batch shim launches them from cmd. For the hidden CLI mode, attach to the
/// parent console and materialize missing standard handles so canvasctl's
/// stdout/stderr behave like a real command. Valid inherited handles (pipes,
/// files, or an already-attached console) are deliberately preserved.
#[cfg(windows)]
fn attach_parent_console_for_canvasctl() {
    use windows_sys::Win32::Foundation::{GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows_sys::Win32::System::Console::{
        AttachConsole, GetStdHandle, SetStdHandle, ATTACH_PARENT_PROCESS, STD_ERROR_HANDLE,
        STD_OUTPUT_HANDLE,
    };

    fn missing(handle: HANDLE) -> bool {
        handle.is_null() || handle == INVALID_HANDLE_VALUE
    }

    unsafe {
        let out_missing = missing(GetStdHandle(STD_OUTPUT_HANDLE));
        let err_missing = missing(GetStdHandle(STD_ERROR_HANDLE));
        if !out_missing && !err_missing {
            return;
        }
        if AttachConsole(ATTACH_PARENT_PROCESS) == 0 {
            return;
        }
        if out_missing || err_missing {
            let conout = CreateFileW(
                windows_sys::w!("CONOUT$"),
                GENERIC_WRITE,
                FILE_SHARE_WRITE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            );
            if !missing(conout) {
                if out_missing {
                    let _ = SetStdHandle(STD_OUTPUT_HANDLE, conout);
                }
                if err_missing {
                    let _ = SetStdHandle(STD_ERROR_HANDLE, conout);
                }
            }
        }
    }
}

/// Install/update the user-level shim and return the directory PTYs should
/// prepend to PATH. Lives in user config, never the board repo: checkout
/// contents must not be able to replace the control binary agents execute.
fn install_canvasctl_shim() -> Option<PathBuf> {
    let dir = canvasd::paths::canvas_config_dir()?.join("bin");
    let exe = std::env::current_exe()
        .ok()
        .and_then(|p| std::fs::canonicalize(&p).ok().or(Some(p)))?;
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join(if cfg!(windows) {
        "canvasctl.cmd"
    } else {
        "canvasctl"
    });
    std::fs::write(&path, canvasctl_shim_contents(&exe)).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).ok()?;
    }
    Some(dir)
}

fn rebuild_pending_results(core: &Orchestrator) -> anyhow::Result<()> {
    let live: HashMap<_, _> = core.agents.statuses().into_iter().collect();
    for (edge, child) in core.store.unresolved_delegations()? {
        if live.get(&child).is_some_and(|status| *status != "exited") {
            core.pending_results.lock().unwrap().insert(child, edge);
        } else {
            let files = core
                .store
                .agent_worktree_abs(&child, &core.repo_root)
                .ok()
                .flatten()
                .map(|worktree| dirty_file_count(&worktree))
                .unwrap_or(0);
            let _ = core.store.delegation_failed(&edge, files);
        }
    }
    Ok(())
}

/// Adopt supervised shells that outlived the previous desktop runtime.
/// The store sweep above can only close results already printed while the
/// app was down; live workers additionally need their in-memory ticket map
/// rebuilt so a CANVAS_RESULT printed after relaunch resolves the same edge.
fn restore_native_sessions(
    core: &Orchestrator,
    port: Option<u16>,
    auth: &canvasd::control::ControlAuth,
) -> anyhow::Result<()> {
    #[cfg(unix)]
    {
        for (id, name, command, worktree, _, _, permission, _, _) in core.store.agents_snapshot()? {
            let (output, mut output_rx) = tokio::sync::mpsc::channel(256);
            let (exits, mut exit_rx) = tokio::sync::mpsc::unbounded_channel();
            let worktree_path = core
                .store
                .agent_worktree_abs(&id, &core.repo_root)
                .ok()
                .flatten()
                .unwrap_or_else(|| Path::new(&worktree).to_path_buf());
            let Some(shim_root) = core.agents.reattach_detached(
                &id,
                &name,
                &command,
                &worktree_path,
                &permission,
                output,
                exits,
            ) else {
                continue;
            };
            canvasd::control::restore_automation_guardrail(&core.store, &core.agents, &id);
            if let Some(port) = port {
                if let Err(error) = canvasd::shim_proto::write_runtime_file(
                    &canvasd::shim_proto::runtime_path(&shim_root, &id),
                    port,
                    &auth.issue_agent_token(&id),
                ) {
                    warn!(%error, agent_id = %id, "could not refresh reattached canvasctl credential");
                }
            } else {
                let runtime = canvasd::shim_proto::runtime_path(&shim_root, &id);
                if let Err(error) = std::fs::remove_file(&runtime) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        warn!(%error, agent_id = %id, "could not remove stale native control address");
                    }
                }
                warn!(agent_id = %id, "reattached terminal has no native control server; in-PTY orchestration is unavailable");
            }

            let output_core = core.clone();
            tauri::async_runtime::spawn(async move {
                while let Some((id, bytes)) = output_rx.recv().await {
                    output_core.emit_pty(&id, &bytes);
                }
            });
            let exit_core = core.clone();
            let exit_auth = auth.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(id) = exit_rx.recv().await {
                    let exited_at = std::time::Instant::now();
                    let replacement_live = exit_core.agents.is_alive(&id);
                    if !replacement_live {
                        exit_auth.revoke_agent_exiting_at(&id, exited_at);
                    }
                    let startup_error = exit_core
                        .agents
                        .scrollback(&id)
                        .and_then(|output| canvasd::agent::shell_startup_failure(&output));
                    if let Some(message) = startup_error.clone() {
                        exit_core.emit_control(ServerMsg::Error {
                            agent_id: Some(id.clone()),
                            message,
                        });
                    }
                    if !replacement_live {
                        let _ = exit_core.store.automation_run_agent_exited(&id);
                        let _ = exit_core
                            .store
                            .bot_run_agent_exited(&id, startup_error.as_deref());
                    }
                    let _ = exit_core.store.agent_status(&id, "exited");
                    exit_core.agents.clear_automation(&id);
                    if let Some(edge_id) = exit_core.pending_results.lock().unwrap().remove(&id) {
                        let summary = exit_core
                            .agents
                            .scrollback(&id)
                            .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
                            .and_then(|tail| {
                                canvas_result_line_for(exit_core.agents.cli_kind(&id), &tail)
                            })
                            .map(|summary| summary.trim().to_string());
                        let files = exit_core
                            .store
                            .agent_worktree_abs(&id, &exit_core.repo_root)
                            .ok()
                            .flatten()
                            .map(|worktree| dirty_file_count(&worktree))
                            .unwrap_or(0);
                        if let Some(summary) = summary {
                            let _ = exit_core
                                .store
                                .delegation_resolved(&edge_id, &summary, files);
                            exit_core.emit_control(ServerMsg::Result {
                                edge_id,
                                summary,
                                files,
                            });
                        } else {
                            let _ = exit_core.store.delegation_failed(&edge_id, files);
                            exit_core.emit_control(ServerMsg::DelegationFailed { edge_id });
                        }
                    }
                    exit_core.emit_control(ServerMsg::Status {
                        agent_id: id,
                        status: AgentStatus::Exited,
                        source: StatusSource::Process,
                    });
                }
            });
        }

        rebuild_pending_results(core)?;
    }
    #[cfg(not(unix))]
    {
        let _ = (core, port, auth);
    }
    Ok(())
}

#[cfg(test)]
mod native_restart_tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn native_restart_restores_live_shell_and_refreshes_control_address() {
        use canvasd::shim_proto::{runtime_path, shim_dir};
        use std::time::Duration;

        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        assert!(std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(root)
            .status()
            .unwrap()
            .success());
        let transcripts = root.join(".canvas/transcripts");
        std::fs::create_dir_all(&transcripts).unwrap();
        let id = "native-restart";
        let worktree = root.join(".canvas-worktrees").join(id);
        let manager = AgentManager::new();
        manager.set_transcript_dir(transcripts.clone());
        // Cargo test may run from a relocated test bundle on macOS. Use
        // the exact target-specific input that Tauri packages.
        let shim = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("binaries")
            .join(format!(
                "canvasd-agent-shim-{}-apple-darwin",
                std::env::consts::ARCH
            ));
        assert!(shim.is_file(), "missing bundled macOS supervisor");
        manager.set_shim_exe(shim);
        let (out, mut output) = tokio::sync::mpsc::channel(32);
        let (exit, _exits) = tokio::sync::mpsc::unbounded_channel();
        manager
            .spawn_with_id(id, "worker", "sh", ".", root, "supervised", out, exit, &[])
            .unwrap();
        let store = Store::open(root).unwrap();
        store
            .agent_spawned(
                id,
                "worker",
                "sh",
                worktree.to_str().unwrap(),
                None,
                "supervised",
                Some("main"),
                None,
            )
            .unwrap();
        manager
            .write(id, b"saved=survived; echo before-$saved\r")
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut text = String::new();
            while !text.contains("before-survived") {
                let (_, chunk) = output.recv().await.unwrap();
                text.push_str(&String::from_utf8_lossy(&chunk));
            }
        })
        .await
        .unwrap();
        drop(manager);
        drop(store);

        let agents = Arc::new(AgentManager::new());
        agents.set_transcript_dir(transcripts.clone());
        let core = Orchestrator::new(
            Arc::new(Store::open(root).unwrap()),
            agents,
            root.to_path_buf(),
            canvasd::orchestrate::tokio_task_spawner(),
        );
        let auth = canvasd::control::ControlAuth::new(canvasd::control::generate_token());
        let mut events = core.subscribe_pty();
        restore_native_sessions(&core, Some(43127), &auth).unwrap();
        core.agents.write(id, b"echo after-$saved\r").unwrap();
        let result = tokio::time::timeout(Duration::from_secs(10), async {
            let mut text = String::new();
            while !text.contains("after-survived") {
                let (source, chunk) = events.recv().await.unwrap();
                assert_eq!(source, id);
                text.push_str(&String::from_utf8_lossy(&chunk));
            }
        })
        .await;
        let runtime = std::fs::read(runtime_path(&shim_dir(&transcripts), id));
        core.agents.kill(id).unwrap();
        result.expect("native restore lost shell state or stopped forwarding output");
        let runtime: serde_json::Value = serde_json::from_slice(&runtime.unwrap()).unwrap();
        assert_eq!(runtime["port"], 43127);
        assert_eq!(
            auth.identity(runtime["token"].as_str().unwrap()),
            Some(canvasd::control::ControlIdentity::Agent(id.to_string()))
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rebuilds_pending_ticket_for_a_live_worker_only() {
        let directory = tempfile::tempdir().unwrap();
        let git_init = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(directory.path())
            .output()
            .unwrap();
        assert!(git_init.status.success());

        let id = "native-live-worker";
        let worktree = directory.path().join(".canvas-worktrees").join(id);
        let store = Arc::new(Store::open(directory.path()).unwrap());
        store
            .agent_spawned(
                id,
                "worker",
                "cat",
                worktree.to_str().unwrap(),
                None,
                "supervised",
                Some("main"),
                None,
            )
            .unwrap();
        store
            .delegation_created("live-ticket", "parent", id, "task", None)
            .unwrap();
        store
            .delegation_created("dead-ticket", "parent", "dead-worker", "task", None)
            .unwrap();

        let agents = Arc::new(AgentManager::new());
        agents.set_shim_enabled(false);
        agents.set_transcript_dir(directory.path().join(".canvas/transcripts"));
        let (out, _output) = tokio::sync::mpsc::channel(8);
        let (exit, _exits) = tokio::sync::mpsc::unbounded_channel();
        agents
            .spawn_with_id(
                id,
                "worker",
                "cat",
                ".",
                directory.path(),
                "supervised",
                out,
                exit,
                &[],
            )
            .unwrap();
        let core = Orchestrator::new(
            store,
            agents,
            directory.path().to_path_buf(),
            canvasd::orchestrate::tokio_task_spawner(),
        );

        rebuild_pending_results(&core).unwrap();
        let tickets = core.pending_results.lock().unwrap();
        assert_eq!(tickets.get(id).map(String::as_str), Some("live-ticket"));
        assert!(!tickets.contains_key("dead-worker"));
        drop(tickets);
        assert!(core
            .store
            .delegations_snapshot()
            .unwrap()
            .iter()
            .any(|edge| edge.0 == "dead-ticket" && edge.5 == "failed"));
        core.agents.kill(id).unwrap();
    }
}

/// Forward the transport-independent buses into the webview. This is the
/// only Tauri-specific event adaptation left: control events keep the exact
/// ServerMsg JSON shape, PTY chunks keep the existing base64 payload shape.
fn forward_core_events(app: &AppHandle, orchestrator: &Orchestrator) {
    let ui = app.clone();
    let mut control_rx = orchestrator.subscribe_control();
    tauri::async_runtime::spawn(async move {
        loop {
            match control_rx.recv().await {
                Ok(msg) => {
                    if let Err(e) = ui.emit("canvas://control", msg) {
                        warn!(error = %e, "forward control event failed");
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    warn!(skipped = n, "webview lagged on control events");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    let ui = app.clone();
    let mut pty_rx = orchestrator.subscribe_pty();
    tauri::async_runtime::spawn(async move {
        loop {
            match pty_rx.recv().await {
                Ok((agent_id, bytes)) => {
                    let payload = serde_json::json!({
                        "agent_id": agent_id,
                        "data": base64::engine::general_purpose::STANDARD.encode(bytes),
                    });
                    if let Err(e) = ui.emit("canvas://pty", payload) {
                        warn!(error = %e, "forward pty event failed");
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    warn!(skipped = n, "webview lagged on pty output");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

#[cfg(test)]
mod canvasctl_shim_tests {
    use super::*;

    #[test]
    fn posix_single_quote_escapes_embedded_quotes() {
        assert_eq!(posix_shell_quote("/tmp/plain"), "'/tmp/plain'");
        assert_eq!(
            posix_shell_quote("/tmp/o'clock/app"),
            "'/tmp/o'\"'\"'clock/app'"
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn unix_shim_execs_current_exe_in_canvasctl_mode() {
        let text = canvasctl_shim_contents(Path::new(
            "/Applications/Canvas.app/Contents/MacOS/canvas-app",
        ));
        assert!(text.starts_with("#!/bin/sh"));
        assert!(text.contains("--canvasctl \"$@\""));
        assert!(text.contains("'/Applications/Canvas.app/Contents/MacOS/canvas-app'"));
    }
}

fn main() {
    // Generated canvasctl shims re-enter this executable instead of relying
    // on a sibling binary that packaged apps do not have. Handle that mode
    // before any GUI/tracing initialization and exit like the standalone CLI.
    if std::env::args().nth(1).as_deref() == Some("--canvasctl") {
        #[cfg(windows)]
        attach_parent_console_for_canvasctl();
        let args = std::env::args().skip(2).collect();
        if let Err(e) = canvasd::ctl::run_blocking(args) {
            eprintln!("Error: {e:#}");
            std::process::exit(1);
        }
        return;
    }

    let workspace_launch_report = std::env::var_os(workspace_launch::READY_FILE_ENV)
        .and_then(|path| WorkspaceLaunchReport::from_path(path.into()));
    if workspace_launch_report.is_some() {
        std::env::remove_var(workspace_launch::READY_FILE_ENV);
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "canvas_app=info".into()),
        )
        .init();

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            if let Some(report) = workspace_launch_report {
                app.manage(report);
            }
            if let Some(path) = std::env::var_os(workspace_launch::LOCK_FILE_ENV) {
                let lock = WorkspaceLock::acquire(path.into())
                    .map_err(|error| anyhow::anyhow!("workspace is already open: {error}"))?;
                app.manage(lock);
            }
            let repo_root = {
                let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                let home = std::env::var("HOME")
                    .or_else(|_| std::env::var("USERPROFILE"))
                    .map(PathBuf::from)
                    .unwrap_or_else(|_| cwd.clone());
                let root =
                    pick_repo_root(std::env::var("CANVAS_REPO").ok().as_deref(), &cwd, &home);
                if root == home.join("Canvas") {
                    // The per-user default: create it, and make it a git
                    // repo so the main board can spawn worktree agents out
                    // of the box. Best effort — a missing git binary must
                    // not stop the app.
                    let _ = std::fs::create_dir_all(&root);
                    if !root.join(".git").exists() {
                        let _ = canvasd::git::command().and_then(|mut command| {
                            command.arg("init").arg(&root);
                            Ok(command.output()?)
                        });
                    }
                    // `git init` alone leaves the repo commitless — no HEAD
                    // for `git worktree add` to branch from, so every spawn
                    // died before its PTY existed. Bootstrap the empty
                    // initial commit up front (also covers a ~/Canvas that
                    // was init'ed by an older build and never committed).
                    canvasd::agent::ensure_initial_commit(&root);
                }
                root
            };
            let export_result = canvasd::backup_package::apply_scheduled_export(&repo_root);
            let restore_result = if matches!(
                &export_result,
                Ok(None | Some(canvasd::backup_package::ScheduledExport::Exported { .. }))
            ) {
                Store::apply_scheduled_database_restore(&repo_root)
            } else {
                // If the backup is still pending or needs attention, leave the
                // current board available before attempting database replacement.
                Ok(None)
            };
            let store = Arc::new(Store::open(&repo_root).map_err(|error| {
                use tauri_plugin_dialog::DialogExt;
                let message = format!(
                    "Canvas could not open its local board at {}. Check that the folder is writable and the disk has space, then restart the app.\n\nDetails: {error:#}",
                    repo_root.display()
                );
                app.dialog()
                    .message(message.clone())
                    .title("Canvas could not start")
                    .show(|_| {});
                anyhow::anyhow!(message)
            })?);
            store.mark_all_exited()?;
            if std::env::var_os(workspace_launch::UNTRUSTED_WORKSPACE_ENV).is_some()
                && !workspace_trust_valid(&repo_root, store.canvas_id())
            {
                for (id, ..) in store.automations_snapshot().unwrap_or_default() {
                    store.automation_paused(&id)?;
                }
                for (id, ..) in store.loops_snapshot().unwrap_or_default() {
                    store.loop_paused(&id)?;
                }
            }
            // Sweep: results that landed while the app was closed.
            {
                let tdir = repo_root.join(".canvas").join("transcripts");
                for (edge_id, to_node) in store.unresolved_delegations().unwrap_or_default() {
                    let summary = std::fs::read(tdir.join(format!("{to_node}.bin")))
                        .ok()
                        .map(|b| {
                            let tail = &b[b.len().saturating_sub(8192)..];
                            String::from_utf8_lossy(tail).to_string()
                        })
                        .and_then(|t| canvas_result_line(&t));
                    if let Some(summary) = summary {
                        let _ = store.delegation_resolved(&edge_id, summary.trim(), 0);
                    }
                }
            }
            let agents = Arc::new(AgentManager::new());
            agents.set_transcript_dir(repo_root.join(".canvas").join("transcripts"));
            // Native agents authenticate as themselves: every PTY receives a
            // distinct credential tied to its agent id. The operator token is
            // only a debug/test credential and is deliberately not injected.
            let control_auth =
                canvasd::control::ControlAuth::new(canvasd::control::generate_token());
            {
                let auth_for_hook = control_auth.clone();
                agents.set_agent_env_hook(move |agent_id| {
                    vec![(
                        "CANVAS_TOKEN".to_string(),
                        auth_for_hook.issue_agent_token(agent_id),
                    )]
                });
            }
            // Make the generated re-entry shim visible inside PTYs. The exe
            // dir still leads PATH (canvasd development layout); this dir is
            // the first place a packaged native app can actually provide one.
            match install_canvasctl_shim() {
                Some(dir) => agents.prepend_path_entry(dir),
                None => warn!(
                    "could not install canvasctl shim — in-PTY orchestration may be unavailable"
                ),
            }
            let allowed_roots = Arc::new(Mutex::new(initial_allowed_roots(&repo_root, &store)));

            // Transport-independent orchestration core. Tauri commands can be
            // invoked outside a tokio thread-local context, so the core gets
            // Tauri's launcher explicitly instead of assuming `tokio::spawn`.
            let task_spawner: TaskSpawner = Arc::new(|task| {
                drop(tauri::async_runtime::spawn(task));
            });
            let exit_auth = control_auth.clone();
            let orchestrator = Orchestrator::new(
                store.clone(),
                agents.clone(),
                repo_root.clone(),
                task_spawner,
            )
            .with_agent_exit_hook(move |agent_id, exited_at| {
                exit_auth.revoke_agent_exiting_at(agent_id, exited_at);
            });
            let connector_service = build_connector_service(store.clone());

            // Embedded localhost server — bound before state management so
            // share_create can build absolute URLs and PTYs can receive the
            // real control port. Ephemeral only: the daemon owns 4242, and a
            // fixed port here would make coexisting runtimes fight over it.
            let shares: ShareMap = Arc::new(Mutex::new(HashMap::new()));
            let asset_tickets: EmbeddedAssetTickets = Arc::new(Mutex::new(HashMap::new()));
            let write_tickets: EmbeddedWriteTickets = Arc::new(Mutex::new(HashMap::new()));
            let (share_listener, share_port) =
                match std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0u16))
                    .and_then(|listener| listener.local_addr().map(|addr| (listener, addr.port())))
                {
                    Ok((listener, port)) => (Some(listener), Some(port)),
                    Err(e) => {
                        warn!(error = %e, "embedded server bind failed — sharing/control disabled");
                        (None, None)
                    }
                };
            if let Some(port) = share_port {
                // Same contract canvasd injects: canvasctl inside the PTY
                // reads exactly these variables and needs no native-specific mode.
                agents.set_env("CANVAS_PORT", &port.to_string());
                #[cfg(debug_assertions)]
                if std::env::var_os("CANVAS_PRINT_CONTROL_TOKEN").is_some() {
                    // Opt-in debug-boot smoke-test hook; release builds ignore it.
                    println!("CANVAS_CONTROL_PORT={port}");
                    println!("CANVAS_CONTROL_TOKEN={}", control_auth.operator_token());
                }
            }
            restore_native_sessions(&orchestrator, share_port, &control_auth)?;
            app.manage(CanvasState {
                agents,
                store: store.clone(),
                repo_root,
                pending_results: orchestrator.pending_results.clone(),
                pending_inputs: orchestrator.pending_inputs.clone(),
                pending_fallbacks: orchestrator.pending_fallbacks.clone(),
                allowed_roots: allowed_roots.clone(),
                shares: shares.clone(),
                share_port,
                asset_tickets: asset_tickets.clone(),
                write_tickets: write_tickets.clone(),
                orchestrator: orchestrator.clone(),
                connector_service: connector_service.clone(),
                control_events: orchestrator.control_sender(),
                pty_events: orchestrator.pty_sender(),
            });
            forward_core_events(app.handle(), &orchestrator);
            if let Some(listener) = share_listener {
                spawn_share_server(
                    listener,
                    shares,
                    store,
                    orchestrator.clone(),
                    control_auth.clone(),
                    connector_service.clone(),
                    asset_tickets.clone(),
                    write_tickets.clone(),
                    allowed_roots.clone(),
                );
            }

            // 1s ticker: derived statuses + CANVAS_RESULT returns + diffs.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut last: HashMap<String, &'static str> = HashMap::new();
                let mut last_diff: HashMap<String, (Vec<String>, Vec<canvasd::git::DirtyPath>, String)> = HashMap::new();
                let mut last_line: HashMap<String, String> = HashMap::new();
                let mut last_usage: HashMap<String, canvasd::agent::AgentUsage> = HashMap::new();
                // Edge detection for 'match' loops — fire once per
                // appearance of the pattern, not every tick.
                let mut match_seen: HashMap<String, bool> = HashMap::new();
                // Avoid replaying the same idle prompt until PTY output
                // resumes, even if the CLI remains silent after injection.
                let mut idle_loop_fired: HashMap<String, (String, String, String)> = HashMap::new();
                let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
                let mut tick_n: u32 = 0;
                loop {
                    tick.tick().await;
                    tick_n = tick_n.wrapping_add(1);
                    let state = handle.state::<CanvasState>();

                    // Result returns.
                    let mut resolved: Vec<(String, String, String)> = Vec::new();
                    {
                        let map = state.pending_results.lock().unwrap();
                        for (agent_id, edge_id) in map.iter() {
                            let summary = state
                                .agents
                                .tail_text(agent_id)
                                .or_else(|| {
                                    state
                                        .agents
                                        .scrollback(agent_id)
                                        .map(|b| String::from_utf8_lossy(&b).to_string())
                                })
                                .and_then(|t| canvas_result_line(&t));
                            if let Some(s) = summary {
                                resolved.push((agent_id.clone(), edge_id.clone(), s));
                            }
                        }
                    }
                    for (agent_id, edge_id, summary) in resolved {
                        state.pending_results.lock().unwrap().remove(&agent_id);
                        let files = state
                            .agents
                            .worktree(&agent_id)
                            .map(|wt| dirty_file_count(&wt))
                            .unwrap_or(0);
                        let _ = state.store.delegation_resolved(&edge_id, &summary, files);
                        emit_control(
                            &handle,
                            &ServerMsg::Result {
                                edge_id,
                                summary,
                                files,
                            },
                        );
                    }

                    // Activity pass: broadcast the agent's latest PTY line
                    // when it changed — the node card previews live output.
                    for id in state.agents.ids() {
                        let line = state
                            .agents
                            .tail_text(&id)
                            .and_then(|t| canvasd::agent::last_visible_line(&t));
                        if let Some(line) = line {
                            if last_line.get(&id) != Some(&line) {
                                last_line.insert(id.clone(), line.clone());
                                emit_control(
                                    &handle,
                                    &ServerMsg::Activity {
                                        agent_id: id.clone(),
                                        line,
                                    },
                                );
                            }
                        }
                        if let Some(tail) = state.agents.tail_text(&id) {
                            if let Some(usage) =
                                canvasd::agent::usage_for(state.agents.cli_kind(&id), &tail)
                            {
                                if last_usage.get(&id) != Some(&usage) {
                                    last_usage.insert(id.clone(), usage);
                                    emit_control(
                                        &handle,
                                        &ServerMsg::Usage {
                                            agent_id: id,
                                            usage,
                                        },
                                    );
                                }
                            }
                        }
                    }

                    // Diff pass (every 3rd tick): files changed per worktree.
                    if tick_n.is_multiple_of(3) {
                        for id in state.agents.ids() {
                            if let Some(wt) = state.agents.worktree(&id) {
                                let path_details = dirty_entries(&wt);
                                let paths = path_details
                                    .iter()
                                    .map(|entry| entry.path.clone())
                                    .collect::<Vec<_>>();
                                let files = paths.len() as u32;
                                let branch = worktree_branch(&wt);
                                if last_diff.get(&id)
                                    != Some(&(paths.clone(), path_details.clone(), branch.clone()))
                                {
                                    last_diff.insert(
                                        id.clone(),
                                        (paths.clone(), path_details.clone(), branch.clone()),
                                    );
                                    emit_control(
                                        &handle,
                                        &ServerMsg::Diff {
                                            agent_id: id,
                                            files,
                                            paths,
                                            path_details,
                                            branch,
                                        },
                                    );
                                }
                            }
                        }
                    }

                    // Automation guardrail pass: alert once when a run goes
                    // silent past its idle limit (clears on fresh output).
                    for id in state.agents.automation_ids() {
                        if let (Some(meta), Some(silent)) =
                            (state.agents.automation(&id), state.agents.silent_for(&id))
                        {
                            if silent >= meta.idle_secs && !meta.hang_notified {
                                state.agents.set_hang_notified(&id, true);
                                emit_control(
                                    &handle,
                                    &ServerMsg::NeedsAttention {
                                        agent_id: id,
                                        reason: format!(
                                            "silent {}s (limit {}s)",
                                            silent, meta.idle_secs
                                        ),
                                    },
                                );
                            } else if silent < 5 && meta.hang_notified {
                                state.agents.set_hang_notified(&id, false);
                            }
                        }
                    }

                    // Schedule pass (every 15th tick): run due automations.
                    if tick_n.is_multiple_of(15) {
                        match state.store.automations_due() {
                            Ok(rows) => {
                                for row in rows {
                                    let agent_id = canvasd::agent::new_agent_id();
                                    let result = match state
                                        .store
                                        .automation_claim_tick_for_agent(&row, &agent_id)
                                    {
                                        Ok(true) => run_automation_row(
                                            &handle,
                                            &state,
                                            row,
                                            true,
                                            Some(agent_id),
                                        ),
                                        Ok(false) => continue,
                                        Err(e) => Err(e.to_string()),
                                    };
                                    if let Err(e) = result {
                                        emit_control(
                                            &handle,
                                            &ServerMsg::Error {
                                                agent_id: None,
                                                message: e,
                                            },
                                        );
                                    }
                                }
                            }
                            Err(e) => {
                                emit_control(
                                    &handle,
                                    &ServerMsg::Error {
                                        agent_id: None,
                                        message: e.to_string(),
                                    },
                                );
                            }
                        }
                        // Loops pass: interval loops due + 'match' loops
                        // edge-detected on the PTY tail.
                        if let Ok(rows) = state.store.loops_interval_due() {
                            for row in &rows {
                                fire_loop(&state, row, false);
                            }
                        }
                        if let Ok(rows) = state.store.loops_enabled() {
                            for row in &rows {
                                if row.4 != "match" {
                                    continue;
                                }
                                let Some(pat) = row.6.as_deref() else {
                                    continue;
                                };
                                if pat.is_empty() {
                                    continue;
                                }
                                for id in loop_targets(&state, &row.1, &row.2) {
                                    let key = format!("{}:{}", row.0, id);
                                    let hit = state
                                        .agents
                                        .tail_text(&id)
                                        .map(|t| t.contains(pat))
                                        .unwrap_or(false);
                                    if hit && !match_seen.get(&key).copied().unwrap_or(false) {
                                        fire_loop(&state, row, false);
                                    }
                                    match_seen.insert(key, hit);
                                }
                            }
                        }
                    }

                    // Derived statuses.
                    for (id, status) in state.agents.statuses() {
                        if last.get(&id) != Some(&status) {
                            let prev = last.get(&id).copied();
                            last.insert(id.clone(), status);
                            // 'idle' loops: working→quiet transition gets
                            // the next instruction.
                            if prev == Some("working") && status == "idle" {
                                if let Ok(rows) = state.store.loops_enabled() {
                                    for row in rows
                                        .iter()
                                        .filter(|r| r.4 == "idle" && (r.2 == id || r.2 == "*"))
                                    {
                                        if row.2 == "*"
                                            && !loop_targets(&state, &row.1, "*").contains(&id)
                                        {
                                            continue;
                                        }
                                        fire_loop(&state, row, false);
                                    }
                                }
                            }
                            let _ = state.store.agent_status(&id, status);
                            let s = match status {
                                "working" => AgentStatus::Working,
                                "waiting" => AgentStatus::Waiting,
                                "blocked" => AgentStatus::Blocked,
                                "done" => AgentStatus::Done,
                                "exited" => AgentStatus::Exited,
                                "paused" => AgentStatus::Paused,
                                _ => AgentStatus::Idle,
                            };
                            emit_control(
                                &handle,
                                &ServerMsg::Status {
                                    agent_id: id,
                                    status: s,
                                    source: StatusSource::for_status(status),
                                },
                            );
                        }
                    }
                    // Idle status is a two-second heuristic; keep checking
                    // until the loop's 30-second quiet window has elapsed.
                    if let Ok(rows) = state.store.loops_enabled() {
                        let rearmed = idle_loop_fired
                            .iter()
                            .filter_map(|(key, (agent_id, baseline, prompt))| {
                                let current = state.agents.tail_text(agent_id)?;
                                canvasd::agent::has_output_after_prompt_echo(
                                    baseline, &current, prompt,
                                )
                                .then(|| key.clone())
                            })
                            .collect::<Vec<_>>();
                        for key in rearmed {
                            idle_loop_fired.remove(&key);
                        }
                        let idle_agents = state
                            .agents
                            .statuses()
                            .into_iter()
                            .filter(|(_, status)| *status == "idle")
                            .map(|(id, _)| id)
                            .collect::<Vec<_>>();
                        for id in idle_agents {
                            for row in rows
                                .iter()
                                .filter(|r| r.4 == "idle" && (r.2 == id || r.2 == "*"))
                            {
                                let key = format!("{}:{id}", row.0);
                                if idle_loop_fired.contains_key(&key) {
                                    continue;
                                }
                                if row.2 == "*" && !loop_targets(&state, &row.1, "*").contains(&id)
                                {
                                    continue;
                                }
                                let dispatched = fire_loop(&state, row, false);
                                for (target_id, baseline) in dispatched {
                                    idle_loop_fired.insert(
                                        format!("{}:{target_id}", row.0),
                                        (target_id, baseline, row.3.clone()),
                                    );
                                }
                            }
                        }
                    }
                }
            });
            show_backup_export_result(app.handle(), export_result);
            show_database_restore_result(app.handle(), restore_result);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            bots,
            plan_tasks,
            thread_events,
            thread_clear,
            task_branches,
            spawn_agent,
            respawn_agent,
            resume_agent,
            fresh_agent_session,
            create_board,
            create_account,
            delete_account,
            rename_node,
            rename_board,
            delete_board,
            delete_workspace,
            memory_read,
            memory_write,
            memory_cards_read,
            memory_cards_write,
            session_digest,
            note_upsert,
            note_delete,
            web_preview_capture,
            artifact_create,
            artifact_asset,
            artifact_delete,
            git_push,
            git_ship,
            fork_output,
            fork_conversation,
            studio_doc,
            connector_list,
            slack_connect,
            slack_disconnect,
            slack_grant_create,
            slack_grant_set_enabled,
            slack_grant_delete,
            slack_post,
            vault_list,
            repo_tree,
            repo_read,
            repo_write,
            vault_search,
            vault_read,
            vault_peek,
            vault_asset,
            vault_asset_ticket,
            vault_read_ticket,
            vault_write_ticket,
            vault_append,
            vault_write,
            vault_write_asset,
            vault_delete,
            vault_rename,
            vault_graph,
            vault_discover,
            vault_register,
            obsidian_bridge_install,
            obsidian_bridge_status,
            obsidian_bridge_command,
            open_obsidian,
            default_vault_dir,
            create_workspace,
            set_agent_chain,
            move_to_board,
            delegate,
            pty_input,
            coordinator_input,
            approve_input,
            deny_input,
            decide_acp_permission,
            cancel_acp_permission,
            set_permission,
            pty_resize,
            confirm_destructive,
            move_node,
            create_automation,
            create_loop,
            delete_loop,
            delete_delegation,
            run_loop,
            set_loop_enabled,
            pause_all,
            pause_agent,
            resume_all,
            continue_agent,
            run_automation,
            set_automation_enabled,
            delete_automation,
            transcript,
            diff_detail,
            snapshot,
            chrome_bookmarks,
            github_proxy,
            share_create,
            export_state,
            backup_database,
            inspect_database_snapshot,
            database_restore_pending,
            schedule_database_restore,
            cancel_database_restore,
            backup_export_pending,
            schedule_backup_export,
            cancel_backup_export,
            restore_backup_package,
            open_project_workspace,
            open_backup_workspace,
            workspace_view_ready,
            recover_snapshot_content,
            local_data_location,
            write_diagnostics_report,
        ])
        .run(tauri::generate_context!())
        .expect("error while running canvas");
}
