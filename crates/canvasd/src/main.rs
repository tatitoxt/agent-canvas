//! canvasd — local daemon for the agent canvas.
//!
//! Binds to 127.0.0.1 by default (`CANVASD_HOST` overrides). Every
//! connection requires the per-launch session token (`?token=` on /ws,
//! `Authorization: Bearer` on /api/*). Bound to a non-loopback address the
//! daemon runs "exposed": share links require a token, CORS is
//! deny-by-default — see docs/EXPOSING.md.

use anyhow::{anyhow, Result};
use axum::{
    extract::{
        ws::{close_code, CloseFrame, Message, WebSocket},
        Query, State, WebSocketUpgrade,
    },
    http::{header, StatusCode},
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use base64::Engine;
use canvasd::agent::{
    canvas_result_line_for, dirty_diff, dirty_file_count, dirty_files, last_visible_line_for,
    sensitive_line, worktree_branch, AgentManager,
};
use canvasd::chain::{command_cli, substitute_cli};
use canvasd::control::{
    finish_worker_tickets, generate_token, loop_to_snapshot, reassign_fallback_tickets,
    terminal_delegation_result, token_eq, uuid_like, SharedWsIngressLimiter, TokenScope,
};
use canvasd::protocol;
use canvasd::store;
use protocol::{decode_pty_frame, encode_pty_frame, AgentStatus, ClientMsg, ServerMsg};
use serde::{Deserialize, Serialize};
use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::{broadcast, mpsc};
use tracing::{info, warn};

type AgentId = String;

/// Published artifacts: share id → (title, mime, bytes, access key).
/// The access key is a per-share credential minted at publish time — it
/// opens only that artifact, unlike a daemon token, so share links can
/// be handed out on exposed daemons without leaking board access.
type ShareMap =
    Arc<std::sync::Mutex<std::collections::HashMap<String, (String, String, Vec<u8>, String)>>>;

#[derive(Clone)]
struct AppState {
    token: String,
    events: broadcast::Sender<Event>,
    ws_ingress: SharedWsIngressLimiter,
    agents: Arc<AgentManager>,
    store: Arc<store::Store>,
    repo_root: PathBuf,
    /// origin remote normalized to an https URL (None when the board
    /// repo has no remote — e.g. a scratch dir).
    repo_url: Option<String>,
    /// agent_id → delegation edge_id: which child still owes a CANVAS_RESULT.
    pending_results: Arc<std::sync::Mutex<std::collections::HashMap<String, String>>>,
    pending_fallbacks: Arc<std::sync::Mutex<std::collections::HashMap<String, FallbackState>>>,
    /// agent_id → held PTY input bytes a supervised agent needs approval for.
    pending_inputs: Arc<std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>>,
    /// `loop_id:agent_id` → the match pattern was present on the previous
    /// tick — edge detection so a sticky pattern fires once per presence,
    /// and respawn can reset it for a revived agent.
    match_seen: Arc<std::sync::Mutex<std::collections::HashMap<String, bool>>>,
    /// Published artifacts: share id → (title, mime, bytes). Served at
    /// /share/{id} without auth on loopback — the 128-bit id is the
    /// capability. When `exposed` is set a valid token is required.
    shares: ShareMap,
    /// Canonicalized roots file operations may touch — the board repo
    /// plus anything listed in the user config `allowed-roots` file.
    /// Mutex because mounting a vault from the UI appends at runtime.
    allowed_roots: std::sync::Arc<std::sync::Mutex<Vec<PathBuf>>>,
    /// True when bound to a non-loopback address: share links require
    /// auth and CORS is deny-by-default (see `cors_layer`).
    exposed: bool,
    /// Live WebSocket clients — capped so an exposed daemon cannot be
    /// exhausted by connection floods.
    ws_clients: Arc<std::sync::atomic::AtomicUsize>,
    max_ws_clients: usize,
}

/// Default cap on concurrent /ws clients (`CANVASD_MAX_WS_CLIENTS`).
const DEFAULT_MAX_WS_CLIENTS: usize = 32;

/// RAII slot for one live /ws connection: the count releases on drop.
struct WsClientGuard(Arc<std::sync::atomic::AtomicUsize>);

impl Drop for WsClientGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
}

fn try_acquire_ws_slot(state: &AppState) -> Option<WsClientGuard> {
    use std::sync::atomic::Ordering;
    state
        .ws_clients
        .try_update(Ordering::Acquire, Ordering::Relaxed, |n| {
            (n < state.max_ws_clients).then_some(n + 1)
        })
        .ok()
        .map(|_| WsClientGuard(state.ws_clients.clone()))
}

/// CORS policy: permissive on loopback so any local dev origin (vite,
/// preview builds, LAN hostnames) can call the daemon cross-origin. When
/// exposed, only origins listed in `CANVASD_CORS_ORIGINS` (comma-separated)
/// are allowed — the UI is served same-origin, so the default allows no
/// cross-origin requests at all.
fn cors_layer(exposed: bool, allowlist: &[String]) -> tower_http::cors::CorsLayer {
    use tower_http::cors::{AllowOrigin, CorsLayer};
    if !exposed {
        return CorsLayer::permissive();
    }
    let origins: Vec<axum::http::HeaderValue> = allowlist
        .iter()
        .filter_map(|o| axum::http::HeaderValue::from_str(o.trim()).ok())
        .collect();
    CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([
            axum::http::Method::GET,
            axum::http::Method::POST,
            axum::http::Method::OPTIONS,
        ])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE])
        .max_age(Duration::from_secs(3600))
}

/// Where extra sandbox roots are persisted — the USER's config dir,
/// never the checkout: a cloned repo must never be able to grant
/// itself access to the operator's disk.
fn allowed_roots_list_path(repo_root: &std::path::Path) -> PathBuf {
    canvasd::paths::canvas_config_dir()
        .map(|d| d.join("allowed-roots"))
        .unwrap_or_else(|| repo_root.join(".canvas").join("allowed-roots.local"))
}

#[cfg(not(windows))]
const SANDBOX_HINT: &str = " — open the vault from the Vault panel to grant access, or add its path to ~/.config/canvas/allowed-roots (one per line)";
#[cfg(windows)]
const SANDBOX_HINT: &str = " — open the vault from the Vault panel to grant access, or add its path to %APPDATA%\\canvas\\allowed-roots (one per line)";

/// Is `canon_root` inside an allowed root?
fn root_allowed(state: &AppState, canon_root: &std::path::Path) -> bool {
    state
        .allowed_roots
        .lock()
        .unwrap()
        .iter()
        .any(|ar| canon_root.starts_with(ar))
}

/// Persist a newly mounted vault root: append to the user config file
/// (newline-guarded, deduped) and to the in-memory list. The mount
/// gesture comes over the authenticated control socket from the user's
/// own UI — file operations themselves never trigger this.
fn persist_allowed_root(state: &AppState, canon_root: &std::path::Path) -> Result<(), String> {
    if state
        .allowed_roots
        .lock()
        .map_err(|_| "access grants are unavailable".to_string())?
        .iter()
        .any(|root| canon_root.starts_with(root))
    {
        return Ok(());
    }
    let config = canvasd::paths::canvas_config_dir().ok_or_else(|| {
        "could not locate the user config directory to save this access grant".to_string()
    })?;
    canvasd::vault::persist_allowed_root(&config, canon_root)?;
    let mut roots = state
        .allowed_roots
        .lock()
        .map_err(|_| "access grants are unavailable".to_string())?;
    if !roots.iter().any(|root| canon_root.starts_with(root)) {
        roots.push(canon_root.to_path_buf());
    }
    Ok(())
}

/// Deska-style sandbox: every vault path is validated in the daemon,
/// never trusted from the client.
///
/// - `path` must be relative — an absolute path would make `root.join`
///   REPLACE the root, escaping the vault entirely.
/// - no `..` components — no traversal above the root.
/// - the canonicalized root must sit inside an allowed root
///   (`.canvas/allowed-roots`, one per line, plus the board repo itself).
/// - the target, canonicalized through its deepest existing ancestor,
///   must stay inside the canonical root — kills symlink escapes, which
///   the naive `!path.contains("..")` check never saw.
fn vault_sandbox_resolve(state: &AppState, dir: &str, path: &str) -> Result<PathBuf, String> {
    let rel = std::path::Path::new(path);
    if rel.is_absolute() {
        return Err("access denied: absolute paths are not allowed".into());
    }
    // Reject roots/prefixes component-wise too, not just `..`: on Windows
    // `\foo` carries a RootDir without being `is_absolute` (no drive
    // prefix), and `C:` is a drive-relative Prefix — both would bend the
    // probe away from the vault root before the final containment check
    // caught them. Same rule sanitize_relpath already applies to cwd.
    if rel.components().any(|c| {
        matches!(
            c,
            std::path::Component::Prefix(_)
                | std::path::Component::RootDir
                | std::path::Component::ParentDir
        )
    }) {
        return Err("access denied: path escapes the vault".into());
    }
    let canon_root = canon_through_missing(std::path::Path::new(dir))
        .ok_or_else(|| format!("access denied: vault root not found: {dir}"))?;
    if !root_allowed(state, &canon_root) {
        return Err(format!(
            "access denied: path is outside allowed directories{SANDBOX_HINT}"
        ));
    }
    // Walk the components that exist: any symlink in the chain must
    // resolve inside the vault. `symlink_metadata` (lstat) sees dangling
    // links that `exists()` misses — a dangling symlink is never a
    // legitimate write target, because the write would follow it and
    // create the file wherever it points.
    let mut probe = canon_root.clone();
    for comp in rel.components() {
        probe.push(comp.as_os_str());
        if let Ok(meta) = std::fs::symlink_metadata(&probe) {
            if meta.file_type().is_symlink() {
                match std::fs::canonicalize(&probe) {
                    Ok(canon) if canon.starts_with(&canon_root) => {
                        probe = canon;
                    }
                    // Dangling or escaping link — refuse outright.
                    _ => return Err("access denied: path is outside allowed directories".into()),
                }
            }
        }
    }
    if !probe.starts_with(&canon_root) {
        return Err("access denied: path is outside allowed directories".into());
    }
    Ok(probe)
}

/// Canonicalize a path that may not fully exist yet: canonicalize the
/// deepest existing ancestor and re-append the missing tail. New vault
/// folders inside an allowed root therefore initialize fine, while a
/// missing ancestor outside every root still fails the caller's
/// allowed-roots check.
fn canon_through_missing(path: &std::path::Path) -> Option<PathBuf> {
    let mut probe = path.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if std::fs::symlink_metadata(&probe).is_ok() {
            break;
        }
        match (probe.file_name(), probe.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name.to_os_string());
                probe = parent.to_path_buf();
            }
            _ => return None,
        }
    }
    let mut resolved = std::fs::canonicalize(&probe).ok()?;
    for comp in tail.iter().rev() {
        resolved.push(comp);
    }
    Some(resolved)
}

fn vault_sandbox_dir(state: &AppState, dir: &str) -> Result<PathBuf, String> {
    let canon_root = canon_through_missing(std::path::Path::new(dir))
        .ok_or_else(|| format!("access denied: vault root not found: {dir}"))?;
    if root_allowed(state, &canon_root) {
        Ok(canon_root)
    } else {
        Err(format!(
            "access denied: path is outside allowed directories{SANDBOX_HINT}"
        ))
    }
}

/// Resolve a repository directory for Code Editor writes. Vault roots are
/// intentionally broader than writable repository roots, so write access is
/// limited to the board repo and repos explicitly registered as workspaces.
fn registered_repo_dir(
    repo_root: &std::path::Path,
    store: &store::Store,
    dir: &str,
) -> Result<PathBuf, String> {
    // Tilde expansion is portable: HOME is typically unset on Windows,
    // where the profile folder is the home — see paths::expand_tilde.
    let requested = canvasd::paths::expand_tilde(dir);
    let mut roots = vec![repo_root.to_path_buf()];
    let workspaces = store.workspaces_snapshot().map_err(|e| e.to_string())?;
    roots.extend(
        workspaces
            .into_iter()
            .map(|(_, _, repo, _)| canvasd::paths::expand_tilde(&repo)),
    );

    for root in roots {
        let Ok(root) = std::fs::canonicalize(root) else {
            continue;
        };
        let candidate = if requested.is_absolute() {
            requested.clone()
        } else {
            root.join(&requested)
        };
        let Ok(candidate) = std::fs::canonicalize(candidate) else {
            continue;
        };
        if candidate.starts_with(&root) && candidate.is_dir() {
            return Ok(candidate);
        }
    }
    Err(format!(
        "access denied: repository is not registered or not found: {dir}"
    ))
}

/// Write PTY input honoring the supervised-input gate: `supervised`
/// agents hold destructive-looking input until the operator approves.
/// Returns true when the payload was written (or held) without error.
fn gated_write(state: &Arc<AppState>, agent_id: &str, bytes: &[u8]) -> bool {
    let supervised = state
        .agents
        .permission(agent_id)
        .map(|p| p == "supervised")
        .unwrap_or(false);
    if supervised {
        if let Some(line) = sensitive_line(bytes) {
            // Automation guardrail: a run whose approval policy is "deny"
            // never waits on a human — the input is dropped and reported.
            if state
                .agents
                .automation(agent_id)
                .map(|m| m.deny_approvals)
                .unwrap_or(false)
            {
                let _ = state.events.send(Event::Control(ServerMsg::NeedsAttention {
                    agent_id: agent_id.to_string(),
                    reason: format!("automation policy denied: {line}"),
                }));
                return true;
            }
            {
                let mut pending = state.pending_inputs.lock().unwrap();
                if pending.contains_key(agent_id)
                    || state.agents.exited_without_queued_input(agent_id).is_some()
                {
                    return false;
                }
                pending.insert(agent_id.to_string(), bytes.to_vec());
            }
            let _ = state.events.send(Event::Control(ServerMsg::NeedsApproval {
                agent_id: agent_id.to_string(),
                line,
            }));
            return true;
        }
    }
    match state.agents.write(agent_id, bytes) {
        Ok(()) => true,
        Err(error) => {
            let _ = state.events.send(Event::Control(ServerMsg::Error {
                agent_id: Some(agent_id.to_string()),
                message: error.to_string(),
            }));
            false
        }
    }
}

/// Enqueue an approved payload without opening a gap in the approval gate.
/// The PTY write only enqueues on an unbounded channel, so holding this lock
/// does not wait for the child process or its writer thread.
fn write_approved_input(
    pending_inputs: &std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>,
    agent_id: &str,
    enqueue: impl FnOnce(&[u8]) -> Result<(), String>,
) -> Result<(), Option<String>> {
    let mut pending = pending_inputs.lock().unwrap();
    match pending.remove(agent_id) {
        Some(bytes) => match enqueue(&bytes) {
            Ok(()) => Ok(()),
            Err(message) => {
                pending.insert(agent_id.to_string(), bytes);
                Err(Some(message))
            }
        },
        None => Err(None),
    }
}

/// Wire event: control (JSON) or raw PTY output (binary).
#[derive(Debug, Clone)]
#[allow(clippy::large_enum_variant)]
enum Event {
    Control(ServerMsg),
    PtyOutput(AgentId, Vec<u8>),
}

#[derive(Debug, Deserialize)]
struct WsQuery {
    token: String,
}

#[derive(Debug, Serialize)]
struct Health {
    status: &'static str,
    version: &'static str,
}

async fn health() -> Json<Health> {
    Json(Health {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
    })
}

/// GET /api/github/{*rest}?query — proxies the GitHub REST API so the web
/// client never hits anonymous rate limits: `gh api` when the CLI is
/// installed (it carries auth), unauthenticated curl otherwise. Returns the
/// upstream body verbatim.
async fn github_proxy(
    axum::extract::Path(rest): axum::extract::Path<String>,
    axum::extract::RawQuery(query): axum::extract::RawQuery,
) -> axum::response::Response {
    let path = match &query {
        Some(q) => format!("{rest}?{q}"),
        None => rest.clone(),
    };
    async fn run(cmd: &str, args: Vec<String>) -> Option<std::process::Output> {
        tokio::process::Command::new(cmd)
            .args(&args)
            .output()
            .await
            .ok()
    }
    let out = run("gh", vec!["api".into(), path.clone()]).await;
    let body = match out {
        Some(o) if o.status.success() => o.stdout,
        _ => run(
            "curl",
            vec![
                "-sf".into(),
                "-H".into(),
                "Accept: application/vnd.github+json".into(),
                format!("https://api.github.com/{path}"),
            ],
        )
        .await
        .filter(|o| o.status.success())
        .map(|o| o.stdout)
        .unwrap_or_else(|| {
            br#"{"message":"github unavailable - install gh or retry later"}"#.to_vec()
        }),
    };
    (
        [(header::CONTENT_TYPE, "application/json")],
        axum::body::Body::from(body),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
struct ShareIn {
    title: String,
    mime: String,
    b64: String,
}

/// POST /api/share — publish an artifact so anyone with the link can open it
/// while the daemon runs (Deska's "publish by link"). Body is base64 bytes,
/// capped at 8 MB.
async fn share_create(
    State(state): State<Arc<AppState>>,
    Json(input): Json<ShareIn>,
) -> axum::response::Response {
    let body = match canvasd::share::decode_body(&input.b64) {
        Ok(b) => b,
        Err(canvasd::share::DecodeError::TooLarge) => {
            return (StatusCode::PAYLOAD_TOO_LARGE, "share too large").into_response()
        }
        Err(canvasd::share::DecodeError::BadBase64) => {
            return (StatusCode::BAD_REQUEST, "bad base64").into_response()
        }
    };
    let id = canvasd::share::new_share_id();
    let title = canvasd::share::normalize_title(&input.title);
    let mime = canvasd::share::normalize_mime(&input.mime);
    let access_key = generate_token();
    let mut shares = state.shares.lock().unwrap();
    let stored_bytes = shares
        .values()
        .map(|(_, _, bytes, _)| bytes.len())
        .fold(0usize, usize::saturating_add);
    if !canvasd::share::can_store_share(shares.len(), stored_bytes, body.len()) {
        return (StatusCode::TOO_MANY_REQUESTS, "share storage limit reached").into_response();
    }
    shares.insert(id.clone(), (title, mime, body, access_key.clone()));
    // Exposed daemons gate share fetches, so the returned link carries a
    // per-share access key — the URL the UI copies must actually open,
    // without handing recipients a daemon token. Loopback links stay bare.
    let url = if state.exposed {
        format!("/share/{id}?key={access_key}")
    } else {
        format!("/share/{id}")
    };
    Json(serde_json::json!({ "id": id, "url": url })).into_response()
}

/// GET /api/export — full daemon state dump (boards, layout, delegations,
/// agents, workspaces) as JSON. The portable answer to "do my canvases
/// persist" — restore happens by moving .canvas/board.db between machines.
async fn export_state(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(canvasd::export::state_json(&state.store))
}

#[derive(Debug, Deserialize)]
struct ShareGetQuery {
    token: Option<String>,
    key: Option<String>,
}

/// GET /share/{id} — on loopback the unguessable 16-hex id is the
/// capability (token-free, by design). When the daemon is exposed
/// (non-loopback bind) the fetch needs a credential: `?key=` (the
/// per-share access key embedded in the link share_create returns),
/// `?token=`, or `Authorization: Bearer` with any valid scope — so a
/// LAN/WAN listener cannot leak shared content, and recipients of a
/// link get the artifact, not board access. Streams the stored bytes
/// with their mime type.
async fn share_get(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
    headers: axum::http::HeaderMap,
    Query(q): Query<ShareGetQuery>,
) -> axum::response::Response {
    if state.exposed {
        // A share-scoped key opens only its own artifact; a daemon token
        // (any scope) opens them all — the operator browsing a link.
        // Both checks run BEFORE the body is cloned: an unauthorized
        // request must not be able to force an 8 MiB copy under the
        // shared lock.
        let key_ok = match &q.key {
            Some(k) => state
                .shares
                .lock()
                .unwrap()
                .get(&id)
                .is_some_and(|v| token_eq(&v.3, k)),
            None => false,
        };
        let token_ok = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(str::to_string)
            .or(q.token)
            .as_deref()
            .and_then(|t| resolve_scope(&state, t))
            .is_some();
        if !key_ok && !token_ok {
            return (
                StatusCode::UNAUTHORIZED,
                "share links require a credential while the daemon is exposed",
            )
                .into_response();
        }
    }
    let doc = state.shares.lock().unwrap().get(&id).cloned();
    match doc {
        Some((title, mime, body, _)) => {
            // Active content (html, svg, …) must never execute in the
            // daemon's origin — serve_as degrades it to an attachment.
            let (ctype, disp) = canvasd::share::serve_as(&title, &mime);
            (
                [
                    (header::CONTENT_TYPE, ctype),
                    (header::CONTENT_DISPOSITION, disp),
                    // Belt-and-braces for the inline types too: even a
                    // mislabeled share is rendered exactly as served,
                    // never sniffed up into html.
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
                ],
                axum::body::Body::from(body),
            )
                .into_response()
        }
        None => (
            StatusCode::NOT_FOUND,
            "share not found — it lives only while the app runs",
        )
            .into_response(),
    }
}

/// Image attachments Obsidian shows in the file explorer — listed beside
/// the notes so `![[img.png]]` embeds can resolve them.
fn is_vault_image(name: &str) -> bool {
    matches!(
        name.rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "ico"
    )
}

/// Recursively list `.md` files under a vault root. Skips dotfiles,
/// node_modules/target/dist/build, never follows symlinks, caps the
/// traversal at 5000 pending+found paths.
fn vault_list_entries(root: &PathBuf) -> std::io::Result<Vec<String>> {
    let mut entries = Vec::new();
    let mut stack = vec![root.clone()];
    while let Some(d) = stack.pop() {
        let listing = match std::fs::read_dir(&d) {
            Err(error) if &d == root => return Err(error),
            listing => listing,
        };
        if let Ok(rd) = listing {
            for e in rd.flatten() {
                let p = e.path();
                let name = e.file_name().to_string_lossy().to_string();
                if name.starts_with('.')
                    || matches!(name.as_str(), "node_modules" | "target" | "dist" | "build")
                {
                    continue;
                }
                // Never follow symlinks — a vault must not escape
                // itself through a linked dir.
                if e.file_type().map(|t| t.is_symlink()).unwrap_or(true) {
                    continue;
                }
                if p.is_dir() && stack.len() + entries.len() < 5000 {
                    stack.push(p);
                } else if name.ends_with(".md") || is_vault_image(&name) {
                    if let Ok(rel) = p.strip_prefix(root) {
                        // Wire format is forward-slash on every platform —
                        // the client splits/matches on `/` (Obsidian style).
                        entries.push(canvasd::paths::wire_rel_path(rel));
                    }
                }
            }
        }
    }
    entries.sort();
    Ok(entries)
}

/// Recursively list ALL files under a repo root for the explorer panel.
/// Same discipline as the vault walker: no dotfiles, no heavy build
/// dirs, never follow symlinks, capped.
fn repo_tree_entries(root: &PathBuf) -> Vec<String> {
    let mut entries = Vec::new();
    let mut stack = vec![root.clone()];
    while let Some(d) = stack.pop() {
        if let Ok(rd) = std::fs::read_dir(&d) {
            for e in rd.flatten() {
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
                if p.is_dir() && stack.len() + entries.len() < 6000 {
                    stack.push(p);
                } else if p.is_file() {
                    if let Ok(rel) = p.strip_prefix(root) {
                        entries.push(canvasd::paths::wire_rel_path(rel));
                    }
                }
            }
        }
    }
    entries.sort();
    entries
}

fn atomic_replace_repo_file(path: &std::path::Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
    let parent = path
        .parent()
        .ok_or_else(|| "write failed: missing parent directory".to_string())?;
    let name = path
        .file_name()
        .ok_or_else(|| "write failed: missing file name".to_string())?
        .to_string_lossy();
    let permissions = std::fs::metadata(path)
        .map_err(|e| format!("write failed: {e}"))?
        .permissions();
    for _ in 0..8 {
        let temp = parent.join(format!(
            ".{name}.canvas-save-{}-{}",
            std::process::id(),
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
        ));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            use std::os::unix::fs::PermissionsExt;
            options.mode(permissions.mode());
        }
        match options.open(&temp) {
            Ok(mut file) => {
                let result = (|| {
                    file.write_all(text.as_bytes())
                        .map_err(|e| format!("write failed: {e}"))?;
                    file.sync_all().map_err(|e| format!("write failed: {e}"))?;
                    std::fs::set_permissions(&temp, permissions)
                        .map_err(|e| format!("write failed: {e}"))?;
                    std::fs::rename(&temp, path).map_err(|e| format!("write failed: {e}"))
                })();
                if result.is_err() {
                    let _ = std::fs::remove_file(&temp);
                }
                return result;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("write failed: {error}")),
        }
    }
    Err("write failed: could not allocate temporary file".into())
}

/// Fallback chain for a spawn: the workspace's configured chain when it has
/// one, else the daemon-wide auto-detected one. The CLI itself leads the
/// chain even when the configuration omits it — the resolution logic lives
/// in `canvasd::chain` so the Tauri shell falls back identically.
fn chain_for(state: &Arc<AppState>, workspace_id: Option<&str>, cli: &str) -> Vec<String> {
    let configured = workspace_id.and_then(|w| state.store.workspace_chain(w).ok().flatten());
    canvasd::chain::chain_for_spawn(configured, cli)
}

/// Per-spawn retry state: when a fresh PTY dies within seconds, the next
/// chain candidate gets a chance with the same parameters.
struct FallbackState {
    spawned_at: std::time::Instant,
    name: String,
    command: String,
    cwd: String,
    workspace_id: Option<String>,
    permission: String,
    board_id: Option<String>,
    account_id: Option<String>,
    /// Automation guardrails (idle alert secs, deny-approvals policy) —
    /// re-applied to every replacement so a fallback keeps the original's
    /// automation constraints.
    automation: Option<(u64, bool)>,
    /// CLIs not yet tried, in order.
    remaining: Vec<String>,
    /// Brief to pass to a replacement if the original terminal closes
    /// before any input is queued.
    initial_input: Option<String>,
}

/// Registration-completion gate handed back from [`spawn_agent`]. The
/// agent's exit watcher waits on it before processing any exit, so a PTY
/// dying during spawn can never outrun the registration of its fallback
/// state, automation metadata, or delegation ticket. Callers fire it once
/// their own post-spawn registration completes; dropping it (error paths)
/// releases the watcher too — a permanently-blocked watcher would never
/// mark the agent exited at all.
type RegistrationGate = tokio::sync::oneshot::Sender<()>;

/// `spawn_agent` (standalone node) and `delegate` (edge-owned child).
/// Memory file for a node: the board repo's `.canvas/memory.md`, or the
/// workspace's repo memory when node_id is a workspace. Every agent
/// spawned in that scope gets CANVAS_MEMORY pointing at it.
fn memory_path(state: &Arc<AppState>, node_id: &str) -> PathBuf {
    let repo = if node_id == "main" {
        state.repo_root.clone()
    } else {
        state
            .store
            .workspace_repo(node_id)
            .ok()
            .flatten()
            .map(PathBuf::from)
            .unwrap_or_else(|| state.repo_root.clone())
    };
    repo.join(".canvas").join("memory.md")
}

/// A workspace-scoped agent runs inside that workspace's repo, not the
/// daemon's default board repo.
#[allow(clippy::too_many_arguments)]
fn spawn_agent(
    state: &Arc<AppState>,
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
) -> Result<(String, Option<String>, RegistrationGate)> {
    spawn_agent_inner(
        state,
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

fn cleanup_unregistered_agent(state: &Arc<AppState>, id: &str) {
    state.pending_fallbacks.lock().unwrap().remove(id);
    state.pending_inputs.lock().unwrap().remove(id);
    state.agents.clear_automation(id);
    if let Err(e) = state.agents.kill(id) {
        warn!(agent_id = id, error = %e, "failed to stop agent after registration error");
    }
    let _ = state.store.agent_status(id, "exited");
}

#[allow(clippy::too_many_arguments)]
fn spawn_agent_inner(
    state: &Arc<AppState>,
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
) -> Result<(String, Option<String>, RegistrationGate)> {
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
    let (exit_tx, mut exit_rx) = mpsc::unbounded_channel::<String>();
    // The exit watcher waits on this gate before processing any exit —
    // the PTY reader can report a death before spawn even returns, and
    // without the gate that exit would be handled with fallback state,
    // automation metadata, or delegation tickets not yet registered.
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
    let ev = state.events.clone();
    tokio::spawn(async move {
        while let Some((id, bytes)) = out_rx.recv().await {
            let _ = ev.send(Event::PtyOutput(id, bytes));
        }
    });
    let state_fb = state.clone();
    let ev2 = state.events.clone();
    let store2 = state.store.clone();
    let repo_root2 = state.repo_root.clone();
    let pending = state.pending_results.clone();
    let inputs2 = state.pending_inputs.clone();
    let agents3 = state.agents.clone();
    tokio::spawn(async move {
        // Hold exit processing until the spawning call signals that all
        // registration for this agent is complete. Dropping the sender
        // (spawn error paths) releases the watcher too.
        let _ = ready_rx.await;
        while let Some(id) = exit_rx.recv().await {
            let mut fallback_started = false;
            // Only retry startup before any input was queued. Once
            // queued, a worker may have acted even without a result.
            let fb = state_fb.pending_fallbacks.lock().unwrap().remove(&id);
            if let Some(fb) = fb {
                if fb.spawned_at.elapsed() < std::time::Duration::from_secs(5)
                    && !fb.remaining.is_empty()
                    && agents3.exited_without_queued_input(&id) == Some(true)
                    && terminal_delegation_result(&agents3, &id).is_none()
                {
                    let next = fb.remaining[0].clone();
                    let cmd = substitute_cli(&fb.command, &next);
                    let nm = fb.name.clone();
                    let st3 = state_fb.clone();
                    let fb_cmd = cmd.clone();
                    let fb_nm = nm.clone();
                    if let Ok((new_id, new_board, new_ready)) = spawn_agent(
                        &st3,
                        &nm,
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
                    ) {
                        match reassign_fallback_tickets(&store2, &pending, &id, &new_id) {
                            Ok(Some(tickets)) => {
                                fallback_started = true;
                                let wt = agents3
                                    .worktree(&new_id)
                                    .map(|p| p.to_string_lossy().to_string());
                                let _ = ev2.send(Event::Control(ServerMsg::Spawned {
                                    agent_id: new_id.clone(),
                                    name: fb_nm,
                                    command: fb_cmd,
                                    permission: fb.permission.clone(),
                                    workspace_id: fb.workspace_id.clone(),
                                    board_id: new_board.or(fb.board_id.clone()),
                                    fallback_from: Some(command_cli(&fb.command).to_string()),
                                    worktree: wt,
                                    session: None,
                                    request_id: None,
                                }));
                                for edge_id in tickets {
                                    let _ =
                                        ev2.send(Event::Control(ServerMsg::DelegationReassigned {
                                            edge_id,
                                            previous_to: id.clone(),
                                            to: new_id.clone(),
                                        }));
                                }
                                let _ = new_ready.send(());
                                if let Some(text) = fb.initial_input {
                                    let st4 = state_fb.clone();
                                    tokio::spawn(async move {
                                        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                                        let mut data = text.into_bytes();
                                        data.push(b'\r');
                                        gated_write(&st4, &new_id, &data);
                                    });
                                }
                            }
                            Ok(None) => cleanup_unregistered_agent(&state_fb, &new_id),
                            Err(error) => {
                                cleanup_unregistered_agent(&state_fb, &new_id);
                                let _ = ev2.send(Event::Control(ServerMsg::Error {
                                    agent_id: Some(id.clone()),
                                    message: format!(
                                        "could not transfer delegation to fallback: {error:#}"
                                    ),
                                }));
                            }
                        }
                    }
                }
            }
            // A shell can start successfully while the requested CLI is
            // missing. That failure only appears in the PTY transcript, so
            // without this check the UI reports the process as ordinary
            // "done". If a fallback is already running, let its own exit
            // decide whether the chain ultimately failed.
            if !fallback_started {
                if let Some(output) = agents3.scrollback(&id) {
                    if let Some(message) = shell_startup_failure(&output) {
                        let _ = ev2.send(Event::Control(ServerMsg::Error {
                            agent_id: Some(id.clone()),
                            message,
                        }));
                    }
                }
            }
            let _ = store2.agent_status(&id, "exited");
            // Held input keyed to a dead agent can never be approved —
            // drop it. On fallback the re-injection re-holds against the
            // replacement through the gate.
            if inputs2.lock().unwrap().remove(&id).is_some() {
                let _ = ev2.send(Event::Control(ServerMsg::ApprovalFailed {
                    agent_id: id.clone(),
                    pending: false,
                    message: "agent exited before approval; pending input was discarded".into(),
                }));
            }
            // A dead agent is never "hung": drop its automation guardrails
            // so the hang ticker doesn't fire a spurious idle alert for it.
            // On fallback the guardrails already ride the replacement.
            agents3.clear_automation(&id);
            for event in finish_worker_tickets(&store2, &agents3, &pending, &repo_root2, &id) {
                let _ = ev2.send(Event::Control(event));
            }
            let _ = ev2.send(Event::Control(ServerMsg::Status {
                agent_id: id,
                status: AgentStatus::Exited,
                source: canvasd::protocol::StatusSource::Process,
            }));
        }
    });

    let repo_root = match workspace_id.and_then(|w| state.store.workspace_repo(w).ok().flatten()) {
        Some(repo) => PathBuf::from(repo),
        None => state.repo_root.clone(),
    };
    // Named account: give the CLI its own config dir so several sign-ins
    // of the same agent coexist (e.g. two Codex accounts side by side).
    let pty_env: Vec<(String, String)> = account_id
        .and_then(|a| state.store.account_record(a).ok().flatten())
        .and_then(|(cli, _label, dir, env)| {
            let abs = state.repo_root.join(&dir);
            let _ = std::fs::create_dir_all(&abs);
            // An account may name its own env var (e.g. MYCLI_HOME) —
            // otherwise fall back to the CLI's known config-dir key.
            let key = env.or_else(|| canvasd::agent::account_env_key(&cli).map(str::to_string));
            key.map(|k| vec![(k, abs.to_string_lossy().to_string())])
        })
        .unwrap_or_default();
    // Workspace (or board) memory — the agent reads/appends shared notes.
    let mem_scope = workspace_id.unwrap_or("main");
    let mem_path = memory_path(state, mem_scope);
    let _ = std::fs::create_dir_all(mem_path.parent().unwrap());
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
    let prepared_session = if existing_id.is_none() {
        canvasd::cli_session::prepare_session(command)
    } else {
        None
    };
    let launch_command = prepared_session
        .as_ref()
        .map(|prepared| prepared.launch_command.as_str())
        .unwrap_or(command);
    let chain =
        chain_override.unwrap_or_else(|| chain_for(state, workspace_id, command_cli(command)));
    let mut remaining: Vec<String> = chain.iter().skip(1).cloned().collect();
    let mut cmd_attempt = launch_command.to_string();
    let id = loop {
        let spawn_result = if let Some(existing_id) = existing_id {
            state.agents.spawn_with_id(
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
            state.agents.spawn(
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
        match spawn_result {
            Ok(id) => break id,
            Err(e) => {
                if let Some(next) = remaining.first().cloned() {
                    warn!(error = %e, cli = %command_cli(&cmd_attempt), fallback = %next, "spawn failed — trying fallback CLI");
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
                return Err(e);
            }
        }
    };
    // Automation guardrails attach here — inside the spawn, before the
    // registration gate fires — so even a PTY dying in the meantime is
    // handled with the policy in place, and the fallback state carries it
    // to any replacement.
    if let Some((idle_secs, deny)) = automation {
        state.agents.set_automation(&id, idle_secs, deny);
    }
    if !remaining.is_empty() {
        state.pending_fallbacks.lock().unwrap().insert(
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
    // The Spawned announcement carries the command that actually launched,
    // which may be a fallback substitute of the requested one.
    let command = prepared_session
        .as_ref()
        .map(|prepared| prepared.display_command.as_str())
        .unwrap_or(cmd_attempt.as_str());
    // Board: explicit, else the workspace's board, else 'main'.
    let board = board_id
        .map(|b| b.to_string())
        .or_else(|| workspace_id.and_then(|w| state.store.workspace_board(w).ok().flatten()));
    let persist_result = if existing_id.is_some() {
        state.store.agent_restarted(&id)
    } else {
        state.store.agent_spawned(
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
    if let Err(e) = persist_result {
        cleanup_unregistered_agent(state, &id);
        return Err(anyhow!(
            "failed to persist agent before announcing spawn: {e}"
        ));
    }
    if let Some(prepared) = &prepared_session {
        if let Err(e) = state.store.set_agent_session(&id, &prepared.descriptor) {
            cleanup_unregistered_agent(state, &id);
            return Err(anyhow!(
                "failed to persist provider session before announcing spawn: {e}"
            ));
        }
    }
    if let Some(prepared) = &prepared_session {
        if let Err(e) = state.store.set_agent_session(&id, &prepared.descriptor) {
            warn!(error = %e, "failed to persist provider session descriptor");
        }
    }
    Ok((id, board, ready_tx))
}

/// Re-launch an exited agent in place: same id, same worktree, same
/// command — the durable-session answer to a daemon restart, and the
/// generic counterpart to provider-aware resume: it restarts ANY
/// command, not just the CLIs `cli_session` knows. True PTY reattach
/// is impossible once the owning process died (the master fd is
/// gone); respawn is the honest version of "the session came back".
fn respawn_agent(state: &Arc<AppState>, agent_id: &str) -> Result<()> {
    let (id, name, command, _wt, status, workspace_id, permission, board_id, account_id) = state
        .store
        .agent_record(agent_id)?
        .ok_or_else(|| anyhow::anyhow!("no such agent"))?;
    if status != "exited" {
        anyhow::bail!("agent is still running");
    }
    let worktree = state
        .store
        .agent_worktree_abs(&id, &state.repo_root)?
        .ok_or_else(|| anyhow::anyhow!("agent has no recorded worktree"))?;
    if !worktree.is_dir() {
        anyhow::bail!("worktree is gone — spawn a new agent instead");
    }
    // Launch in the subdirectory the original spawn used — the row
    // stores it as `cwd` (v16), the same field resume paths honor.
    let spawn_rel = state
        .store
        .agent_cwd(&id)
        .unwrap_or_else(|_| ".".to_string());
    let (id, board, ready) = spawn_agent_inner(
        state,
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
    // A reused id keeps stale match-edge state: clear every `*:{id}` flag
    // so a trigger printed by the new process can fire again.
    {
        let mut seen = state.match_seen.lock().unwrap();
        let suffix = format!(":{id}");
        seen.retain(|k, _| !k.ends_with(&suffix));
    }
    // Registration is complete — release the exit watcher.
    let _ = ready.send(());
    let _ = state.events.send(Event::Control(ServerMsg::Spawned {
        request_id: None,
        agent_id: id.clone(),
        name,
        command,
        permission,
        workspace_id,
        board_id: board.or(board_id),
        fallback_from: None,
        worktree: Some(worktree.to_string_lossy().to_string()),
        session: state.store.agent_session(&id).ok().flatten(),
    }));
    // Attached terminals render the earlier session's scrollback — the
    // transcript file still holds it (respawned agents replay from disk)
    // and pushing it through PtyOutput keeps it out of the live tail,
    // where loop tickers would re-match stale output.
    if let Some(bytes) = state.agents.scrollback(&id) {
        if !bytes.is_empty() {
            let _ = state.events.send(Event::PtyOutput(id.clone(), bytes));
        }
    }
    let _ = state.events.send(Event::Control(ServerMsg::Status {
        agent_id: id,
        status: AgentStatus::Idle,
        source: crate::protocol::StatusSource::Process,
    }));
    Ok(())
}

fn shell_startup_failure(output: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(output);
    let failure = text.lines().rev().find(|line| {
        let line = line.trim().to_ascii_lowercase();
        // Bash reports a missing program at the launch `exec` boundary. Do
        // not classify arbitrary command-not-found or missing-file output in
        // the interactive CLI transcript as a failed agent startup.
        (line.contains("exec:")
            && (line.contains(": not found")
                || line.contains("no such file or directory")
                || line.contains("cannot execute")))
            || line.contains("is not recognized as an internal or external command")
    })?;
    let detail = failure
        .chars()
        .filter(|ch| !ch.is_control())
        .take(200)
        .collect::<String>();
    Some(format!(
        "Agent failed to start: {detail}. Check that the selected CLI is installed and available on PATH."
    ))
}

/// Which scope a presented credential may exercise. The per-launch token is
/// a bootstrap `operator` credential resolved directly (it never expires and
/// can't be revoked — backwards compat); minted tokens resolve through the
/// store's tokens table with their TTL and revocation state.
fn resolve_scope(state: &AppState, token: &str) -> Option<TokenScope> {
    if token_eq(token, &state.token) {
        return Some(TokenScope::Operator);
    }
    state
        .store
        .token_active_scope(token)
        .ok()
        .flatten()
        .and_then(|scope| TokenScope::parse(&scope))
}

#[cfg(test)]
mod shell_startup_failure_tests {
    use super::shell_startup_failure;

    #[test]
    fn explains_missing_cli_and_does_not_match_later_interactive_errors() {
        let failure =
            shell_startup_failure(b"/bin/bash: line 1: exec: codex: not found\n").unwrap();
        assert!(failure.contains("CLI is installed and available on PATH"));
        assert!(shell_startup_failure(b"task: command not found\n").is_none());
    }
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(q): Query<WsQuery>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let Some(scope) = resolve_scope(&state, &q.token) else {
        return (StatusCode::UNAUTHORIZED, "invalid session token").into_response();
    };
    // The cap bounds non-operator clients only: a flood of observer
    // sockets must never lock the operator out of their own board.
    let slot = if scope == TokenScope::Operator {
        None
    } else {
        let Some(slot) = try_acquire_ws_slot(&state) else {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                "too many websocket clients",
            )
                .into_response();
        };
        Some(slot)
    };
    ws.max_message_size(8 * 1024 * 1024)
        // Keep frame == message cap: some browsers (Firefox) send ws payloads
        // as a single frame, so a smaller frame cap rejects valid uploads.
        .max_frame_size(8 * 1024 * 1024)
        .on_upgrade(move |socket| handle_socket(socket, state, scope, q.token, slot))
}

async fn handle_socket(
    mut socket: WebSocket,
    state: Arc<AppState>,
    mut scope: TokenScope,
    token: String,
    // Held for the life of the socket: the concurrency slot frees on drop.
    _slot: Option<WsClientGuard>,
) {
    let mut rx = state.events.subscribe();
    let mut rejected_input_notices = std::collections::HashMap::new();
    info!("websocket client connected");

    // Replay board state first: one shared snapshot builder serves canvasd,
    // the native shell, and the native control socket without wire drift.
    match canvasd::control::snapshot_message(
        &state.store,
        &state.agents,
        &state.repo_root,
        state.repo_url.clone(),
        canvasd::control::approval_lines(&state.pending_inputs),
    ) {
        Ok(snapshot) => {
            if let Ok(text) = serde_json::to_string(&snapshot) {
                let _ = socket.send(Message::Text(text.into())).await;
            }
        }
        Err(e) => {
            warn!(error = %e, "failed to build board snapshot");
        }
    }
    // Transcript replay: buffered PTY scrollback so a reconnected
    // terminal shows its history instead of a blank screen.
    let mut replayed = std::collections::HashSet::new();
    for id in state.agents.list() {
        replayed.insert(id.clone());
        if let Some(buf) = state.agents.scrollback(&id) {
            if !buf.is_empty() {
                let _ = socket
                    .send(Message::Binary(encode_pty_frame(&id, &buf).into()))
                    .await;
            }
        }
    }
    // Agents from earlier daemon runs no longer exist in AgentManager,
    // but their persisted transcript is still the terminal history the
    // board snapshot advertises. Replay those buffers too so a restored
    // terminal does not open as a blank pane after app restart.
    for (id, ..) in state.store.agents_snapshot().unwrap_or_default() {
        if replayed.contains(&id) {
            continue;
        }
        if let Some(buf) = state.agents.scrollback(&id) {
            if !buf.is_empty() {
                let _ = socket
                    .send(Message::Binary(encode_pty_frame(&id, &buf).into()))
                    .await;
            }
        }
    }

    // Fan-out task: broadcast events → socket (JSON for control, binary for PTY).
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(256);
    let writer_state = state.clone();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(Event::Control(msg)) => {
                    let Ok(text) = serde_json::to_string(&msg) else {
                        continue;
                    };
                    if out_tx.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                Ok(Event::PtyOutput(id, bytes)) => {
                    if out_tx
                        .send(Message::Binary(encode_pty_frame(&id, &bytes).into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(n)) => {
                    warn!(skipped = n, "client lagged on board events");
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
        drop(writer_state);
    });

    let send_control = |msg: ServerMsg| {
        let _ = state.events.send(Event::Control(msg));
    };

    // Credentials are re-validated on a timer so an expiring or revoked
    // token cannot keep a live socket past its lifetime.
    let mut auth_recheck = tokio::time::interval(Duration::from_secs(5));
    auth_recheck.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Dead-peer watchdog: a client that vanishes without a TCP close
    // would hold its concurrency slot (and the broadcast subscription)
    // forever. Ping every 30s and drop the socket when a full ping cycle
    // passes with no incoming frame — protocol Pongs included.
    let mut liveness = tokio::time::interval(Duration::from_secs(30));
    liveness.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut awaiting_pong = false;

    loop {
        tokio::select! {
            _ = liveness.tick() => {
                if awaiting_pong {
                    close_rate_limited_socket(&mut socket, "client stopped responding").await;
                    break;
                }
                if socket.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
                awaiting_pong = true;
            }
            _ = auth_recheck.tick() => {
                match resolve_scope(&state, &token) {
                    Some(resolved) => scope = resolved,
                    None => {
                        close_rate_limited_socket(&mut socket, "session token is no longer valid").await;
                        break;
                    }
                }
            }
            out = out_rx.recv() => match out {
                Some(msg) => {
                    if socket.send(msg).await.is_err() {
                        break;
                    }
                }
                None => break,
            },
            msg = socket.recv() => match msg {
                Some(Ok(msg)) => {
                    // Any frame proves the peer is still alive — the
                    // protocol-level Pong answers our watchdog ping.
                    awaiting_pong = false;
                    match msg {
                Message::Text(text) => {
                    if !state.ws_ingress.allow_control(text.len()) {
                        close_rate_limited_socket(&mut socket, "control input rate exceeded").await;
                        break;
                    }
                    let direct_reply = std::cell::RefCell::new(None);
                    handle_client_msg_scoped(&text, &state, &|message| {
                        if matches!(message, ServerMsg::CoordinatorInputResult { .. }) {
                            direct_reply.replace(Some(message));
                        } else {
                            send_control(message);
                        }
                    }, scope);
                    if let Some(reply) = direct_reply.into_inner() {
                        if let Ok(text) = serde_json::to_string(&reply) {
                            if socket.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                }
                Message::Binary(frame) => {
                    if !state.ws_ingress.allow_pty(frame.len()) {
                        close_rate_limited_socket(&mut socket, "terminal input rate exceeded").await;
                        break;
                    }
                    if scope == TokenScope::Observer {
                        // Binary frames are PTY writes — always mutations.
                        let error = ServerMsg::Error {
                            agent_id: None,
                            message: OBSERVER_READ_ONLY.into(),
                        };
                        if let Ok(text) = serde_json::to_string(&error) {
                            if socket.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                        continue;
                    }
                    // [id_len][agent_id][payload] — client typing into a PTY.
                    if let Some((id, payload)) = decode_pty_frame(&frame) {
                        if gated_write(&state, id, payload) {
                            rejected_input_notices.remove(id);
                        } else {
                            // A failed write already broadcast the real
                            // reason (e.g. the PTY input queue limit) to every
                            // client — sending a second generic error here
                            // races the broadcast and can mask it. Only the
                            // approval gate rejects silently.
                            let waiting_for_approval =
                                state.pending_inputs.lock().unwrap().contains_key(id);
                            if waiting_for_approval {
                                let message =
                                    "Sensitive input is waiting for approval; additional terminal input is paused.";
                                if should_notify_pty_input_rejection(
                                    &mut rejected_input_notices,
                                    id,
                                    message,
                                ) {
                                    let error = ServerMsg::Error {
                                        agent_id: Some(id.to_string()),
                                        message: message.into(),
                                    };
                                    if let Ok(text) = serde_json::to_string(&error) {
                                        if socket.send(Message::Text(text.into())).await.is_err() {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                Message::Ping(_) | Message::Pong(_) => {}
                Message::Close(_) => break,
                    }
                }
                Some(Err(_)) | None => break,
            },
        }
    }
    info!("websocket client disconnected");
}

fn should_notify_pty_input_rejection(
    notices: &mut std::collections::HashMap<String, &'static str>,
    agent_id: &str,
    message: &'static str,
) -> bool {
    if notices.get(agent_id).copied() == Some(message) {
        return false;
    }
    // A client can send arbitrary agent IDs. Keep this per-connection
    // suppression cache bounded even when those IDs are never real agents.
    const MAX_REJECTION_NOTICES: usize = 256;
    if notices.len() >= MAX_REJECTION_NOTICES && !notices.contains_key(agent_id) {
        return true;
    }
    notices.insert(agent_id.to_string(), message);
    true
}

#[cfg(test)]
mod pty_rejection_notice_tests {
    use super::should_notify_pty_input_rejection;

    #[test]
    fn suppresses_repeated_notice_but_reports_a_new_rejection_reason() {
        let mut notices = std::collections::HashMap::new();
        let pending =
            "Sensitive input is waiting for approval; additional terminal input is paused.";
        let unavailable = "Terminal process is unavailable; this input was not sent.";

        assert!(should_notify_pty_input_rejection(
            &mut notices,
            "agent-1",
            pending
        ));
        assert!(!should_notify_pty_input_rejection(
            &mut notices,
            "agent-1",
            pending
        ));
        assert!(should_notify_pty_input_rejection(
            &mut notices,
            "agent-1",
            unavailable
        ));
        assert!(should_notify_pty_input_rejection(
            &mut notices,
            "agent-2",
            pending
        ));
    }
}

#[cfg(test)]
mod approval_gate_tests {
    use super::write_approved_input;
    use std::collections::HashMap;
    use std::sync::{mpsc, Arc, Mutex};

    #[test]
    fn approval_gate_stays_locked_until_the_payload_is_enqueued() {
        let pending = Arc::new(Mutex::new(HashMap::from([(
            "agent-1".to_string(),
            b"approved command".to_vec(),
        )])));
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let worker_pending = pending.clone();
        let worker = std::thread::spawn(move || {
            write_approved_input(&worker_pending, "agent-1", |bytes| {
                assert_eq!(bytes, b"approved command");
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                Ok(())
            })
        });

        entered_rx.recv().unwrap();
        assert!(pending.try_lock().is_err(), "approval gap must stay closed");
        release_tx.send(()).unwrap();
        assert_eq!(worker.join().unwrap(), Ok(()));
        assert!(pending.lock().unwrap().is_empty());
    }

    #[test]
    fn failed_approved_enqueue_restores_the_pending_payload() {
        let pending = Mutex::new(HashMap::from([(
            "agent-1".to_string(),
            b"approved command".to_vec(),
        )]));

        let result = write_approved_input(&pending, "agent-1", |_| Err("pty gone".into()));

        assert_eq!(result, Err(Some("pty gone".into())));
        assert_eq!(
            pending.lock().unwrap().get("agent-1"),
            Some(&b"approved command".to_vec())
        );
    }
}

/// Send the policy close and keep the socket alive long enough to finish the
/// WebSocket close handshake. Dropping it immediately after the close frame
/// can race a client that has just sent a burst, turning the code into a bare
/// TCP close under load.
async fn close_rate_limited_socket(socket: &mut WebSocket, reason: &'static str) {
    let close = CloseFrame {
        code: close_code::POLICY,
        reason: reason.into(),
    };
    if let Err(error) = socket.send(Message::Close(Some(close))).await {
        warn!(%error, "failed to send WebSocket policy close");
        return;
    }

    let _ = tokio::time::timeout(Duration::from_millis(300), async {
        loop {
            match socket.recv().await {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(_)) => continue,
            }
        }
    })
    .await;
}

fn finish_vault_mutation(
    send_control: &impl Fn(ServerMsg),
    request_id: Option<String>,
    operation: &str,
    path: String,
    new_path: Option<String>,
    result: Result<(), String>,
) {
    if let Some(request_id) = request_id {
        let error = result.as_ref().err().cloned();
        send_control(ServerMsg::VaultMutationResult {
            request_id,
            operation: operation.to_string(),
            success: result.is_ok(),
            error,
            path,
            new_path,
        });
    } else if let Err(message) = result {
        send_control(ServerMsg::Error {
            agent_id: None,
            message,
        });
    }
}

#[cfg(test)]
mod vault_mutation_ack_tests {
    use super::{finish_vault_mutation, ServerMsg};
    use std::cell::RefCell;

    #[test]
    fn correlated_mutations_return_success_or_failure_to_the_requester() {
        let messages = RefCell::new(Vec::new());
        let send = |message| messages.borrow_mut().push(message);

        finish_vault_mutation(
            &send,
            Some("delete-1".into()),
            "delete",
            "note.md".into(),
            None,
            Ok(()),
        );
        finish_vault_mutation(
            &send,
            Some("rename-1".into()),
            "rename",
            "old.md".into(),
            Some("new.md".into()),
            Err("destination exists".into()),
        );

        let messages = messages.into_inner();
        assert!(matches!(
            &messages[0],
            ServerMsg::VaultMutationResult { request_id, operation, success: true, path, new_path: None, error: None }
                if request_id == "delete-1" && operation == "delete" && path == "note.md"
        ));
        assert!(matches!(
            &messages[1],
            ServerMsg::VaultMutationResult { request_id, operation, success: false, path, new_path: Some(new_path), error: Some(error) }
                if request_id == "rename-1" && operation == "rename" && path == "old.md" && new_path == "new.md" && error == "destination exists"
        ));
    }

    #[test]
    fn legacy_mutation_errors_remain_visible_as_generic_errors() {
        let messages = RefCell::new(Vec::new());
        let send = |message| messages.borrow_mut().push(message);
        finish_vault_mutation(
            &send,
            None,
            "delete",
            "note.md".into(),
            None,
            Err("disk full".into()),
        );
        assert!(matches!(
            messages.into_inner().as_slice(),
            [ServerMsg::Error { agent_id: None, message }] if message == "disk full"
        ));
    }
}

const OBSERVER_READ_ONLY: &str = "forbidden: observer tokens are read-only";

/// Operator-scope entry point — only exercised by tests (live sockets pass
/// their resolved scope to `handle_client_msg_scoped`).
#[cfg(test)]
fn handle_client_msg(text: &str, state: &Arc<AppState>, send_control: &impl Fn(ServerMsg)) {
    handle_client_msg_scoped(text, state, send_control, TokenScope::Operator);
}

fn handle_client_msg_scoped(
    text: &str,
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    scope: TokenScope,
) {
    let msg: ClientMsg = match serde_json::from_str(text) {
        Ok(m) => m,
        Err(e) => {
            send_control(ServerMsg::Error {
                agent_id: None,
                message: format!("bad message: {e}"),
            });
            return;
        }
    };

    if scope == TokenScope::Observer && msg.is_mutation() {
        send_control(ServerMsg::Error {
            agent_id: None,
            message: OBSERVER_READ_ONLY.into(),
        });
        return;
    }

    match msg {
        ClientMsg::CreateBoard { name } => {
            let id = uuid_like();
            match state.store.board_created(&id, &name) {
                Ok(()) => send_control(ServerMsg::BoardCreated { board_id: id, name }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::MoveToBoard { node_id, board_id } => {
            match state.store.node_moved_to_board(&node_id, &board_id) {
                Ok(true) => send_control(ServerMsg::BoardMoved { node_id, board_id }),
                Ok(false) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: "no such node".to_string(),
                }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::RenameNode { node_id, name } => {
            match state.store.node_renamed(&node_id, &name) {
                Ok(true) => send_control(ServerMsg::NodeRenamed { node_id, name }),
                _ => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: "no such node".to_string(),
                }),
            }
        }
        ClientMsg::SetPermission {
            agent_id,
            permission,
        } => {
            let level = protocol::normalize_permission(Some(&permission));
            state.agents.set_permission(&agent_id, level);
            if let Err(e) = state.store.set_agent_permission(&agent_id, level) {
                warn!(%e, "persist permission");
            }
            send_control(ServerMsg::PermissionChanged {
                agent_id,
                permission: level.to_string(),
            });
        }
        ClientMsg::RenameBoard { board_id, name } => {
            match state.store.board_renamed(&board_id, &name) {
                Ok(true) => send_control(ServerMsg::BoardRenamed { board_id, name }),
                _ => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: "no such board".to_string(),
                }),
            }
        }
        ClientMsg::DeleteBoard { board_id } => match state.store.board_deleted(&board_id) {
            Ok(true) => send_control(ServerMsg::BoardDeleted { board_id }),
            _ => send_control(ServerMsg::Error {
                agent_id: None,
                message: "board not empty or is main".to_string(),
            }),
        },
        ClientMsg::DeleteDelegation { edge_id } => match state.store.delegation_delete(&edge_id) {
            Ok(true) => send_control(ServerMsg::DelegationRemoved { edge_id }),
            _ => send_control(ServerMsg::Error {
                agent_id: None,
                message: "no such delegation".to_string(),
            }),
        },
        ClientMsg::CreateWorkspace {
            name,
            repo,
            board_id,
        } => {
            // Registering a workspace is an explicit operator gesture —
            // its repo joins the sandbox so the explorer and vault ops
            // can browse it.
            if let Some(canon) = canon_through_missing(std::path::Path::new(&repo)) {
                if !root_allowed(state, &canon) {
                    if let Err(error) = persist_allowed_root(state, &canon) {
                        send_control(ServerMsg::Error {
                            agent_id: None,
                            message: error,
                        });
                        return;
                    }
                }
            }
            // Path validated on spawn side; a workspace is just a named
            // container + its repo.
            let id = uuid::Uuid::new_v4().simple().to_string()[..12].to_string();
            match state
                .store
                .workspace_created(&id, &name, &repo, board_id.as_deref())
            {
                Ok(()) => send_control(ServerMsg::WorkspaceCreated {
                    workspace_id: id,
                    name,
                    repo,
                    board_id,
                }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::SetAgentChain {
            workspace_id,
            chain,
        } => {
            if let Err(e) = state.store.set_workspace_chain(&workspace_id, &chain) {
                send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                });
            }
        }
        ClientMsg::SpawnAgent {
            name,
            command,
            cwd,
            workspace_id,
            permission,
            board_id,
            account_id,
            initial_input,
            request_id,
        } => {
            let level = protocol::normalize_permission(permission.as_deref());
            match spawn_agent(
                state,
                &name,
                &command,
                &cwd,
                workspace_id.as_deref(),
                level,
                board_id.as_deref(),
                account_id.as_deref(),
                initial_input.as_deref(),
                None,
                None,
            ) {
                Ok((id, board, ready)) => {
                    // Quick request: type the task into the fresh PTY once the
                    // CLI has had a moment to boot (CLIs redraw their TUI on
                    // stdin, so arriving text just queues as the first line).
                    // The PTY queue marks the point beyond which fallback
                    // must leave the original brief with this worker.
                    if let Some(text) = initial_input {
                        let gate_state = state.clone();
                        let target = id.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                            let mut data = text.into_bytes();
                            data.push(b'\r');
                            let _ = gated_write(&gate_state, &target, &data);
                        });
                    }
                    // spawn_agent registers nothing beyond what the spawn
                    // helper already did — release the exit watcher.
                    let _ = ready.send(());
                    let wt = state
                        .agents
                        .worktree(&id)
                        .map(|p| p.to_string_lossy().to_string());
                    send_control(ServerMsg::Spawned {
                        agent_id: id.clone(),
                        name,
                        command,
                        permission: level.to_string(),
                        workspace_id,
                        board_id: board,
                        fallback_from: None,
                        worktree: wt,
                        session: state.store.agent_session(&id).ok().flatten(),
                        request_id: request_id.clone(),
                    });
                }
                Err(e) => {
                    if let Some(request_id) = request_id {
                        send_control(ServerMsg::SpawnRejected {
                            request_id,
                            name,
                            message: e.to_string(),
                        });
                    } else {
                        send_control(ServerMsg::Error {
                            agent_id: None,
                            message: e.to_string(),
                        });
                    }
                }
            }
        }
        ClientMsg::ResumeAgent { agent_id } => {
            let row = state
                .store
                .agents_snapshot()
                .ok()
                .and_then(|rows| rows.into_iter().find(|row| row.0 == agent_id));
            let Some(row) = row else {
                send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: "agent session not found".into(),
                });
                return;
            };
            if row.4 != "exited" {
                send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: "only an exited agent can be resumed".into(),
                });
                return;
            }
            let session = state.store.agent_session(&agent_id).ok().flatten();
            let Some(resume_command) =
                canvasd::cli_session::resume_session_command(&row.2, session.as_ref())
            else {
                send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: "conversation resume is not supported for this command".into(),
                });
                return;
            };
            if let Err(error) = state.store.agent_resume_started(&agent_id) {
                send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: error.to_string(),
                });
                return;
            }
            match spawn_agent_inner(
                state,
                Some(&row.0),
                &row.1,
                &resume_command,
                ".",
                row.5.as_deref(),
                &row.6,
                row.7.as_deref(),
                row.8.as_deref(),
                None,
                Some(vec![resume_command.clone()]),
                None,
            ) {
                Ok((id, board, ready)) => {
                    let _ = ready.send(());
                    let worktree = state
                        .agents
                        .worktree(&id)
                        .map(|p| p.to_string_lossy().to_string());
                    send_control(ServerMsg::Spawned {
                        agent_id: id,
                        name: row.1,
                        command: row.2,
                        permission: row.6,
                        workspace_id: row.5,
                        board_id: board.or(row.7),
                        fallback_from: None,
                        worktree,
                        session,

                        request_id: None,
                    });
                }
                Err(error) => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id.clone()),
                    message: {
                        let _ = state.store.agent_resume_failed(&agent_id);
                        error.to_string()
                    },
                }),
            }
        }
        ClientMsg::FreshAgentSession { agent_id } => {
            let row = state
                .store
                .agents_snapshot()
                .ok()
                .and_then(|rows| rows.into_iter().find(|row| row.0 == agent_id));
            let Some(row) = row else {
                send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: "agent session not found".into(),
                });
                return;
            };
            if row.4 != "exited" {
                send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: "only an exited agent can start a fresh session".into(),
                });
                return;
            }
            // Known providers receive a fresh provider session descriptor.
            // Plain shells and custom commands have no conversation adapter,
            // but can still start a new process using their stored command.
            let prepared = canvasd::cli_session::prepare_session(&row.2);
            let launch_command = prepared
                .as_ref()
                .map(|session| session.launch_command.clone())
                .unwrap_or_else(|| row.2.clone());
            if let Err(error) = state.store.agent_resume_started(&agent_id) {
                send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: error.to_string(),
                });
                return;
            }
            match spawn_agent_inner(
                state,
                Some(&row.0),
                &row.1,
                &launch_command,
                ".",
                row.5.as_deref(),
                &row.6,
                row.7.as_deref(),
                row.8.as_deref(),
                None,
                Some(vec![launch_command.clone()]),
                None,
            ) {
                Ok((id, board, ready)) => {
                    let session = prepared.map(|prepared| prepared.descriptor);
                    if let Some(descriptor) = session.as_ref() {
                        if let Err(error) = state.store.set_agent_session(&id, descriptor) {
                            warn!(%error, "failed to persist fresh provider session descriptor");
                        }
                    }
                    let _ = ready.send(());
                    let worktree = state
                        .agents
                        .worktree(&id)
                        .map(|p| p.to_string_lossy().to_string());
                    send_control(ServerMsg::Spawned {
                        agent_id: id,
                        name: row.1,
                        command: row.2,
                        permission: row.6,
                        workspace_id: row.5,
                        board_id: board.or(row.7),
                        fallback_from: None,
                        worktree,
                        session,

                        request_id: None,
                    });
                }
                Err(error) => {
                    let _ = state.store.agent_resume_failed(&agent_id);
                    send_control(ServerMsg::Error {
                        agent_id: Some(agent_id),
                        message: error.to_string(),
                    });
                }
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
            // A delegation IS a spawn + a persisted edge. The edge returns
            // when the child's PTY prints `CANVAS_RESULT: <summary>`.
            match state
                .store
                .prepare_delegation_dispatch(&from, request_id.as_deref())
            {
                Ok(store::DelegationDispatch::New) => {}
                Ok(store::DelegationDispatch::Uncertain { request_id }) => {
                    send_control(ServerMsg::DelegationDispatchUncertain {
                        request_id,
                        from,
                        name,
                        message: "The previous attempt has no confirmed ticket.".into(),
                    });
                    return;
                }
                Ok(store::DelegationDispatch::Accepted {
                    request_id,
                    edge_id,
                    child_id,
                }) => {
                    send_control(ServerMsg::DelegationAlreadyAccepted {
                        request_id,
                        edge_id,
                        from,
                        to: child_id,
                    });
                    return;
                }
                Err(error) => {
                    let message = format!("could not check delegation dispatch: {error:#}");
                    if let Some(request_id) = request_id {
                        send_control(ServerMsg::DelegationRejected {
                            request_id,
                            from,
                            name,
                            message,
                        });
                    } else {
                        send_control(ServerMsg::Error {
                            agent_id: None,
                            message,
                        });
                    }
                    return;
                }
            };
            let parent_level = state.store.agent_permission(&from).ok().flatten();
            let requested = protocol::normalize_permission(permission.as_deref());
            let level = protocol::clamp_to_parent(requested, parent_level.as_deref());
            // The child lands on the requested board, else its parent's
            // (orchestrator nodes aren't agents — they carry theirs over).
            let parent_board = board_id.or(state.store.agent_board(&from).ok().flatten());
            match spawn_agent(
                state,
                &name,
                &command,
                &cwd,
                workspace_id.as_deref(),
                level,
                parent_board.as_deref(),
                account_id.as_deref(),
                initial_input.as_deref(),
                None,
                None,
            ) {
                Ok((id, board, ready)) => {
                    let edge_id = format!("edge-{id}");
                    if let Err(e) = state.store.delegation_created(
                        &edge_id,
                        &from,
                        &id,
                        &task,
                        request_id.as_deref(),
                    ) {
                        cleanup_unregistered_agent(state, &id);
                        let message =
                            format!("failed to persist delegation before announcing spawn: {e}");
                        if let Some(request_id) = request_id {
                            send_control(ServerMsg::DelegationDispatchUncertain {
                                request_id,
                                from,
                                name,
                                message,
                            });
                        } else {
                            send_control(ServerMsg::Error {
                                agent_id: Some(id),
                                message,
                            });
                        }
                        return;
                    }
                    state
                        .pending_results
                        .lock()
                        .unwrap()
                        .insert(id.clone(), edge_id.clone());
                    if let Some(text) = initial_input {
                        // Type the brief once the CLI has booted (same delay
                        // as spawn_agent). An early exit can pass the brief
                        // to a fallback if the current worker returns no result.
                        let gate_state = state.clone();
                        let target = id.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                            let mut data = text.into_bytes();
                            data.push(b'\r');
                            let _ = gated_write(&gate_state, &target, &data);
                        });
                    }
                    let wt = state
                        .agents
                        .worktree(&id)
                        .map(|p| p.to_string_lossy().to_string());
                    send_control(ServerMsg::Spawned {
                        agent_id: id.clone(),
                        name,
                        command,
                        permission: level.to_string(),
                        workspace_id: workspace_id.clone(),
                        board_id: board,
                        fallback_from: None,
                        worktree: wt,
                        session: state.store.agent_session(&id).ok().flatten(),

                        request_id: None,
                    });
                    send_control(ServerMsg::Delegation {
                        request_id,
                        edge_id,
                        from,
                        to: id,
                        task,
                    });
                    // Publish the original edge before its exit watcher can
                    // reassign it or return a result.
                    let _ = ready.send(());
                }
                Err(e) => {
                    if let Some(request_id) = request_id {
                        send_control(ServerMsg::DelegationRejected {
                            request_id,
                            from,
                            name,
                            message: e.to_string(),
                        });
                    } else {
                        send_control(ServerMsg::Error {
                            agent_id: None,
                            message: e.to_string(),
                        });
                    }
                }
            }
        }
        ClientMsg::PtyInput { agent_id, data } => {
            match base64::engine::general_purpose::STANDARD.decode(&data) {
                Ok(bytes) => {
                    gated_write(state, &agent_id, &bytes);
                }
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: format!("bad base64: {e}"),
                }),
            }
        }
        ClientMsg::CoordinatorInput(request) => {
            let receipt = canvasd::orchestrate::coordinator_input(
                &state.store,
                &state.agents,
                &state.pending_inputs,
                &request,
                send_control,
            );
            send_control(receipt.for_request(request));
        }
        ClientMsg::ApproveInput { agent_id } => {
            let result = write_approved_input(&state.pending_inputs, &agent_id, |bytes| {
                state
                    .agents
                    .write(&agent_id, bytes)
                    .map_err(|error| error.to_string())
            });
            match result {
                Ok(()) => send_control(ServerMsg::ApprovalResolved {
                    agent_id,
                    approved: true,
                }),
                Err(message) => {
                    let pending = message.is_some();
                    send_control(ServerMsg::ApprovalFailed {
                        agent_id,
                        pending,
                        message: message
                            .unwrap_or_else(|| "approval expired or already resolved".to_string()),
                    });
                }
            }
        }
        ClientMsg::DenyInput { agent_id } => {
            if state
                .pending_inputs
                .lock()
                .unwrap()
                .remove(&agent_id)
                .is_some()
            {
                send_control(ServerMsg::ApprovalResolved {
                    agent_id,
                    approved: false,
                });
            } else {
                send_control(ServerMsg::ApprovalFailed {
                    agent_id,
                    pending: false,
                    message: "approval expired or already resolved".to_string(),
                });
            }
        }
        ClientMsg::PtyResize {
            agent_id,
            cols,
            rows,
            request_id,
        } => match state.agents.resize(&agent_id, cols, rows) {
            Ok(()) => {
                if let Some(request_id) = request_id {
                    send_control(ServerMsg::PtyResized {
                        agent_id,
                        request_id,
                    });
                }
            }
            Err(e) => send_control(ServerMsg::Error {
                agent_id: Some(agent_id),
                message: e.to_string(),
            }),
        },
        ClientMsg::ConfirmDestructive { agent_id, action } => {
            // The ONLY path to destructive actions — never prompt text.
            match action.as_str() {
                "kill" => {
                    // A deliberate kill is operator intent — never retry.
                    // Disarm BEFORE signaling the PTY: the exit watcher fires
                    // as soon as the process closes and would claim the retry
                    // while the kill was still returning.
                    state.pending_fallbacks.lock().unwrap().remove(&agent_id);
                    match state.agents.kill(&agent_id) {
                        Ok(()) => {
                            let _ = state.store.agent_status(&agent_id, "exited");
                            send_control(ServerMsg::Status {
                                agent_id,
                                status: AgentStatus::Exited,
                                source: canvasd::protocol::StatusSource::Process,
                            });
                        }
                        Err(e) => send_control(ServerMsg::Error {
                            agent_id: Some(agent_id),
                            message: e.to_string(),
                        }),
                    }
                }
                "forget" => {
                    // Remove an (exited) agent from the db so the next
                    // snapshot stops resurrecting it — "clear done".
                    // Forget is operator intent too — a live agent cleared
                    // within seconds of launch must not respawn as a fallback.
                    // Disarm BEFORE the kill so the exit watcher can't claim
                    // the retry in between.
                    state.pending_fallbacks.lock().unwrap().remove(&agent_id);
                    // no-op if the agent is already gone
                    let _ = state.agents.kill(&agent_id);
                    match state.store.remove_agent(&agent_id) {
                        Ok(()) => send_control(ServerMsg::Status {
                            agent_id,
                            status: AgentStatus::Exited,
                            source: canvasd::protocol::StatusSource::Process,
                        }),
                        Err(e) => send_control(ServerMsg::Error {
                            agent_id: Some(agent_id),
                            message: e.to_string(),
                        }),
                    }
                }
                other => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: format!("unknown destructive action: {other}"),
                }),
            }
        }
        ClientMsg::ForgetAgent {
            agent_id,
            request_id,
        } => {
            let result = match state.agents.status(&agent_id) {
                Some(status) if status != "exited" => Err(anyhow!(
                    "agent is still active ({status}); it was left in place"
                )),
                _ => state
                    .store
                    .remove_exited_agent(&agent_id)
                    .and_then(|removed| {
                        if removed {
                            Ok(())
                        } else {
                            Err(anyhow!("agent is not marked exited; it was left in place"))
                        }
                    }),
            };
            match result {
                Ok(()) => {
                    state.pending_fallbacks.lock().unwrap().remove(&agent_id);
                    send_control(ServerMsg::AgentForgotten {
                        agent_id,
                        request_id,
                        success: true,
                        error: None,
                    });
                }
                Err(error) => send_control(ServerMsg::AgentForgotten {
                    agent_id,
                    request_id,
                    success: false,
                    error: Some(error.to_string()),
                }),
            }
        }
        ClientMsg::KillAgent { agent_id } => {
            // Direct kill requests are refused: require ConfirmDestructive.
            send_control(ServerMsg::Error {
                agent_id: Some(agent_id),
                message: "kill requires confirm_destructive".into(),
            });
        }
        ClientMsg::MoveNode { agent_id, x, y } => {
            if let Err(e) = state.store.save_node_position(&agent_id, x, y) {
                warn!(error = %e, "failed to save node position");
            }
        }
        ClientMsg::CreateAccount { cli, label, env } => {
            let account_id = format!("acct-{}", &uuid_like()[..8]);
            let dir = format!(".canvas/accounts/{account_id}");
            if let Err(e) = std::fs::create_dir_all(state.repo_root.join(&dir)) {
                warn!(error = %e, "failed to create account dir");
            }
            match state
                .store
                .account_created(&account_id, &cli, &label, &dir, env.as_deref())
            {
                Ok(()) => send_control(ServerMsg::AccountCreated {
                    account_id,
                    cli,
                    label,
                    env,
                }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::DeleteAccount { account_id } => match state.store.account_deleted(&account_id) {
            Ok(()) => send_control(ServerMsg::AccountDeleted { account_id }),
            Err(e) => send_control(ServerMsg::Error {
                agent_id: None,
                message: e.to_string(),
            }),
        },
        ClientMsg::CreateAutomation {
            name,
            prompt,
            command,
            workspace_id,
            permission,
            idle_secs,
            on_approval,
            interval_secs,
        } => {
            let level = protocol::normalize_permission(permission.as_deref());
            let policy = match on_approval.as_deref() {
                Some("deny") => "deny",
                _ => "hold",
            };
            let idle = idle_secs.unwrap_or(300).clamp(10, 86_400);
            // 60s floor on schedules — anything faster is a spawn loop.
            let interval = interval_secs.map(|v| v.clamp(60, 86_400));
            let id = uuid_like();
            match state.store.automation_created(
                &id,
                &name,
                &prompt,
                &command,
                workspace_id.as_deref(),
                level,
                idle,
                policy,
                interval,
            ) {
                Ok(()) => send_control(ServerMsg::AutomationSaved {
                    automation: protocol::SnapshotAutomation {
                        id,
                        name,
                        prompt,
                        command,
                        workspace_id,
                        permission: level.to_string(),
                        idle_secs: idle,
                        on_approval: policy.to_string(),
                        last_run_at: None,
                        interval_secs: interval,
                        next_run_at: None,
                    },
                }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::RunAutomation { automation_id } => {
            match state.store.automation_row(&automation_id) {
                Ok(Some(row)) => run_automation_row(state, row),
                Ok(None) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: "no such automation".into(),
                }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::DeleteAutomation { automation_id } => {
            match state.store.automation_deleted(&automation_id) {
                Ok(()) => send_control(ServerMsg::AutomationDeleted { automation_id }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::CreateLoop {
            board_id,
            target,
            instruction,
            trigger,
            interval_secs,
            pattern,
            max_runs,
        } => {
            let trigger = match trigger.as_str() {
                "idle" | "match" => trigger.as_str(),
                _ => "interval",
            };
            let interval = interval_secs.map(|v| v.clamp(30, 86_400));
            let max_runs = max_runs.map(|v| v.clamp(1, 1_000));
            let loop_id = format!("loop-{}", uuid_like());
            match state.store.loop_insert(
                &loop_id,
                &board_id,
                &target,
                &instruction,
                trigger,
                interval,
                pattern.as_deref(),
                max_runs,
            ) {
                Ok(()) => send_control(ServerMsg::LoopSaved {
                    l: protocol::SnapshotLoop {
                        loop_id,
                        board_id,
                        target,
                        instruction,
                        trigger: trigger.to_string(),
                        interval_secs: interval,
                        pattern,
                        max_runs,
                        run_count: 0,
                        // Idle is inferred from PTY silence, not an agent-native
                        // completion signal. Require an explicit opt-in before
                        // a newly created idle loop can send prompts on its own.
                        enabled: trigger != "idle",
                        last_fired_at: None,
                    },
                }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::RunLoop { loop_id } => {
            let row = state
                .store
                .loops_snapshot()
                .unwrap_or_default()
                .into_iter()
                .find(|r| r.0 == loop_id);
            match row {
                Some(row) => {
                    fire_loop(state, &row, true);
                    if let Some(l) = state
                        .store
                        .loops_snapshot()
                        .unwrap_or_default()
                        .into_iter()
                        .find(|r| r.0 == loop_id)
                        .map(loop_to_snapshot)
                    {
                        send_control(ServerMsg::LoopSaved { l });
                    }
                }
                None => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: format!("loop not found: {loop_id}"),
                }),
            }
        }
        ClientMsg::DeleteLoop { loop_id } => match state.store.loop_deleted(&loop_id) {
            Ok(()) => send_control(ServerMsg::LoopDeleted { loop_id }),
            Err(e) => send_control(ServerMsg::Error {
                agent_id: None,
                message: e.to_string(),
            }),
        },
        ClientMsg::SetLoopEnabled { loop_id, enabled } => {
            match state.store.loop_set_enabled(&loop_id, enabled) {
                Ok(true) => {
                    let row = state
                        .store
                        .loops_snapshot()
                        .unwrap_or_default()
                        .into_iter()
                        .find(|r| r.0 == loop_id);
                    if let Some(l) = row.map(loop_to_snapshot) {
                        send_control(ServerMsg::LoopSaved { l });
                    }
                }
                Ok(false) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: "loop missing or prompt-attempt limit reached".into(),
                }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::PauseAgent { agent_id } => {
            match state.agents.suspend_many(std::slice::from_ref(&agent_id)) {
                Ok(affected) => send_control(ServerMsg::AgentControlResult {
                    agent_id: Some(agent_id),
                    action: "paused".into(),
                    affected,
                }),
                Err(message) => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message,
                }),
            }
        }
        ClientMsg::ContinueAgent { agent_id } => {
            match state.agents.resume_many(std::slice::from_ref(&agent_id)) {
                Ok(affected) => send_control(ServerMsg::AgentControlResult {
                    agent_id: Some(agent_id),
                    action: "resumed".into(),
                    affected,
                }),
                Err(message) => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message,
                }),
            }
        }
        ClientMsg::PauseAll { board_id } => {
            let board = board_id.unwrap_or_else(|| "main".to_string());
            match state.agents.suspend_many(&loop_targets(state, &board, "*")) {
                Ok(n) => send_control(ServerMsg::AgentProcessesPaused { count: n }),
                Err(message) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message,
                }),
            }
        }
        ClientMsg::ResumeAll { board_id } => {
            let board = board_id.unwrap_or_else(|| "main".to_string());
            match state.agents.resume_many(&loop_targets(state, &board, "*")) {
                Ok(n) => send_control(ServerMsg::AgentProcessesResumed { count: n }),
                Err(message) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message,
                }),
            }
        }
        ClientMsg::RespawnAgent { agent_id } => match respawn_agent(state, &agent_id) {
            Ok(()) => {}
            Err(e) => send_control(ServerMsg::Error {
                agent_id: Some(agent_id),
                message: e.to_string(),
            }),
        },
        ClientMsg::Transcript { agent_id } => {
            // Dead agents keep no live PTY — replay their on-disk
            // transcript through the normal output channel.
            match state.agents.scrollback(&agent_id) {
                Some(buf) if !buf.is_empty() => {
                    let _ = state.events.send(Event::PtyOutput(agent_id, buf));
                }
                _ => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: "no transcript for agent".into(),
                }),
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
            let id = note_id.unwrap_or_else(|| format!("note-{}", uuid_like()));
            let board = board_id.unwrap_or_else(|| "main".to_string());
            let p = match pos {
                Some(p) => p,
                None => state.store.note_next_pos(&board, &col).unwrap_or(0),
            };
            match state
                .store
                .note_upsert(&id, &board, &col, &text, p, due.as_deref())
            {
                Ok(()) => send_control(ServerMsg::NoteUpserted {
                    note: protocol::SnapshotNote {
                        note_id: id,
                        board_id: board,
                        col,
                        text,
                        pos: p,
                        due,
                    },
                }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::VaultList { dir, request_id } => {
            // Listing IS the mount gesture — the user pointed the Vault
            // panel at this directory, so its canonical root is
            // auto-whitelisted (persisted) before the sandbox check.
            let result = (|| -> Result<Vec<String>, String> {
                if scope != TokenScope::Observer {
                    if let Some(canon) = canon_through_missing(std::path::Path::new(&dir)) {
                        if !root_allowed(state, &canon) {
                            persist_allowed_root(state, &canon)?;
                        }
                    }
                }
                let root = vault_sandbox_dir(state, &dir)?;
                let mut entries = vault_list_entries(&root)
                    .map_err(|e| format!("Could not list vault {dir}: {e}"))?;
                entries.truncate(2000);
                Ok(entries)
            })();
            match (request_id, result) {
                (Some(request_id), result) => {
                    let (entries, error) = match result {
                        Ok(entries) => (Some(entries), None),
                        Err(error) => (None, Some(error)),
                    };
                    send_control(ServerMsg::VaultListResult {
                        request_id,
                        dir,
                        entries,
                        error,
                    });
                }
                (None, Ok(entries)) => send_control(ServerMsg::VaultListing { dir, entries }),
                (None, Err(e)) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e,
                }),
            }
        }
        ClientMsg::VaultDelete {
            dir,
            path,
            request_id,
        } => {
            let file = vault_sandbox_resolve(state, &dir, &path);
            let root = vault_sandbox_dir(state, &dir);
            let result = match (file, root) {
                (Ok(file), Ok(root)) if path.ends_with(".md") && file.is_file() => {
                    // Obsidian-style trash: move to <vault>/.trash/ instead of
                    // unlinking, so a delete is always recoverable.
                    let trash = root.join(".trash");
                    // A `.trash` symlink would move notes outside the
                    // vault — refuse the delete rather than follow it.
                    if std::fs::symlink_metadata(&trash)
                        .map(|m| m.file_type().is_symlink())
                        .unwrap_or(false)
                    {
                        Err("vault delete refused: .trash is a symlink".into())
                    } else {
                        canvasd::vault::move_note_to_trash(&file, &trash)
                            .map(|_| ())
                            .map_err(|e| format!("vault delete failed: {e}"))
                    }
                }
                (Err(e), _) | (Ok(_), Err(e)) => Err(e),
                _ => Err(format!("vault delete refused: {path}")),
            };
            finish_vault_mutation(send_control, request_id, "delete", path, None, result);
            if let Some(mut entries) = vault_sandbox_dir(state, &dir)
                .ok()
                .and_then(|root| vault_list_entries(&root).ok())
            {
                entries.truncate(2000);
                send_control(ServerMsg::VaultListing { dir, entries });
            }
        }
        ClientMsg::VaultGraph { dir } => {
            let root = match vault_sandbox_dir(state, &dir) {
                Ok(r) => r,
                Err(e) => {
                    send_control(ServerMsg::Error {
                        agent_id: None,
                        message: e,
                    });
                    return;
                }
            };
            let mut nodes = vault_list_entries(&root).unwrap_or_default();
            nodes.retain(|path| path.to_lowercase().ends_with(".md"));
            let mut edges: Vec<(String, String)> = Vec::new();
            for e in &nodes {
                if let Ok(text) = std::fs::read_to_string(root.join(e)) {
                    for name in canvasd::vault::note_links(&text) {
                        if let Some(t) = canvasd::vault::resolve_note_link(&nodes, e, &name) {
                            if t != *e {
                                edges.push((e.clone(), t));
                            }
                        }
                    }
                }
            }
            edges.sort();
            edges.dedup();
            send_control(ServerMsg::VaultGraph { dir, nodes, edges });
        }
        ClientMsg::VaultRename {
            dir,
            path,
            new_path,
            request_id,
        } => {
            let from = vault_sandbox_resolve(state, &dir, &path);
            let to = vault_sandbox_resolve(state, &dir, &new_path);
            let result = match (from, to) {
                (Ok(from), Ok(to))
                    if path.ends_with(".md") && new_path.ends_with(".md") && from.is_file() =>
                {
                    std::fs::create_dir_all(
                        to.parent().unwrap_or_else(|| std::path::Path::new(".")),
                    )
                    .and_then(|_| canvasd::vault::rename_note_noreplace(&from, &to))
                    .map_err(|error| {
                        if error.kind() == std::io::ErrorKind::AlreadyExists {
                            format!("vault rename refused: {new_path} already exists")
                        } else {
                            format!("vault rename failed: {error}")
                        }
                    })
                }
                (Err(e), _) | (_, Err(e)) => Err(e),
                _ => Err(format!("vault rename refused: {path}")),
            };
            let renamed = result.is_ok();
            finish_vault_mutation(
                send_control,
                request_id,
                "rename",
                path.clone(),
                Some(new_path.clone()),
                result,
            );
            if renamed {
                if let Ok(file) = vault_sandbox_resolve(state, &dir, &new_path) {
                    if let Ok(text) = std::fs::read_to_string(file) {
                        send_control(ServerMsg::VaultFile {
                            dir: Some(dir.clone()),
                            path: new_path.clone(),
                            text,
                        });
                    }
                }
            }
            if let Some(mut entries) = vault_sandbox_dir(state, &dir)
                .ok()
                .and_then(|root| vault_list_entries(&root).ok())
            {
                entries.truncate(2000);
                send_control(ServerMsg::VaultListing { dir, entries });
            }
        }
        ClientMsg::RepoTree { dir } => match vault_sandbox_dir(state, &dir) {
            Ok(root) => {
                let mut entries = repo_tree_entries(&root);
                entries.truncate(4000);
                send_control(ServerMsg::RepoListing { dir, entries });
            }
            Err(e) => send_control(ServerMsg::Error {
                agent_id: None,
                message: e,
            }),
        },
        ClientMsg::RepoRead { dir, path } => {
            match vault_sandbox_resolve(state, &dir, &path) {
                Ok(file) if file.is_file() => {
                    // 256 KiB cap — the viewer is for code, not binaries
                    // or minified bundles. Size-check BEFORE reading: an
                    // oversized file must never enter daemon memory.
                    let too_big = std::fs::metadata(&file)
                        .map(|md| md.len() > 256 * 1024)
                        .unwrap_or(false);
                    if too_big {
                        send_control(ServerMsg::Error {
                            agent_id: None,
                            message: format!("file too large to view (256 KiB cap): {path}"),
                        });
                        return;
                    }
                    // A NUL in the first chunk means binary: refuse.
                    match std::fs::read(&file) {
                        Ok(bytes) => {
                            if bytes.len() > 256 * 1024 {
                                send_control(ServerMsg::Error {
                                    agent_id: None,
                                    message: format!(
                                        "file too large to view ({} KiB cap): {path}",
                                        256
                                    ),
                                });
                            } else if bytes[..bytes.len().min(8192)].contains(&0) {
                                send_control(ServerMsg::Error {
                                    agent_id: None,
                                    message: format!("binary file — not viewable: {path}"),
                                });
                            } else {
                                match String::from_utf8(bytes) {
                                    Ok(text) => {
                                        send_control(ServerMsg::RepoFile { dir, path, text })
                                    }
                                    Err(_) => send_control(ServerMsg::Error {
                                        agent_id: None,
                                        message: format!("file is not UTF-8 text: {path}"),
                                    }),
                                }
                            }
                        }
                        _ => send_control(ServerMsg::Error {
                            agent_id: None,
                            message: format!("read failed: {path}"),
                        }),
                    }
                }
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e,
                }),
                _ => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: format!("read failed: {path}"),
                }),
            }
        }
        ClientMsg::RepoWrite {
            dir,
            path,
            text,
            base_text,
        } => {
            let result = (|| -> Result<(), String> {
                if text.len() > 256 * 1024 || text.as_bytes().contains(&0) {
                    return Err("file exceeds the 256 KiB text editor limit".into());
                }
                let repo_dir = registered_repo_dir(&state.repo_root, &state.store, &dir)?;
                let file = vault_sandbox_resolve(state, &repo_dir.to_string_lossy(), &path)?;
                if !file.is_file() {
                    return Err(format!("write refused: file does not exist: {path}"));
                }
                let current = std::fs::read_to_string(&file)
                    .map_err(|_| format!("file is not UTF-8 text: {path}"))?;
                if current != base_text {
                    return Err(format!(
                        "file changed on disk; reload before saving: {path}"
                    ));
                }
                atomic_replace_repo_file(&file, &text)
            })();
            match result {
                Ok(()) => send_control(ServerMsg::RepoFile { dir, path, text }),
                Err(message) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message,
                }),
            }
        }
        ClientMsg::VaultRead {
            dir,
            path,
            request_id,
        } => {
            let result = vault_sandbox_resolve(state, &dir, &path).and_then(|file| {
                if path.ends_with(".md") && file.is_file() {
                    std::fs::read_to_string(file).map_err(|_| format!("vault read failed: {path}"))
                } else {
                    Err(format!("vault read failed: {path}"))
                }
            });
            if let Some(request_id) = request_id {
                let (text, error) = match result {
                    Ok(text) => (Some(text), None),
                    Err(error) => (None, Some(error)),
                };
                send_control(ServerMsg::VaultReadResult {
                    request_id,
                    dir,
                    path,
                    text,
                    error,
                });
            } else {
                match result {
                    Ok(text) => send_control(ServerMsg::VaultFile {
                        dir: Some(dir),
                        path,
                        text,
                    }),
                    Err(message) => send_control(ServerMsg::Error {
                        agent_id: None,
                        message,
                    }),
                }
            }
        }
        ClientMsg::VaultPeek { dir, path } => match vault_sandbox_resolve(state, &dir, &path) {
            Ok(file) if path.ends_with(".md") && file.is_file() => {
                match std::fs::read_to_string(&file) {
                    Ok(text) => send_control(ServerMsg::VaultPeeked {
                        dir: Some(dir.clone()),
                        path,
                        text,
                    }),
                    _ => send_control(ServerMsg::Error {
                        agent_id: None,
                        message: format!("vault peek failed: {path}"),
                    }),
                }
            }
            Err(e) => send_control(ServerMsg::Error {
                agent_id: None,
                message: e,
            }),
            _ => send_control(ServerMsg::Error {
                agent_id: None,
                message: format!("vault peek failed: {path}"),
            }),
        },
        ClientMsg::VaultAsset { dir, path } => {
            let file = vault_sandbox_resolve(state, &dir, &path);
            let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
            let mime = match ext.as_str() {
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "gif" => "image/gif",
                "webp" => "image/webp",
                "svg" => "image/svg+xml",
                "ico" => "image/x-icon",
                _ => "",
            };
            match file {
                Ok(file) if !mime.is_empty() && file.is_file() => match std::fs::read(&file) {
                    Ok(bytes) if bytes.len() <= 8 * 1024 * 1024 => {
                        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
                        send_control(ServerMsg::VaultAssetData {
                            dir: Some(dir.clone()),
                            path,
                            mime: mime.to_string(),
                            data,
                        });
                    }
                    _ => send_control(ServerMsg::Error {
                        agent_id: None,
                        message: format!("vault asset failed: {path}"),
                    }),
                },
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e,
                }),
                _ => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: format!("vault asset failed: {path}"),
                }),
            }
        }
        ClientMsg::VaultAppend { dir, path, text } => {
            let file = vault_sandbox_resolve(state, &dir, &path);
            if !path.ends_with(".md") {
                send_control(ServerMsg::Error {
                    agent_id: None,
                    message: format!("vault append refused: {path}"),
                });
            } else if let Err(e) = file {
                send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e,
                });
            } else {
                let file = file.unwrap();
                let result = (|| {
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
                    std::fs::read_to_string(&file).map_err(|e| e.to_string())
                })();
                match result {
                    Ok(text) => send_control(ServerMsg::VaultFile {
                        dir: Some(dir.clone()),
                        path,
                        text,
                    }),
                    Err(e) => send_control(ServerMsg::Error {
                        agent_id: None,
                        message: format!("vault append failed: {e}"),
                    }),
                }
            }
        }
        ClientMsg::VaultWrite {
            dir,
            path,
            text,
            base_text,
            create_only,
            recreate_missing,
            request_id,
        } => {
            let result = (|| -> Result<(), String> {
                if !path.ends_with(".md") {
                    return Err(format!("vault write refused: {path}"));
                }
                let file = vault_sandbox_resolve(state, &dir, &path)?;
                if create_only {
                    canvasd::vault::create_text_if_absent(&file, &text)
                } else if recreate_missing {
                    canvasd::vault::write_snapshot_text(&file, &text, base_text.as_deref())
                } else {
                    canvasd::vault::write_text_if_unchanged(&file, &text, base_text.as_deref())
                }
            })();

            match result {
                Ok(()) => {
                    send_control(ServerMsg::VaultFile {
                        dir: Some(dir.clone()),
                        path: path.clone(),
                        text,
                    });
                    if let Some(request_id) = request_id {
                        send_control(ServerMsg::VaultWriteResult {
                            request_id,
                            path: path.clone(),
                            success: true,
                            error: None,
                        });
                    }
                }
                Err(error) => {
                    if let Some(request_id) = request_id {
                        send_control(ServerMsg::VaultWriteResult {
                            request_id,
                            path: path.clone(),
                            success: false,
                            error: Some(error),
                        });
                    } else {
                        send_control(ServerMsg::Error {
                            agent_id: None,
                            message: error,
                        });
                    }
                }
            }
        }
        ClientMsg::VaultWriteAsset {
            dir,
            path,
            data,
            request_id,
        } => {
            // Older browser clients do not understand vault_asset_failed.
            // Preserve their established error event when they omit the new
            // correlation id; current clients use the typed result below.
            let send_asset_failed = |request_id: Option<String>, message: String| {
                if request_id.is_none() {
                    send_control(ServerMsg::Error {
                        agent_id: None,
                        message: message.clone(),
                    });
                }
                send_control(ServerMsg::VaultAssetFailed {
                    request_id,
                    message,
                });
            };
            if dir.is_empty() {
                send_asset_failed(
                    request_id,
                    "vault write-asset refused: no vault dir".to_string(),
                );
            } else if path.is_empty() || path.ends_with('/') {
                send_asset_failed(request_id, format!("vault write-asset refused: {path}"));
            } else {
                // Assets obey the exact same sandbox as every other vault
                // operation: the destination is resolved through the canonical,
                // allowed vault root before any directory is created or byte is
                // written. In particular `root.join(path)` must never see the
                // client-supplied path directly — an absolute path would replace
                // the root, and an intermediate symlink could point outside it.
                let file = vault_sandbox_resolve(state, &dir, &path);
                let root = vault_sandbox_dir(state, &dir);
                match (file, root) {
                    (Err(e), _) => send_asset_failed(request_id, e),
                    (_, Err(e)) => send_asset_failed(request_id, e),
                    (Ok(file), Ok(root)) if file == root => {
                        // Unlike markdown writes, assets have no extension gate.
                        // `.` (or a link back to the vault root) resolves to the
                        // root directory itself; treating that as a file would make
                        // the dedupe parent the vault's PARENT and invent names like
                        // `vault-2` outside the sandbox.
                        send_asset_failed(request_id, format!("vault write-asset refused: {path}"));
                    }
                    (Ok(file), Ok(root)) => {
                        match base64::engine::general_purpose::STANDARD.decode(&data) {
                            Ok(bytes) if bytes.len() <= 8 * 1024 * 1024 => {
                                // Never clobber: foo.png → foo-2.png. symlink_metadata
                                // (not exists()) so a dangling symlink also counts as
                                // taken — writing through it would escape the vault.
                                let result = (|| -> Result<String, String> {
                                    // Never clobber: foo.png → foo-2.png. Open with
                                    // create_new (O_EXCL) per candidate — atomic, so
                                    // concurrent drops can't race a check-then-write
                                    // into an overwrite, and a dangling symlink fails
                                    // EEXIST instead of being written through.
                                    if let Some(parent) = file.parent() {
                                        std::fs::create_dir_all(parent)
                                            .map_err(|e| e.to_string())?;
                                    }
                                    let stem = file
                                        .file_stem()
                                        .unwrap_or_default()
                                        .to_string_lossy()
                                        .to_string();
                                    let ext = file
                                        .extension()
                                        .map(|e| format!(".{}", e.to_string_lossy()))
                                        .unwrap_or_default();
                                    let parent =
                                        file.parent().map(|p| p.to_path_buf()).unwrap_or_default();
                                    let mut saved_path = None;
                                    for cand in std::iter::once(file.clone()).chain(
                                        (2..100).map(|i| parent.join(format!("{stem}-{i}{ext}"))),
                                    ) {
                                        match std::fs::OpenOptions::new()
                                            .write(true)
                                            .create_new(true)
                                            .open(&cand)
                                        {
                                            Ok(f) => {
                                                // Reserve the name atomically, write the
                                                // bytes to a sibling tmp file, then rename
                                                // over the reservation — a failed write
                                                // never leaves a truncated final file.
                                                drop(f);
                                                let tmp =
                                                    cand.parent().unwrap_or(&root).join(format!(
                                                        ".{}.tmp-{}",
                                                        cand.file_name()
                                                            .unwrap_or_default()
                                                            .to_string_lossy(),
                                                        std::process::id(),
                                                    ));
                                                // create_new on the tmp too — a vault file that
                                                // happens to share the tmp name must never be
                                                // truncated; cleanup only removes files we made.
                                                let outcome = match std::fs::OpenOptions::new()
                                                    .write(true)
                                                    .create_new(true)
                                                    .open(&tmp)
                                                {
                                                    Ok(mut f) => {
                                                        let r = std::io::Write::write_all(
                                                            &mut f, &bytes,
                                                        );
                                                        drop(f);
                                                        r.and_then(|()| {
                                                            std::fs::rename(&tmp, &cand)
                                                        })
                                                        .inspect_err(|_| {
                                                            let _ = std::fs::remove_file(&tmp);
                                                        })
                                                    }
                                                    Err(e) => Err(e), // preexisting tmp — never touch it
                                                };
                                                if let Err(e) = outcome {
                                                    let _ = std::fs::remove_file(&cand); // our empty reservation
                                                    return Err(e.to_string());
                                                }
                                                saved_path = Some(
                                                    cand.strip_prefix(&root)
                                                        .unwrap_or(&cand)
                                                        .to_string_lossy()
                                                        .replace('\\', "/"),
                                                );
                                                break;
                                            }
                                            Err(e)
                                                if e.kind()
                                                    == std::io::ErrorKind::AlreadyExists =>
                                            {
                                                continue
                                            }
                                            Err(e) => return Err(e.to_string()),
                                        }
                                    }
                                    saved_path.ok_or_else(|| format!("no free name for {path}"))
                                })();
                                match result {
                                    Ok(saved_path) => {
                                        if let Ok(mut entries) = vault_list_entries(&root) {
                                            entries.truncate(2000);
                                            send_control(ServerMsg::VaultListing { dir, entries });
                                        }
                                        send_control(ServerMsg::VaultAssetSaved {
                                            request_id,
                                            path: saved_path,
                                        });
                                    }
                                    Err(e) => send_asset_failed(
                                        request_id,
                                        format!("vault write-asset failed: {e}"),
                                    ),
                                }
                            }
                            _ => send_asset_failed(
                                request_id,
                                format!("vault write-asset refused: {path}"),
                            ),
                        }
                    }
                }
            }
        }
        ClientMsg::VaultSearch { dir, query } => {
            let root = match vault_sandbox_dir(state, &dir) {
                Ok(r) => r,
                Err(e) => {
                    send_control(ServerMsg::Error {
                        agent_id: None,
                        message: e,
                    });
                    return;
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
                                || matches!(
                                    name.as_str(),
                                    "node_modules" | "target" | "dist" | "build"
                                )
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
                            let rel = canvasd::paths::wire_rel_path(rel);
                            for (i, line) in text.lines().enumerate() {
                                if line.to_lowercase().contains(&needle) {
                                    hits.push(protocol::VaultHit {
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
            send_control(ServerMsg::VaultHits { dir, query, hits });
        }
        ClientMsg::VaultDiscover => {
            send_control(ServerMsg::VaultDiscovered {
                vaults: canvasd::vault::discover(),
            });
        }
        ClientMsg::VaultRegister { dir } => match canvasd::vault::register(&dir) {
            Ok(vaults) => send_control(ServerMsg::VaultDiscovered { vaults }),
            Err(e) => send_control(ServerMsg::Error {
                agent_id: None,
                message: format!("vault register failed: {e}"),
            }),
        },
        ClientMsg::GitPush { agent_id } => {
            // Resolve under the agent's own workspace repo — an agent in an
            // external workspace pushes its branch there, not under CANVAS_REPO.
            let repo = state
                .store
                .agent_repo(&agent_id)
                .ok()
                .flatten()
                .map(PathBuf::from)
                .unwrap_or_else(|| state.repo_root.clone());
            let wt = state
                .store
                .agent_worktree(&agent_id)
                .ok()
                .flatten()
                .map(|w| repo.join(&w))
                .filter(|p| p.is_dir());
            match wt {
                Some(dir) => {
                    let out = canvasd::git::command().and_then(|mut git| {
                        Ok(git
                            .args(["-C"])
                            .arg(&dir)
                            .args(["push", "-u", "origin", "HEAD"])
                            .output()?)
                    });
                    match out {
                        Ok(o) if o.status.success() => send_control(ServerMsg::GitPushed {
                            agent_id,
                            output: String::from_utf8_lossy(&o.stderr).trim().to_string(),
                        }),
                        Ok(o) => send_control(ServerMsg::Error {
                            agent_id: Some(agent_id),
                            message: format!(
                                "git push: {}",
                                String::from_utf8_lossy(&o.stderr).trim()
                            ),
                        }),
                        Err(e) => send_control(ServerMsg::Error {
                            agent_id: Some(agent_id),
                            message: e.to_string(),
                        }),
                    }
                }
                None => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: "no worktree for agent".into(),
                }),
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
            let id = format!("art-{}", uuid_like());
            let board = board_id
                .or_else(|| {
                    agent_id
                        .as_deref()
                        .and_then(|a| state.store.agent_board(a).ok().flatten())
                })
                .unwrap_or_else(|| "main".to_string());
            let agent_name = agent_id
                .as_deref()
                .and_then(|a| state.store.agent_name(a).ok().flatten());
            match state.store.artifact_created(
                &id,
                &board,
                agent_id.as_deref(),
                &kind,
                &title,
                path.as_deref(),
                text.as_deref(),
            ) {
                Ok(()) => send_control(ServerMsg::ArtifactCreated {
                    artifact: protocol::SnapshotArtifact {
                        artifact_id: id,
                        board_id: board,
                        agent_id,
                        agent_name,
                        kind,
                        title,
                        path,
                        text,
                        created_at: String::new(),
                    },
                }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::ArtifactDelete { artifact_id } => {
            match state.store.artifact_deleted(&artifact_id) {
                Ok(()) => send_control(ServerMsg::ArtifactDeleted { artifact_id }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::NoteDelete { note_id } => match state.store.note_deleted(&note_id) {
            Ok(()) => send_control(ServerMsg::NoteDeleted { note_id }),
            Err(e) => send_control(ServerMsg::Error {
                agent_id: None,
                message: e.to_string(),
            }),
        },
        ClientMsg::Digest { board_id } => {
            let board_id = board_id.as_deref().unwrap_or("main");
            let rows = state.store.agents_snapshot().unwrap_or_default();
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
                let cli = state.agents.cli_kind(id);
                let lines: Vec<String> = tail
                    .lines()
                    .filter_map(|l| canvasd::agent::last_visible_line_for(cli, l))
                    .filter(|l| !l.is_empty())
                    .collect();
                for l in lines.iter().rev().take(6).rev() {
                    md.push_str(&format!("    {l}\n"));
                }
                md.push('\n');
            }
            send_control(ServerMsg::SessionDigest {
                board_id: board_id.to_string(),
                text: md,
            });
        }
        ClientMsg::StudioDoc { board_id } => {
            let board = board_id.unwrap_or_else(|| "main".to_string());
            let mut md = String::from(
                "# Studio — repo dossier

",
            );
            // Repo structure (depth 2, skipping dependency dirs).
            let repo = &state.repo_root;
            md.push_str(&format!(
                "## Tree — {}

```
",
                repo.display()
            ));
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
                        "{prefix}{name}{}
",
                        if e.path().is_dir() { "/" } else { "" }
                    ));
                    if e.path().is_dir() {
                        walk(&e.path(), depth + 1, &format!("{prefix}  "), out);
                    }
                }
            }
            walk(repo, 0, "", &mut md);
            md.push_str(
                "```

",
            );
            // README first section.
            if let Ok(readme) = std::fs::read_to_string(repo.join("README.md")) {
                let head: String = readme.lines().take(40).collect::<Vec<_>>().join(
                    "
",
                );
                md.push_str(&format!(
                    "## README (head)

{head}

"
                ));
            }
            // Agents on this board.
            let agents = state.store.agents_snapshot().unwrap_or_default();
            md.push_str(
                "## Agents

",
            );
            for (_id, name, command, _wt, status, _ws, _perm, bd, acct) in &agents {
                if bd.as_deref().unwrap_or("main") != board {
                    continue;
                }
                md.push_str(&format!(
                    "- **{name}** (`{command}`) — {status}{}
",
                    acct.as_ref()
                        .map(|l| format!(" · @{l}"))
                        .unwrap_or_default()
                ));
            }
            // Notes + artifacts index.
            let notes = state.store.all_notes().unwrap_or_default();
            let board_notes: Vec<_> = notes.iter().filter(|n| n.1 == board).collect();
            if !board_notes.is_empty() {
                md.push_str(
                    "
## Notes

",
                );
                for (_id, _b, col, text, _pos, due) in &board_notes {
                    md.push_str(&format!(
                        "- [{col}] {text}{}
",
                        due.as_ref()
                            .map(|d| format!(" (due {d})"))
                            .unwrap_or_default()
                    ));
                }
            }
            let arts = state.store.artifacts_snapshot().unwrap_or_default();
            if !arts.is_empty() {
                md.push_str(
                    "
## Artifacts

",
                );
                for (id, bd, agent, kind, title, _p, _t, at) in &arts {
                    if bd != &board {
                        continue;
                    }
                    md.push_str(&format!(
                        "- `{kind}` **{title}** — {} ({at}, `{id}`)
",
                        agent.as_deref().unwrap_or("-")
                    ));
                }
            }
            send_control(ServerMsg::StudioDocMd { text: md });
        }
        ClientMsg::MemoryRead { node_id } => {
            let path = memory_path(state, &node_id);
            let text = std::fs::read_to_string(&path).unwrap_or_default();
            send_control(ServerMsg::Memory { node_id, text });
        }
        ClientMsg::MemoryWrite {
            node_id,
            text,
            request_id,
        } => {
            let path = memory_path(state, &node_id);
            if let Some(p) = path.parent() {
                let _ = std::fs::create_dir_all(p);
            }
            match std::fs::write(&path, &text) {
                Ok(()) => {
                    send_control(ServerMsg::Memory {
                        node_id: node_id.clone(),
                        text,
                    });
                    if let Some(request_id) = request_id {
                        send_control(ServerMsg::MemoryWriteResult {
                            request_id,
                            node_id,
                            success: true,
                            error: None,
                        });
                    }
                }
                Err(e) => {
                    let message = e.to_string();
                    if let Some(request_id) = request_id {
                        send_control(ServerMsg::MemoryWriteResult {
                            request_id,
                            node_id,
                            success: false,
                            error: Some(message),
                        });
                    } else {
                        send_control(ServerMsg::Error {
                            agent_id: None,
                            message,
                        });
                    }
                }
            }
        }
        ClientMsg::MemoryCardsRead { scope_id } => {
            let valid_scope = scope_id == "main"
                || scope_id == "all"
                || state
                    .store
                    .workspace_repo(&scope_id)
                    .ok()
                    .flatten()
                    .is_some();
            if !valid_scope {
                send_control(ServerMsg::Error {
                    agent_id: None,
                    message: "unknown memory scope".into(),
                });
                return;
            }
            match state.store.memory_cards_snapshot(&scope_id) {
                Ok(rows) => {
                    let cards = rows
                        .into_iter()
                        .map(|(card_id, scope_id, category, title, content, targets)| {
                            Ok(canvasd::protocol::SnapshotMemoryCard {
                                card_id,
                                scope_id,
                                category,
                                title,
                                content,
                                targets: serde_json::from_str(&targets)
                                    .map_err(|e| e.to_string())?,
                            })
                        })
                        .collect::<Result<Vec<_>, String>>();
                    match cards {
                        Ok(cards) => send_control(ServerMsg::MemoryCards { scope_id, cards }),
                        Err(message) => send_control(ServerMsg::Error {
                            agent_id: None,
                            message,
                        }),
                    }
                }
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::MemoryCardsWrite {
            scope_id,
            cards,
            request_id,
        } => {
            let result = (|| -> Result<Vec<canvasd::protocol::SnapshotMemoryCard>, String> {
                let valid_scope = scope_id == "main"
                    || scope_id == "all"
                    || state
                        .store
                        .workspace_repo(&scope_id)
                        .ok()
                        .flatten()
                        .is_some();
                if !valid_scope {
                    return Err("unknown memory scope".into());
                }
                let mut rows = Vec::with_capacity(cards.len());
                for card in cards {
                    canvasd::protocol::validate_memory_card(&card, &scope_id)?;
                    let targets =
                        serde_json::to_string(&card.targets).map_err(|e| e.to_string())?;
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
                state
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
                    .collect()
            })();
            match result {
                Ok(cards) => {
                    send_control(ServerMsg::MemoryCards {
                        scope_id: scope_id.clone(),
                        cards,
                    });
                    if let Some(request_id) = request_id {
                        send_control(ServerMsg::MemoryCardsWriteResult {
                            request_id,
                            scope_id,
                            success: true,
                            error: None,
                        });
                    }
                }
                Err(error) => {
                    if let Some(request_id) = request_id {
                        send_control(ServerMsg::MemoryCardsWriteResult {
                            request_id,
                            scope_id,
                            success: false,
                            error: Some(error),
                        });
                    } else {
                        send_control(ServerMsg::Error {
                            agent_id: None,
                            message: error,
                        });
                    }
                }
            }
        }
        ClientMsg::DeleteWorkspace { workspace_id } => {
            match state.store.workspace_deleted(&workspace_id) {
                Ok(true) => send_control(ServerMsg::WorkspaceDeleted { workspace_id }),
                Ok(false) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: "workspace has live agents".into(),
                }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                }),
            }
        }
        ClientMsg::DiffDetail { agent_id } => {
            // Live agents come from the manager; exited agents fall back
            // to their persisted worktree path so a done node's diff is
            // still readable.
            let wt = state.agents.worktree(&agent_id).or_else(|| {
                state
                    .store
                    .agent_worktree_abs(&agent_id, &state.repo_root)
                    .ok()
                    .flatten()
            });
            match wt {
                Some(wt) => send_control(ServerMsg::DiffDetail {
                    agent_id,
                    diff: dirty_diff(&wt),
                }),
                None => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: "no such agent".into(),
                }),
            }
        }
    }
}

/// Resolve a loop's target to live agent ids: "*" means every live agent
/// on the loop's board; otherwise the single id if it is still running.
fn loop_targets(state: &Arc<AppState>, board_id: &str, target: &str) -> Vec<String> {
    let live: std::collections::HashSet<String> = state.agents.ids().into_iter().collect();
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

/// Fire a loop: write its instruction (gated, so a supervised console
/// still gets its approval gate) to every resolved target.
fn fire_loop(state: &Arc<AppState>, row: &store::LoopRow, manual: bool) -> Vec<(String, String)> {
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
    let bytes = format!("{instruction}\n");
    let mut dispatched = Vec::new();
    for id in &ids {
        let baseline = state.agents.tail_text(id).unwrap_or_default();
        if gated_write(state, id, bytes.as_bytes()) {
            dispatched.push((id.clone(), baseline));
        } else {
            let _ = state.events.send(Event::Control(ServerMsg::Error {
                agent_id: Some(id.clone()),
                message: "loop prompt dispatch failed; the firing still consumed one attempt"
                    .into(),
            }));
        }
    }
    dispatched
}

/// Shared by the manual RunAutomation arm and the schedule ticker:
/// spawn the automation's agent, mark its guardrails, stamp the run.
fn run_automation_row(state: &Arc<AppState>, row: store::AutomationRow) {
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
    ) = row;
    match spawn_agent(
        state,
        &name,
        &command,
        ".",
        workspace_id.as_deref(),
        &permission,
        None,
        None,
        // The prompt rides the fallback state: a chain fallback before
        // injection re-runs the automation on the replacement CLI.
        Some(&prompt),
        None,
        // Guardrails attach inside the spawn — before the registration
        // gate fires — and ride the fallback state, so a replacement keeps
        // the idle alert and approval policy of the original run.
        Some((idle_secs.max(0) as u64, on_approval == "deny")),
    ) {
        Ok((agent_id, run_board, ready)) => {
            let _ = state.store.automation_ran(&automation_id);
            let run_stamp = state.store.automation_row(&automation_id).ok().flatten();
            if let Some((_, _, _, _, _, _, _, _, last_run_at, _, next_run_at)) = run_stamp {
                let _ = state.events.send(Event::Control(ServerMsg::AutomationRan {
                    automation_id: automation_id.clone(),
                    last_run_at,
                    next_run_at,
                }));
            }
            let wt = state
                .agents
                .worktree(&agent_id)
                .map(|p| p.to_string_lossy().to_string());
            let _ = state.events.send(Event::Control(ServerMsg::Spawned {
                agent_id: agent_id.clone(),
                name,
                command,
                permission,
                workspace_id,
                board_id: run_board,
                fallback_from: None,
                worktree: wt,
                session: state.store.agent_session(&agent_id).ok().flatten(),

                request_id: None,
            }));
            // Inject the saved prompt — the kernel PTY buffer holds it
            // until the CLI reads stdin, gated like operator input.
            let bytes = format!("{prompt}\n");
            let mut write_prompt = true;
            if state
                .agents
                .permission(&agent_id)
                .map(|p| p == "supervised")
                .unwrap_or(false)
            {
                if let Some(line) = sensitive_line(bytes.as_bytes()) {
                    write_prompt = false;
                    if !state
                        .agents
                        .automation(&agent_id)
                        .map(|m| m.deny_approvals)
                        .unwrap_or(false)
                    {
                        state
                            .pending_inputs
                            .lock()
                            .unwrap()
                            .insert(agent_id.clone(), bytes.clone().into_bytes());
                        let _ = state.events.send(Event::Control(ServerMsg::NeedsApproval {
                            agent_id: agent_id.clone(),
                            line,
                        }));
                    } else {
                        let _ = state.events.send(Event::Control(ServerMsg::NeedsAttention {
                            agent_id: agent_id.clone(),
                            reason: format!("automation policy denied: {line}"),
                        }));
                    }
                }
            }
            if write_prompt {
                // The disposition is decided synchronously (the gate needs
                // it), but the bytes themselves wait for the launcher's
                // `stty -icanon` to reconfigure the PTY: input written
                // while the terminal is still in canonical mode is subject
                // to the kernel's ~4KB canonical line buffer — a long
                // prompt would silently truncate even though write()
                // reports success. The delay is ordering-only: if the CLI
                // dies in the meantime the write simply fails and the
                // fallback copy owns the retry.
                let st = state.clone();
                let target = agent_id.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
                    gated_write(&st, &target, &bytes.into_bytes());
                });
            }
            // Queued input prevents fallback at the PTY layer. A brief
            // deliberately dropped by policy must not be passed on either.
            if !write_prompt {
                let denied = state
                    .agents
                    .automation(&agent_id)
                    .map(|m| m.deny_approvals)
                    .unwrap_or(false);
                if denied {
                    if let Some(fb) = state.pending_fallbacks.lock().unwrap().get_mut(&agent_id) {
                        fb.initial_input = None;
                    }
                }
            }
            // Registration for this run is complete (guardrails inside
            // spawn_agent, prompt disposition above) — release the exit
            // watcher.
            let _ = ready.send(());
        }
        Err(e) => {
            let _ = state.events.send(Event::Control(ServerMsg::Error {
                agent_id: None,
                message: e.to_string(),
            }));
        }
    }
}

#[derive(Debug, Deserialize)]
struct TokenMintIn {
    /// "operator" (full control) or "observer" (read-only).
    scope: String,
    /// Seconds until the token expires; absent = never expires.
    ttl_secs: Option<i64>,
}

/// POST /api/tokens — mint a scoped token. Operator-only: the auth
/// middleware confines observer credentials to read (GET/HEAD) methods.
async fn token_mint(
    State(state): State<Arc<AppState>>,
    Json(input): Json<TokenMintIn>,
) -> axum::response::Response {
    let Some(scope) = TokenScope::parse(&input.scope) else {
        return (
            StatusCode::BAD_REQUEST,
            "scope must be \"operator\" or \"observer\"",
        )
            .into_response();
    };
    // TTLs beyond ~10 years exceed what SQLite's datetime() can encode;
    // an out-of-range deadline would silently mint a never-expiring token.
    const MAX_TOKEN_TTL_SECS: i64 = 315_360_000;
    if input
        .ttl_secs
        .is_some_and(|ttl| !(1..=MAX_TOKEN_TTL_SECS).contains(&ttl))
    {
        return (
            StatusCode::BAD_REQUEST,
            "ttl_secs must be between 1 and 315360000",
        )
            .into_response();
    }
    let token = generate_token();
    if let Err(e) = state
        .store
        .token_insert(&token, scope.as_str(), input.ttl_secs)
    {
        return (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
    }
    let expires_at = state
        .store
        .token_info(&token)
        .ok()
        .flatten()
        .and_then(|row| row.3);
    Json(serde_json::json!({
        "token": token,
        "scope": scope.as_str(),
        "expires_at": expires_at,
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
struct TokenRevokeIn {
    token: String,
}

/// POST /api/tokens/revoke — revoke a minted token immediately
/// (operator-only). The per-launch bootstrap token is not store-backed and
/// cannot be revoked.
async fn token_revoke(
    State(state): State<Arc<AppState>>,
    Json(input): Json<TokenRevokeIn>,
) -> axum::response::Response {
    if token_eq(&input.token, &state.token) {
        return (
            StatusCode::BAD_REQUEST,
            "the launch token cannot be revoked",
        )
            .into_response();
    }
    match state.store.token_revoked(&input.token) {
        Ok(true) => Json(serde_json::json!({ "revoked": true })).into_response(),
        Ok(false) => (StatusCode::NOT_FOUND, "unknown token").into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

async fn auth_middleware(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let scope = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .and_then(|t| resolve_scope(&state, t));
    match scope {
        Some(TokenScope::Operator) => next.run(req).await,
        // Observers may call read-only endpoints; everything that changes
        // state is a POST and stays operator-only. The GitHub proxy rides
        // the operator's `gh` credentials, so it is operator-only even
        // though it is a GET.
        Some(TokenScope::Observer)
            if (req.method() == axum::http::Method::GET
                || req.method() == axum::http::Method::HEAD)
                && !req.uri().path().starts_with("/api/github/") =>
        {
            next.run(req).await
        }
        Some(TokenScope::Observer) => {
            (StatusCode::FORBIDDEN, "observer tokens are read-only").into_response()
        }
        None => (StatusCode::UNAUTHORIZED, "invalid session token").into_response(),
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "canvasd=info".into()),
        )
        .init();

    let repo_root = std::env::var("CANVAS_REPO")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::current_dir().unwrap());

    let token = generate_token();
    let (events, _) = broadcast::channel(512);
    let store = Arc::new(store::Store::open(&repo_root)?);
    // The repo's origin remote as an https URL — git@/ssh/… normalized,
    // trailing ".git" stripped. One shot at startup; remotes rarely move.
    let repo_url = std::process::Command::new("git")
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
            // Remotes may be proxies embedding the real host in the path
            // (e.g. git-manager.devin.ai/proxy/github.com/o/r) — prefer the
            // innermost github.com/… segment when one is present.
            let inner = u
                .rfind("github.com/")
                .map(|i| format!("https://{}", &u[i..]));
            let u = inner.unwrap_or_else(|| {
                u.replace("git@github.com:", "https://github.com/")
                    .replace("ssh://git@", "https://")
            });
            u.strip_suffix(".git").unwrap_or(&u).to_string()
        });
    let agents = Arc::new(AgentManager::new());
    agents.set_transcript_dir(repo_root.join(".canvas").join("transcripts"));
    let mut allowed_roots: Vec<PathBuf> = {
        // The board repo is always inside the sandbox; extra roots
        // (external vaults like ~/vault-demo) opt in one per line in
        // `.canvas/allowed-roots` — Deska's allowedRoots model.
        let mut roots: Vec<PathBuf> = Vec::new();
        if let Ok(c) = std::fs::canonicalize(&repo_root) {
            roots.push(c);
        }
        // Lives in the USER's config dir, not the checkout — a cloned
        // repo must never be able to grant itself access to the
        // operator's disk (repo authors control `.canvas/`).
        let list = allowed_roots_list_path(&repo_root);
        if let Ok(text) = std::fs::read_to_string(&list) {
            for line in text.lines() {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                // `~/` lines expand against the operator's home —
                // portably (the file is operator-written, so tilde
                // paths are expected input). Non-tilde lines pass
                // through unchanged.
                let expanded = canvasd::paths::expand_tilde(line);
                if let Ok(c) = std::fs::canonicalize(&expanded) {
                    if !roots.contains(&c) {
                        roots.push(c);
                    }
                }
            }
        }
        roots
    };

    // Workspaces registered before the auto-whitelist upgrade never got
    // their grant — they were explicit operator gestures at creation, so
    // backfill them into the sandbox at boot.
    if let Ok(rows) = store.workspaces_snapshot() {
        for (_, _, repo, _) in &rows {
            if let Some(canon) = canon_through_missing(std::path::Path::new(repo)) {
                let already = allowed_roots.iter().any(|ar| canon.starts_with(ar));
                if !already {
                    allowed_roots.push(canon);
                }
            }
        }
    }

    let requested_port: u16 = std::env::var("CANVASD_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(4242);
    let host: std::net::IpAddr = std::env::var("CANVASD_HOST")
        .ok()
        .and_then(|h| h.parse().ok())
        .unwrap_or(std::net::IpAddr::from([127, 0, 0, 1]));
    // Any non-loopback bind counts as exposed: LAN, wildcard, public IP.
    let exposed = !host.is_loopback();
    let max_ws_clients: usize = std::env::var("CANVASD_MAX_WS_CLIENTS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_MAX_WS_CLIENTS)
        .max(1);

    let state = Arc::new(AppState {
        token: token.clone(),
        events,
        ws_ingress: SharedWsIngressLimiter::new(),
        agents,
        store,
        repo_root,
        repo_url,
        pending_results: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
        pending_fallbacks: std::sync::Arc::new(std::sync::Mutex::new(
            std::collections::HashMap::new(),
        )),
        pending_inputs: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
        match_seen: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
        shares: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
        allowed_roots: std::sync::Arc::new(std::sync::Mutex::new(allowed_roots)),
        exposed,
        ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        max_ws_clients,
    });

    let api = Router::new()
        .route("/health", get(health))
        .route("/export", get(export_state))
        .route("/github/{*rest}", get(github_proxy))
        .route("/tokens", axum::routing::post(token_mint))
        .route("/tokens/revoke", axum::routing::post(token_revoke))
        .route(
            "/share",
            // axum's default body limit (2 MB) would silently shadow the
            // documented 8 MB share cap: base64 inflates the payload 4/3,
            // so the wire cap needs headroom past 8 MiB or shares between
            // ~1.5 MB and 8 MB die in the extractor before decode_body's
            // own cap can answer properly.
            axum::routing::post(share_create)
                .layer(axum::extract::DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth_middleware,
        ));

    let mut app = Router::new()
        .route("/ws", get(ws_handler))
        .route("/share/{id}", get(share_get))
        .nest("/api", api)
        // Outermost layer so CORS answers preflights before auth runs.
        .layer(cors_layer(
            exposed,
            &std::env::var("CANVASD_CORS_ORIGINS")
                .unwrap_or_default()
                .split(',')
                .map(str::to_string)
                .collect::<Vec<_>>(),
        ));
    // One binary serves UI+ws: CANVASD_WEB_DIR points at a built `web/dist`
    // so a phone on the LAN just opens http://<host>:<port>/?token=….
    if let Ok(dir) = std::env::var("CANVASD_WEB_DIR") {
        // Joined as a path, not formatted — a literal "/" separator is a
        // Unix assumption (and a trailing separator would double it).
        let index = std::path::Path::new(&dir).join("index.html");
        app = app.fallback_service(
            tower_http::services::ServeDir::new(&dir)
                .append_index_html_on_directories(true)
                .fallback(tower_http::services::ServeFile::new(index)),
        );
    }
    let app = app.with_state(state.clone());

    let requested_addr = SocketAddr::from((host, requested_port));
    let listener = tokio::net::TcpListener::bind(requested_addr).await?;
    let addr = listener.local_addr()?;
    // Agents orchestrate the board themselves via canvasctl — the daemon
    // hands each PTY the address and token it needs to call home.
    state
        .agents
        .set_env("CANVAS_PORT", &addr.port().to_string());
    state.agents.set_env("CANVAS_TOKEN", &token);
    // Restart re-attach: agent shells live under detached shims that keep
    // running while the daemon is down. Sweep the persisted roster and
    // adopt every shim that still answers, so the board shows the shell
    // as live instead of forcing an explicit resume. Anything without a
    // live shim stays persisted-exited and keeps the respawn path.
    #[cfg(unix)]
    if let Ok(rows) = state.store.agents_snapshot() {
        for (id, name, command, worktree, _status, _ws, permission, _board, _acct) in rows {
            let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(String, Vec<u8>)>();
            let (exit_tx, mut exit_rx) = mpsc::unbounded_channel::<String>();
            if !state.agents.reattach_detached(
                &id,
                &name,
                &command,
                std::path::Path::new(&worktree),
                &permission,
                out_tx,
                exit_tx,
            ) {
                continue;
            }
            // Fresh operator credentials for canvasctl inside the
            // reattached shell — its env still carries the dead launch
            // token (and possibly a different port).
            let sdir =
                canvasd::shim_proto::shim_dir(&state.repo_root.join(".canvas").join("transcripts"));
            let _ = canvasd::shim_proto::write_runtime_file(
                &canvasd::shim_proto::runtime_path(&sdir, &id),
                addr.port(),
                &token,
            );
            info!(agent_id = %id, "re-attached to supervised agent shell");
            let ev = state.events.clone();
            tokio::spawn(async move {
                while let Some((id, bytes)) = out_rx.recv().await {
                    let _ = ev.send(Event::PtyOutput(id, bytes));
                }
            });
            let store2 = state.store.clone();
            let agents2 = state.agents.clone();
            let ev2 = state.events.clone();
            tokio::spawn(async move {
                while let Some(id) = exit_rx.recv().await {
                    let _ = store2.agent_status(&id, "exited");
                    agents2.clear_automation(&id);
                    let _ = ev2.send(Event::Control(ServerMsg::Status {
                        agent_id: id,
                        status: AgentStatus::Exited,
                        source: canvasd::protocol::StatusSource::Process,
                    }));
                }
            });
        }
    }
    // Probe leases only after adopting surviving supervised shells. A live
    // runtime retains its agents and tickets; stale work is reconciled once.
    canvasd::recovery::reconcile_after_restart(&state.store, &state.repo_root)?;
    let live: std::collections::HashMap<String, &str> =
        state.agents.statuses().into_iter().collect();
    for (edge_id, child) in state.store.unresolved_delegations()? {
        if live.get(&child).is_some_and(|status| *status != "exited") {
            state.pending_results.lock().unwrap().insert(child, edge_id);
        }
    }
    // Status ticker: re-derive every agent's status each second and emit a
    // Status event only when it changed (CLI-agnostic until real hooks land).
    {
        let agents = state.agents.clone();
        let ev = state.events.clone();
        let store = state.store.clone();
        let pending = state.pending_results.clone();
        let sched_state = state.clone();
        tokio::spawn(async move {
            let mut last: std::collections::HashMap<String, &'static str> =
                std::collections::HashMap::new();
            // Edge detection for 'match' loops lives in AppState so a
            // respawned agent's stale `seen` flags can be cleared — the
            // revived PTY must be able to re-fire its own triggers.
            // Do not repeat an idle prompt merely because no PTY output
            // arrived; reset this latch only after the agent works again.
            let mut idle_loop_fired: std::collections::HashMap<String, (String, String, String)> =
                std::collections::HashMap::new();
            let mut last_line: std::collections::HashMap<String, String> =
                std::collections::HashMap::new();
            let mut last_diff: std::collections::HashMap<String, (Vec<String>, String)> =
                std::collections::HashMap::new();
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
            let mut tick_n: u32 = 0;
            loop {
                tick.tick().await;
                tick_n = tick_n.wrapping_add(1);
                // Result-return pass: a delegation edge resolves when the
                // child's PTY prints `CANVAS_RESULT: <summary>` on a line.
                {
                    let mut resolved: Vec<(String, String, String)> = Vec::new();
                    {
                        let map = pending.lock().unwrap();
                        for (agent_id, edge_id) in map.iter() {
                            let summary = agents
                                .tail_text(agent_id)
                                .or_else(|| {
                                    agents
                                        .scrollback(agent_id)
                                        .map(|b| String::from_utf8_lossy(&b).to_string())
                                })
                                .and_then(|t| {
                                    canvas_result_line_for(agents.cli_kind(agent_id), &t)
                                });
                            if let Some(summary) = summary {
                                resolved.push((
                                    agent_id.clone(),
                                    edge_id.clone(),
                                    summary.trim().to_string(),
                                ));
                            }
                        }
                    }
                    for (agent_id, edge_id, summary) in resolved {
                        pending.lock().unwrap().remove(&agent_id);
                        // What the delegation produced: uncommitted files
                        // in the child's worktree at resolve time.
                        let files = agents
                            .worktree(&agent_id)
                            .map(|wt| dirty_file_count(&wt))
                            .unwrap_or(0);
                        if store
                            .delegation_resolved_for_child(&edge_id, &agent_id, &summary, files)
                            .unwrap_or(false)
                        {
                            let _ = ev.send(Event::Control(ServerMsg::Result {
                                edge_id,
                                summary,
                                files,
                            }));
                        }
                    }
                }
                // Activity pass: broadcast the agent's latest PTY line
                // when it changed — the node card previews live output.
                for id in agents.ids() {
                    let line = agents
                        .tail_text(&id)
                        .and_then(|t| last_visible_line_for(agents.cli_kind(&id), &t));
                    if let Some(line) = line {
                        if last_line.get(&id) != Some(&line) {
                            last_line.insert(id.clone(), line.clone());
                            let _ =
                                ev.send(Event::Control(ServerMsg::Activity { agent_id: id, line }));
                        }
                    }
                }
                // Diff pass (every 3rd tick): uncommitted file count per
                // worktree — the node badge shows what the agent produced.
                if tick_n.is_multiple_of(3) {
                    for id in agents.ids() {
                        if let Some(wt) = agents.worktree(&id) {
                            let paths = dirty_files(&wt);
                            let files = paths.len() as u32;
                            let branch = worktree_branch(&wt);
                            if last_diff.get(&id) != Some(&(paths.clone(), branch.clone())) {
                                last_diff.insert(id.clone(), (paths.clone(), branch.clone()));
                                let _ = ev.send(Event::Control(ServerMsg::Diff {
                                    agent_id: id,
                                    files,
                                    paths,
                                    branch,
                                }));
                            }
                        }
                    }
                }
                // Automation guardrail pass: an automation-run agent silent
                // past its idle limit fires one attention alert (cleared
                // automatically when output resumes).
                for id in agents.automation_ids() {
                    if let (Some(meta), Some(silent)) =
                        (agents.automation(&id), agents.silent_for(&id))
                    {
                        if silent >= meta.idle_secs && !meta.hang_notified {
                            agents.set_hang_notified(&id, true);
                            let _ = ev.send(Event::Control(ServerMsg::NeedsAttention {
                                agent_id: id,
                                reason: format!("silent {}s (limit {}s)", silent, meta.idle_secs),
                            }));
                        } else if silent < 5 && meta.hang_notified {
                            agents.set_hang_notified(&id, false);
                        }
                    }
                }
                // Schedule pass (every 15th tick): run automations whose
                // next_run_at is due — same path as a manual run.
                if tick_n.is_multiple_of(15) {
                    match store.automations_due() {
                        Ok(rows) => {
                            for row in rows {
                                run_automation_row(&sched_state, row);
                            }
                        }
                        Err(e) => warn!(error = %e, "automation schedule check failed"),
                    }
                    // Loops pass: interval loops whose period elapsed,
                    // plus 'match' loops edge-detected on the PTY tail
                    // (fire once per appearance of the pattern).
                    match store.loops_interval_due() {
                        Ok(rows) => {
                            for row in &rows {
                                fire_loop(&sched_state, row, false);
                            }
                        }
                        Err(e) => warn!(error = %e, "loop schedule check failed"),
                    }
                    match store.loops_enabled() {
                        Ok(rows) => {
                            for row in &rows {
                                if row.4.as_str() == "match" {
                                    let Some(pat) = row.6.as_deref() else {
                                        continue;
                                    };
                                    if pat.is_empty() {
                                        continue;
                                    }
                                    for id in loop_targets(&sched_state, &row.1, &row.2) {
                                        let key = format!("{}:{}", row.0, id);
                                        let hit = sched_state
                                            .agents
                                            .tail_text(&id)
                                            .map(|t| t.contains(pat))
                                            .unwrap_or(false);
                                        let mut seen = sched_state.match_seen.lock().unwrap();
                                        if hit && !seen.get(&key).copied().unwrap_or(false) {
                                            fire_loop(&sched_state, row, false);
                                        }
                                        seen.insert(key, hit);
                                    }
                                }
                            }
                        }
                        Err(e) => warn!(error = %e, "loop schedule check failed"),
                    }
                }
                for (id, status) in agents.statuses() {
                    if last.get(&id) != Some(&status) {
                        let prev = last.get(&id).copied();
                        last.insert(id.clone(), status);
                        // 'idle' loops: an agent that was working and just
                        // went quiet gets its next instruction — Symvibe's
                        // "keep them moving" autopilot.
                        if prev == Some("working") && status == "idle" {
                            if let Ok(rows) = store.loops_enabled() {
                                for row in rows
                                    .iter()
                                    .filter(|r| r.4 == "idle" && (r.2 == id || r.2 == "*"))
                                {
                                    // A board-wide loop only fires for
                                    // agents that live on its board.
                                    if row.2 == "*"
                                        && !loop_targets(&sched_state, &row.1, "*").contains(&id)
                                    {
                                        continue;
                                    }
                                    fire_loop(&sched_state, row, false);
                                }
                            }
                        }
                        // A suspended process is only paused for this daemon
                        // lifetime. If the app exits, the process cannot be
                        // restored, so persist an ordinary idle status.
                        let persisted_status = if status == "paused" { "idle" } else { status };
                        let _ = store.agent_status(&id, persisted_status);
                        let s = match status {
                            "working" => AgentStatus::Working,
                            "waiting" => AgentStatus::Waiting,
                            "blocked" => AgentStatus::Blocked,
                            "paused" => AgentStatus::Paused,
                            "done" => AgentStatus::Done,
                            "exited" => AgentStatus::Exited,
                            _ => AgentStatus::Idle,
                        };
                        let _ = ev.send(Event::Control(ServerMsg::Status {
                            agent_id: id,
                            status: s,
                            source: canvasd::protocol::StatusSource::for_status(status),
                        }));
                    }
                }
                // Recheck idle loops each tick: the status flips to `idle`
                // after two seconds, while dispatch itself requires the full
                // persisted quiet window (30 seconds by default).
                if let Ok(rows) = store.loops_enabled() {
                    let rearmed = idle_loop_fired
                        .iter()
                        .filter_map(|(key, (agent_id, baseline, prompt))| {
                            let current = agents.tail_text(agent_id)?;
                            canvasd::agent::has_output_after_prompt_echo(baseline, &current, prompt)
                                .then(|| key.clone())
                        })
                        .collect::<Vec<_>>();
                    for key in rearmed {
                        idle_loop_fired.remove(&key);
                    }
                    let idle_agents = agents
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
                            if row.2 == "*"
                                && !loop_targets(&sched_state, &row.1, "*").contains(&id)
                            {
                                continue;
                            }
                            let dispatched = fire_loop(&sched_state, row, false);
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
    }

    if exposed {
        warn!(
            %addr,
            "canvasd exposed beyond loopback: share links require a token, \
             CORS is deny-by-default (CANVASD_CORS_ORIGINS to allowlist), \
             run behind TLS — see docs/EXPOSING.md"
        );
    }
    info!(%addr, "canvasd listening");
    println!("CANVASD_PORT={}", addr.port());
    println!("CANVASD_TOKEN={token}");

    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(test)]
mod repo_write_authorization_tests {
    use super::registered_repo_dir;
    use crate::store::Store;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

    fn temp_root() -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "canvas-repo-write-auth-{}-{}",
            std::process::id(),
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed),
        ));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn only_board_and_registered_workspace_repositories_are_writable() {
        let repo = temp_root();
        let vault = temp_root();
        let store = Store::open(&repo).unwrap();

        // A directory may be readable/writable through the wider Vault
        // sandbox without being authorized for Code Editor writes.
        assert!(registered_repo_dir(&repo, &store, vault.to_str().unwrap()).is_err());
        assert_eq!(
            registered_repo_dir(&repo, &store, repo.to_str().unwrap()).unwrap(),
            std::fs::canonicalize(&repo).unwrap(),
        );

        store
            .workspace_created("ws-1", "registered", vault.to_str().unwrap(), None)
            .unwrap();
        assert_eq!(
            registered_repo_dir(&repo, &store, vault.to_str().unwrap()).unwrap(),
            std::fs::canonicalize(&vault).unwrap(),
        );

        std::fs::remove_dir_all(repo).unwrap();
        std::fs::remove_dir_all(vault).unwrap();
    }
}

#[cfg(test)]
mod wire_path_tests {
    use super::{repo_tree_entries, vault_list_entries};

    fn temp_vault(tag: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!(
            "canvas-wire-path-test-{}-{}",
            tag,
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(root.join("sub").join("deep")).unwrap();
        std::fs::write(root.join("top.md"), "top").unwrap();
        std::fs::write(root.join("sub").join("mid.md"), "mid").unwrap();
        std::fs::write(root.join("sub").join("deep").join("note.md"), "note").unwrap();
        root
    }

    #[test]
    fn vault_entries_are_forward_slash_joined_on_the_wire() {
        // Protocol contract: the client splits/matches entries on `/`.
        // On Unix this falls out of to_string_lossy naturally, but the
        // wire_rel_path normalization is what keeps it true when the
        // daemon runs on Windows — pin the contract either way.
        let root = temp_vault("vault");
        let entries = vault_list_entries(&root).unwrap();
        assert!(entries.contains(&"top.md".to_string()), "{entries:?}");
        assert!(entries.contains(&"sub/mid.md".to_string()), "{entries:?}");
        assert!(
            entries.contains(&"sub/deep/note.md".to_string()),
            "{entries:?}"
        );
        assert!(
            entries.iter().all(|e| !e.contains('\\')),
            "a backslash must never reach the wire: {entries:?}"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn repo_tree_entries_follow_the_same_wire_contract() {
        let root = temp_vault("repo");
        let entries = repo_tree_entries(&root);
        assert!(
            entries.contains(&"sub/deep/note.md".to_string()),
            "{entries:?}"
        );
        assert!(
            entries.iter().all(|e| !e.contains('\\')),
            "a backslash must never reach the wire: {entries:?}"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod vault_write_asset_sandbox_tests {
    use super::*;
    use std::path::{Path, PathBuf};

    struct Fixture {
        // Drop order is field order: close the SQLite store before TempDir
        // tries to delete it (Windows refuses to unlink open files).
        state: Arc<AppState>,
        vault: PathBuf,
        tmp: tempfile::TempDir,
    }

    fn state_for_repo(repo: &Path) -> Arc<AppState> {
        let (events, _) = broadcast::channel(16);
        Arc::new(AppState {
            token: "test".into(),
            events,
            ws_ingress: SharedWsIngressLimiter::new(),
            agents: Arc::new(AgentManager::new()),
            store: Arc::new(store::Store::open(repo).unwrap()),
            repo_root: repo.to_path_buf(),
            repo_url: None,
            pending_results: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_fallbacks: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_inputs: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            match_seen: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            shares: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            allowed_roots: Arc::new(std::sync::Mutex::new(vec![
                std::fs::canonicalize(repo).unwrap()
            ])),
            exposed: false,
            ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            max_ws_clients: DEFAULT_MAX_WS_CLIENTS,
        })
    }

    #[test]
    fn websocket_resend_acknowledges_existing_ticket_without_spawning() {
        let root = tempfile::tempdir().unwrap();
        let state = state_for_repo(root.path());
        state
            .store
            .delegation_created(
                "existing",
                "operator",
                "original",
                "Review",
                Some("dispatch-1"),
            )
            .unwrap();
        state
            .store
            .delegation_resolved("existing", "Already finished", 2)
            .unwrap();
        let messages = std::sync::Mutex::new(Vec::new());
        let input = serde_json::json!({
            "cmd": "delegate", "request_id": "dispatch-1", "from": "operator",
            "name": "replacement", "command": "sleep 120", "task": "Review", "cwd": "."
        });
        handle_client_msg(&input.to_string(), &state, &|message| {
            messages.lock().unwrap().push(message)
        });
        assert!(matches!(messages.into_inner().unwrap().as_slice(),
            [ServerMsg::DelegationAlreadyAccepted { request_id, edge_id, from, to }]
                if request_id == "dispatch-1" && edge_id == "existing" && from == "operator" && to == "original"));
        assert!(state.agents.list().is_empty());
        assert!(state.store.agents_snapshot().unwrap().is_empty());
        let tickets = state.store.delegations_snapshot().unwrap();
        assert_eq!(tickets.len(), 1);
        assert_eq!(tickets[0].5, "returned");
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
        let state = state_for_repo(&repo);
        if allow_vault {
            state
                .allowed_roots
                .lock()
                .unwrap()
                .push(std::fs::canonicalize(&vault).unwrap());
        }
        Fixture { state, vault, tmp }
    }

    #[test]
    fn vault_list_correlates_success_and_an_unavailable_root() {
        let f = fixture(true);
        for (root, available) in [(f.vault.clone(), true), (f.vault.join("missing"), false)] {
            let dir = root.to_str().unwrap().to_owned();
            let messages = std::sync::Mutex::new(Vec::new());
            {
                let send = |msg: ServerMsg| messages.lock().unwrap().push(msg);
                let cmd = serde_json::json!({
                    "cmd": "vault_list", "dir": dir, "request_id": "listing-1",
                });
                handle_client_msg(&cmd.to_string(), &f.state, &send);
            }
            let messages = messages.into_inner().unwrap();
            assert!(
                matches!(
                    messages.as_slice(),
                    [ServerMsg::VaultListResult { request_id, dir: listed_dir, entries, error }]
                        if request_id == "listing-1" && listed_dir == &dir
                            && entries.as_ref().is_some_and(Vec::is_empty) == available
                            && error.is_some() != available
                ),
                "{messages:?}"
            );
        }
    }

    /// Drive the real control-message handler. `cG5n` is the base64 for
    /// the bytes `png`; using one payload keeps the filesystem assertions
    /// focused on path handling rather than encoding.
    fn write_asset(state: &Arc<AppState>, dir: &Path, path: &str) -> Vec<ServerMsg> {
        let messages = std::sync::Mutex::new(Vec::new());
        {
            let send_control = |msg: ServerMsg| messages.lock().unwrap().push(msg);
            let cmd = serde_json::json!({
                "cmd": "vault_write_asset",
                "dir": dir.to_string_lossy().to_string(),
                "path": path,
                "data": "cG5n",
            });
            handle_client_msg(&cmd.to_string(), state, &send_control);
        }
        messages.into_inner().unwrap()
    }

    fn error_messages(messages: &[ServerMsg]) -> Vec<&str> {
        messages
            .iter()
            .filter_map(|m| match m {
                ServerMsg::Error { message, .. } => Some(message.as_str()),
                ServerMsg::VaultAssetFailed { message, .. } => Some(message.as_str()),
                _ => None,
            })
            .collect()
    }

    fn assert_access_denied(messages: &[ServerMsg], needle: &str) {
        let errors = error_messages(messages);
        assert!(
            errors.iter().any(|e| e.contains(needle)),
            "expected an access-denied error containing {needle:?}; got {messages:?}"
        );
        assert!(
            !messages
                .iter()
                .any(|m| matches!(m, ServerMsg::VaultListing { .. })),
            "a refused write must not emit a successful vault listing: {messages:?}"
        );
    }

    #[test]
    fn rejects_parent_traversal_before_creating_anything() {
        let f = fixture(true);
        let messages = write_asset(&f.state, &f.vault, "../../etc/passwd");
        assert_access_denied(&messages, "path escapes the vault");
        assert!(
            !f.tmp.path().join("etc").join("passwd").exists(),
            "parent traversal must not create a file outside the vault"
        );
    }

    #[test]
    fn rejects_absolute_paths_even_inside_the_scratch_area() {
        let f = fixture(true);
        let target = f.tmp.path().join("outside").join("absolute.png");
        let absolute = target.to_string_lossy().to_string();
        let messages = write_asset(&f.state, &f.vault, &absolute);
        assert_access_denied(&messages, "absolute paths are not allowed");
        assert!(
            !target.exists(),
            "an absolute target outside the vault must not be written"
        );
    }

    #[test]
    fn rejects_the_vault_root_itself_as_a_file_target() {
        let f = fixture(true);
        let sibling_escape = f.vault.parent().unwrap().join("vault-2");
        let messages = write_asset(&f.state, &f.vault, ".");
        assert!(
            error_messages(&messages)
                .iter()
                .any(|e| e.contains("vault write-asset refused")),
            "expected the root target to be refused; got {messages:?}"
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
        let f = fixture(true);
        let outside = f.tmp.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let link = f.vault.join("linked");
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

        let messages = write_asset(&f.state, &f.vault, "linked/escape.png");
        assert_access_denied(&messages, "outside allowed directories");
        assert!(
            !outside.join("escape.png").exists(),
            "a symlinked directory must not carry the write outside the vault"
        );

        // A link back to the vault root is containment-valid as a path, but it
        // is not a file target: without a root-target guard the dedupe step
        // would look for `vault-2` beside the vault, outside the sandbox.
        let root_link = f.vault.join("root-link");
        symlink_dir(&f.vault, &root_link).unwrap();
        let messages = write_asset(&f.state, &f.vault, "root-link");
        assert!(
            error_messages(&messages)
                .iter()
                .any(|e| e.contains("vault write-asset refused")),
            "a symlink resolving to the vault root must be refused as a file target: {messages:?}"
        );
        assert!(
            !f.vault.parent().unwrap().join("vault-2").exists(),
            "root-resolving symlink must not create a sibling outside the vault"
        );
    }

    #[test]
    fn rejects_a_vault_root_that_was_never_granted() {
        let f = fixture(false);
        let messages = write_asset(&f.state, &f.vault, "pic.png");
        assert_access_denied(&messages, "outside allowed directories");
        assert!(
            !f.vault.join("pic.png").exists(),
            "an ungranted vault root must not become writable just because it exists"
        );
    }

    #[test]
    fn legitimate_nested_write_still_lands_in_the_vault_and_dedupes() {
        let f = fixture(true);
        let messages = write_asset(&f.state, &f.vault, "attachments/pic.png");
        assert!(
            messages
                .iter()
                .any(|m| matches!(m, ServerMsg::VaultListing { .. })),
            "a valid write should emit the refreshed vault listing: {messages:?}"
        );
        assert!(
            error_messages(&messages).is_empty(),
            "valid write errored: {messages:?}"
        );
        assert_eq!(
            std::fs::read(f.vault.join("attachments").join("pic.png")).unwrap(),
            b"png"
        );

        let messages = write_asset(&f.state, &f.vault, "attachments/pic.png");
        assert!(
            error_messages(&messages).is_empty(),
            "deduped write errored: {messages:?}"
        );
        assert_eq!(
            std::fs::read(f.vault.join("attachments").join("pic-2.png")).unwrap(),
            b"png"
        );
        assert_eq!(
            std::fs::read(f.vault.join("attachments").join("pic.png")).unwrap(),
            b"png",
            "the original file must never be clobbered"
        );
    }
}

#[cfg(test)]
mod scope_tests {
    use super::*;
    use std::path::Path;

    fn state_for_repo(repo: &Path) -> Arc<AppState> {
        let (events, _) = broadcast::channel(16);
        Arc::new(AppState {
            token: "launch-token".into(),
            events,
            ws_ingress: SharedWsIngressLimiter::new(),
            agents: Arc::new(AgentManager::new()),
            store: Arc::new(store::Store::open(repo).unwrap()),
            repo_root: repo.to_path_buf(),
            repo_url: None,
            pending_results: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_fallbacks: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_inputs: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            match_seen: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            shares: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            allowed_roots: Arc::new(std::sync::Mutex::new(vec![
                std::fs::canonicalize(repo).unwrap()
            ])),
            exposed: false,
            ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            max_ws_clients: DEFAULT_MAX_WS_CLIENTS,
        })
    }

    fn send_scoped(
        state: &Arc<AppState>,
        cmd: serde_json::Value,
        scope: TokenScope,
    ) -> Vec<ServerMsg> {
        let messages = std::sync::Mutex::new(Vec::new());
        {
            let send = |msg: ServerMsg| messages.lock().unwrap().push(msg);
            handle_client_msg_scoped(&cmd.to_string(), state, &send, scope);
        }
        messages.into_inner().unwrap()
    }

    fn observer_denied(messages: &[ServerMsg]) -> bool {
        messages
            .iter()
            .any(|m| matches!(m, ServerMsg::Error { message, .. } if message.contains("read-only")))
    }

    #[test]
    fn observer_mutations_are_rejected_with_a_clear_error() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path());
        for cmd in [
            serde_json::json!({"cmd": "spawn_agent", "name": "n", "command": "bash", "cwd": "."}),
            serde_json::json!({"cmd": "pty_input", "agent_id": "a", "data": "eA=="}),
            serde_json::json!({"cmd": "kill_agent", "agent_id": "a"}),
            serde_json::json!({"cmd": "pause_all"}),
            serde_json::json!({"cmd": "note_upsert", "col": "todo", "text": "t"}),
            serde_json::json!({"cmd": "create_board", "name": "b"}),
            serde_json::json!({"cmd": "set_permission", "agent_id": "a", "permission": "full"}),
        ] {
            let messages = send_scoped(&state, cmd.clone(), TokenScope::Observer);
            assert!(
                observer_denied(&messages),
                "{cmd} must be rejected: {messages:?}"
            );
        }
        // And nothing reached the board: no agent, note or board was created.
        assert!(state.store.agents_snapshot().unwrap().is_empty());
        assert!(state.store.all_notes().unwrap().is_empty());
        assert_eq!(state.store.boards_snapshot().unwrap().len(), 1); // just 'main'
    }

    #[test]
    fn observer_read_only_commands_still_run() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path());
        let messages = send_scoped(
            &state,
            serde_json::json!({"cmd": "digest"}),
            TokenScope::Observer,
        );
        assert!(
            messages
                .iter()
                .any(|m| matches!(m, ServerMsg::SessionDigest { .. })),
            "observer should receive read results: {messages:?}"
        );
        assert!(!observer_denied(&messages));
    }

    #[test]
    fn operator_scope_keeps_full_control() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path());
        let messages = send_scoped(
            &state,
            serde_json::json!({"cmd": "create_board", "name": "ops"}),
            TokenScope::Operator,
        );
        assert!(matches!(
            messages.as_slice(),
            [ServerMsg::BoardCreated { .. }]
        ));
    }

    #[test]
    fn resolve_scope_covers_bootstrap_ttl_and_revocation() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path());

        // The launch token is a bootstrap operator credential.
        assert_eq!(
            resolve_scope(&state, "launch-token"),
            Some(TokenScope::Operator)
        );
        assert_eq!(resolve_scope(&state, "bogus"), None);

        // Minted tokens resolve to their stored scope.
        state.store.token_insert("obs-1", "observer", None).unwrap();
        assert_eq!(resolve_scope(&state, "obs-1"), Some(TokenScope::Observer));
        state.store.token_insert("op-1", "operator", None).unwrap();
        assert_eq!(resolve_scope(&state, "op-1"), Some(TokenScope::Operator));

        // Revocation kicks in immediately.
        state.store.token_revoked("obs-1").unwrap();
        assert_eq!(resolve_scope(&state, "obs-1"), None);

        // An expired token no longer authenticates.
        state
            .store
            .token_insert("old", "operator", Some(-60))
            .unwrap();
        assert_eq!(resolve_scope(&state, "old"), None);

        // TTL in the future still resolves.
        state
            .store
            .token_insert("fresh", "observer", Some(600))
            .unwrap();
        assert_eq!(resolve_scope(&state, "fresh"), Some(TokenScope::Observer));
    }
}

#[cfg(test)]
mod exposure_tests {
    use super::*;
    use axum::http::HeaderValue;
    use std::path::Path;
    use tower::ServiceExt;

    fn state_for_repo(repo: &Path, exposed: bool) -> Arc<AppState> {
        let (events, _) = broadcast::channel(16);
        Arc::new(AppState {
            token: "test".into(),
            events,
            ws_ingress: SharedWsIngressLimiter::new(),
            agents: Arc::new(AgentManager::new()),
            store: Arc::new(store::Store::open(repo).unwrap()),
            repo_root: repo.to_path_buf(),
            repo_url: None,
            pending_results: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_fallbacks: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_inputs: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            match_seen: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            shares: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            allowed_roots: Arc::new(std::sync::Mutex::new(vec![
                std::fs::canonicalize(repo).unwrap()
            ])),
            exposed,
            ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            max_ws_clients: DEFAULT_MAX_WS_CLIENTS,
        })
    }

    fn seed_share(state: &AppState) -> (String, String) {
        let id = canvasd::share::new_share_id();
        let key = "share-key".to_string();
        state.shares.lock().unwrap().insert(
            id.clone(),
            (
                "report".into(),
                "application/pdf".into(),
                b"bytes".to_vec(),
                key.clone(),
            ),
        );
        (id, key)
    }

    async fn call_share(
        state: &Arc<AppState>,
        id: &str,
        headers: axum::http::HeaderMap,
        token: Option<String>,
        key: Option<String>,
    ) -> axum::response::Response {
        share_get(
            State(state.clone()),
            axum::extract::Path(id.to_string()),
            headers,
            Query(ShareGetQuery { token, key }),
        )
        .await
    }

    #[tokio::test]
    async fn loopback_serves_shares_without_a_token() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path(), false);
        let (id, _key) = seed_share(&state);
        let res = call_share(&state, &id, Default::default(), None, None).await;
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn exposed_daemon_requires_a_token_for_shares() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path(), true);
        let (id, _key) = seed_share(&state);

        // No credential at all.
        let res = call_share(&state, &id, Default::default(), None, None).await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        // A bogus credential.
        let res = call_share(&state, &id, Default::default(), Some("bogus".into()), None).await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        // A key minted for a different share does not open this one.
        let res = call_share(
            &state,
            &id,
            Default::default(),
            None,
            Some("wrong-key".into()),
        )
        .await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        // Unknown ids stay 404-shaped only after auth passes — the gate
        // runs first so an exposed daemon does not oracle share ids.
        let res = call_share(&state, "deadbeefdeadbeef", Default::default(), None, None).await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn exposed_share_key_opens_only_its_own_artifact() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path(), true);
        let (id, key) = seed_share(&state);

        // The per-share key opens the artifact with no daemon token —
        // this is the credential the publish link carries.
        let res = call_share(&state, &id, Default::default(), None, Some(key)).await;
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn exposed_daemon_serves_shares_to_any_valid_scope() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path(), true);
        let (id, _key) = seed_share(&state);

        // Query token (operator launch token — how the UI opens links).
        let res = call_share(&state, &id, Default::default(), Some("test".into()), None).await;
        assert_eq!(res.status(), StatusCode::OK);

        // Observer scope is enough: shares are read-only content.
        state.store.token_insert("obs", "observer", None).unwrap();
        let res = call_share(&state, &id, Default::default(), Some("obs".into()), None).await;
        assert_eq!(res.status(), StatusCode::OK);

        // Bearer header works for non-browser callers.
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer test"),
        );
        let res = call_share(&state, &id, headers, None, None).await;
        assert_eq!(res.status(), StatusCode::OK);

        // Revoked tokens stop working.
        state.store.token_revoked("obs").unwrap();
        let res = call_share(&state, &id, Default::default(), Some("obs".into()), None).await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn websocket_client_cap_enforces_and_releases() {
        let tmp = tempfile::tempdir().unwrap();
        let mut state = (*state_for_repo(tmp.path(), false)).clone();
        state.max_ws_clients = 1;
        let held = try_acquire_ws_slot(&state).unwrap();
        assert!(
            try_acquire_ws_slot(&state).is_none(),
            "second client must be rejected at the cap"
        );
        drop(held);
        assert!(
            try_acquire_ws_slot(&state).is_some(),
            "disconnecting frees the slot"
        );
    }

    #[tokio::test]
    async fn exposed_cors_denies_unlisted_origins() {
        let app = Router::new()
            .route("/health", get(health))
            .layer(cors_layer(true, &[]));
        let res = app
            .oneshot(
                axum::http::Request::get("/health")
                    .header(header::ORIGIN, "https://evil.example")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(
            res.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none(),
            "unlisted origin must not be reflected: {:?}",
            res.headers()
        );
    }

    #[tokio::test]
    async fn exposed_cors_honors_the_operator_allowlist() {
        let app = Router::new()
            .route("/health", get(health))
            .layer(cors_layer(true, &["https://canvas.example.com".into()]));
        let res = app
            .oneshot(
                axum::http::Request::get("/health")
                    .header(header::ORIGIN, "https://canvas.example.com")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .unwrap(),
            "https://canvas.example.com"
        );
        // A different origin is still denied on the same allowlist.
        let app = Router::new()
            .route("/health", get(health))
            .layer(cors_layer(true, &["https://canvas.example.com".into()]));
        let res = app
            .oneshot(
                axum::http::Request::get("/health")
                    .header(header::ORIGIN, "https://evil.example")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(res
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none());
    }

    #[tokio::test]
    async fn loopback_cors_stays_permissive_for_dev() {
        let app = Router::new()
            .route("/health", get(health))
            .layer(cors_layer(false, &[]));
        let res = app
            .oneshot(
                axum::http::Request::get("/health")
                    .header(header::ORIGIN, "http://localhost:5173")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .unwrap(),
            "*"
        );
    }
}

#[cfg(all(test, unix))]
mod delegate_rejection_tests {
    use super::*;
    use std::collections::HashMap;
    use std::process::Command;
    use std::sync::Mutex;

    fn git(repo: &std::path::Path, args: &[&str]) {
        let output = Command::new("git")
            .args(["-C"])
            .arg(repo)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[tokio::test]
    async fn failed_websocket_delegation_persistence_marks_dispatch_uncertain() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q"]);
        git(&repo, &["config", "user.email", "canvas@test"]);
        git(&repo, &["config", "user.name", "Canvas Test"]);
        std::fs::write(repo.join("README.md"), "fixture\n").unwrap();
        git(&repo, &["add", "README.md"]);
        git(&repo, &["commit", "-m", "fixture", "-q"]);

        let store = Arc::new(store::Store::open(&repo).unwrap());
        let db = rusqlite::Connection::open(repo.join(".canvas").join("board.db")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_delegation_insert
             BEFORE INSERT ON delegations
             BEGIN SELECT RAISE(ABORT, 'forced delegation insert failure'); END;",
        )
        .unwrap();
        drop(db);

        let (events, _) = broadcast::channel(16);
        let agents = Arc::new(AgentManager::new());
        let state = Arc::new(AppState {
            token: "test".into(),
            events,
            ws_ingress: SharedWsIngressLimiter::new(),
            agents: agents.clone(),
            store: store.clone(),
            repo_root: repo.clone(),
            repo_url: None,
            pending_results: Arc::new(Mutex::new(HashMap::new())),
            pending_fallbacks: Arc::new(Mutex::new(HashMap::new())),
            pending_inputs: Arc::new(Mutex::new(HashMap::new())),
            match_seen: Arc::new(Mutex::new(HashMap::new())),
            exposed: false,
            ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            max_ws_clients: DEFAULT_MAX_WS_CLIENTS,
            shares: Arc::new(Mutex::new(HashMap::new())),
            allowed_roots: Arc::new(Mutex::new(vec![std::fs::canonicalize(&repo).unwrap()])),
        });
        let messages = Mutex::new(Vec::new());
        let send = |message| messages.lock().unwrap().push(message);
        let request_id = "delegate-request-1";
        let input = serde_json::json!({
            "cmd": "delegate",
            "request_id": request_id,
            "from": "operator",
            "name": "delegation-child",
            "command": "sleep 120",
            "task": "complete the task",
            "cwd": ".",
        });

        handle_client_msg(&input.to_string(), &state, &send);
        handle_client_msg(&input.to_string(), &state, &send);

        let messages = messages.into_inner().unwrap();
        assert!(
            matches!(
                messages.as_slice(),
                [ServerMsg::DelegationDispatchUncertain {
                    request_id: id,
                    from,
                    name,
                    message,
                }, ServerMsg::DelegationDispatchUncertain { request_id: repeated, .. }] if id == request_id
                    && repeated == request_id
                    && from == "operator"
                    && name == "delegation-child"
                    && message.contains("forced delegation insert failure")
            ),
            "unexpected delegation response: {messages:?}"
        );
        assert!(agents.list().is_empty(), "the child PTY was not cleaned up");
        assert_eq!(store.agents_snapshot().unwrap().len(), 1);
        assert!(state.pending_results.lock().unwrap().is_empty());
        assert!(store.delegations_snapshot().unwrap().is_empty());
    }
}
