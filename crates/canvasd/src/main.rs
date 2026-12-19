//! canvasd — local daemon for the agent canvas.
//!
//! Binds to 127.0.0.1 by default (`CANVASD_HOST` overrides). Operator and
//! viewer connections require the per-launch session token or a minted scoped
//! token (first-frame `authenticate` on /ws, `Authorization: Bearer` on
//! /api/*); agent PTYs receive distinct agent-bound credentials. Bound to a
//! non-loopback address the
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
    canvas_result_line_for, dirty_diff, dirty_entries, dirty_file_count, last_visible_line_for,
    sensitive_line, usage_for, worktree_branch, AgentManager, CliKind,
};
use canvasd::chain::{command_cli, substitute_cli};
use canvasd::connectors::secrets::ConnectorSecretStore;
use canvasd::control::{
    authorize_agent_plan_task, automation_to_snapshot, filter_plan_task_data_for_agent,
    filter_plan_tasks_for_agent, generate_token, loop_to_snapshot, plan_tasks_changed_event,
    token_eq, uuid_like, ControlAuth, ControlIdentity, SharedWsIngressLimiter, TokenScope,
};
use canvasd::protocol;
use canvasd::store;
use protocol::{
    decode_pty_frame, encode_pty_frame, AgentStatus, ClientMsg, ServerMsg, SnapshotMemoryCard,
};
use serde::{Deserialize, Serialize};
use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{broadcast, mpsc};
use tracing::{info, warn};

mod handlers;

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
    control_auth: ControlAuth,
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
    /// Lazily-cached durable privacy class: bot-launched task terminals may
    /// contain operator instructions in their input echo and transcript.
    private_agents: Arc<std::sync::Mutex<std::collections::HashMap<String, bool>>>,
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
    /// Connector credential backend. Metadata lives in SQLite; secret values
    /// live only in this store. None means this host cannot resolve any safe
    /// backend and connector operations must fail closed.
    connector_secrets: Option<Arc<ConnectorSecretStore>>,
    /// Slack API base, overridable in tests/local harnesses without touching
    /// production traffic. Kept behind a mutex so test fixtures can isolate it.
    slack_api_base: std::sync::Arc<std::sync::Mutex<String>>,
    /// True when bound to a non-loopback address: share links require
    /// auth and CORS is deny-by-default (see `cors_layer`).
    exposed: bool,
    /// Live authenticated WebSocket clients — capped so an exposed daemon
    /// cannot be exhausted by connection floods.
    ws_clients: Arc<std::sync::atomic::AtomicUsize>,
    max_ws_clients: usize,
    /// Actual socket the daemon bound, filled after startup. Pairing UIs need
    /// the real port because tests and embedded deployments may request port 0.
    bound_addr: Arc<std::sync::Mutex<Option<SocketAddr>>>,
    /// Upgraded sockets that have not yet sent their first-frame credential.
    /// They are capped separately because the preferred auth path necessarily
    /// accepts the upgrade before the credential is known.
    preauth_ws_clients: Arc<std::sync::atomic::AtomicUsize>,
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

fn try_acquire_slot(
    counter: &Arc<std::sync::atomic::AtomicUsize>,
    max: usize,
) -> Option<WsClientGuard> {
    use std::sync::atomic::Ordering;
    counter
        .try_update(Ordering::Acquire, Ordering::Relaxed, |n| {
            (n < max).then_some(n + 1)
        })
        .ok()
        .map(|_| WsClientGuard(counter.clone()))
}

fn try_acquire_ws_slot(state: &AppState) -> Option<WsClientGuard> {
    try_acquire_slot(&state.ws_clients, state.max_ws_clients)
}

/// Bootstrap must complete promptly: enough slack for a few devices opening
/// the board together, small enough that unauthenticated sockets cannot pin
/// meaningful daemon resources.
const MAX_PREAUTH_WS_CLIENTS: usize = 8;

fn try_acquire_preauth_ws_slot(state: &AppState) -> Option<WsClientGuard> {
    try_acquire_slot(&state.preauth_ws_clients, MAX_PREAUTH_WS_CLIENTS)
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

/// Is `canon_root` inside an allowed root?
fn root_allowed(state: &AppState, canon_root: &std::path::Path) -> bool {
    canvasd::sandbox::root_allowed(&state.allowed_roots, canon_root)
}

/// Persist a newly mounted vault root: append to the user config file
/// (newline-guarded, deduped) and to the in-memory list. The mount
/// gesture comes over the authenticated control socket from the user's
/// own UI — file operations themselves never trigger this.
fn persist_allowed_root(state: &AppState, canon_root: &std::path::Path) {
    {
        let mut roots = state.allowed_roots.lock().unwrap();
        if roots.iter().any(|ar| canon_root.starts_with(ar)) {
            return;
        }
        roots.push(canon_root.to_path_buf());
    }
    // Persistence requires the operator's user config dir — the fallback
    // path lives inside the checkout, and a repo-controlled symlink there
    // would redirect the write into an unrelated user file. No resolvable
    // config dir → the grant stays in-memory for this boot only.
    let Some(config) = canvasd::paths::canvas_config_dir() else {
        return;
    };
    // A newline in the path would smuggle extra grant lines into the
    // config on the next boot — pathological, but cheap to refuse.
    let line = canon_root.to_string_lossy().to_string();
    if line.contains('\n') || line.contains('\r') {
        return;
    }
    let list = config.join("allowed-roots");
    if let Some(parent) = list.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let prev = std::fs::read_to_string(&list).unwrap_or_default();
    let already = prev.lines().any(|l| l.trim() == line);
    if !already {
        let mut text = prev;
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&line);
        text.push('\n');
        let _ = std::fs::write(&list, text);
    }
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
                if pending.contains_key(agent_id) {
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
    /// Agent output plus its terminal privacy class. The flag travels with
    /// the bytes because a fresh PTY can emit before its spawn transaction
    /// has linked the bot reservation in SQLite.
    PtyOutput(AgentId, Vec<u8>, bool),
}

/// Durable terminal privacy lookup, cached per agent id. Bot reservation
/// links never move from one agent to an unrelated reused id, so negative
/// answers are stable for the lifetime of that id.
pub(crate) fn agent_is_private(state: &AppState, agent_id: &str) -> bool {
    if let Some(private) = state.private_agents.lock().unwrap().get(agent_id) {
        return *private;
    }
    let private = state.store.bot_run_has_agent(agent_id).unwrap_or(false);
    state
        .private_agents
        .lock()
        .unwrap()
        .insert(agent_id.to_string(), private);
    private
}

#[derive(Debug, Deserialize)]
struct WsQuery {
    /// Legacy upgrade-time credential. New clients omit it and send an
    /// `authenticate` control frame instead so the token stays out of URLs.
    token: Option<String>,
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
    let body = canvasd::github::fetch_body(&path).await;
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
    let access_key = generate_token();
    let mut shares = state.shares.lock().unwrap();
    let stored_bytes = shares
        .values()
        .map(|(_, _, bytes, _)| bytes.len())
        .fold(0usize, usize::saturating_add);
    let prepared = match canvasd::share::prepare(
        &input.title,
        &input.mime,
        &input.b64,
        shares.len(),
        stored_bytes,
    ) {
        Ok(prepared) => prepared,
        Err(canvasd::share::CreateError::TooLarge) => {
            return (StatusCode::PAYLOAD_TOO_LARGE, "share too large").into_response()
        }
        Err(canvasd::share::CreateError::BadBase64) => {
            return (StatusCode::BAD_REQUEST, "bad base64").into_response()
        }
        Err(canvasd::share::CreateError::StoreFull) => {
            return (StatusCode::TOO_MANY_REQUESTS, "share storage limit reached").into_response()
        }
    };
    let id = prepared.id;
    shares.insert(
        id.clone(),
        (
            prepared.title,
            prepared.mime,
            prepared.body,
            access_key.clone(),
        ),
    );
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
struct VaultAssetQuery {
    dir: String,
    path: String,
}

#[derive(Deserialize)]
struct VaultReadQuery {
    dir: String,
    path: String,
    #[serde(default)]
    base_sha256: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ArtifactAssetQuery {
    id: String,
}

/// GET /api/artifact-asset?id=… — authenticated image evidence stored in the
/// board database. Bytes never ride in control snapshots; clients fetch them
/// lazily so large visual evidence does not stall websocket sync.
async fn artifact_asset_http(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Query(q): Query<ArtifactAssetQuery>,
) -> axum::response::Response {
    let blob = match state.store.artifact_blob_with_owner(&q.id) {
        Ok(blob) => blob,
        Err(error) if error.to_string().contains("payload is too large") => {
            return (StatusCode::PAYLOAD_TOO_LARGE, "artifact asset too large").into_response();
        }
        Err(error) => {
            warn!(%error, artifact_id = %q.id, "could not read artifact asset");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not read artifact asset",
            )
                .into_response();
        }
    };
    let Some((_title, owner_agent_id, mime, bytes)) = blob else {
        return (StatusCode::NOT_FOUND, "artifact asset not found").into_response();
    };
    let principal = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .and_then(|token| resolve_principal(&state, token));
    let hidden_private_artifact = owner_agent_id.as_deref().is_some_and(|agent_id| {
        agent_is_private(&state, agent_id)
            && !matches!(&principal, Some(ClientPrincipal::Operator))
            && !matches!(&principal, Some(ClientPrincipal::Agent(caller)) if caller.as_str() == agent_id)
    });
    if hidden_private_artifact {
        return (StatusCode::NOT_FOUND, "artifact asset not found").into_response();
    }
    if !store::artifact_image_mime_allowed(&mime) {
        return (
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported artifact type",
        )
            .into_response();
    }
    if bytes.len() > store::MAX_IMAGE_ARTIFACT_BYTES {
        return (StatusCode::PAYLOAD_TOO_LARGE, "artifact asset too large").into_response();
    }
    axum::response::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, bytes.len())
        .header(header::CONTENT_DISPOSITION, "inline")
        .header(header::CACHE_CONTROL, "private, no-store")
        .header("x-content-type-options", "nosniff")
        .body(axum::body::Body::from(bytes))
        .unwrap_or_else(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not stream artifact asset",
            )
                .into_response()
        })
}

/// GET /api/vault-asset — authenticated binary vault attachment stream. The
/// WebSocket control channel is capped at 8 MiB, so PDF/audio/video embeds
/// use this endpoint and the browser materializes them as object URLs.
async fn vault_asset_http(
    State(state): State<Arc<AppState>>,
    Query(q): Query<VaultAssetQuery>,
) -> axum::response::Response {
    const MAX_ASSET_BYTES: u64 = 64 * 1024 * 1024;
    let path = match handlers::vault::vault_sandbox_resolve(&state, &q.dir, &q.path) {
        Ok(path) => path,
        Err(message) => return (StatusCode::NOT_FOUND, message).into_response(),
    };
    let metadata = match tokio::fs::metadata(&path).await {
        Ok(metadata) if metadata.is_file() => metadata,
        _ => return (StatusCode::NOT_FOUND, "vault asset not found").into_response(),
    };
    if metadata.len() > MAX_ASSET_BYTES {
        return (StatusCode::PAYLOAD_TOO_LARGE, "vault asset too large").into_response();
    }
    let file = match tokio::fs::File::open(&path).await {
        Ok(file) => file,
        Err(error) => {
            return (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response()
        }
    };
    let body = axum::body::Body::from_stream(tokio_util::io::ReaderStream::new(file));
    axum::response::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, canvasd::vault::asset_mime(&q.path))
        .header(header::CONTENT_LENGTH, metadata.len())
        .header(header::CONTENT_DISPOSITION, "attachment")
        .header("x-content-type-options", "nosniff")
        .body(body)
        .unwrap_or_else(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not stream vault asset",
            )
                .into_response()
        })
}

/// GET /api/vault-read — authenticated raw markdown stream. Reads that use
/// this endpoint never become broadcast websocket payloads, which matters
/// for large notes and for boards with several connected clients.
async fn vault_read_http(
    State(state): State<Arc<AppState>>,
    Query(q): Query<VaultReadQuery>,
) -> axum::response::Response {
    const MAX_NOTE_BYTES: u64 = 64 * 1024 * 1024;
    if !q.path.ends_with(".md") {
        return (StatusCode::NOT_FOUND, "vault note not found").into_response();
    }
    let path = match handlers::vault::vault_sandbox_resolve(&state, &q.dir, &q.path) {
        Ok(path) => path,
        Err(message) => return (StatusCode::NOT_FOUND, message).into_response(),
    };
    let metadata = match tokio::fs::metadata(&path).await {
        Ok(metadata) if metadata.is_file() => metadata,
        _ => return (StatusCode::NOT_FOUND, "vault note not found").into_response(),
    };
    if metadata.len() > MAX_NOTE_BYTES {
        return (StatusCode::PAYLOAD_TOO_LARGE, "vault note too large").into_response();
    }
    let bytes = match tokio::fs::read(&path).await {
        Ok(bytes) => bytes,
        Err(error) => {
            return (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response()
        }
    };
    use sha2::{Digest, Sha256};
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    if q.base_sha256.as_deref() == Some(sha256.as_str()) {
        return axum::response::Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header("x-canvas-vault-sha256", sha256)
            .body(axum::body::Body::empty())
            .unwrap_or_else(|_| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not answer vault note",
                )
                    .into_response()
            });
    }
    if std::str::from_utf8(&bytes).is_err() {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            "vault note is not valid UTF-8",
        )
            .into_response();
    }
    let len = bytes.len() as u64;
    axum::response::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CONTENT_LENGTH, len)
        .header("x-canvas-vault-sha256", sha256)
        .header("x-content-type-options", "nosniff")
        .body(axum::body::Body::from(bytes))
        .unwrap_or_else(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not stream vault note",
            )
                .into_response()
        })
}

#[derive(Debug, Deserialize)]
struct VaultWriteHttpQuery {
    dir: String,
    path: String,
    base_sha256: Option<String>,
    #[serde(default)]
    create_only: bool,
    #[serde(default)]
    recreate_missing: bool,
}

/// POST /api/vault-write — authenticated large-markdown write. Control
/// websocket frames cap at 8 MiB, while vault notes are plain UTF-8 text;
/// the body therefore travels once over HTTP instead of being embedded in a
/// JSON control frame. Query metadata is small, and the body is the exact
/// note contents. Observer credentials are rejected by the API middleware
/// because this is a POST.
async fn vault_write_http(
    State(state): State<Arc<AppState>>,
    Query(q): Query<VaultWriteHttpQuery>,
    text: String,
) -> axum::response::Response {
    const MAX_NOTE_BYTES: usize = 64 * 1024 * 1024;
    if text.len() > MAX_NOTE_BYTES {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            "vault note exceeds the 64 MiB write limit",
        )
            .into_response();
    }
    let result = handlers::vault::write_vault_text(
        &state,
        &q.dir,
        &q.path,
        &text,
        None,
        q.base_sha256.as_deref(),
        q.create_only,
        q.recreate_missing,
    );
    match result {
        Ok(()) => {
            use sha2::{Digest, Sha256};
            let sha256 = format!("{:x}", Sha256::digest(text.as_bytes()));
            let size = text.len() as u64;
            let _ = state
                .events
                .send(Event::Control(ServerMsg::VaultFileChanged {
                    dir: Some(q.dir.clone()),
                    path: q.path.clone(),
                    size,
                    sha256,
                }));
            Json(serde_json::json!({ "success": true })).into_response()
        }
        Err(error) => {
            let conflict = error.contains("file changed on disk")
                || error.contains("already exists")
                || error.contains("invalid vault base digest");
            let status = if conflict {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            (status, error).into_response()
        }
    }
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
    /// Task text queued for the original PTY — re-injected into the
    /// replacement so a fallback never silently drops the user's task.
    /// Never cleared on a successful write: fallback only fires when the
    /// original DIED within seconds of launch, so its copy of the task
    /// never completed and re-running it is the correct retry semantics.
    initial_input: Option<String>,
    /// Bot task reservation carried across fallback replacements.
    bot_task_id: Option<String>,
    /// Whether the original launch was operator-trusted to link a bot
    /// reservation. Agent-launched fallbacks must not enter the legacy
    /// run-name linkage path.
    allow_bot_linkage: bool,
    /// Plan-launched workers keep this marker even when there is no CLI
    /// fallback left, so a startup death can return their task to ready.
    plan_launch: bool,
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
    bot_task_id: Option<&str>,
    chain_override: Option<Vec<String>>,
    automation: Option<(u64, bool)>,
    bot_reservation_trusted: bool,
    plan_launch: bool,
) -> Result<(String, Option<String>, RegistrationGate)> {
    spawn_agent_inner(
        state,
        None,
        None,
        name,
        command,
        cwd,
        workspace_id,
        permission,
        board_id,
        account_id,
        initial_input,
        bot_task_id,
        chain_override,
        automation,
        bot_reservation_trusted,
        plan_launch,
        false,
        None,
    )
}

/// Spawn a fresh agent using an identity/worktree reserved before launch.
/// Fork output uses this gap to copy files before the process can write.
#[allow(clippy::too_many_arguments)]
fn spawn_agent_preallocated(
    state: &Arc<AppState>,
    agent_id: &str,
    name: &str,
    command: &str,
    cwd: &str,
    workspace_id: Option<&str>,
    permission: &str,
    board_id: Option<&str>,
    account_id: Option<&str>,
    initial_input: Option<&str>,
    automation: Option<(u64, bool)>,
    acp_fork_source_session_id: Option<&str>,
) -> Result<(String, Option<String>, RegistrationGate)> {
    spawn_agent_inner(
        state,
        None,
        Some(agent_id),
        name,
        command,
        cwd,
        workspace_id,
        permission,
        board_id,
        account_id,
        initial_input,
        None,
        // Preallocated spawns are exact relaunches: fallback would move the
        // replacement into a different worktree than the prepared copy.
        Some(vec![command.to_string()]),
        automation,
        false,
        false,
        false,
        acp_fork_source_session_id,
    )
}

fn cleanup_unregistered_agent(state: &Arc<AppState>, id: &str) {
    state.control_auth.revoke_agent(id);
    state.pending_fallbacks.lock().unwrap().remove(id);
    state.pending_inputs.lock().unwrap().remove(id);
    state.agents.clear_automation(id);
    if let Err(e) = state.agents.kill(id) {
        warn!(agent_id = id, error = %e, "failed to stop agent after registration error");
    }
    let _ = state.store.agent_status(id, "exited");
    let _ = state.store.bot_run_launch_aborted(id);
}

#[allow(clippy::too_many_arguments)]
fn spawn_agent_inner(
    state: &Arc<AppState>,
    existing_id: Option<&str>,
    preallocated_id: Option<&str>,
    name: &str,
    command: &str,
    cwd: &str,
    workspace_id: Option<&str>,
    permission: &str,
    board_id: Option<&str>,
    account_id: Option<&str>,
    initial_input: Option<&str>,
    bot_task_id: Option<&str>,
    chain_override: Option<Vec<String>>,
    automation: Option<(u64, bool)>,
    bot_reservation_trusted: bool,
    plan_launch: bool,
    restore_provider_session: bool,
    acp_fork_source_session_id: Option<&str>,
) -> Result<(String, Option<String>, RegistrationGate)> {
    // Bot reservations are operator-owned launch state. Even if an
    // untrusted caller smuggles a reservation id into a lower layer, it is
    // discarded here before privacy classification, persistence or fallback.
    let bot_task_id = if bot_reservation_trusted {
        bot_task_id
    } else {
        None
    };
    let (out_tx, mut out_rx) = mpsc::channel::<(String, Vec<u8>)>(256);
    let (exit_tx, mut raw_exit_rx) = mpsc::unbounded_channel::<String>();
    // Timestamp exits before the registration gate. The gate can rightly
    // delay processing while SQLite/pty registration finishes, but that
    // transport delay must not make an immediate CLI death look old enough
    // to skip chain fallback.
    let (timed_exit_tx, mut exit_rx) = mpsc::unbounded_channel::<(String, std::time::Instant)>();
    tokio::spawn(async move {
        while let Some(id) = raw_exit_rx.recv().await {
            if timed_exit_tx.send((id, std::time::Instant::now())).is_err() {
                break;
            }
        }
    });
    // The exit watcher waits on this gate before processing any exit —
    // the PTY reader can report a death before spawn even returns, and
    // without the gate that exit would be handled with fallback state,
    // automation metadata, or delegation tickets not yet registered.
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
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
        while let Some((id, exited_at)) = exit_rx.recv().await {
            let mut fallback_started = false;
            // Chain fallback: a PTY dying within seconds of launch never gave
            // the user a working agent — retry the next CLI with the same
            // parameters and announce the replacement.
            let bot_cancelled = match store2.bot_run_finish_cancelled_agent(&id) {
                Ok(cancelled) => cancelled,
                Err(error) => {
                    warn!(agent_id = %id, %error, "could not reconcile cancelled bot execution");
                    false
                }
            };
            let fb = state_fb.pending_fallbacks.lock().unwrap().remove(&id);
            let startup_plan_failure = fb.as_ref().is_some_and(|fb| {
                fb.plan_launch
                    && exited_at.saturating_duration_since(fb.spawned_at)
                        < std::time::Duration::from_secs(5)
            });
            if let Some(fb) = fb.filter(|_| !bot_cancelled) {
                if exited_at.saturating_duration_since(fb.spawned_at)
                    < std::time::Duration::from_secs(5)
                    && !fb.remaining.is_empty()
                    && agents3
                        .scrollback(&id)
                        .and_then(|bytes| {
                            canvas_result_line_for(
                                agents3.cli_kind(&id),
                                &String::from_utf8_lossy(&bytes),
                            )
                        })
                        .is_none()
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
                        fb.bot_task_id.as_deref(),
                        // The replacement's chain is what remained — never
                        // recomputed, so a fully-dead chain ends instead of
                        // looping through the same failing CLIs forever.
                        Some(fb.remaining.clone()),
                        // Automation guardrails ride the fallback state —
                        // the replacement keeps the original's idle alert
                        // and approval policy instead of losing them with
                        // the dead agent's id.
                        fb.automation,
                        fb.allow_bot_linkage,
                        fb.plan_launch,
                    ) {
                        fallback_started = true;
                        if let Some(text) = fb.initial_input.clone() {
                            let st4 = state_fb.clone();
                            let target = new_id.clone();
                            tokio::spawn(async move {
                                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                                // gated_write, not raw input: a supervised
                                // automation that falls back keeps its
                                // approval gate on the replacement too.
                                if st4.agents.is_acp(&target) {
                                    let _ = st4.agents.write_prompt(&target, &text, None);
                                } else {
                                    let mut data = text.into_bytes();
                                    data.push(b'\r');
                                    gated_write(&st4, &target, &data);
                                }
                            });
                        }
                        // A delegation awaiting this child's result moves to
                        // the replacement — otherwise the original exit marks
                        // the ticket failed and the parent's result is lost.
                        // The lock guard must drop before re-locking — an
                        // if-let keeps the first guard alive through its
                        // body and std::sync::Mutex is not reentrant.
                        let moved_edges = store2
                            .reassign_open_delegations(&id, &new_id)
                            .unwrap_or_default();
                        for edge_id in &moved_edges {
                            let _ = ev2.send(Event::Control(ServerMsg::DelegationReassigned {
                                edge_id: edge_id.clone(),
                                previous_to: id.clone(),
                                to: new_id.clone(),
                            }));
                        }
                        if let Err(error) = store2.automation_reassign_agent(&id, &new_id) {
                            warn!(%error, from = %id, to = %new_id, "could not move automation run to fallback agent");
                        }
                        match store2.reassign_plan_tasks_agent(&id, &new_id, "system") {
                            Ok(moved) => {
                                let boards: std::collections::BTreeSet<String> =
                                    moved.into_iter().map(|(_, board_id)| board_id).collect();
                                for board_id in boards {
                                    if let Some(event) =
                                        canvasd::plan_launch::plan_tasks_changed_event(
                                            &store2, &board_id,
                                        )
                                    {
                                        let _ = ev2.send(Event::Control(event));
                                    }
                                }
                            }
                            Err(error) => {
                                warn!(%error, from = %id, to = %new_id, "could not move plan task assignments to fallback agent");
                            }
                        }
                        let edge = state_fb.pending_results.lock().unwrap().remove(&id);
                        if let Some(edge) = edge {
                            // The replacement may have exited in the microseconds
                            // since spawn — its exit runs on a different watcher,
                            // so a ticket keyed to it would strand in flight.
                            // Already dead: fail the ticket now instead.
                            let replacement_live = state_fb
                                .agents
                                .statuses()
                                .iter()
                                .any(|(aid, st)| aid == &new_id && *st != "exited");
                            if replacement_live {
                                state_fb
                                    .pending_results
                                    .lock()
                                    .unwrap()
                                    .insert(new_id.clone(), edge);
                            } else {
                                let _ = store2.delegation_failed(&edge, 0);
                                let _ = ev2.send(Event::Control(ServerMsg::DelegationFailed {
                                    edge_id: edge,
                                }));
                            }
                        }
                        // Registration for the replacement is complete
                        // (fallback state inside spawn_agent, ticket transfer
                        // above) — release its exit watcher.
                        let _ = new_ready.send(());
                        let wt = state_fb
                            .agents
                            .worktree(&new_id)
                            .map(|p| p.to_string_lossy().to_string());
                        let private = agent_is_private(&state_fb, &new_id);
                        let _ = state_fb.events.send(Event::Control(ServerMsg::Spawned {
                            private,
                            agent_id: new_id,
                            name: fb_nm,
                            command: fb_cmd,
                            permission: fb.permission.clone(),
                            workspace_id: fb.workspace_id.clone(),
                            board_id: new_board.or(fb.board_id.clone()),
                            fallback_from: Some(command_cli(&fb.command).to_string()),
                            worktree: wt,
                            session: None,
                        }));
                    }
                }
            }
            if startup_plan_failure && !fallback_started {
                match store2.release_plan_tasks_agent(&id, "system", "worker exited during startup")
                {
                    Ok(moved) => {
                        let boards: std::collections::BTreeSet<String> =
                            moved.into_iter().map(|(_, board_id)| board_id).collect();
                        for board_id in boards {
                            if let Some(event) =
                                canvasd::plan_launch::plan_tasks_changed_event(&store2, &board_id)
                            {
                                let _ = ev2.send(Event::Control(event));
                            }
                        }
                    }
                    Err(error) => {
                        warn!(%error, agent_id = %id, "could not release plan tasks after startup failure");
                    }
                }
            }
            // A shell can start successfully while the requested CLI is
            // missing. That failure only appears in the PTY transcript, so
            // without this check the UI reports the process as ordinary
            // "done". If a fallback is already running, let its own exit
            // decide whether the chain ultimately failed.
            let mut startup_error = None;
            if !fallback_started {
                if let Some(output) = agents3.scrollback(&id) {
                    if let Some(message) = canvasd::agent::shell_startup_failure(&output) {
                        startup_error = Some(message.clone());
                        let _ = ev2.send(Event::Control(ServerMsg::Error {
                            agent_id: Some(id.clone()),
                            message,
                        }));
                    }
                }
            }
            let replacement_live = agents3.is_alive(&id);
            if !replacement_live {
                if !fallback_started {
                    let _ = store2.automation_run_agent_exited(&id);
                }
                let _ = store2.bot_run_agent_exited(&id, startup_error.as_deref());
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
            state_fb
                .control_auth
                .revoke_agent_exiting_at(&id, exited_at);
            // Final result scan: a fast child may print CANVAS_RESULT and
            // exit inside the same second — before the ticker runs. The
            // transcript on disk still has the line.
            if let Some(edge_id) = pending.lock().unwrap().remove(&id) {
                let cli = agents3.cli_kind(&id);
                let summary = agents3
                    .scrollback(&id)
                    .map(|b| String::from_utf8_lossy(&b).to_string())
                    .and_then(|t| canvas_result_line_for(cli, &t))
                    .map(|s| s.trim().to_string());
                // Files the child left dirty in its worktree — kept on
                // the ticket for the failed path too.
                let files = store2
                    .agent_worktree_abs(&id, &repo_root2)
                    .ok()
                    .flatten()
                    .map(|w| dirty_file_count(&w))
                    .unwrap_or(0);
                if let Some(summary) = summary {
                    let _ = store2.delegation_resolved(&edge_id, &summary, files);
                    let _ = ev2.send(Event::Control(ServerMsg::Result {
                        edge_id,
                        summary,
                        files,
                    }));
                } else {
                    // Exited without a result: close the ticket so the
                    // board stops showing it as in flight.
                    let _ = store2.delegation_failed(&edge_id, files);
                    let _ = ev2.send(Event::Control(ServerMsg::DelegationFailed { edge_id }));
                }
            }
            let _ = ev2.send(Event::Control(ServerMsg::Status {
                agent_id: id,
                status: AgentStatus::Exited,
                source: canvasd::protocol::StatusSource::Process,
            }));
        }
    });

    let repo_root = if let Some(existing_id) = existing_id {
        // Respawn must reopen the durable worktree the agent already used.
        // Workspace membership can intentionally be gone by then; resolving
        // from the request would create a fresh checkout in the board repo.
        state.store.agent_repo_root(existing_id, &state.repo_root)?
    } else {
        match workspace_id {
            Some(workspace) => PathBuf::from(
                state
                    .store
                    .workspace_repo(workspace)?
                    .ok_or_else(|| anyhow!("workspace no longer exists"))?,
            ),
            None => state.repo_root.clone(),
        }
    };
    // Board: explicit, else the workspace's board, else 'main'. Resolve it
    // before launch because bot reservations are keyed by board and the first
    // PTY byte must already carry the right privacy class.
    let board = board_id
        .map(|b| b.to_string())
        .or_else(|| workspace_id.and_then(|w| state.store.workspace_board(w).ok().flatten()));
    let private = (bot_task_id.is_some() && bot_reservation_trusted)
        || (bot_reservation_trusted
            && state
                .store
                .bot_run_reserved(board.as_deref(), name)
                .unwrap_or(false))
        || existing_id
            .or(preallocated_id)
            .map(|id| state.store.bot_run_has_agent(id).unwrap_or(false))
            .unwrap_or(false);
    let ev = state.events.clone();
    tokio::spawn(async move {
        while let Some((id, bytes)) = out_rx.recv().await {
            let _ = ev.send(Event::PtyOutput(id, bytes, private));
        }
    });
    // Named account: give the CLI its own config dir so several sign-ins
    // of the same agent coexist (e.g. two Codex accounts side by side). A
    // referenced account that disappeared must fail closed; silently launching
    // the CLI's default account would violate the operator's selection.
    let account = match account_id {
        Some(id) => Some(
            state
                .store
                .account_record(id)?
                .ok_or_else(|| anyhow!("account no longer exists"))?,
        ),
        None => None,
    };
    let pty_env: Vec<(String, String)> = account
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
    let generated_acp_id = if existing_id.is_none()
        && preallocated_id.is_none()
        && prepared_session
            .as_ref()
            .is_some_and(|prepared| prepared.descriptor.provider == "acp")
    {
        Some(canvasd::agent::new_agent_id())
    } else {
        None
    };
    let preallocated_id = preallocated_id.or(generated_acp_id.as_deref());
    let launch_command = prepared_session
        .as_ref()
        .map(|prepared| prepared.launch_command.as_str())
        .unwrap_or(command);
    let chain = chain_override.unwrap_or_else(|| {
        if account_id.is_some() || canvasd::cli_session::explicit_model(command).is_some() {
            let cli = command_cli(command);
            if cli.is_empty() {
                Vec::new()
            } else {
                vec![cli.to_string()]
            }
        } else {
            chain_for(state, workspace_id, command_cli(command))
        }
    });
    let acp_session_id = if restore_provider_session {
        existing_id
            .and_then(|id| state.store.agent_session(id).ok().flatten())
            .and_then(|session| canvasd::cli_session::acp_restore_session_id(Some(&session)))
    } else {
        None
    };
    if let Some(prepared) = prepared_session
        .as_ref()
        .filter(|prepared| prepared.descriptor.provider == "acp")
    {
        let session_agent_id =
            preallocated_id.expect("ACP initial spawns always have a preallocated agent identity");
        state
            .store
            .set_agent_session(session_agent_id, &prepared.descriptor)
            .map_err(|error| {
                anyhow!("failed to persist ACP provider session before launch: {error}")
            })?;
    }
    let mut remaining: Vec<String> = chain.iter().skip(1).cloned().collect();
    let mut cmd_attempt = launch_command.to_string();
    let id = loop {
        let spawn_result = if let Some(existing_id) = existing_id {
            state.agents.spawn_with_id_and_acp_session(
                existing_id,
                name,
                &cmd_attempt,
                cwd,
                &repo_root,
                permission,
                out_tx.clone(),
                exit_tx.clone(),
                &pty_env,
                acp_session_id.clone(),
                None,
            )
        } else if let Some(preallocated_id) = preallocated_id {
            state.agents.spawn_with_id_and_acp_session(
                preallocated_id,
                name,
                &cmd_attempt,
                cwd,
                &repo_root,
                permission,
                out_tx.clone(),
                exit_tx.clone(),
                &pty_env,
                None,
                acp_fork_source_session_id.map(str::to_string),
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
                if prepared_session
                    .as_ref()
                    .is_some_and(|prepared| prepared.descriptor.provider == "acp")
                {
                    if let Some(session_agent_id) = preallocated_id {
                        let _ = state.store.clear_unclassified_acp_session(session_agent_id);
                    }
                }
                return Err(e);
            }
        }
    };
    if private {
        state
            .private_agents
            .lock()
            .unwrap()
            .insert(id.clone(), true);
    }
    // Automation guardrails attach here — inside the spawn, before the
    // registration gate fires — so even a PTY dying in the meantime is
    // handled with the policy in place, and the fallback state carries it
    // to any replacement.
    if let Some((idle_secs, deny)) = automation {
        state.agents.set_automation(&id, idle_secs, deny);
    }
    if !remaining.is_empty() || plan_launch {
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
                bot_task_id: bot_task_id.map(str::to_string),
                allow_bot_linkage: bot_reservation_trusted,
                plan_launch,
            },
        );
    }
    // The Spawned announcement carries the command that actually launched,
    // which may be a fallback substitute of the requested one. Provider
    // metadata belongs only to that same CLI: a fallback replacement must not
    // inherit the original provider's session descriptor.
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
    let persist_result = if existing_id.is_some() {
        state.store.agent_restarted(&id)
    } else {
        state.store.agent_spawned_in_repo_with_bot_task(
            &id,
            name,
            command,
            &format!(".canvas-worktrees/{id}"),
            workspace_id,
            permission,
            board.as_deref(),
            account_id,
            bot_task_id,
            bot_reservation_trusted,
            Some(&repo_root),
        )
    };
    if let Err(e) = persist_result {
        cleanup_unregistered_agent(state, &id);
        return Err(anyhow!(
            "failed to persist agent before announcing spawn: {e}"
        ));
    }
    if session_matches_provider {
        if let Some(prepared) = prepared_session
            .as_ref()
            .filter(|prepared| prepared.descriptor.provider != "acp")
        {
            if let Err(e) = state.store.set_agent_session(&id, &prepared.descriptor) {
                cleanup_unregistered_agent(state, &id);
                return Err(anyhow!(
                    "failed to persist provider session before announcing spawn: {e}"
                ));
            }
        }
    }
    if let Err(error) = state.store.ensure_agent_thread(&id) {
        warn!(error = %error, agent_id = %id, "failed to ensure durable conversation thread");
    }
    if let Some(text) = initial_input {
        if let Err(error) = state.store.append_thread_event(
            &id,
            "system_input",
            "canvas",
            text,
            None,
            serde_json::json!({ "transport": "initial_input" }),
        ) {
            warn!(error = %error, agent_id = %id, "failed to record initial thread input");
        } else {
            let _ = state.events.send(Event::Control(ServerMsg::ThreadChanged {
                agent_id: id.clone(),
            }));
        }
    }
    Ok((id, board, ready_tx))
}

/// Re-launch an exited agent in place: same id, same worktree, same
/// command — the durable-session answer to a daemon restart, and the
/// generic counterpart to provider-aware resume: it restarts ANY
/// command, not just the CLIs `cli_session` knows. Respawn is the
/// fallback for when the detached shim is gone too — a reattached
/// shell never reaches this path.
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
        None,
        &name,
        &command,
        &spawn_rel,
        workspace_id.as_deref(),
        &permission,
        board_id.as_deref(),
        account_id.as_deref(),
        None,
        None,
        Some(vec![command.clone()]),
        None,
        false,
        false,
        true,
        None,
    )?;
    canvasd::control::restore_automation_guardrail(&state.store, &state.agents, &id);
    let _ = state.store.bot_run_agent_restarted(&id);
    // A reused id keeps stale match-edge state: clear every `*:{id}` flag
    // so a trigger printed by the new process can fire again.
    {
        let mut seen = state.match_seen.lock().unwrap();
        let suffix = format!(":{id}");
        seen.retain(|k, _| !k.ends_with(&suffix));
    }
    // Registration is complete — release the exit watcher.
    let _ = ready.send(());
    let private = agent_is_private(state, &id);
    let _ = state.events.send(Event::Control(ServerMsg::Spawned {
        private,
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
            let private = agent_is_private(state, &id);
            let _ = state
                .events
                .send(Event::PtyOutput(id.clone(), bytes, private));
        }
    }
    let _ = state.events.send(Event::Control(ServerMsg::Status {
        agent_id: id,
        status: AgentStatus::Idle,
        source: crate::protocol::StatusSource::Process,
    }));
    Ok(())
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

#[derive(Clone, Debug, PartialEq, Eq)]
enum ClientPrincipal {
    Operator,
    Observer,
    Agent(String),
}

impl ClientPrincipal {
    fn from_scope(scope: TokenScope) -> Self {
        match scope {
            TokenScope::Operator => Self::Operator,
            TokenScope::Observer => Self::Observer,
        }
    }

    fn scope(&self) -> TokenScope {
        match self {
            Self::Operator | Self::Agent(_) => TokenScope::Operator,
            Self::Observer => TokenScope::Observer,
        }
    }

    fn is_observer_slot(&self) -> bool {
        !matches!(self, Self::Operator)
    }

    fn hides_private_terminal_data(&self) -> bool {
        !matches!(self, Self::Operator)
    }
}

fn resolve_principal(state: &AppState, token: &str) -> Option<ClientPrincipal> {
    if let Some(identity) = state.control_auth.identity(token) {
        return Some(match identity {
            ControlIdentity::Operator => ClientPrincipal::Operator,
            ControlIdentity::Agent(agent_id) => ClientPrincipal::Agent(agent_id),
        });
    }
    resolve_scope(state, token).map(ClientPrincipal::from_scope)
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(q): Query<WsQuery>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    // Preferred clients authenticate with an `authenticate` control frame
    // after the upgrade. `?token=` remains accepted for one release so older
    // canvasctl/tests/native shells do not break, but it is no longer the
    // documented bootstrap path.
    let mut preauth_slot = None;
    let preauthenticated = match q.token {
        Some(token) => {
            let Some(principal) = resolve_principal(&state, &token) else {
                return (StatusCode::UNAUTHORIZED, "invalid session token").into_response();
            };
            // The cap bounds non-operator clients only: a flood of observer
            // or agent sockets must never lock the operator out of their own board.
            let slot = if principal.is_observer_slot() {
                let Some(slot) = try_acquire_ws_slot(&state) else {
                    return (
                        StatusCode::SERVICE_UNAVAILABLE,
                        "too many websocket clients",
                    )
                        .into_response();
                };
                Some(slot)
            } else {
                None
            };
            Some((principal, token, slot))
        }
        None => {
            let Some(slot) = try_acquire_preauth_ws_slot(&state) else {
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
        .on_upgrade(move |socket| handle_socket(socket, state, preauthenticated, preauth_slot))
}

/// Read the first-frame bootstrap credential. Anything else — binary PTY
/// input, a board mutation, a malformed frame — closes before any board state
/// or live event crosses the socket.
async fn read_bootstrap_token(socket: &mut WebSocket) -> Option<String> {
    let msg = match tokio::time::timeout(Duration::from_secs(10), socket.recv()).await {
        Ok(Some(Ok(msg))) => msg,
        _ => return None,
    };
    let token = match msg {
        Message::Text(text) => match serde_json::from_str::<ClientMsg>(&text) {
            Ok(ClientMsg::Authenticate { token }) => token,
            _ => {
                close_rate_limited_socket(socket, "first control frame must authenticate").await;
                return None;
            }
        },
        Message::Close(_) => return None,
        _ => {
            close_rate_limited_socket(socket, "first control frame must authenticate").await;
            return None;
        }
    };
    Some(token)
}

async fn wait_for_agent_registration(state: &Arc<AppState>, agent_id: &str) -> bool {
    let deadline = Instant::now() + Duration::from_secs(1);
    while state.store.agent_record(agent_id).ok().flatten().is_none() {
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    true
}

async fn handle_socket(
    mut socket: WebSocket,
    state: Arc<AppState>,
    preauthenticated: Option<(ClientPrincipal, String, Option<WsClientGuard>)>,
    preauth_slot: Option<WsClientGuard>,
) {
    let (mut principal, token, _slot) = match preauthenticated {
        Some(authenticated) => authenticated,
        None => {
            // Hold the unauthenticated slot until the credential resolves;
            // it must not become a third counted socket for the life of an
            // observer connection, nor count against operators after auth.
            let _preauth_slot = preauth_slot;
            let Some(token) = read_bootstrap_token(&mut socket).await else {
                return;
            };
            let Some(principal) = resolve_principal(&state, &token) else {
                close_rate_limited_socket(&mut socket, "invalid session token").await;
                return;
            };
            drop(_preauth_slot);
            let slot = if principal.is_observer_slot() {
                let Some(slot) = try_acquire_ws_slot(&state) else {
                    close_rate_limited_socket(&mut socket, "too many websocket clients").await;
                    return;
                };
                Some(slot)
            } else {
                None
            };
            (principal, token, slot)
        }
    };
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
        Ok(mut snapshot) => {
            if let ServerMsg::Snapshot { features, .. } = &mut snapshot {
                features.push("connectors_slack_post".to_string());
                features.push("connectors_slack_grant_delete".to_string());
            }
            if let ServerMsg::Snapshot { acp_approvals, .. } = &mut snapshot {
                if !matches!(principal, ClientPrincipal::Operator) {
                    for request in acp_approvals.iter_mut() {
                        request.detail = None;
                    }
                }
            }
            if principal.hides_private_terminal_data() {
                if let ServerMsg::Snapshot {
                    approvals,
                    acp_approvals,
                    artifacts,
                    delegations,
                    ..
                } = &mut snapshot
                {
                    approvals.retain(|agent_id, _| !agent_is_private(&state, agent_id));
                    acp_approvals.retain(|request| !agent_is_private(&state, &request.agent_id));
                    artifacts.retain(|artifact| {
                        artifact
                            .agent_id
                            .as_deref()
                            .map(|agent_id| !agent_is_private(&state, agent_id))
                            .unwrap_or(true)
                    });
                    delegations.retain(|edge| {
                        !agent_is_private(&state, &edge.from) && !agent_is_private(&state, &edge.to)
                    });
                }
            }
            if !matches!(principal, ClientPrincipal::Operator) {
                if let ServerMsg::Snapshot { threads, .. } = &mut snapshot {
                    threads.clear();
                }
            }
            if let ClientPrincipal::Agent(caller) = &principal {
                if let ServerMsg::Snapshot { plan_tasks, .. } = &mut snapshot {
                    filter_plan_tasks_for_agent(&state.store, caller, plan_tasks);
                }
            }
            #[derive(serde::Serialize)]
            struct SocketSnapshot {
                #[serde(flatten)]
                snapshot: ServerMsg,
                bot_access: bool,
            }
            let snapshot = SocketSnapshot {
                snapshot,
                bot_access: matches!(principal, ClientPrincipal::Operator),
            };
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
        if matches!(principal, ClientPrincipal::Agent(_))
            || (principal.hides_private_terminal_data() && agent_is_private(&state, &id))
        {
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
    // Agents from earlier daemon runs no longer exist in AgentManager,
    // but their persisted transcript is still the terminal history the
    // board snapshot advertises. Replay those buffers too so a restored
    // terminal does not open as a blank pane after app restart.
    for (id, ..) in state.store.agents_snapshot().unwrap_or_default() {
        if replayed.contains(&id)
            || matches!(principal, ClientPrincipal::Agent(_))
            || (principal.hides_private_terminal_data() && agent_is_private(&state, &id))
        {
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
    // Correlated RPC replies are small but safety-relevant. Keep them off the
    // PTY/broadcast queue so a terminal output burst cannot crowd out a spawn
    // failure or controlled-capture error before the operator ever sees it.
    let (direct_tx, mut direct_rx) = mpsc::channel::<Message>(256);
    let direct_control = handlers::agents::DirectControlTx::new(direct_tx);
    let writer_state = state.clone();
    let writer_principal = principal.clone();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                // A private profile must never be delivered by the shared event stream.
                Ok(Event::Control(ServerMsg::Bots { .. })) => continue,
                Ok(Event::Control(mut msg)) => {
                    if !matches!(writer_principal, ClientPrincipal::Operator) {
                        if let ServerMsg::AcpPermissionNeeded { request } = &mut msg {
                            request.detail = None;
                        }
                    }
                    // Connector replies are requester-oriented and can carry
                    // workspace/account metadata. Operators receive them;
                    // observers never do; agents receive only the result for
                    // the Slack post they themselves requested.
                    let connector_event = matches!(
                        msg,
                        ServerMsg::ConnectorListResult { .. }
                            | ServerMsg::SlackConnectResult { .. }
                            | ServerMsg::ConnectorGrantResult { .. }
                            | ServerMsg::SlackPostResult { .. }
                    );
                    if connector_event {
                        let visible = match &writer_principal {
                            ClientPrincipal::Operator => true,
                            ClientPrincipal::Observer => false,
                            ClientPrincipal::Agent(caller) => match &msg {
                                ServerMsg::SlackPostResult { agent_id, .. } => {
                                    agent_id.as_deref() == Some(caller.as_str())
                                }
                                _ => false,
                            },
                        };
                        if !visible {
                            continue;
                        }
                    }
                    // Agents cannot request repository files, and operator
                    // file-editor replies are requester-oriented content rather
                    // than board state. Keep those contents off agent sockets.
                    if matches!(writer_principal, ClientPrincipal::Agent(_))
                        && matches!(
                            msg,
                            ServerMsg::RepoFile { .. }
                                | ServerMsg::VaultFile { .. }
                                | ServerMsg::VaultReadResult { .. }
                                | ServerMsg::VaultPeeked { .. }
                                | ServerMsg::VaultAssetData { .. }
                                | ServerMsg::VaultHits { .. }
                        )
                    {
                        continue;
                    }
                    if writer_principal.hides_private_terminal_data() {
                        let private_terminal_event = match &msg {
                            ServerMsg::Activity { agent_id, .. }
                            | ServerMsg::NeedsApproval { agent_id, .. }
                            | ServerMsg::AcpPermissionResolved { agent_id, .. }
                            | ServerMsg::AcpPermissionDecisionFailed { agent_id, .. } => {
                                agent_is_private(&writer_state, agent_id)
                            }
                            ServerMsg::AcpPermissionNeeded { request } => {
                                agent_is_private(&writer_state, &request.agent_id)
                            }
                            ServerMsg::ArtifactCreated { artifact } => artifact
                                .agent_id
                                .as_deref()
                                .map(|agent_id| {
                                    let own_artifact = matches!(
                                        &writer_principal,
                                        ClientPrincipal::Agent(caller) if caller == agent_id
                                    );
                                    agent_is_private(&writer_state, agent_id) && !own_artifact
                                })
                                .unwrap_or(false),
                            ServerMsg::Delegation { from, to, .. } => {
                                let own_delegation = matches!(
                                    &writer_principal,
                                    ClientPrincipal::Agent(caller) if caller == from || caller == to
                                );
                                (agent_is_private(&writer_state, from)
                                    || agent_is_private(&writer_state, to))
                                    && !own_delegation
                            }
                            ServerMsg::Result { edge_id, .. }
                            | ServerMsg::DelegationFailed { edge_id } => writer_state
                                .store
                                .delegation_involves_private_agent(edge_id)
                                .unwrap_or(false),
                            _ => false,
                        };
                        if private_terminal_event {
                            continue;
                        }
                    }
                    if let (
                        ClientPrincipal::Agent(caller),
                        ServerMsg::PlanTasksChanged { tasks, .. },
                    ) = (&writer_principal, &mut msg)
                    {
                        filter_plan_tasks_for_agent(&writer_state.store, caller, tasks);
                        if tasks.is_empty() {
                            continue;
                        }
                    }
                    if matches!(
                        msg,
                        ServerMsg::ThreadChanged { .. }
                            | ServerMsg::SessionUpdated { .. }
                            | ServerMsg::BotsChanged { .. }
                    ) && !matches!(writer_principal, ClientPrincipal::Operator)
                    {
                        continue;
                    }
                    let Ok(text) = serde_json::to_string(&msg) else {
                        continue;
                    };
                    if out_tx.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                Ok(Event::PtyOutput(id, bytes, private)) => {
                    if matches!(writer_principal, ClientPrincipal::Agent(_))
                        || (writer_principal.hides_private_terminal_data() && private)
                    {
                        continue;
                    }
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
            biased;
            direct = direct_rx.recv() => match direct {
                Some(msg) => {
                    if socket.send(msg).await.is_err() {
                        break;
                    }
                }
                None => break,
            },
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
                if resolve_principal(&state, &token).is_none() {
                    close_rate_limited_socket(&mut socket, "session token is no longer valid").await;
                    break;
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
                    // Credentials are revocation-checked before every frame,
                    // not only on the periodic timer: an exited agent must not
                    // keep mutating the board through an already-open socket.
                    match resolve_principal(&state, &token) {
                        Some(resolved) => principal = resolved,
                        None => {
                            close_rate_limited_socket(&mut socket, "session token is no longer valid").await;
                            break;
                        }
                    }
                    match msg {
                Message::Text(text) => {
                    if !state.ws_ingress.allow_control(text.len()) {
                        close_rate_limited_socket(&mut socket, "control input rate exceeded").await;
                        break;
                    }
                    // A PTY can boot fast enough to call canvasctl before the
                    // spawner commits its SQLite row. Wait for that registration
                    // instead of weakening parent/account/privacy checks: the row
                    // is written synchronously moments after process launch and
                    // is the metadata that makes the command unambiguous.
                    if let ClientPrincipal::Agent(caller) = &principal {
                        wait_for_agent_registration(&state, caller).await;
                        // The wait can outlive a fast-exiting shell. Revalidate
                        // after it as well as before it so the revoked credential
                        // never gets one final mutation through.
                        match resolve_principal(&state, &token) {
                            Some(resolved) => principal = resolved,
                            None => {
                                close_rate_limited_socket(&mut socket, "session token is no longer valid").await;
                                break;
                            }
                        }
                    }
                    // RPC results belong to the requester, even when two clients
                    // happen to choose the same request ID.
                    let direct = std::cell::RefCell::new(Vec::new());
                    handle_client_msg_scoped(&text, &state, &|msg| {
                        if matches!(msg,ServerMsg::Bots{..}|ServerMsg::PlanTasks{..}|ServerMsg::TaskBranches{..}|ServerMsg::ConnectorListResult{..}|ServerMsg::SlackConnectResult{..}|ServerMsg::ConnectorGrantResult{..}|ServerMsg::SlackPostResult{..}|ServerMsg::Error{..}|ServerMsg::SpawnFailed{..}|ServerMsg::SessionDigest{..}|ServerMsg::StudioDocMd{..}|ServerMsg::CoordinatorInputResult{..}|ServerMsg::ThreadEvents{..}|ServerMsg::ThreadCleared{..}|ServerMsg::DelegationRejected{..}|ServerMsg::DelegationAlreadyAccepted{..}|ServerMsg::DelegationDispatchUncertain{..}|ServerMsg::WebPreviewCaptureResult{..}) {
                            if let Ok(json)=serde_json::to_string(&msg) {
                                direct.borrow_mut().push(Message::Text(json.into()));
                            }
                        } else {
                            let _ = state.events.send(Event::Control(msg));
                        }
                    }, principal.clone(), Some(direct_control.clone()));
                    for reply in direct.into_inner() {
                        if socket.send(reply).await.is_err() {return;}
                    }
                }
                Message::Binary(frame) => {
                    if !state.ws_ingress.allow_pty(frame.len()) {
                        close_rate_limited_socket(&mut socket, "terminal input rate exceeded").await;
                        break;
                    }
                    if matches!(principal, ClientPrincipal::Observer | ClientPrincipal::Agent(_)) {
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

#[cfg(test)]
mod vault_mutation_ack_tests {
    use super::ServerMsg;
    use crate::handlers::vault::finish_vault_mutation;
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
    handle_client_msg_scoped(text, state, send_control, ClientPrincipal::Operator, None);
}

fn handle_client_msg_scoped(
    text: &str,
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    principal: ClientPrincipal,
    direct_control: Option<handlers::agents::DirectControlTx>,
) {
    let mut msg: ClientMsg = match serde_json::from_str(text) {
        Ok(m) => m,
        Err(e) => {
            send_control(ServerMsg::Error {
                agent_id: None,
                message: format!("bad message: {e}"),
            });
            return;
        }
    };
    let scope = principal.scope();

    if let ClientPrincipal::Agent(caller) = &principal {
        let allowed = matches!(
            msg,
            ClientMsg::SpawnAgent { .. }
                | ClientMsg::Delegate { .. }
                | ClientMsg::ArtifactCreate { .. }
                | ClientMsg::SlackPost { .. }
                | ClientMsg::PlanTasks { .. }
        );
        if !allowed {
            send_control(ServerMsg::Error {
                agent_id: None,
                message: "control command requires operator identity".into(),
            });
            return;
        }

        let Some(parent) = state.store.agent_record(caller).ok().flatten() else {
            send_control(ServerMsg::Error {
                agent_id: Some(caller.clone()),
                message: "authenticated agent is no longer registered".into(),
            });
            return;
        };
        let mut rejection: Option<String> = None;
        match &mut msg {
            ClientMsg::SpawnAgent {
                base_ref,
                permission,
                board_id,
                account_id,
                bot_task_id,
                plan_task_id,
                ..
            } => {
                let parent_board = parent.7.as_deref().unwrap_or("main");
                if plan_task_id.is_some() {
                    rejection = Some("plan task launches require operator identity".into());
                } else if base_ref.is_some() {
                    rejection = Some("spawn base refs require operator identity".into());
                } else if board_id.as_deref().is_some_and(|id| id != parent_board) {
                    rejection = Some("spawn board does not match the authenticated agent".into());
                } else if account_id
                    .as_deref()
                    .is_some_and(|id| Some(id) != parent.8.as_deref())
                {
                    rejection = Some("spawn account does not match the authenticated agent".into());
                } else {
                    *board_id = Some(parent_board.to_string());
                    if account_id.is_none() {
                        *account_id = parent.8.clone();
                    }
                    let requested = protocol::normalize_permission(permission.as_deref());
                    *permission = Some(
                        protocol::clamp_to_parent(requested, Some(parent.6.as_str())).to_string(),
                    );
                    // Bot reservations are operator-owned launch state, not a
                    // self-declared agent capability.
                    *bot_task_id = None;
                }
            }
            ClientMsg::Delegate {
                from,
                account_id,
                permission,
                board_id,
                ..
            } => {
                let parent_board = parent.7.as_deref().unwrap_or("main");
                if from != caller {
                    rejection =
                        Some("delegate parent does not match the authenticated agent".into());
                } else if board_id.as_deref().is_some_and(|id| id != parent_board) {
                    rejection =
                        Some("delegate board does not match the authenticated agent".into());
                } else if account_id
                    .as_deref()
                    .is_some_and(|id| Some(id) != parent.8.as_deref())
                {
                    rejection =
                        Some("delegate account does not match the authenticated agent".into());
                } else {
                    *board_id = Some(parent_board.to_string());
                    if account_id.is_none() {
                        *account_id = parent.8.clone();
                    }
                    let requested = protocol::normalize_permission(permission.as_deref());
                    *permission = Some(
                        protocol::clamp_to_parent(requested, Some(parent.6.as_str())).to_string(),
                    );
                }
            }
            ClientMsg::ArtifactCreate { agent_id, .. } => {
                if agent_id.as_deref().is_some_and(|id| id != caller) {
                    rejection =
                        Some("artifact agent does not match the authenticated agent".into());
                } else {
                    *agent_id = Some(caller.clone());
                }
            }
            ClientMsg::PlanTasks { request_id, action } => {
                match authorize_agent_plan_task(&state.store, caller, action.clone()) {
                    Ok(authorized) => *action = authorized,
                    Err(message) => {
                        send_control(ServerMsg::PlanTasks {
                            request_id: request_id.clone(),
                            agent_id: Some(caller.clone()),
                            data: None,
                            error: Some(message),
                        });
                        return;
                    }
                }
            }
            _ => {}
        }
        if let Some(message) = rejection {
            send_control(ServerMsg::Error {
                agent_id: Some(caller.clone()),
                message,
            });
            return;
        }
    }

    if scope == TokenScope::Observer && msg.is_mutation() {
        if let ClientMsg::CoordinatorInput(request) = msg {
            send_control(
                canvasd::protocol::CoordinatorInputReceipt::rejected(OBSERVER_READ_ONLY)
                    .for_request(request),
            );
        } else {
            send_control(ServerMsg::Error {
                agent_id: None,
                message: OBSERVER_READ_ONLY.into(),
            });
        }
        return;
    }
    if let ClientMsg::ThreadEventsRead {
        request_id,
        agent_id,
        ..
    } = &msg
    {
        if !matches!(principal, ClientPrincipal::Operator) {
            send_control(ServerMsg::ThreadEvents {
                request_id: request_id.clone(),
                agent_id: agent_id.clone(),
                data: None,
                error: Some("durable conversation threads are operator-only".into()),
            });
            return;
        }
    }
    if scope == TokenScope::Observer {
        if let ClientMsg::Transcript { agent_id } = &msg {
            if agent_is_private(state, agent_id) {
                send_control(ServerMsg::Error {
                    agent_id: Some(agent_id.clone()),
                    message: "private bot terminal transcripts are operator-only".into(),
                });
                return;
            }
        }
    }

    match msg {
        ClientMsg::Authenticate { .. } => {
            send_control(ServerMsg::Error {
                agent_id: None,
                message: "socket is already authenticated".into(),
            });
        }
        ClientMsg::CreateBoard { name } => {
            handlers::boards::handle_create_board(state, send_control, name)
        }
        ClientMsg::MoveToBoard { node_id, board_id } => {
            handlers::boards::handle_move_to_board(state, send_control, node_id, board_id)
        }
        ClientMsg::RenameNode { node_id, name } => {
            handlers::boards::handle_rename_node(state, send_control, node_id, name)
        }
        ClientMsg::SetPermission {
            agent_id,
            permission,
        } => handlers::agents::handle_set_permission(state, send_control, agent_id, permission),
        ClientMsg::RenameBoard { board_id, name } => {
            handlers::boards::handle_rename_board(state, send_control, board_id, name)
        }
        ClientMsg::DeleteBoard { board_id } => {
            handlers::boards::handle_delete_board(state, send_control, board_id)
        }
        ClientMsg::DeleteDelegation { edge_id } => {
            handlers::boards::handle_delete_delegation(state, send_control, edge_id)
        }
        ClientMsg::CreateWorkspace {
            name,
            repo,
            board_id,
        } => handlers::boards::handle_create_workspace(state, send_control, name, repo, board_id),
        ClientMsg::SetAgentChain {
            workspace_id,
            chain,
        } => handlers::boards::handle_set_agent_chain(state, send_control, workspace_id, chain),
        ClientMsg::Bots {
            request_id,
            board,
            action,
        } => {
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
                        &state.agents,
                        &*state.pending_fallbacks,
                        &board,
                        &execution_id,
                        send_control,
                    )
                }
                action => state
                    .store
                    .bot_action(&board, action)
                    .map_err(|error| error.to_string()),
            };
            let succeeded = result.is_ok();
            let (data, error) = match result {
                Ok(data) => (Some(data), None),
                Err(error) => (None, Some(error)),
            };
            send_control(ServerMsg::Bots {
                request_id,
                data,
                error,
            });
            if mutating && succeeded {
                send_control(ServerMsg::BotsChanged { board_id: board });
            }
        }
        ClientMsg::PlanTasks { request_id, action } => {
            let mutating = action.is_mutation();
            let actor = match &principal {
                ClientPrincipal::Agent(agent) => format!("agent:{agent}"),
                _ => "operator".to_string(),
            };
            let response_agent_id = match &principal {
                ClientPrincipal::Agent(agent) => Some(agent.clone()),
                _ => None,
            };
            let (data, error) = match state.store.plan_task_action(action, &actor) {
                Ok(mut data) => {
                    if let ClientPrincipal::Agent(caller) = &principal {
                        filter_plan_task_data_for_agent(&state.store, caller, &mut data);
                    }
                    (Some(data), None)
                }
                Err(error) => (None, Some(error.to_string())),
            };
            let changed = if mutating {
                data.as_ref()
                    .and_then(|data| plan_tasks_changed_event(&state.store, data))
            } else {
                None
            };
            let artifacts = data
                .as_ref()
                .map(|data| data.artifacts.clone())
                .unwrap_or_default();
            send_control(ServerMsg::PlanTasks {
                request_id,
                agent_id: response_agent_id,
                data,
                error,
            });
            for artifact in artifacts {
                send_control(ServerMsg::ArtifactCreated { artifact });
            }
            if let Some(event) = changed {
                send_control(event);
            }
        }
        ClientMsg::TaskBranches {
            request_id,
            workspace_id,
        } => {
            let result =
                canvasd::agent::task_root(&state.store, &state.repo_root, workspace_id.as_deref())
                    .and_then(|root| canvasd::agent::task_branches(&root));
            let (branches, error) = match result {
                Ok(branches) => (branches, None),
                Err(e) => (vec![], Some(e.to_string())),
            };
            send_control(ServerMsg::TaskBranches {
                request_id,
                branches,
                error,
            });
        }
        ClientMsg::ConnectorList {
            request_id,
            board_id,
        } => handlers::connectors::handle_connector_list(state, send_control, request_id, board_id),
        ClientMsg::SlackConnect {
            request_id,
            label,
            token,
            board_id,
        } => handlers::connectors::handle_slack_connect(state, request_id, label, token, board_id),
        ClientMsg::SlackDisconnect {
            request_id,
            connector_id,
            board_id,
        } => handlers::connectors::handle_slack_disconnect(
            state,
            send_control,
            request_id,
            connector_id,
            board_id,
        ),
        ClientMsg::SlackGrantCreate {
            request_id,
            connector_id,
            channel,
            holder_kind,
            holder_id,
            board_id,
            mode,
        } => handlers::connectors::handle_slack_grant_create(
            state,
            send_control,
            request_id,
            connector_id,
            channel,
            holder_kind,
            holder_id,
            board_id,
            mode,
        ),
        ClientMsg::SlackGrantSetEnabled {
            request_id,
            grant_id,
            enabled,
        } => handlers::connectors::handle_slack_grant_enabled(
            state,
            send_control,
            request_id,
            grant_id,
            enabled,
        ),
        ClientMsg::SlackGrantDelete {
            request_id,
            grant_id,
        } => handlers::connectors::handle_slack_grant_delete(
            state,
            send_control,
            request_id,
            grant_id,
        ),
        ClientMsg::SlackPost {
            request_id,
            connector_id,
            channel,
            text,
            board_id,
        } => handlers::connectors::handle_slack_post(
            state,
            send_control,
            &principal,
            request_id,
            connector_id,
            channel,
            text,
            board_id,
        ),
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
        } => handlers::agents::handle_spawn_agent(
            state,
            base_ref,
            send_control,
            direct_control.clone(),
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
            matches!(principal, ClientPrincipal::Operator),
        ),
        ClientMsg::ResumeAgent { agent_id } => {
            handlers::agents::handle_resume_agent(state, send_control, agent_id)
        }
        ClientMsg::FreshAgentSession { agent_id } => {
            handlers::agents::handle_fresh_agent_session(state, send_control, agent_id)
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
        } => handlers::agents::handle_delegate(
            state,
            send_control,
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
            matches!(principal, ClientPrincipal::Operator),
            direct_control.is_some(),
            direct_control.clone(),
        ),
        ClientMsg::PtyInput { agent_id, data } => {
            handlers::agents::handle_pty_input(state, send_control, agent_id, data)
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
            handlers::agents::handle_approve_input(state, send_control, agent_id)
        }
        ClientMsg::DenyInput { agent_id } => {
            handlers::agents::handle_deny_input(state, send_control, agent_id)
        }
        ClientMsg::DecideAcpPermission {
            agent_id,
            permission_id,
            option_id,
            kind,
        } => handlers::agents::handle_decide_acp_permission(
            state,
            send_control,
            agent_id,
            permission_id,
            option_id,
            kind,
        ),
        ClientMsg::CancelAcpPermission {
            agent_id,
            permission_id,
        } => handlers::agents::handle_cancel_acp_permission(
            state,
            send_control,
            agent_id,
            permission_id,
        ),
        ClientMsg::PtyResize {
            agent_id,
            cols,
            rows,
            request_id,
        } => handlers::agents::handle_pty_resize(
            state,
            send_control,
            agent_id,
            cols,
            rows,
            request_id,
        ),
        ClientMsg::ConfirmDestructive { agent_id, action } => {
            handlers::agents::handle_confirm_destructive(state, send_control, agent_id, action)
        }
        ClientMsg::KillAgent { agent_id } => {
            handlers::agents::handle_kill_agent(state, send_control, agent_id)
        }
        ClientMsg::MoveNode { agent_id, x, y } => {
            handlers::agents::handle_move_node(state, send_control, agent_id, x, y)
        }
        ClientMsg::CreateAccount { cli, label, env } => {
            handlers::agents::handle_create_account(state, send_control, cli, label, env)
        }
        ClientMsg::DeleteAccount { account_id } => {
            handlers::agents::handle_delete_account(state, send_control, account_id)
        }
        ClientMsg::CreateAutomation {
            name,
            prompt,
            command,
            workspace_id,
            permission,
            idle_secs,
            on_approval,
            interval_secs,
            account_id,
            model,
        } => handlers::automations::handle_create_automation(
            state,
            send_control,
            name,
            prompt,
            command,
            workspace_id,
            permission,
            idle_secs,
            on_approval,
            interval_secs,
            account_id,
            model,
        ),
        ClientMsg::RunAutomation { automation_id } => {
            handlers::automations::handle_run_automation(state, send_control, automation_id)
        }
        ClientMsg::DeleteAutomation { automation_id } => {
            handlers::automations::handle_delete_automation(state, send_control, automation_id)
        }
        ClientMsg::SetAutomationEnabled {
            automation_id,
            enabled,
        } => handlers::automations::handle_set_automation_enabled(
            state,
            send_control,
            automation_id,
            enabled,
        ),
        ClientMsg::CreateLoop {
            board_id,
            target,
            instruction,
            trigger,
            interval_secs,
            pattern,
            max_runs,
        } => handlers::automations::handle_create_loop(
            state,
            send_control,
            board_id,
            target,
            instruction,
            trigger,
            interval_secs,
            pattern,
            max_runs,
        ),
        ClientMsg::RunLoop { loop_id } => {
            handlers::automations::handle_run_loop(state, send_control, loop_id)
        }
        ClientMsg::DeleteLoop { loop_id } => {
            handlers::automations::handle_delete_loop(state, send_control, loop_id)
        }
        ClientMsg::SetLoopEnabled { loop_id, enabled } => {
            handlers::automations::handle_set_loop_enabled(state, send_control, loop_id, enabled)
        }
        ClientMsg::PauseAgent { agent_id } => {
            handlers::agents::handle_pause_agent(state, send_control, agent_id)
        }
        ClientMsg::ContinueAgent { agent_id } => {
            handlers::agents::handle_continue_agent(state, send_control, agent_id)
        }
        ClientMsg::PauseAll { board_id } => {
            handlers::agents::handle_pause_all(state, send_control, board_id)
        }
        ClientMsg::ResumeAll { board_id } => {
            handlers::agents::handle_resume_all(state, send_control, board_id)
        }
        ClientMsg::RespawnAgent { agent_id } => {
            handlers::agents::handle_respawn_agent(state, send_control, agent_id)
        }
        ClientMsg::Transcript { agent_id } => {
            handlers::agents::handle_transcript(state, send_control, agent_id)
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
                state.store.thread_events_tail_scoped(
                    &agent_id,
                    thread_id.as_deref(),
                    limit.unwrap_or(200),
                )
            } else {
                state.store.thread_events_scoped(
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
            send_control(response);
        }
        ClientMsg::ThreadClear {
            request_id,
            agent_id,
        } => {
            let thread_agent_id = agent_id.clone();
            let response = match state.store.clear_thread_events(&agent_id) {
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
            send_control(response);
            if cleared {
                send_control(ServerMsg::ThreadChanged {
                    agent_id: thread_agent_id,
                });
            }
        }
        ClientMsg::NoteUpsert {
            note_id,
            board_id,
            col,
            text,
            pos,
            due,
        } => handlers::knowledge::handle_note_upsert(
            state,
            send_control,
            note_id,
            board_id,
            col,
            text,
            pos,
            due,
        ),
        ClientMsg::VaultList { dir, request_id } => {
            handlers::vault::handle_vault_list(state, send_control, scope, dir, request_id)
        }
        ClientMsg::VaultDelete {
            dir,
            path,
            request_id,
        } => handlers::vault::handle_vault_delete(state, send_control, dir, path, request_id),
        ClientMsg::VaultGraph { dir } => {
            handlers::vault::handle_vault_graph(state, send_control, dir)
        }
        ClientMsg::VaultRename {
            dir,
            path,
            new_path,
            request_id,
        } => handlers::vault::handle_vault_rename(
            state,
            send_control,
            dir,
            path,
            new_path,
            request_id,
        ),
        ClientMsg::RepoTree { dir } => handlers::vault::handle_repo_tree(state, send_control, dir),
        ClientMsg::RepoRead { dir, path } => {
            handlers::vault::handle_repo_read(state, send_control, dir, path)
        }
        ClientMsg::RepoWrite {
            dir,
            path,
            text,
            base_text,
        } => handlers::vault::handle_repo_write(state, send_control, dir, path, text, base_text),
        ClientMsg::VaultRead {
            dir,
            path,
            request_id,
        } => handlers::vault::handle_vault_read(state, send_control, dir, path, request_id),
        ClientMsg::VaultPeek {
            dir,
            path,
            base_sha256,
        } => handlers::vault::handle_vault_peek(state, send_control, dir, path, base_sha256),
        ClientMsg::VaultAsset { dir, path } => {
            handlers::vault::handle_vault_asset(state, send_control, dir, path)
        }
        ClientMsg::VaultAppend { dir, path, text } => {
            handlers::vault::handle_vault_append(state, send_control, dir, path, text)
        }
        ClientMsg::VaultWrite {
            dir,
            path,
            text,
            base_text,
            base_sha256,
            create_only,
            recreate_missing,
            request_id,
        } => handlers::vault::handle_vault_write(
            state,
            send_control,
            dir,
            path,
            text,
            base_text,
            base_sha256,
            create_only,
            recreate_missing,
            request_id,
        ),
        ClientMsg::VaultWriteAsset {
            dir,
            path,
            data,
            request_id,
        } => handlers::vault::handle_vault_write_asset(
            state,
            send_control,
            dir,
            path,
            data,
            request_id,
        ),
        ClientMsg::VaultSearch { dir, query } => {
            handlers::vault::handle_vault_search(state, send_control, dir, query)
        }
        ClientMsg::VaultDiscover => handlers::vault::handle_vault_discover(state, send_control),
        ClientMsg::VaultRegister { dir } => {
            handlers::vault::handle_vault_register(state, send_control, dir)
        }
        ClientMsg::ObsidianBridgeInstall { dir } => {
            handlers::vault::handle_obsidian_bridge_install(state, send_control, dir)
        }
        ClientMsg::ObsidianBridgeStatus { dir } => {
            handlers::vault::handle_obsidian_bridge_status(state, send_control, dir)
        }
        ClientMsg::ObsidianBridgeCommand {
            dir,
            id,
            command_type,
            path,
            create,
        } => handlers::vault::handle_obsidian_bridge_command(
            state,
            send_control,
            dir,
            id,
            command_type,
            path,
            create,
        ),
        ClientMsg::GitPush { agent_id } => {
            handlers::agents::handle_git_push(state, send_control, agent_id)
        }
        ClientMsg::GitShip {
            agent_id,
            target,
            message,
            title,
            body,
            paths,
            request_id,
        } => handlers::agents::handle_git_ship(
            state,
            send_control,
            agent_id,
            handlers::agents::GitShipParams {
                target,
                message,
                title,
                body,
                paths,
                request_id,
            },
        ),
        ClientMsg::ForkOutput {
            agent_id,
            request_id,
        } => handlers::agents::handle_fork_output(state, send_control, agent_id, request_id),
        ClientMsg::ForkConversation {
            agent_id,
            goal,
            include_terminal,
            before_seq,
            checkpoint_event_id,
            request_id,
        } => handlers::agents::handle_fork_conversation(
            state,
            send_control,
            handlers::agents::ForkConversationParams {
                agent_id,
                goal,
                include_terminal,
                before_seq,
                checkpoint_event_id,
                request_id,
            },
        ),
        ClientMsg::ArtifactCreate {
            board_id,
            agent_id,
            kind,
            title,
            path,
            text,
        } => handlers::knowledge::handle_artifact_create(
            state,
            send_control,
            board_id,
            agent_id,
            kind,
            title,
            path,
            text,
        ),
        ClientMsg::WebPreviewCapture {
            board_id,
            url,
            width,
            height,
            request_id,
        } => handlers::preview::handle_web_preview_capture(
            state,
            send_control,
            direct_control.clone(),
            board_id,
            url,
            width,
            height,
            request_id,
        ),
        ClientMsg::ArtifactDelete { artifact_id } => {
            handlers::knowledge::handle_artifact_delete(state, send_control, artifact_id)
        }
        ClientMsg::NoteDelete { note_id } => {
            handlers::knowledge::handle_note_delete(state, send_control, note_id)
        }
        ClientMsg::Digest { board_id } => handlers::knowledge::handle_digest(
            state,
            send_control,
            board_id,
            scope == TokenScope::Operator,
        ),
        ClientMsg::StudioDoc { board_id } => handlers::knowledge::handle_studio_doc(
            state,
            send_control,
            board_id,
            scope == TokenScope::Operator,
        ),
        ClientMsg::MemoryRead { node_id } => {
            handlers::knowledge::handle_memory_read(state, send_control, node_id)
        }
        ClientMsg::MemoryWrite {
            node_id,
            text,
            request_id,
        } => {
            handlers::knowledge::handle_memory_write(state, send_control, node_id, text, request_id)
        }
        ClientMsg::MemoryCardsRead { scope_id } => {
            handlers::knowledge::handle_memory_cards_read(state, send_control, scope_id)
        }
        ClientMsg::MemoryCardsWrite {
            scope_id,
            cards,
            request_id,
        } => handlers::knowledge::handle_memory_cards_write(
            state,
            send_control,
            scope_id,
            cards,
            request_id,
        ),
        ClientMsg::DeleteWorkspace { workspace_id } => {
            handlers::boards::handle_delete_workspace(state, send_control, workspace_id)
        }
        ClientMsg::DiffDetail { agent_id } => {
            handlers::agents::handle_diff_detail(state, send_control, agent_id)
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
fn run_automation_row(
    state: &Arc<AppState>,
    row: store::AutomationRow,
    scheduled: bool,
    preallocated_agent_id: Option<String>,
) {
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
        if let Err(error) = state.store.automation_manual_reserved(
            &automation_id,
            &launch_agent_id,
            idle_secs,
            &on_approval,
        ) {
            let _ = state.events.send(Event::Control(ServerMsg::Error {
                agent_id: None,
                message: format!("automation launch reservation failed: {error}"),
            }));
            return;
        }
    }
    match spawn_agent_inner(
        state,
        None,
        Some(&launch_agent_id),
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
        false,
        None,
    ) {
        Ok((agent_id, run_board, ready)) => {
            let receipt = match &due {
                Some(at) => state
                    .store
                    .automation_record_tick(&automation_id, at, Some(&agent_id)),
                None => state.store.automation_manual_started(
                    &automation_id,
                    &agent_id,
                    idle_secs,
                    &on_approval,
                ),
            };
            if let Err(e) = receipt {
                warn!(error=%e,"automation receipt unavailable");
            }
            let run_stamp = state.store.automation_row(&automation_id).ok().flatten();
            if let Some((_, _, _, _, _, _, _, _, last_run_at, _, next_run_at, _, _)) = run_stamp {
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
            let private = agent_is_private(state, &agent_id);
            let _ = state.events.send(Event::Control(ServerMsg::Spawned {
                private,
                agent_id: agent_id.clone(),
                name,
                command: launch_command.clone(),
                permission,
                workspace_id,
                board_id: run_board,
                fallback_from: None,
                worktree: wt,
                session: state.store.agent_session(&agent_id).ok().flatten(),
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
            // Prompt disposition vs. fallback retry:
            // - written or held: the fallback-state copy STAYS — fallback
            //   only fires when the original died within seconds of launch,
            //   so its copy of the prompt never completed (a write into the
            //   kernel PTY buffer of a dying CLI delivers nothing); the
            //   replacement re-runs it.
            // - dropped by deny-policy: a deliberate drop must NOT retry on
            //   the replacement — clear the copy so fallback skips
            //   re-injection.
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
            if let Some(at) = due {
                if let Err(err) = state
                    .store
                    .automation_record_tick(&automation_id, &at, None)
                {
                    warn!(error=%err,"automation failure receipt unavailable");
                }
            } else if let Err(err) = state
                .store
                .automation_manual_spawn_failed(&automation_id, &launch_agent_id)
            {
                warn!(error=%err,"manual automation failure receipt unavailable");
            }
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

/// GET /api/tokens — administrative inventory for minted scoped tokens.
/// Operator-only through auth_middleware. The full token is intentionally
/// included so the operator can revoke or copy a credential they already
/// control; browser UI must display only a short hint.
async fn token_list_http(State(state): State<Arc<AppState>>) -> axum::response::Response {
    match state.store.token_list(100) {
        Ok(rows) => {
            let tokens = rows
                .into_iter()
                .map(|(token, scope, created_at, expires_at, revoked)| {
                    let active = state
                        .store
                        .token_active_scope(&token)
                        .ok()
                        .flatten()
                        .is_some();
                    serde_json::json!({
                        "token": token,
                        "scope": scope,
                        "created_at": created_at,
                        "expires_at": expires_at,
                        "revoked": revoked,
                        "active": active,
                    })
                })
                .collect::<Vec<_>>();
            Json(serde_json::json!({ "tokens": tokens })).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

fn outbound_ipv4() -> Option<std::net::Ipv4Addr> {
    use std::net::{Ipv4Addr, UdpSocket};
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0u16)).ok()?;
    // UDP connect only resolves a route; it does not send traffic. TEST-NET-1
    // is documentation space, so this is a portable way to learn which local
    // address the default route would use without contacting a host.
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 80u16)).ok()?;
    match socket.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) if !ip.is_loopback() => Some(ip),
        _ => None,
    }
}

fn tailscale_ipv4_from_output(output: &str) -> Option<std::net::Ipv4Addr> {
    output
        .split_whitespace()
        .filter_map(|part| part.parse::<std::net::Ipv4Addr>().ok())
        .find(|ip| ip.octets()[0] == 100 && (64..=127).contains(&ip.octets()[1]))
}

async fn tailscale_ipv4() -> Option<std::net::Ipv4Addr> {
    let output = tokio::time::timeout(
        Duration::from_secs(1),
        tokio::process::Command::new("tailscale")
            .args(["ip", "-4"])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    tailscale_ipv4_from_output(&String::from_utf8_lossy(&output.stdout))
}

/// GET /api/network — pairing hints for the machine's own operator. These
/// addresses reveal network topology, so the middleware keeps this operator-only.
async fn network_info(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let bound = *state.bound_addr.lock().unwrap();
    Json(serde_json::json!({
        "bind_host": bound.map(|addr| addr.ip().to_string()),
        "port": bound.map(|addr| addr.port()),
        "exposed": state.exposed,
        "lan_ipv4": outbound_ipv4().map(|ip| ip.to_string()),
        "tailscale_ipv4": tailscale_ipv4().await.map(|ip| ip.to_string()),
    }))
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
                && !req.uri().path().starts_with("/api/github/")
                && !req.uri().path().starts_with("/github/")
                && !req.uri().path().starts_with("/api/tokens")
                && !req.uri().path().starts_with("/tokens")
                && req.uri().path() != "/api/network"
                && req.uri().path() != "/network" =>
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
    let control_auth = ControlAuth::new(token.clone());
    let (events, _) = broadcast::channel(512);
    let store = Arc::new(store::Store::open(&repo_root)?);
    store.mark_all_exited()?;
    match store.reconcile_interrupted_acp_permissions() {
        Ok(agent_ids) if !agent_ids.is_empty() => {
            info!(
                count = agent_ids.len(),
                "closed interrupted ACP permission requests"
            );
        }
        Ok(_) => {}
        Err(error) => warn!(%error, "failed to reconcile interrupted ACP permission requests"),
    }
    // The launch token is deliberately NOT store-backed: it is resolved
    // directly by resolve_scope, so a restart mints a fresh credential and
    // every earlier launch token dies with its daemon.
    // Sweep: children that printed CANVAS_RESULT while the daemon was
    // down still resolve — their transcript files survived the restart.
    // Delegations without a result marker are NOT failed yet: a supervised
    // shell may still be alive and about to be reattached below, in which
    // case it can still deliver its result.
    let mut stale_delegations: Vec<(String, String, u32)> = Vec::new();
    {
        let tdir = repo_root.join(".canvas").join("transcripts");
        for (edge_id, to_node) in store.unresolved_delegations().unwrap_or_default() {
            let files = store
                .agent_worktree_abs(&to_node, &repo_root)
                .ok()
                .flatten()
                .map(|worktree| dirty_file_count(&worktree))
                .unwrap_or(0);
            let path = tdir.join(format!("{to_node}.bin"));
            let summary = std::fs::read(&path)
                .ok()
                .map(|b| {
                    let tail = &b[b.len().saturating_sub(8192)..];
                    String::from_utf8_lossy(tail).to_string()
                })
                .and_then(|t| {
                    let cli = store
                        .agents_snapshot()
                        .unwrap_or_default()
                        .into_iter()
                        .find(|a| a.0 == to_node)
                        .map(|a| CliKind::from_command(&a.2))
                        .unwrap_or(CliKind::Unknown);
                    canvas_result_line_for(cli, &t)
                })
                .map(|s| s.trim().to_string());
            if let Some(summary) = summary {
                let _ = store.delegation_resolved(&edge_id, &summary, files);
            } else {
                stale_delegations.push((edge_id, to_node, files));
            }
        }
    }
    // The repo's origin remote as an https URL — git@/ssh/… normalized,
    // trailing ".git" stripped. One shot at startup; remotes rarely move.
    let repo_url = canvasd::git::command()
        .ok()
        .and_then(|mut command| {
            command
                .args([
                    "-C",
                    &repo_root.to_string_lossy(),
                    "remote",
                    "get-url",
                    "origin",
                ])
                .output()
                .ok()
        })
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
    {
        let auth_for_hook = control_auth.clone();
        agents.set_agent_env_hook(move |agent_id| {
            vec![(
                "CANVAS_TOKEN".to_string(),
                auth_for_hook.issue_agent_token(agent_id),
            )]
        });
    }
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
            if let Some(canon) = canvasd::sandbox::canon_through_missing(std::path::Path::new(repo))
            {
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
    let force_file_backend = matches!(
        std::env::var("CANVASD_CONNECTOR_SECRET_BACKEND").as_deref(),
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
    let slack_api_base = std::env::var("CANVASD_SLACK_API_BASE")
        .ok()
        .filter(|base| !base.trim().is_empty())
        .unwrap_or_else(|| canvasd::connectors::slack::DEFAULT_API_BASE.to_string());

    let state = Arc::new(AppState {
        token: token.clone(),
        control_auth,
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
        private_agents: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
        match_seen: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
        shares: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
        allowed_roots: std::sync::Arc::new(std::sync::Mutex::new(allowed_roots)),
        connector_secrets,
        slack_api_base: std::sync::Arc::new(std::sync::Mutex::new(slack_api_base)),
        exposed,
        ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        preauth_ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        max_ws_clients,
        bound_addr: Arc::new(std::sync::Mutex::new(None)),
    });

    {
        let control_events = state.events.clone();
        if let Err(error) = canvasd::acp_control::start_acp_control_plane(
            state.store.clone(),
            &state.agents,
            move |message| {
                let _ = control_events.send(Event::Control(message));
            },
        ) {
            warn!(%error, "ACP control plane unavailable");
        }
    }

    let api = Router::new()
        .route("/health", get(health))
        .route("/export", get(export_state))
        .route("/artifact-asset", get(artifact_asset_http))
        .route("/vault-asset", get(vault_asset_http))
        .route("/vault-read", get(vault_read_http))
        .route(
            "/vault-write",
            // Raw markdown is not base64/JSON-inflated, but leave headroom
            // over the endpoint's explicit 64 MiB note cap for framing and
            // extractor accounting.
            axum::routing::post(vault_write_http)
                .layer(axum::extract::DefaultBodyLimit::max(68 * 1024 * 1024)),
        )
        .route("/github/{*rest}", get(github_proxy))
        .route("/network", get(network_info))
        .route("/tokens", get(token_list_http).post(token_mint))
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
    // so a phone on the LAN just opens http://<host>:<port>/#token=….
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
    *state.bound_addr.lock().unwrap() = Some(addr);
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
            let (out_tx, mut out_rx) = mpsc::channel::<(String, Vec<u8>)>(256);
            let (exit_tx, mut exit_rx) = mpsc::unbounded_channel::<String>();
            let Some(shim_root) = state.agents.reattach_detached(
                &id,
                &name,
                &command,
                std::path::Path::new(&worktree),
                &permission,
                out_tx,
                exit_tx,
            ) else {
                continue;
            };
            canvasd::control::restore_automation_guardrail(&state.store, &state.agents, &id);
            // Fresh agent-bound credentials for canvasctl inside the
            // reattached shell. New shim-backed shells never receive
            // CANVAS_TOKEN in their environment; shells launched by older
            // versions may still carry the dead launch token there, so
            // canvasctl always prefers this rewritten runtime file.
            let sdir = std::fs::canonicalize(&shim_root).unwrap_or(shim_root);
            if let Err(error) = canvasd::shim_proto::write_runtime_file(
                &canvasd::shim_proto::runtime_path(&sdir, &id),
                addr.port(),
                &state.control_auth.issue_agent_token(&id),
            ) {
                warn!(agent_id = %id, %error, "could not refresh reattached canvasctl credential");
            }
            info!(agent_id = %id, "re-attached to supervised agent shell");
            let ev = state.events.clone();
            let state_out = state.clone();
            tokio::spawn(async move {
                while let Some((id, bytes)) = out_rx.recv().await {
                    let private = agent_is_private(&state_out, &id);
                    let _ = ev.send(Event::PtyOutput(id, bytes, private));
                }
            });
            let store2 = state.store.clone();
            let agents2 = state.agents.clone();
            let ev2 = state.events.clone();
            let pending2 = state.pending_results.clone();
            let repo_root2 = state.repo_root.clone();
            let auth2 = state.control_auth.clone();
            tokio::spawn(async move {
                while let Some(id) = exit_rx.recv().await {
                    if !agents2.is_alive(&id) {
                        let _ = store2.automation_run_agent_exited(&id);
                    }
                    let _ = store2.agent_status(&id, "exited");
                    agents2.clear_automation(&id);
                    auth2.revoke_agent(&id);
                    if let Some(edge_id) = pending2.lock().unwrap().remove(&id) {
                        let cli = agents2.cli_kind(&id);
                        let summary = agents2
                            .scrollback(&id)
                            .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
                            .and_then(|tail| canvas_result_line_for(cli, &tail))
                            .map(|summary| summary.trim().to_string());
                        let files = store2
                            .agent_worktree_abs(&id, &repo_root2)
                            .ok()
                            .flatten()
                            .map(|worktree| dirty_file_count(&worktree))
                            .unwrap_or(0);
                        if let Some(summary) = summary {
                            let _ = store2.delegation_resolved(&edge_id, &summary, files);
                            let _ = ev2.send(Event::Control(ServerMsg::Result {
                                edge_id,
                                summary,
                                files,
                            }));
                        } else {
                            let _ = store2.delegation_failed(&edge_id, files);
                            let _ =
                                ev2.send(Event::Control(ServerMsg::DelegationFailed { edge_id }));
                        }
                    }
                    let _ = ev2.send(Event::Control(ServerMsg::Status {
                        agent_id: id,
                        status: AgentStatus::Exited,
                        source: canvasd::protocol::StatusSource::Process,
                    }));
                }
            });
        }
    }
    // Reattach survives the daemon, not the in-memory ticket map: rebuild
    // agent_id → edge_id before the result ticker starts, or a worker that
    // prints CANVAS_RESULT after the restart keeps its ticket open forever.
    let live: std::collections::HashMap<String, &str> =
        state.agents.statuses().into_iter().collect();
    if let Ok(unresolved) = state.store.unresolved_delegations() {
        for (edge_id, child) in unresolved {
            if live.get(&child).is_some_and(|status| *status != "exited") {
                state.pending_results.lock().unwrap().insert(child, edge_id);
            }
        }
    }
    // Delegations that never produced a result are failed only when their
    // agent is genuinely gone — a reattached supervised shell can still
    // print CANVAS_RESULT and resolve the edge through the live watcher.
    for (edge_id, to_node, files) in stale_delegations {
        let still_live = live.get(&to_node).map(|s| *s != "exited").unwrap_or(false);
        if !still_live {
            let _ = state.store.delegation_failed(&edge_id, files);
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
            let mut last_usage: std::collections::HashMap<String, canvasd::agent::AgentUsage> =
                std::collections::HashMap::new();
            let mut last_diff: std::collections::HashMap<
                String,
                (Vec<String>, Vec<canvasd::git::DirtyPath>, String),
            > = std::collections::HashMap::new();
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
                        let _ = store.delegation_resolved(&edge_id, &summary, files);
                        let _ = ev.send(Event::Control(ServerMsg::Result {
                            edge_id,
                            summary,
                            files,
                        }));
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
                            let _ = ev.send(Event::Control(ServerMsg::Activity {
                                agent_id: id.clone(),
                                line,
                            }));
                        }
                    }
                    if let Some(tail) = agents.tail_text(&id) {
                        if let Some(usage) = usage_for(agents.cli_kind(&id), &tail) {
                            if last_usage.get(&id) != Some(&usage) {
                                last_usage.insert(id.clone(), usage);
                                let _ = ev.send(Event::Control(ServerMsg::Usage {
                                    agent_id: id,
                                    usage,
                                }));
                            }
                        }
                    }
                }
                // Diff pass (every 3rd tick): uncommitted file count per
                // worktree — the node badge shows what the agent produced.
                if tick_n.is_multiple_of(3) {
                    for id in agents.ids() {
                        if let Some(wt) = agents.worktree(&id) {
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
                                let _ = ev.send(Event::Control(ServerMsg::Diff {
                                    agent_id: id,
                                    files,
                                    paths,
                                    path_details,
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
                                let agent_id = canvasd::agent::new_agent_id();
                                match store.automation_claim_tick_for_agent(&row, &agent_id) {
                                    Ok(true) => {
                                        run_automation_row(&sched_state, row, true, Some(agent_id))
                                    }
                                    Ok(false) => (),
                                    Err(e) => warn!(error=%e,"automation reservation failed"),
                                }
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
    use crate::handlers::vault::registered_repo_dir;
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
    use crate::handlers::vault::{repo_tree_entries, vault_list_entries};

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
        std::fs::write(root.join("sub").join("asset.zip"), [0x50, 0x4b]).unwrap();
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
            entries.contains(&"sub/asset.zip".to_string()),
            "attachments must be listed so embeds can resolve: {entries:?}"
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
            control_auth: ControlAuth::new("test".into()),
            events,
            ws_ingress: SharedWsIngressLimiter::new(),
            agents: Arc::new(AgentManager::new()),
            store: Arc::new(store::Store::open(repo).unwrap()),
            repo_root: repo.to_path_buf(),
            repo_url: None,
            pending_results: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_fallbacks: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_inputs: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            private_agents: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            match_seen: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            shares: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            allowed_roots: Arc::new(std::sync::Mutex::new(vec![
                std::fs::canonicalize(repo).unwrap()
            ])),
            connector_secrets: Some(Arc::new(ConnectorSecretStore::config_file(
                &repo.join(".connector-test-secrets"),
            ))),
            slack_api_base: Arc::new(std::sync::Mutex::new(
                canvasd::connectors::slack::DEFAULT_API_BASE.to_string(),
            )),
            exposed: false,
            ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            preauth_ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            max_ws_clients: DEFAULT_MAX_WS_CLIENTS,
            bound_addr: Arc::new(std::sync::Mutex::new(None)),
        })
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
            control_auth: ControlAuth::new("launch-token".into()),
            events,
            ws_ingress: SharedWsIngressLimiter::new(),
            agents: Arc::new(AgentManager::new()),
            store: Arc::new(store::Store::open(repo).unwrap()),
            repo_root: repo.to_path_buf(),
            repo_url: None,
            pending_results: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_fallbacks: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_inputs: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            private_agents: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            match_seen: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            shares: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            allowed_roots: Arc::new(std::sync::Mutex::new(vec![
                std::fs::canonicalize(repo).unwrap()
            ])),
            connector_secrets: Some(Arc::new(ConnectorSecretStore::config_file(
                &repo.join(".connector-test-secrets"),
            ))),
            slack_api_base: Arc::new(std::sync::Mutex::new(
                canvasd::connectors::slack::DEFAULT_API_BASE.to_string(),
            )),
            exposed: false,
            ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            preauth_ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            max_ws_clients: DEFAULT_MAX_WS_CLIENTS,
            bound_addr: Arc::new(std::sync::Mutex::new(None)),
        })
    }

    fn send_principal(
        state: &Arc<AppState>,
        cmd: serde_json::Value,
        principal: ClientPrincipal,
    ) -> Vec<ServerMsg> {
        let messages = std::sync::Mutex::new(Vec::new());
        {
            let send = |msg: ServerMsg| messages.lock().unwrap().push(msg);
            handle_client_msg_scoped(&cmd.to_string(), state, &send, principal, None);
        }
        messages.into_inner().unwrap()
    }

    fn send_scoped(
        state: &Arc<AppState>,
        cmd: serde_json::Value,
        scope: TokenScope,
    ) -> Vec<ServerMsg> {
        send_principal(state, cmd, ClientPrincipal::from_scope(scope))
    }

    fn observer_denied(messages: &[ServerMsg]) -> bool {
        messages
            .iter()
            .any(|m| matches!(m, ServerMsg::Error { message, .. } if message.contains("read-only")))
    }

    #[tokio::test]
    async fn agent_registration_wait_observes_the_committed_row() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path());
        let store = state.store.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            store
                .agent_spawned(
                    "starting-agent",
                    "starting-agent",
                    "cat",
                    ".canvas-worktrees/starting-agent",
                    None,
                    "supervised",
                    None,
                    None,
                )
                .unwrap();
        });
        assert!(wait_for_agent_registration(&state, "starting-agent").await);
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
            serde_json::json!({"cmd": "decide_acp_permission", "agent_id": "a", "permission_id": 1, "option_id": "allow", "kind": "allow_once"}),
            serde_json::json!({"cmd": "cancel_acp_permission", "agent_id": "a", "permission_id": 1}),
            serde_json::json!({"cmd": "obsidian_bridge_install", "dir": tmp.path().display().to_string()}),
            serde_json::json!({"cmd": "obsidian_bridge_command", "dir": tmp.path().display().to_string(), "id": "cmd-1", "command_type": "open_note", "path": "note.md"}),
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
    fn agent_spawns_and_delegations_cannot_cross_boards() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path());
        state
            .store
            .agent_spawned(
                "agent-1",
                "agent-1",
                "cat",
                ".",
                None,
                "supervised",
                Some("ops"),
                None,
            )
            .unwrap();
        for (cmd, needle) in [
            (
                serde_json::json!({
                    "cmd":"spawn_agent",
                    "name":"child",
                    "command":"cat",
                    "cwd":".",
                    "board_id":"main"
                }),
                "spawn board",
            ),
            (
                serde_json::json!({
                    "cmd":"delegate",
                    "from":"agent-1",
                    "name":"child",
                    "command":"cat",
                    "task":"work",
                    "cwd":".",
                    "board_id":"main",
                    "request_id":"delegate-cross-board"
                }),
                "delegate board",
            ),
        ] {
            let messages = send_principal(
                &state,
                cmd.clone(),
                ClientPrincipal::Agent("agent-1".into()),
            );
            assert!(
                messages.iter().any(
                    |m| matches!(m, ServerMsg::Error { message, .. } if message.contains(needle))
                ),
                "{cmd} must not cross boards: {messages:?}"
            );
        }
    }

    #[test]
    fn connector_management_is_operator_only() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path());
        state
            .store
            .agent_spawned(
                "agent-1",
                "agent-1",
                "cat",
                ".",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        for cmd in [
            serde_json::json!({"cmd":"connector_list","request_id":"c1"}),
            serde_json::json!({"cmd":"slack_connect","request_id":"c2","label":"Slack","token":"xoxb-test"}),
            serde_json::json!({"cmd":"slack_grant_create","request_id":"c3","connector_id":"slack:T123","channel":"*","holder_kind":"agent","holder_id":"agent-1","mode":"allow_always"}),
        ] {
            let messages = send_principal(
                &state,
                cmd.clone(),
                ClientPrincipal::Agent("agent-1".into()),
            );
            assert!(
                messages.iter().any(|m| matches!(m, ServerMsg::Error { message, .. } if message.contains("operator identity"))),
                "{cmd} must stay operator-only: {messages:?}"
            );
        }
    }

    #[test]
    fn agent_slack_post_without_grant_is_denied_and_audited() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path());
        state
            .store
            .connector_save(&store::connectors::NewConnector {
                id: "slack:T123".into(),
                service: "slack".into(),
                label: "Slack".into(),
                external_account: Some("Team".into()),
                scopes: vec!["chat:write".into()],
            })
            .unwrap();
        state
            .store
            .agent_spawned(
                "agent-1",
                "agent-1",
                "cat",
                ".",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        let messages = send_principal(
            &state,
            serde_json::json!({
                "cmd":"slack_post",
                "request_id":"post-denied",
                "connector_id":"slack:T123",
                "channel":"C0123456789",
                "text":"hello"
            }),
            ClientPrincipal::Agent("agent-1".into()),
        );
        assert!(messages.iter().any(|m| matches!(
            m,
            ServerMsg::SlackPostResult { success: false, agent_id: Some(agent), .. } if agent == "agent-1"
        )));
        let audit = state.store.connector_audit_recent("main", 10).unwrap();
        assert!(audit.iter().any(|event| {
            event.capability == "slack.post"
                && event.status == "denied"
                && event.agent_id.as_deref() == Some("agent-1")
        }));
    }

    #[tokio::test]
    async fn granted_agent_slack_post_uses_secret_without_exposing_it() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path());
        state
            .store
            .connector_save(&store::connectors::NewConnector {
                id: "slack:T123".into(),
                service: "slack".into(),
                label: "Slack".into(),
                external_account: Some("Team".into()),
                scopes: vec!["chat:write".into()],
            })
            .unwrap();
        state
            .connector_secrets
            .as_ref()
            .unwrap()
            .set(
                &format!("canvas:{}:slack:T123", state.store.canvas_id()),
                "bot-token",
                "xoxb-test",
            )
            .unwrap();
        state
            .store
            .agent_spawned(
                "agent-1",
                "agent-1",
                "cat",
                ".",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        state
            .store
            .connector_grant_create(&store::connectors::NewConnectorGrant {
                id: "grant-1".into(),
                connector_id: "slack:T123".into(),
                capability: "slack.post".into(),
                resource: "C0123456789".into(),
                holder_kind: "agent".into(),
                holder_id: "agent-1".into(),
                board_id: "main".into(),
                mode: "allow_always".into(),
                expires_at: None,
            })
            .unwrap();

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 4096];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut chunk).unwrap();
                if n == 0 {
                    return;
                }
                request.extend_from_slice(&chunk[..n]);
            }
            let header_len = request
                .windows(4)
                .position(|w| w == b"\r\n\r\n")
                .map(|pos| pos + 4)
                .unwrap_or(request.len());
            let text = String::from_utf8_lossy(&request[..header_len]);
            let len = text
                .lines()
                .find_map(|line| {
                    line.strip_prefix("Content-Length: ")
                        .and_then(|v| v.parse::<usize>().ok())
                })
                .unwrap_or(0);
            while request.len() < header_len + len {
                let n = socket.read(&mut chunk).unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..n]);
            }
            let body = br#"{"ok":true,"channel":"C0123456789","ts":"123.456"}"#;
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .unwrap();
            socket.write_all(body).unwrap();
        });
        *state.slack_api_base.lock().unwrap() = format!("http://{addr}");

        let mut rx = state.events.subscribe();
        send_principal(
            &state,
            serde_json::json!({
                "cmd":"slack_post",
                "request_id":"post-ok",
                "connector_id":"slack:T123",
                "channel":"C0123456789",
                "text":"hello"
            }),
            ClientPrincipal::Agent("agent-1".into()),
        );
        let msg = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if let Ok(Event::Control(msg @ ServerMsg::SlackPostResult { .. })) = rx.recv().await
                {
                    break msg;
                }
            }
        })
        .await
        .unwrap();
        match msg {
            ServerMsg::SlackPostResult {
                success,
                ts,
                agent_id,
                error,
                ..
            } => {
                assert!(success, "post failed: {error:?}");
                assert_eq!(ts.as_deref(), Some("123.456"));
                assert_eq!(agent_id.as_deref(), Some("agent-1"));
            }
            _ => unreachable!(),
        }
        let audit = state.store.connector_audit_recent("main", 10).unwrap();
        assert!(audit.iter().any(|event| event.status == "allowed"));
        assert!(audit.iter().any(|event| event.status == "succeeded"));
        assert!(!audit.iter().any(|event| {
            event
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("xoxb-test") || detail.contains("hello"))
        }));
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

    #[test]
    fn tailscale_detection_accepts_only_cgnat_ipv4() {
        assert_eq!(
            tailscale_ipv4_from_output("100.64.1.2\nfe80::1\n"),
            Some(std::net::Ipv4Addr::new(100, 64, 1, 2))
        );
        assert_eq!(tailscale_ipv4_from_output("192.168.1.2\n"), None);
        assert_eq!(tailscale_ipv4_from_output("100.32.1.2\n"), None);
    }

    fn state_for_repo(repo: &Path, exposed: bool) -> Arc<AppState> {
        let (events, _) = broadcast::channel(16);
        Arc::new(AppState {
            token: "test".into(),
            control_auth: ControlAuth::new("test".into()),
            events,
            ws_ingress: SharedWsIngressLimiter::new(),
            agents: Arc::new(AgentManager::new()),
            store: Arc::new(store::Store::open(repo).unwrap()),
            repo_root: repo.to_path_buf(),
            repo_url: None,
            pending_results: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_fallbacks: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            pending_inputs: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            private_agents: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            match_seen: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            shares: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            allowed_roots: Arc::new(std::sync::Mutex::new(vec![
                std::fs::canonicalize(repo).unwrap()
            ])),
            connector_secrets: Some(Arc::new(ConnectorSecretStore::config_file(
                &repo.join(".connector-test-secrets"),
            ))),
            slack_api_base: Arc::new(std::sync::Mutex::new(
                canvasd::connectors::slack::DEFAULT_API_BASE.to_string(),
            )),
            exposed,
            ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            preauth_ws_clients: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            max_ws_clients: DEFAULT_MAX_WS_CLIENTS,
            bound_addr: Arc::new(std::sync::Mutex::new(None)),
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
    async fn vault_write_http_writes_a_note_larger_than_a_control_frame() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path(), false);
        let mut events = state.events.subscribe();
        let large = format!("{}\n", "x".repeat(8 * 1024 * 1024 + 1));
        let res = vault_write_http(
            State(state.clone()),
            Query(VaultWriteHttpQuery {
                dir: tmp.path().to_string_lossy().to_string(),
                path: "large.md".into(),
                base_sha256: None,
                create_only: true,
                recreate_missing: false,
            }),
            large.clone(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("large.md")).unwrap(),
            large
        );
        match events.try_recv().unwrap() {
            Event::Control(ServerMsg::VaultFileChanged {
                path, size, sha256, ..
            }) => {
                use sha2::{Digest, Sha256};
                assert_eq!(path, "large.md");
                assert_eq!(size, large.len() as u64);
                assert_eq!(sha256, format!("{:x}", Sha256::digest(large.as_bytes())));
            }
            other => panic!("expected vault file change broadcast, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn vault_read_http_streams_markdown_without_control_payload() {
        let tmp = tempfile::tempdir().unwrap();
        let note = "# large note\n\nbody\n";
        std::fs::write(tmp.path().join("note.md"), note).unwrap();
        let state = state_for_repo(tmp.path(), false);
        let res = vault_read_http(
            State(state),
            Query(VaultReadQuery {
                dir: tmp.path().to_string_lossy().to_string(),
                path: "note.md".into(),
                base_sha256: None,
            }),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/plain; charset=utf-8"
        );
        use sha2::{Digest, Sha256};
        assert_eq!(
            res.headers().get("x-canvas-vault-sha256").unwrap(),
            &format!("{:x}", Sha256::digest(note.as_bytes()))
        );
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), note.as_bytes());
    }

    #[tokio::test]
    async fn vault_read_http_answers_unchanged_digest_without_a_body() {
        use sha2::{Digest, Sha256};
        let tmp = tempfile::tempdir().unwrap();
        let note = "# note\n";
        std::fs::write(tmp.path().join("note.md"), note).unwrap();
        let digest = format!("{:x}", Sha256::digest(note.as_bytes()));
        let state = state_for_repo(tmp.path(), false);
        let res = vault_read_http(
            State(state),
            Query(VaultReadQuery {
                dir: tmp.path().to_string_lossy().to_string(),
                path: "note.md".into(),
                base_sha256: Some(digest.clone()),
            }),
        )
        .await;
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        assert_eq!(res.headers().get("x-canvas-vault-sha256").unwrap(), &digest);
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(bytes.is_empty());
    }

    #[test]
    fn vault_peek_ws_skips_unchanged_digest_and_resends_after_external_change() {
        use sha2::{Digest, Sha256};
        let tmp = tempfile::tempdir().unwrap();
        let note = "# note\n";
        std::fs::write(tmp.path().join("note.md"), note).unwrap();
        let state = state_for_repo(tmp.path(), false);
        let messages = std::cell::RefCell::new(Vec::new());
        let send = |msg: ServerMsg| messages.borrow_mut().push(msg);
        let dir = tmp.path().to_string_lossy().to_string();
        handlers::vault::handle_vault_peek(&state, &send, dir.clone(), "note.md".into(), None);
        let digest = format!("{:x}", Sha256::digest(note.as_bytes()));
        assert_eq!(messages.borrow().len(), 1);
        match &messages.borrow()[0] {
            ServerMsg::VaultPeeked { text, sha256, .. } => {
                assert_eq!(text, note);
                assert_eq!(sha256.as_deref(), Some(digest.as_str()));
            }
            other => panic!("expected vault peek, got {other:?}"),
        }

        handlers::vault::handle_vault_peek(
            &state,
            &send,
            dir.clone(),
            "note.md".into(),
            Some(digest.clone()),
        );
        assert_eq!(messages.borrow().len(), 1);

        std::fs::write(tmp.path().join("note.md"), "# changed\n").unwrap();
        handlers::vault::handle_vault_peek(&state, &send, dir, "note.md".into(), Some(digest));
        assert_eq!(messages.borrow().len(), 2);
    }

    #[tokio::test]
    async fn vault_read_http_refuses_sandbox_escape() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path(), false);
        let res = vault_read_http(
            State(state),
            Query(VaultReadQuery {
                dir: tmp.path().to_string_lossy().to_string(),
                path: "../escape.md".into(),
                base_sha256: None,
            }),
        )
        .await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn vault_write_http_enforces_digest_conflicts() {
        use sha2::{Digest, Sha256};
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("note.md"), "original").unwrap();
        let state = state_for_repo(tmp.path(), false);
        let digest = format!("{:x}", Sha256::digest(b"original"));
        let query = |base_sha256| VaultWriteHttpQuery {
            dir: tmp.path().to_string_lossy().to_string(),
            path: "note.md".into(),
            base_sha256,
            create_only: false,
            recreate_missing: false,
        };
        let res = vault_write_http(
            State(state.clone()),
            Query(query(Some(digest.clone()))),
            "draft".into(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("note.md")).unwrap(),
            "draft"
        );

        let res = vault_write_http(State(state), Query(query(Some(digest))), "stale".into()).await;
        assert_eq!(res.status(), StatusCode::CONFLICT);
        assert_eq!(
            std::fs::read_to_string(tmp.path().join("note.md")).unwrap(),
            "draft"
        );
    }

    #[tokio::test]
    async fn vault_write_http_refuses_sandbox_escape() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path(), false);
        let res = vault_write_http(
            State(state),
            Query(VaultWriteHttpQuery {
                dir: tmp.path().to_string_lossy().to_string(),
                path: "../outside.md".into(),
                base_sha256: None,
                create_only: true,
                recreate_missing: false,
            }),
            "bad".into(),
        )
        .await;
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        assert!(!tmp.path().parent().unwrap().join("outside.md").exists());
    }

    #[tokio::test]
    async fn artifact_asset_http_streams_image_evidence_with_safe_headers() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path(), false);
        let png = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        state
            .store
            .artifact_created_with_blob(
                "art-image",
                "main",
                None,
                "screenshot",
                "capture",
                None,
                None,
                Some("image/png"),
                Some(&png),
            )
            .unwrap();
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            axum::http::HeaderValue::from_static("Bearer test"),
        );
        let res = artifact_asset_http(
            State(state),
            headers,
            Query(ArtifactAssetQuery {
                id: "art-image".into(),
            }),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "image/png");
        assert_eq!(res.headers()[header::CONTENT_LENGTH], "8");
        assert_eq!(res.headers()[header::CONTENT_DISPOSITION], "inline");
        assert_eq!(res.headers()["x-content-type-options"], "nosniff");
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), png.as_slice());
    }

    #[tokio::test]
    async fn artifact_asset_http_hides_private_bot_evidence_from_observers() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path(), false);
        let png = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        state
            .store
            .artifact_created_with_blob(
                "private-image",
                "main",
                Some("private-agent"),
                "screenshot",
                "capture",
                None,
                None,
                Some("image/png"),
                Some(&png),
            )
            .unwrap();
        state
            .private_agents
            .lock()
            .unwrap()
            .insert("private-agent".into(), true);
        state
            .store
            .token_insert("obs-artifact", "observer", None)
            .unwrap();
        let auth = |token: &str| {
            let mut headers = axum::http::HeaderMap::new();
            headers.insert(
                header::AUTHORIZATION,
                axum::http::HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
            );
            headers
        };
        let query = || {
            Query(ArtifactAssetQuery {
                id: "private-image".into(),
            })
        };

        let res = artifact_asset_http(State(state.clone()), auth("test"), query()).await;
        assert_eq!(res.status(), StatusCode::OK);
        let res = artifact_asset_http(State(state), auth("obs-artifact"), query()).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn vault_asset_http_streams_attachment_with_mime_and_headers() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("assets")).unwrap();
        std::fs::write(tmp.path().join("assets/report.pdf"), b"%PDF-test").unwrap();
        let state = state_for_repo(tmp.path(), false);
        let res = vault_asset_http(
            State(state),
            Query(VaultAssetQuery {
                dir: tmp.path().to_string_lossy().to_string(),
                path: "assets/report.pdf".into(),
            }),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "application/pdf");
        assert_eq!(res.headers()[header::CONTENT_LENGTH], "9");
        assert_eq!(res.headers()[header::CONTENT_DISPOSITION], "attachment");
        assert_eq!(res.headers()["x-content-type-options"], "nosniff");
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), b"%PDF-test");
    }

    #[tokio::test]
    async fn vault_asset_http_refuses_sandbox_escape() {
        let tmp = tempfile::tempdir().unwrap();
        let state = state_for_repo(tmp.path(), false);
        let res = vault_asset_http(
            State(state),
            Query(VaultAssetQuery {
                dir: tmp.path().to_string_lossy().to_string(),
                path: "../outside.pdf".into(),
            }),
        )
        .await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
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
