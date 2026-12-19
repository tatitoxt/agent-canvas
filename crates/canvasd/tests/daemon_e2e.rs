//! End-to-end: boot a real `canvasd` binary, drive it over the real
//! WebSocket protocol, and assert control events, auth and worktree
//! isolation. Runs against the shipped protocol, not mocks.

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::WebSocketStream;

type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

struct Daemon {
    child: Child,
    port: u16,
    token: String,
    repo: std::path::PathBuf,
    home: std::path::PathBuf,
    extra_env: Vec<(String, String)>,
}

impl Daemon {
    /// Boot canvasd on an ephemeral port inside a fresh git repo.
    fn start() -> Self {
        Self::start_with(&[])
    }

    /// Boot a daemon with extra environment variables (e.g. feature
    /// switches like CANVASD_DISABLE_AGENT_SHIM).
    fn start_with(extra_env: &[(&str, &str)]) -> Self {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let repo = std::env::temp_dir().join(format!(
            "canvasd-e2e-{}-{}",
            std::process::id(),
            N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        let home = std::env::temp_dir().join(format!(
            "canvasd-e2e-home-{}-{}",
            std::process::id(),
            N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let _ = std::fs::remove_dir_all(&repo);
        std::fs::create_dir_all(&repo).unwrap();
        let git_init = Command::new("git")
            .args(["init", "-q"])
            .current_dir(&repo)
            .output()
            .expect("run git init");
        assert!(
            git_init.status.success(),
            "git init failed: {}",
            String::from_utf8_lossy(&git_init.stderr)
        );
        std::fs::write(repo.join("seed.txt"), "seed").unwrap();
        let git_add = Command::new("git")
            .args(["add", "."])
            .current_dir(&repo)
            .output()
            .expect("run git add");
        assert!(
            git_add.status.success(),
            "git add failed: {}",
            String::from_utf8_lossy(&git_add.stderr)
        );
        let git_commit = Command::new("git")
            .args(["commit", "-qm", "seed"])
            .current_dir(&repo)
            .env("GIT_AUTHOR_NAME", "e2e")
            .env("GIT_AUTHOR_EMAIL", "e2e@canvas")
            .env("GIT_COMMITTER_NAME", "e2e")
            .env("GIT_COMMITTER_EMAIL", "e2e@canvas")
            .output()
            .expect("run git commit");
        assert!(
            git_commit.status.success(),
            "git commit failed: {}",
            String::from_utf8_lossy(&git_commit.stderr)
        );

        let extra_env: Vec<(String, String)> = extra_env
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let (child, port, token) = Self::spawn_process(&repo, &home, &extra_env);
        Self {
            child,
            port,
            token,
            repo,
            home,
            extra_env,
        }
    }

    fn spawn_process(
        repo: &std::path::Path,
        home: &std::path::Path,
        extra_env: &[(String, String)],
    ) -> (Child, u16, String) {
        let mut command = Command::new(env!("CARGO_BIN_EXE_canvasd"));
        command
            .env("CANVASD_PORT", "0")
            .env("CANVAS_REPO", repo)
            .env("HOME", home)
            // Keep user-config resolution inside the temp home too: on a
            // Linux dev machine with XDG_CONFIG_HOME set, vault writes
            // would otherwise escape into the real config dir.
            .env("XDG_CONFIG_HOME", home.join(".config"))
            // Connector tests must never write even fake tokens into the
            // developer's real keychain. The file backend stays inside the
            // isolated HOME/XDG config tree above.
            .env("CANVASD_CONNECTOR_SECRET_BACKEND", "file")
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        for (key, value) in extra_env {
            command.env(key, value);
        }
        let mut child = command.spawn().expect("spawn canvasd");
        let stdout = child.stdout.take().unwrap();
        let mut lines = BufReader::new(stdout).lines();
        let mut token = String::new();
        let mut port = 0;
        // Startup prints the actual bound port and session token. Port 0
        // delegates race-free ephemeral selection to the daemon's listener.
        for _ in 0..50 {
            let line = lines.next().unwrap().unwrap();
            if let Some(t) = line.strip_prefix("CANVASD_TOKEN=") {
                token = t.trim().to_string();
            } else if let Some(p) = line.strip_prefix("CANVASD_PORT=") {
                port = p
                    .trim()
                    .parse()
                    .expect("canvasd printed a valid bound port");
            }
            if !token.is_empty() && port != 0 {
                break;
            }
        }
        assert!(!token.is_empty(), "canvasd never printed its session token");
        assert_ne!(port, 0, "canvasd never printed its bound port");
        (child, port, token)
    }

    fn restart(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let (child, port, token) = Self::spawn_process(&self.repo, &self.home, &self.extra_env);
        self.child = child;
        self.port = port;
        self.token = token;
    }

    fn ws_url(&self, token: &str) -> String {
        format!("ws://127.0.0.1:{}/ws?token={}", self.port, token)
    }

    fn bare_ws_url(&self) -> String {
        format!("ws://127.0.0.1:{}/ws", self.port)
    }
}

fn temp_git_repo(tag: &str) -> std::path::PathBuf {
    let repo = std::env::temp_dir().join(format!(
        "canvasd-e2e-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&repo).unwrap();
    let init = Command::new("git")
        .args(["init", "-q"])
        .current_dir(&repo)
        .output()
        .expect("initialize workspace repo");
    assert!(
        init.status.success(),
        "git init failed: {}",
        String::from_utf8_lossy(&init.stderr)
    );
    std::fs::write(repo.join("seed.txt"), "workspace seed").unwrap();
    let add = Command::new("git")
        .args(["add", "seed.txt"])
        .current_dir(&repo)
        .output()
        .expect("stage workspace seed");
    assert!(add.status.success());
    let commit = Command::new("git")
        .args(["commit", "-qm", "seed"])
        .current_dir(&repo)
        .env("GIT_AUTHOR_NAME", "e2e")
        .env("GIT_AUTHOR_EMAIL", "e2e@canvas")
        .env("GIT_COMMITTER_NAME", "e2e")
        .env("GIT_COMMITTER_EMAIL", "e2e@canvas")
        .output()
        .expect("commit workspace seed");
    assert!(
        commit.status.success(),
        "git commit failed: {}",
        String::from_utf8_lossy(&commit.stderr)
    );
    repo
}

fn mock_slack_server() -> (String, std::thread::JoinHandle<usize>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = std::thread::spawn(move || {
        use std::io::{Read, Write};
        let mut calls = 0;
        for stream in listener.incoming().take(2) {
            let mut socket = stream.unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 4096];
            let mut complete = false;
            while !complete {
                if let Some(header_end) =
                    request.windows(4).position(|window| window == b"\r\n\r\n")
                {
                    let head = String::from_utf8_lossy(&request[..header_end]).to_lowercase();
                    let len = head
                        .lines()
                        .find_map(|line| {
                            line.strip_prefix("content-length: ")
                                .and_then(|value| value.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    complete = request.len() >= header_end + 4 + len;
                }
                if complete {
                    break;
                }
                let n = socket.read(&mut chunk).unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..n]);
            }
            let head = String::from_utf8_lossy(&request);
            let body = if head.contains("POST /chat.postMessage") {
                br#"{"ok":true,"channel":"C0123456789","ts":"1700000000.000100"}"#.as_slice()
            } else if head.contains("POST /auth.test") {
                br#"{"ok":true,"team":"E2E","team_id":"TE2E","user_id":"UE2E","bot_id":"BE2E"}"#
                    .as_slice()
            } else {
                br#"{"ok":false,"error":"unknown_method"}"#.as_slice()
            };
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-OAuth-Scopes: chat:write\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .unwrap();
            socket.write_all(body).unwrap();
            calls += 1;
        }
        calls
    });
    (format!("http://{addr}"), handle)
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.repo);
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

/// Next JSON control message within `timeout`, skipping binary PTY
/// frames. `None` means the stream ended (a quiet stretch is retried
/// until the deadline, not treated as the end).
async fn next_ctrl(ws: &mut Ws, timeout: Duration) -> Option<Value> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let msg = match tokio::time::timeout(remaining, ws.next()).await {
            Err(_) => return None,   // timed out, no frame in the whole window
            Ok(None) => return None, // stream ended
            Ok(Some(Err(_))) => return None,
            Ok(Some(Ok(m))) => m,
        };
        if let Message::Text(text) = msg {
            return serde_json::from_str(&text).ok();
        }
        // Binary PTY frames are skipped.
    }
    None
}

/// Collect control messages until `pred` matches or the deadline passes;
/// returns every message seen (for asserting sequences). Quiet stretches
/// keep waiting — ticks arrive every 1-3s; only a dead stream stops early.
async fn collect_until(
    ws: &mut Ws,
    timeout: Duration,
    pred: impl Fn(&Value) -> bool,
) -> Vec<Value> {
    let deadline = Instant::now() + timeout;
    let mut seen = Vec::new();
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match next_ctrl(ws, remaining).await {
            Some(m) => {
                let hit = pred(&m);
                seen.push(m);
                if hit {
                    break;
                }
            }
            None => break,
        }
    }
    seen
}

fn pty_frame(agent_id: &str, data: &[u8]) -> Vec<u8> {
    let id = agent_id.as_bytes();
    let mut buf = Vec::with_capacity(1 + id.len() + data.len());
    buf.push(id.len() as u8);
    buf.extend_from_slice(id);
    buf.extend_from_slice(data);
    buf
}

async fn extract_agent_token(operator: &mut Ws, d: &Daemon, agent_id: &str) -> String {
    let extract = "token=$(python3 -c 'import json,os; print(json.load(open(os.environ[\"CANVAS_STATE_FILE\"]))[\"token\"])' 2>/dev/null); token=${token:-$CANVAS_TOKEN}; printf %s \"$token\" > agent-token.txt; echo token-ready\n";
    operator
        .send(Message::Binary(
            pty_frame(agent_id, extract.as_bytes()).into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(operator, Duration::from_secs(6), b"token-ready").await,
        "agent shell should write its control credential"
    );
    let token_file = d
        .repo
        .join(".canvas-worktrees")
        .join(agent_id)
        .join("agent-token.txt");
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline && !token_file.is_file() {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    std::fs::read_to_string(&token_file).expect("agent token file")
}

async fn plan_task_request(ws: &mut Ws, request_id: &str, action: Value) -> Value {
    ws.send(Message::Text(
        json!({
            "cmd": "plan_tasks",
            "request_id": request_id,
            "action": action,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let expected = request_id.to_string();
    let replies = collect_until(ws, Duration::from_secs(5), move |m| {
        m["type"] == "plan_tasks" && m["request_id"] == expected
    })
    .await;
    let reply = replies
        .iter()
        .find(|m| m["type"] == "plan_tasks")
        .unwrap_or_else(|| panic!("plan task reply missing: {replies:?}"));
    assert!(
        reply["error"].is_null(),
        "plan task action failed: {reply:?}"
    );
    reply["data"].clone()
}

#[tokio::test]
async fn rejects_bad_token() {
    let d = Daemon::start();
    let r = tokio_tungstenite::connect_async(d.ws_url("nope")).await;
    assert!(r.is_err(), "a wrong session token must not upgrade to WS");
}

#[tokio::test]
async fn first_frame_auth_replaces_url_token_bootstrap() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("unauthenticated websocket upgrade should succeed");

    assert!(
        next_ctrl(&mut ws, Duration::from_millis(300))
            .await
            .is_none(),
        "board state must not cross the socket before authentication"
    );
    ws.send(Message::Text(
        json!({"cmd": "authenticate", "token": d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    assert!(
        seen.iter().any(|m| m["type"] == "snapshot"),
        "authenticated socket did not receive a snapshot: {seen:?}"
    );
}

#[tokio::test]
async fn wrong_first_frame_token_gets_no_board_state() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("unauthenticated websocket upgrade should succeed");
    ws.send(Message::Text(
        json!({"cmd": "authenticate", "token": "wrong"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();

    assert!(
        next_ctrl(&mut ws, Duration::from_millis(500))
            .await
            .is_none(),
        "invalid first-frame token must not receive a snapshot"
    );
}

#[tokio::test]
async fn main_socket_closes_a_bursty_control_flood_with_policy_code() {
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let snapshot = next_ctrl(&mut ws, Duration::from_secs(2))
        .await
        .expect("main socket should send its initial snapshot");
    assert_eq!(
        snapshot.get("type").and_then(Value::as_str),
        Some("snapshot")
    );

    for _ in 0..160 {
        ws.send(Message::Text("not-json".into())).await.unwrap();
    }

    let close_code = tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(Ok(message)) = ws.next().await {
            if let Message::Close(Some(frame)) = message {
                return Some(frame.code);
            }
        }
        None
    })
    .await
    .expect("rate-limited socket should close promptly");
    assert_eq!(close_code, Some(CloseCode::Policy));
}

#[tokio::test]
async fn authenticated_websocket_connections_share_one_control_budget() {
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

    let d = Daemon::start();
    let (mut first, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let (mut second, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    for ws in [&mut first, &mut second] {
        let snapshot = next_ctrl(ws, Duration::from_secs(2))
            .await
            .expect("each authenticated socket should receive a snapshot");
        assert_eq!(snapshot["type"], "snapshot");
    }

    // Consume the full burst on one connection and wait for each daemon
    // response so the next assertion cannot race server-side processing.
    // Bound the possible refill during the first socket's round trips.
    let started = std::time::Instant::now();
    for _ in 0..120 {
        first.send(Message::Text("not-json".into())).await.unwrap();
        let response = next_ctrl(&mut first, Duration::from_secs(2))
            .await
            .expect("malformed input should receive an error");
        assert!(response["message"]
            .as_str()
            .unwrap_or_default()
            .contains("bad message"));
    }

    // The shared bucket refills every 100 ms. On a loaded CI worker even
    // 120 loopback round trips can cross a refill boundary. A fresh independent
    // bucket would accept all these probes. Exact thresholds use a fixed
    // clock in control.rs.
    let close_code = tokio::time::timeout(Duration::from_secs(2), async {
        for accepted in 0..24 {
            second.send(Message::Text("not-json".into())).await.unwrap();
            loop {
                match second.next().await {
                    Some(Ok(Message::Close(Some(frame)))) => return Some(frame.code),
                    Some(Ok(Message::Text(text))) => {
                        assert!(text.contains("bad message"));
                        assert!(
                            accepted < started.elapsed().as_millis() / 100,
                            "second socket accepted more messages than could have refilled"
                        );
                        break;
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    _ => panic!("expected a control reply or a policy close"),
                }
            }
        }
        None
    })
    .await
    .expect("shared-budget socket should close promptly");
    assert_eq!(close_code, Some(CloseCode::Policy));
}

#[tokio::test]
async fn oversized_pty_input_reports_queue_limit_to_the_client() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _snapshot = next_ctrl(&mut ws, Duration::from_secs(5))
        .await
        .expect("initial snapshot");

    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent",
            "name": "queue-limit-e2e",
            "command": "cat",
            "cwd": ".",
            "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |message| {
        message["type"] == "spawned"
    })
    .await;
    let agent_id = seen
        .iter()
        .find(|message| message["type"] == "spawned")
        .expect("agent spawned")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    // The backend caps pending input at 1 MiB; this oversized paste is
    // rejected before allocation into the writer queue and surfaced over the
    // same binary-input path used by the live xterm.
    let oversized = vec![b'x'; 1024 * 1024 + 1];
    ws.send(Message::Binary(pty_frame(&agent_id, &oversized).into()))
        .await
        .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |message| {
        message["type"] == "error"
            && message["message"]
                .as_str()
                .unwrap_or("")
                .contains("pty input queue is full")
    })
    .await;
    assert!(
        seen.iter().any(|message| {
            message["type"] == "error"
                && message["message"]
                    .as_str()
                    .unwrap_or("")
                    .contains("pty input queue is full")
        }),
        "the client should see why PTY input was rejected; got {seen:?}"
    );
}

#[tokio::test]
async fn end_to_end_agent_lifecycle() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");

    // First control message on connect is the board snapshot.
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    // Create a workspace; agents spawned into it run in ITS repo.
    ws.send(Message::Text(
        json!({"cmd":"create_workspace","name":"e2e-ws","repo":d.repo.to_str().unwrap()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "workspace_created"
    })
    .await;
    let ws_id = seen
        .iter()
        .find(|m| m["type"] == "workspace_created")
        .unwrap()["workspace_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Spawn a bash agent inside the workspace.
    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "e2e-agent", "command": "bash",
            "cwd": ".", "workspace_id": ws_id, "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Write a file inside the agent's PTY; the diff ticker should report it.
    ws.send(Message::Binary(
        pty_frame(&agent_id, b"echo x > made.txt\n").into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(12), |m| {
        m["type"] == "diff" && m["files"].as_u64().unwrap_or(0) >= 1
    })
    .await;
    assert!(
        seen.iter()
            .any(|m| m["type"] == "diff" && m["files"].as_u64().unwrap_or(0) >= 1),
        "expected a diff event reporting the file the agent created; saw {seen:?}"
    );
    // The file must exist inside the agent's own worktree, not the repo root.
    let worktree = d.repo.join(".canvas-worktrees").join(&agent_id);
    assert!(
        worktree.join("made.txt").exists(),
        "agent wrote outside its worktree?"
    );

    // Kill is gated: bare kill_agent is refused, confirm_destructive executes.
    ws.send(Message::Text(
        json!({"cmd":"kill_agent","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "error"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("confirm_destructive")
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "error"),
        "bare kill must be refused"
    );

    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["status"] == "exited"
    })
    .await;
    assert!(
        seen.iter()
            .any(|m| m["type"] == "status" && m["status"] == "exited"),
        "confirmed kill must exit the agent"
    );
}

#[tokio::test]
async fn daemon_restart_restores_exited_agent_snapshot_and_terminal_scrollback() {
    let mut d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("initial ws connect");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    ws.send(Message::Text(
        json!({"cmd":"create_workspace","name":"restart-e2e","repo":d.repo.to_str().unwrap()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "workspace_created"
    })
    .await;
    let workspace_id = seen
        .iter()
        .find(|m| m["type"] == "workspace_created")
        .unwrap()["workspace_id"]
        .as_str()
        .unwrap()
        .to_string();

    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "restart-agent", "command": "bash",
            "cwd": ".", "workspace_id": workspace_id, "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    const MARKER: &[u8] = b"terminal-history-survives-daemon-restart";
    let mut command = b"printf '\\n".to_vec();
    command.extend_from_slice(MARKER);
    command.extend_from_slice(b"\\n'\n");
    ws.send(Message::Binary(pty_frame(&agent_id, &command).into()))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut ws, Duration::from_secs(5), MARKER).await,
        "terminal should echo the marker before daemon shutdown"
    );
    let transcript = d
        .repo
        .join(".canvas")
        .join("transcripts")
        .join(format!("{agent_id}.bin"));
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline
        && !std::fs::read(&transcript)
            .map(|bytes| bytes.windows(MARKER.len()).any(|window| window == MARKER))
            .unwrap_or(false)
    {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        std::fs::read(&transcript)
            .unwrap()
            .windows(MARKER.len())
            .any(|window| window == MARKER),
        "terminal output must be flushed to the persistent transcript before restart"
    );

    let _ = ws.close(None).await;
    d.restart();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("reconnected ws after daemon restart");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");
    let agent = snap["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent["agent_id"] == agent_id)
        .expect("snapshot should retain the agent record");
    // The detached supervisor kept the shell running while the daemon was
    // down: the node comes back LIVE, not exited — reattach, not respawn.
    assert_ne!(agent["status"], "exited");
    assert!(
        agent["output_bytes"].as_u64().unwrap_or(0) > 0,
        "snapshot should report persisted terminal output"
    );
    assert!(
        collect_pty_until(&mut ws, Duration::from_secs(5), MARKER).await,
        "terminal scrollback should replay from disk after process restart"
    );
    // The reattached shell still takes input — same session, not a respawn.
    ws.send(Message::Binary(
        pty_frame(&agent_id, b"printf '\\nstill-alive-after-restart\\n'\n").into(),
    ))
    .await
    .unwrap();
    assert!(
        collect_pty_until(
            &mut ws,
            Duration::from_secs(5),
            b"still-alive-after-restart"
        )
        .await,
        "reattached shell should accept input after daemon restart"
    );
    ws.send(Message::Binary(
        pty_frame(
            &agent_id,
            b"canvasctl agents >/dev/null 2>&1; echo reattach-ctl:$?\n",
        )
        .into(),
    ))
    .await
    .unwrap();
    assert!(
        collect_pty_until(&mut ws, Duration::from_secs(5), b"reattach-ctl:0").await,
        "reattach should refresh the shell's agent-bound canvasctl credential"
    );
}

#[tokio::test]
async fn daemon_restart_replays_delegation_ticket_for_reattached_worker() {
    let mut d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("initial ws connect");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    ws.send(Message::Text(
        json!({
            "cmd": "delegate", "from": "orchestrator", "name": "restart-child",
            "command": "bash", "task": "wait for the operator", "cwd": ".",
            "workspace_id": null, "permission": "full"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "delegation"
    })
    .await;
    let child = seen
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("delegation spawns a child agent")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    let edge_id = seen.iter().find(|m| m["type"] == "delegation").unwrap()["edge_id"]
        .as_str()
        .unwrap()
        .to_string();
    // The PTY can report its prompt before the delegation event.
    let is_child_activity = |m: &Value| m["type"] == "activity" && m["agent_id"] == child;
    if !seen.iter().any(is_child_activity) {
        let ready = collect_until(&mut ws, Duration::from_secs(5), is_child_activity).await;
        assert!(
            ready.iter().any(is_child_activity),
            "child shell never produced its initial prompt"
        );
    }

    let _ = ws.close(None).await;
    d.restart();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("reconnected ws after daemon restart");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");
    let agent = snap["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent["agent_id"] == child)
        .expect("snapshot should retain the delegated worker");
    assert_ne!(agent["status"], "exited", "worker shim should reattach");

    ws.send(Message::Binary(
        pty_frame(&child, b"echo 'CANVAS_RESULT: restarted worker finished'\r").into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(8), |m| {
        m["type"] == "result" && m["edge_id"] == edge_id
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "result"
            && m["summary"]
                .as_str()
                .is_some_and(|summary| summary.contains("restarted worker finished"))),
        "reattached worker result must resolve its persisted ticket; events: {seen:?}"
    );
}

#[tokio::test]
async fn repo_write_requires_a_registered_repository_not_only_a_vault_grant() {
    let d = Daemon::start();
    let vault = d.home.join("vault");
    let workspace = d.home.join("workspace");
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::write(vault.join("private.md"), "original vault contents").unwrap();
    std::fs::write(workspace.join("README.md"), "workspace original").unwrap();

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    // An explicit Vault grant makes the path accessible to vault features,
    // but must not authorize repository editor writes.
    ws.send(Message::Text(
        json!({"cmd":"vault_register","dir":vault.to_str().unwrap()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "vault_discovered"
    })
    .await;
    ws.send(Message::Text(
        json!({
            "cmd":"repo_write", "dir":vault.to_str().unwrap(), "path":"private.md",
            "text":"overwritten", "base_text":"original vault contents"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "error"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("repository is not registered")
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "error"),
        "Vault grant must not grant repo-write access: {seen:?}"
    );
    assert_eq!(
        std::fs::read_to_string(vault.join("private.md")).unwrap(),
        "original vault contents"
    );

    // Registering a workspace is the explicit action that grants the Code
    // Editor write path for that repository.
    ws.send(Message::Text(
        json!({"cmd":"create_workspace","name":"writable","repo":workspace.to_str().unwrap()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "workspace_created"
    })
    .await;
    ws.send(Message::Text(
        json!({
            "cmd":"repo_write", "dir":workspace.to_str().unwrap(), "path":"README.md",
            "text":"workspace updated", "base_text":"workspace original"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "repo_file" && m["path"] == "README.md"
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "repo_file"),
        "registered workspace should remain editable: {seen:?}"
    );
    assert_eq!(
        std::fs::read_to_string(workspace.join("README.md")).unwrap(),
        "workspace updated"
    );

    let _ = std::fs::remove_dir_all(vault);
    let _ = std::fs::remove_dir_all(workspace);
}

#[tokio::test]
async fn delegation_resolves_on_canvas_result() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    ws.send(Message::Text(
        json!({
            "cmd": "delegate", "from": "orchestrator", "name": "child",
            "command": "bash", "task": "prove it", "cwd": ".",
            "workspace_id": null, "permission": "full"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "delegation"
    })
    .await;
    let child = seen
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("delegation spawns a child agent")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    let edge_id = seen.iter().find(|m| m["type"] == "delegation").unwrap()["edge_id"]
        .as_str()
        .unwrap()
        .to_string();

    // The PTY process is announced before its shell necessarily finishes
    // startup. Wait for the first visible prompt so this test exercises
    // result handling rather than racing bash's initial line setup.
    let ready = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "activity" && m["agent_id"] == child
    })
    .await;
    assert!(
        ready.iter().any(|m| m["type"] == "activity"),
        "child shell never produced its initial prompt"
    );

    // Child prints the protocol line; the tail scanner resolves the edge.
    ws.send(Message::Binary(
        pty_frame(&child, b"echo 'CANVAS_RESULT: shipped it'\r").into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(8), |m| m["type"] == "result").await;
    let result = seen.iter().find(|m| m["type"] == "result").unwrap_or_else(|| {
        let transcript = std::fs::read(d.repo.join(".canvas/transcripts").join(format!("{child}.bin")))
            .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
            .unwrap_or_else(|error| format!("<transcript unavailable: {error}>"));
        let parsed = canvasd::agent::canvas_result_line(&transcript);
        panic!("edge must resolve; events: {seen:?}; parsed: {parsed:?}; transcript: {transcript:?}")
    });
    assert_eq!(result["edge_id"].as_str().unwrap(), edge_id);
    assert!(result["summary"].as_str().unwrap().contains("shipped it"));
}

/// Scan binary PTY frames for `needle` (echoed input / command output)
/// until the deadline; skips control messages.
async fn collect_pty_until(ws: &mut Ws, timeout: Duration, needle: &[u8]) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(Message::Binary(b)))) => {
                if b.windows(needle.len()).any(|w| w == needle) {
                    return true;
                }
            }
            Ok(Some(Ok(_))) => continue,
            _ => return false,
        }
    }
    false
}

#[tokio::test]
async fn typed_memory_cards_roundtrip_through_the_real_daemon_protocol() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut ws, Duration::from_secs(3)).await;

    ws.send(Message::Text(
        json!({
            "cmd":"memory_cards_write",
            "scope_id":"main",
            "request_id":"memory-write-1",
            "cards":[{
                "card_id":"card-1",
                "scope_id":"main",
                "category":"Gotchas",
                "title":"Build wrapper",
                "content":"Run the workspace wrapper before packaging.",
                "targets":["agent-1"]
            }]
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "memory_cards_write_result" && m["request_id"] == "memory-write-1"
    })
    .await;
    let result = seen
        .iter()
        .find(|m| m["type"] == "memory_cards_write_result")
        .unwrap();
    assert_eq!(result["success"], true);
    let cards = seen.iter().find(|m| m["type"] == "memory_cards").unwrap();
    assert_eq!(cards["scope_id"], "main");
    assert_eq!(cards["cards"][0]["category"], "Gotchas");
    assert_eq!(cards["cards"][0]["targets"][0], "agent-1");

    ws.send(Message::Text(
        json!({"cmd":"memory_cards_read","scope_id":"main"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let read = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "memory_cards"
    })
    .await;
    assert_eq!(
        read.last().unwrap()["cards"][0]["content"],
        "Run the workspace wrapper before packaging."
    );

    ws.send(Message::Text(json!({
        "cmd":"memory_cards_write", "scope_id":"missing-workspace", "request_id":"memory-write-2", "cards":[]
    }).to_string().into())).await.unwrap();
    let rejected = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "memory_cards_write_result" && m["request_id"] == "memory-write-2"
    })
    .await;
    let result = rejected
        .iter()
        .find(|m| m["type"] == "memory_cards_write_result")
        .unwrap();
    assert_eq!(result["success"], false);
    assert!(result["error"]
        .as_str()
        .unwrap()
        .contains("unknown memory scope"));

    ws.send(Message::Text(
        json!({
            "cmd":"memory_cards_write", "scope_id":"main", "request_id":"memory-write-3",
            "cards":[{"card_id":"bad-card", "scope_id":"main", "category":"Other", "title":"", "content":"x", "targets":[]}]
        }).to_string().into(),
    )).await.unwrap();
    let invalid = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "memory_cards_write_result" && m["request_id"] == "memory-write-3"
    })
    .await;
    let result = invalid
        .iter()
        .find(|m| m["type"] == "memory_cards_write_result")
        .unwrap();
    assert_eq!(result["success"], false);
    assert!(result["error"]
        .as_str()
        .unwrap()
        .contains("unsupported memory card category"));
}

#[tokio::test]
async fn supervised_input_is_gated_until_approved() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    // Drain the snapshot.
    let _ = next_ctrl(&mut ws, Duration::from_secs(3)).await;

    ws.send(Message::Text(
        json!({"cmd":"spawn_agent","name":"sup","command":"bash","cwd":".","permission":"supervised"})
            .to_string().into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Destructive input is held, not written.
    ws.send(Message::Binary(
        pty_frame(&agent_id, b"rm -rf nope.txt\n").into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "needs_approval"
    })
    .await;
    let held = seen.iter().find(|m| m["type"] == "needs_approval");
    assert!(
        held.is_some(),
        "supervised agent must gate destructive input"
    );
    assert!(held.unwrap()["line"].as_str().unwrap().contains("rm -rf"));

    // Denied input never reaches the PTY; approving after a deny is a no-op.
    ws.send(Message::Text(
        json!({"cmd":"deny_input","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    ws.send(Message::Text(
        json!({"cmd":"approve_input","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "approval_failed" && m["pending"] == false
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "approval_failed"),
        "deny must drop the stashed input"
    );

    // Approved input is released to the PTY — bash runs it and the marker
    // output proves delivery (line echo depends on readline timing, so the
    // assertion follows the executed command, not the echo).
    ws.send(Message::Binary(
        pty_frame(&agent_id, b"rm -rf nope.txt; echo approved-hit-7f3\n").into(),
    ))
    .await
    .unwrap();
    let _ = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "needs_approval"
    })
    .await;
    ws.send(Message::Text(
        json!({"cmd":"approve_input","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    assert!(
        collect_pty_until(&mut ws, Duration::from_secs(5), b"approved-hit-7f3").await,
        "approved input must reach the agent's PTY"
    );
}

#[tokio::test]
async fn automation_guardrails_fire() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut ws, Duration::from_secs(3)).await;

    // Save an automation: deny policy for gated input, 10s hang limit.
    ws.send(Message::Text(
        json!({
            "cmd": "create_automation",
            "name": "nightly",
            "prompt": "sleep 30",
            "command": "bash",
            "workspace_id": null,
            "permission": "supervised",
            "idle_secs": 10,
            "on_approval": "deny"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "automation_saved"
    })
    .await;
    let auto_id = seen
        .iter()
        .find(|m| m["type"] == "automation_saved")
        .unwrap()["automation"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // Run it → agent spawns under automation meta.
    ws.send(Message::Text(
        json!({"cmd":"run_automation","automation_id":auto_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Deny policy: gated input surfaces as needs_attention, never needs_approval.
    ws.send(Message::Binary(
        pty_frame(&agent_id, b"sudo rm -rf /\n").into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "needs_attention" || m["type"] == "needs_approval"
    })
    .await;
    assert!(seen.iter().any(|m| m["type"] == "needs_attention"));
    assert!(!seen.iter().any(|m| m["type"] == "needs_approval"));

    // Hang guardrail: agent goes silent; after idle_secs an alert fires once.
    let seen = collect_until(&mut ws, Duration::from_secs(14), |m| {
        m["type"] == "needs_attention" && m["reason"].as_str().unwrap_or("").contains("silent")
    })
    .await;
    assert!(
        seen.iter()
            .any(|m| m["reason"].as_str().unwrap_or("").contains("silent")),
        "idle agent must raise a hang alert"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn restart_restores_automation_guardrails_for_reattached_agent() {
    let mut d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut ws, Duration::from_secs(3)).await;

    ws.send(Message::Text(
        json!({
            "cmd": "create_automation",
            "name": "restart-guardrails",
            "prompt": "sleep 60",
            "command": "bash",
            "workspace_id": null,
            "permission": "supervised",
            "idle_secs": 30,
            "on_approval": "deny"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "automation_saved"
    })
    .await;
    let automation_id = seen
        .iter()
        .find(|m| m["type"] == "automation_saved")
        .unwrap()["automation"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    ws.send(Message::Text(
        json!({"cmd":"run_automation","automation_id":automation_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    drop(ws);

    d.restart();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let snapshot = seen
        .iter()
        .find(|m| m["type"] == "snapshot")
        .expect("restart snapshot");
    let agent = snapshot["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent["agent_id"] == agent_id)
        .expect("automation agent in restart snapshot");
    assert_ne!(
        agent["status"].as_str().unwrap(),
        "exited",
        "daemon restart must reattach the still-running automation shell"
    );

    ws.send(Message::Binary(
        pty_frame(&agent_id, b"rm -rf ./e2e-no-such-dir\n").into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "needs_attention" || m["type"] == "needs_approval"
    })
    .await;
    assert!(
        seen.iter().any(|m| {
            m["type"] == "needs_attention"
                && m["reason"]
                    .as_str()
                    .unwrap_or("")
                    .contains("automation policy denied")
        }),
        "reattached automation agent must restore its deny guardrail: {seen:?}"
    );
    assert!(
        !seen.iter().any(|m| m["type"] == "needs_approval"),
        "restored deny guardrail must not degrade to an operator approval: {seen:?}"
    );
    assert_eq!(automation_tick_state(&d.repo, &agent_id), "started");
}

#[cfg(unix)]
#[tokio::test]
async fn automation_process_exit_records_ended_transport_state() {
    let d = Daemon::start();
    install_fake_clis(&d.home, &[("quickexit", "#!/bin/sh\nexit 0\n".to_string())]);
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;

    ws.send(Message::Text(
        json!({
            "cmd": "create_automation",
            "name": "quick-exit-automation",
            "prompt": "",
            "command": "quickexit",
            "workspace_id": null,
            "permission": "supervised",
            "idle_secs": 10,
            "on_approval": "deny"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "automation_saved"
    })
    .await;
    let automation_id = seen
        .iter()
        .find(|m| m["type"] == "automation_saved")
        .unwrap()["automation"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Text(
        json!({"cmd":"run_automation","automation_id":automation_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    assert!(
        automation_tick_state_becomes(&d.repo, &agent_id, "ended", Duration::from_secs(6)).await,
        "final automation process exit must close the occurrence as transport-ended"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn pausing_schedule_keeps_running_automation_process_alive() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;

    ws.send(Message::Text(
        json!({
            "cmd": "create_automation",
            "name": "pause-during-run",
            "prompt": "",
            "command": "bash",
            "workspace_id": null,
            "permission": "supervised",
            "idle_secs": 10,
            "on_approval": "deny",
            "interval_secs": 3600
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "automation_saved"
    })
    .await;
    let automation_id = seen
        .iter()
        .find(|m| m["type"] == "automation_saved")
        .unwrap()["automation"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Text(
        json!({"cmd":"run_automation","automation_id":automation_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    ws.send(Message::Text(
        json!({"cmd":"set_automation_enabled","automation_id":automation_id,"enabled":false})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "automation_saved" && m["automation"]["id"] == automation_id
    })
    .await;
    let saved = seen
        .iter()
        .find(|m| m["type"] == "automation_saved" && m["automation"]["id"] == automation_id)
        .expect("pause acknowledgement");
    assert!(saved["automation"]["next_run_at"].is_null());
    tokio::time::sleep(Duration::from_millis(300)).await;

    let db = rusqlite::Connection::open(d.repo.join(".canvas/board.db")).unwrap();
    let status: String = db
        .query_row(
            "SELECT status FROM agents WHERE id=?1",
            [agent_id.as_str()],
            |row| row.get(0),
        )
        .unwrap();
    assert_ne!(
        status, "exited",
        "pausing a schedule must not kill its active run"
    );
    drop(db);
    assert_eq!(automation_tick_state(&d.repo, &agent_id), "started");

    ws.send(Message::Text(
        json!({"cmd":"kill_agent","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn manual_automation_spawn_failure_preserves_prelinked_correlation() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;

    ws.send(Message::Text(
        json!({
            "cmd": "create_automation",
            "name": "missing-workspace-automation",
            "prompt": "",
            "command": "bash",
            "workspace_id": "missing-workspace",
            "permission": "supervised",
            "idle_secs": 10,
            "on_approval": "deny"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "automation_saved"
    })
    .await;
    let automation_id = seen
        .iter()
        .find(|m| m["type"] == "automation_saved")
        .unwrap()["automation"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Text(
        json!({"cmd":"run_automation","automation_id":automation_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let _ = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "error").await;

    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        let row: Option<(String, String, String)> = rusqlite::Connection::open(
            d.repo.join(".canvas/board.db"),
        )
        .unwrap()
        .query_row(
            "SELECT state,due_at,agent_id FROM automation_ticks WHERE automation_id=?1 ORDER BY rowid DESC LIMIT 1",
            [automation_id.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .ok();
        if let Some((state, due, agent)) = row {
            if state == "spawn_failed" {
                assert_eq!(due, format!("manual:{agent}"));
                assert!(!agent.is_empty());
                break;
            }
        }
        assert!(
            Instant::now() < deadline,
            "manual launch failure must reconcile its prelinked reservation"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn restart_marks_unspawned_reserved_automation_tick_interrupted() {
    let mut d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;
    ws.send(Message::Text(
        json!({
            "cmd": "create_automation",
            "name": "orphaned-reservation",
            "prompt": "",
            "command": "bash",
            "workspace_id": null,
            "permission": "supervised",
            "idle_secs": 10,
            "on_approval": "deny",
            "interval_secs": 3600
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "automation_saved"
    })
    .await;
    let automation_id = seen
        .iter()
        .find(|m| m["type"] == "automation_saved")
        .unwrap()["automation"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    drop(ws);

    // Durable shape left by a host/daemon crash after the transactional
    // claim but before the spawn worker could create or receipt a PTY.
    rusqlite::Connection::open(d.repo.join(".canvas/board.db"))
        .unwrap()
        .execute(
            "INSERT INTO automation_ticks(automation_id,due_at,agent_id) VALUES(?1,'2020-01-01 00:00:00','orphaned-worker')",
            [automation_id.as_str()],
        )
        .unwrap();
    d.restart();

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("restart ws connect");
    let _ = collect_until(&mut ws, Duration::from_secs(4), |m| m["type"] == "snapshot").await;
    let (state, agent): (String, Option<String>) = rusqlite::Connection::open(d.repo.join(".canvas/board.db"))
        .unwrap()
        .query_row(
            "SELECT state,agent_id FROM automation_ticks WHERE automation_id=?1 AND due_at='2020-01-01 00:00:00'",
            [automation_id.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(state, "interrupted");
    assert_eq!(agent.as_deref(), Some("orphaned-worker"));
}

/// Chain fallback end-to-end: a workspace chain of fake CLIs where `claude`
/// dies at launch and `codex` idles. The daemon must announce the original
/// spawn, then a replacement spawned as the next chain entry with
/// `fallback_from` marking the substitution — the same events the Tauri
/// shell now emits through its mirrored watcher.
#[cfg(unix)]
#[tokio::test]
async fn chain_fallback_respawns_dead_cli_as_next_chain_entry() {
    let d = Daemon::start();
    // Fake CLIs must win resolution inside the PTY's login shell:
    // ~/.bash_profile runs after /etc/profile, so this prepend survives
    // path_helper-style PATH reordering. `claude` dies instantly; `codex`
    // idles long enough to observe the replacement (and is killed after).
    let fakebin = d.home.join("fakebin");
    std::fs::create_dir_all(&fakebin).unwrap();
    for (name, body) in [
        ("claude", "#!/bin/sh\nexit 1\n"),
        ("codex", "#!/bin/sh\nexec sleep 30\n"),
    ] {
        let path = fakebin.join(name);
        std::fs::write(&path, body).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    std::fs::write(
        d.home.join(".bash_profile"),
        format!("export PATH=\"{}:$PATH\"\n", fakebin.display()),
    )
    .unwrap();

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    ws.send(Message::Text(
        json!({"cmd":"create_workspace","name":"chain-ws","repo":d.repo.to_str().unwrap()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "workspace_created"
    })
    .await;
    let ws_id = seen
        .iter()
        .find(|m| m["type"] == "workspace_created")
        .unwrap()["workspace_id"]
        .as_str()
        .unwrap()
        .to_string();

    // The configured chain drives the fallback order — no reliance on what
    // the host machine happens to have installed.
    ws.send(Message::Text(
        json!({"cmd":"set_agent_chain","workspace_id":ws_id,"chain":["claude","codex"]})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();

    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "chain-agent", "command": "claude",
            "cwd": ".", "workspace_id": ws_id, "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let first = seen.iter().find(|m| m["type"] == "spawned").unwrap();
    assert_eq!(first["command"].as_str().unwrap_or(""), "claude");
    assert!(first["fallback_from"].is_null());

    // The fake claude exits instantly — within seconds the daemon must
    // announce the replacement: same workspace, codex command, the dead
    // CLI marked as the fallback origin.
    let seen = collect_until(&mut ws, Duration::from_secs(10), |m| {
        m["type"] == "spawned" && m["fallback_from"].as_str() == Some("claude")
    })
    .await;
    let replacement = seen
        .iter()
        .find(|m| m["type"] == "spawned" && m["fallback_from"].as_str() == Some("claude"))
        .unwrap_or_else(|| panic!("no fallback replacement announced; saw {seen:?}"));
    assert_eq!(replacement["command"].as_str().unwrap_or(""), "codex");
    assert_eq!(
        replacement["workspace_id"].as_str().unwrap_or(""),
        ws_id.as_str()
    );
    let replacement_id = replacement["agent_id"].as_str().unwrap().to_string();

    // The replacement is a live agent: killing it is operator intent and
    // must not respawn further down the chain.
    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":replacement_id,"action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(6), |m| {
        m["type"] == "status" && m["agent_id"] == replacement_id && m["status"] == "exited"
    })
    .await;
    assert!(
        seen.iter()
            .any(|m| m["type"] == "status" && m["status"] == "exited"),
        "replacement must die on confirmed kill"
    );
    // No third spawn may appear: the chain ends at codex, and a deliberate
    // kill disarms the fallback either way.
    let seen = collect_until(&mut ws, Duration::from_secs(3), |m| m["type"] == "spawned").await;
    assert!(
        !seen.iter().any(|m| m["type"] == "spawned"),
        "a deliberate kill must not fall back; saw {seen:?}"
    );
}

/// Raw HTTP/1.1 roundtrip over plain TCP — the daemon's REST surface is
/// small enough that a hand-rolled request beats pulling in a client crate
/// for the e2e suite alone.
async fn raw_http(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if !body.is_empty() {
        req.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    req.push_str("\r\n");
    // Write-then-read with writes tolerant of reset: a rejecting server
    // (413 oversize) responds and closes long before an 11 MB body finishes
    // uploading, and the RST its close generates must not eat the response
    // the test is asserting on.
    let _ = stream.write_all(req.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let mut out = Vec::new();
    let read = stream.read_to_end(&mut out).await;
    assert!(
        read.is_ok() && !out.is_empty(),
        "no response read: {read:?}"
    );
    String::from_utf8_lossy(&out).to_string()
}

#[tokio::test]
async fn share_and_export_roundtrip_over_http() {
    let d = Daemon::start();
    let auth = format!("Bearer {}", d.token);

    // POST /api/share publishes the bytes and answers the share path. The
    // base64 decodes to "%PDF-e2e-bytes".
    let payload =
        json!({"title":"e2e digest","mime":"application/pdf","b64":"JVBERi1lMmUtYnl0ZXM="})
            .to_string();
    let res = raw_http(
        d.port,
        "POST",
        "/api/share",
        &[
            ("Authorization", auth.as_str()),
            ("Content-Type", "application/json"),
        ],
        payload.as_bytes(),
    )
    .await;
    assert!(
        res.starts_with("HTTP/1.1 200"),
        "share create failed: {res}"
    );
    let body = res.split("\r\n\r\n").nth(1).unwrap_or("");
    let created: Value = serde_json::from_str(body).unwrap();
    let share_path = created["url"].as_str().unwrap();
    assert!(share_path.starts_with("/share/"), "got {share_path}");

    // GET /share/{id} is public — no token — and streams the exact bytes
    // back with the mime type and an inline pdf filename.
    let res = raw_http(d.port, "GET", share_path, &[], b"").await;
    assert!(res.starts_with("HTTP/1.1 200"), "share get failed: {res}");
    assert!(res.contains("content-type: application/pdf"), "got: {res}");
    assert!(
        res.contains("content-disposition: inline; filename=\"e2e digest.pdf\""),
        "got: {res}"
    );
    assert!(
        res.to_ascii_lowercase()
            .contains("x-content-type-options: nosniff"),
        "got: {res}"
    );
    assert!(res.contains("%PDF-e2e-bytes"), "body missing: {res}");

    // Unknown ids 404 with the same message either shell serves.
    let res = raw_http(d.port, "GET", "/share/0000000000000000", &[], b"").await;
    assert!(res.starts_with("HTTP/1.1 404"), "got: {res}");

    // The share endpoint rejects oversize payloads with 413 and bad base64
    // with 400 — the two rejection paths share::DecodeError keeps distinct.
    use base64::Engine;
    let oversized = json!({
        "title": "big",
        "mime": "application/pdf",
        "b64": base64::engine::general_purpose::STANDARD.encode(vec![0u8; 8 * 1024 * 1024 + 1]),
    })
    .to_string();
    let res = raw_http(
        d.port,
        "POST",
        "/api/share",
        &[
            ("Authorization", auth.as_str()),
            ("Content-Type", "application/json"),
        ],
        oversized.as_bytes(),
    )
    .await;
    assert!(
        res.starts_with("HTTP/1.1 413"),
        "got: {}",
        &res[..200.min(res.len())]
    );
    let bad = json!({"title":"x","mime":"m","b64":"!!!"}).to_string();
    let res = raw_http(
        d.port,
        "POST",
        "/api/share",
        &[
            ("Authorization", auth.as_str()),
            ("Content-Type", "application/json"),
        ],
        bad.as_bytes(),
    )
    .await;
    assert!(res.starts_with("HTTP/1.1 400"), "got: {res}");

    // GET /api/export answers the versioned dump; auth required.
    let res = raw_http(
        d.port,
        "GET",
        "/api/export",
        &[("Authorization", auth.as_str())],
        b"",
    )
    .await;
    assert!(res.starts_with("HTTP/1.1 200"), "export failed: {res}");
    assert!(res.contains("\"version\":1"), "got: {res}");
    assert!(res.contains("\"boards\""), "got: {res}");
}

#[tokio::test]
async fn share_http_rejects_publication_when_runtime_budget_is_full() {
    let d = Daemon::start();
    let auth = format!("Bearer {}", d.token);
    let payload =
        json!({"title":"e2e digest","mime":"application/pdf","b64":"JVBERi1lMmUtYnl0ZXM="})
            .to_string();
    let headers = [
        ("Authorization", auth.as_str()),
        ("Content-Type", "application/json"),
    ];
    {
        let response = raw_http(d.port, "POST", "/api/share", &headers, payload.as_bytes()).await;
        assert!(
            response.starts_with("HTTP/1.1 200"),
            "first share failed: {response}"
        );
    }
    // Fill the process-local entry-count budget using small PDFs. Share cache
    // is intentionally in-memory, so the route should reject with a clear 429.
    for index in 1..canvasd::share::MAX_SHARED_ARTIFACTS {
        let body = json!({"title":format!("e2e {index}"),"mime":"application/pdf","b64":"JVBERi1lMmUtYnl0ZXM="}).to_string();
        let response = raw_http(d.port, "POST", "/api/share", &headers, body.as_bytes()).await;
        assert!(
            response.starts_with("HTTP/1.1 200"),
            "share {index} failed: {response}"
        );
    }
    let response = raw_http(d.port, "POST", "/api/share", &headers, payload.as_bytes()).await;
    assert!(
        response.starts_with("HTTP/1.1 429"),
        "capacity response should be 429: {response}"
    );
    assert!(
        response.contains("share storage limit reached"),
        "capacity message missing: {response}"
    );
}

#[tokio::test]
async fn public_share_active_content_is_downloaded_not_rendered() {
    use base64::Engine;

    let d = Daemon::start();
    let auth = format!("Bearer {}", d.token);
    for (title, mime, content) in [
        (
            "proof.html",
            "text/html",
            "<script>document.title='xss'</script>",
        ),
        (
            "icon.svg",
            "image/svg+xml",
            "<svg onload=\"alert(1)\"></svg>",
        ),
    ] {
        let payload = json!({
            "title": title,
            "mime": mime,
            "b64": base64::engine::general_purpose::STANDARD.encode(content),
        })
        .to_string();
        let created = raw_http(
            d.port,
            "POST",
            "/api/share",
            &[
                ("Authorization", auth.as_str()),
                ("Content-Type", "application/json"),
            ],
            payload.as_bytes(),
        )
        .await;
        assert!(created.starts_with("HTTP/1.1 200"), "{created}");
        let body = created.split("\r\n\r\n").nth(1).unwrap_or("");
        let share_path = serde_json::from_str::<Value>(body).unwrap()["url"]
            .as_str()
            .unwrap()
            .to_string();

        // A browser following the public URL must receive a download with
        // the original name, never an executable HTML/SVG response.
        let response = raw_http(d.port, "GET", &share_path, &[], b"").await;
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        let headers = response
            .split("\r\n\r\n")
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        assert!(
            headers.contains("content-type: application/octet-stream"),
            "{headers}"
        );
        assert!(
            headers.contains(&format!(
                "content-disposition: attachment; filename=\"{title}\""
            )),
            "{headers}"
        );
        assert!(
            headers.contains("x-content-type-options: nosniff"),
            "{headers}"
        );
        assert!(response.contains(content), "body missing: {response}");
    }
}

/// Install fake CLIs the PTY's login shell resolves first: ~/.bash_profile
/// runs after /etc/profile, so this prepend survives path_helper-style
/// PATH reordering. Each entry is (cli name, script body).
#[cfg(unix)]
fn install_fake_clis(home: &std::path::Path, clis: &[(&str, String)]) {
    let fakebin = home.join("fakebin");
    std::fs::create_dir_all(&fakebin).unwrap();
    for (name, body) in clis {
        let path = fakebin.join(name);
        std::fs::write(&path, body).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    std::fs::write(
        home.join(".bash_profile"),
        format!("export PATH=\"{}:$PATH\"\n", fakebin.display()),
    )
    .unwrap();
}

/// Create a workspace over the daemon's repo and pin its fallback chain;
/// returns the workspace id. The configured chain drives fallback order —
/// no reliance on what the host machine happens to have installed.
#[cfg(unix)]
async fn workspace_with_chain(ws: &mut Ws, d: &Daemon, chain: &[&str]) -> String {
    ws.send(Message::Text(
        json!({"cmd":"create_workspace","name":"chain-ws","repo":d.repo.to_str().unwrap()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(ws, Duration::from_secs(3), |m| {
        m["type"] == "workspace_created"
    })
    .await;
    let ws_id = seen
        .iter()
        .find(|m| m["type"] == "workspace_created")
        .unwrap()["workspace_id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Text(
        json!({"cmd":"set_agent_chain","workspace_id":ws_id,"chain":chain})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    ws_id
}

#[cfg(unix)]
fn automation_tick_state(repo: &std::path::Path, agent_id: &str) -> String {
    rusqlite::Connection::open(repo.join(".canvas/board.db"))
        .unwrap()
        .query_row(
            "SELECT state FROM automation_ticks WHERE agent_id=?1 ORDER BY rowid DESC LIMIT 1",
            [agent_id],
            |row| row.get(0),
        )
        .unwrap()
}

#[cfg(unix)]
async fn automation_tick_state_becomes(
    repo: &std::path::Path,
    agent_id: &str,
    expected: &str,
    timeout: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if automation_tick_state(repo, agent_id) == expected {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

/// Poll a file for `needle` until the deadline — the fake-CLI marker files
/// are written from inside PTYs, so timing is inherently asynchronous.
#[cfg(unix)]
async fn file_contains(path: &std::path::Path, needle: &str, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Ok(text) = std::fs::read_to_string(path) {
            if text.contains(needle) {
                return true;
            }
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    false
}

/// A shell script body that appends every stdin line to `log` and then
/// keeps reading (idles) — the stand-in for a CLI waiting on operator
/// input. What it never does is produce stdout, so idle detection is
/// undisturbed.
#[cfg(unix)]
fn stdin_logger_script(log: &std::path::Path) -> String {
    format!(
        "#!/bin/sh\nwhile IFS= read -r line; do printf '%s\\n' \"$line\" >> '{}'; done\n",
        log.display()
    )
}

#[cfg(unix)]
#[tokio::test]
async fn explicit_model_spawn_preserves_provider_session_and_does_not_cross_cli_fallback() {
    let d = Daemon::start();
    install_fake_clis(
        &d.home,
        &[
            (
                "claude",
                "#!/bin/sh
sleep 1
exit 1
"
                .to_string(),
            ),
            (
                "codex",
                "#!/bin/sh
sleep 30
"
                .to_string(),
            ),
        ],
    );
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;
    let ws_id = workspace_with_chain(&mut ws, &d, &["claude", "codex"]).await;
    let name = "explicit-model-agent";

    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": name, "command": "claude --model sonnet",
            "cwd": ".", "workspace_id": ws_id, "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(6), |m| m["type"] == "spawned").await;
    let first = seen
        .iter()
        .find(|m| m["type"] == "spawned" && m["name"] == name)
        .unwrap_or_else(|| panic!("explicit model spawn missing: {seen:?}"));
    assert_eq!(first["command"], "claude --model sonnet");
    assert_eq!(first["session"]["provider"], "claude-code");
    assert_eq!(first["session"]["strategy"], "explicit-id");
    assert_eq!(
        first["session"]["capabilities"]["restore"], "exact_session",
        "an explicit model must retain the provider session contract"
    );
    let agent_id = first["agent_id"].as_str().unwrap().to_string();

    let seen = collect_until(&mut ws, Duration::from_secs(6), |m| {
        m["type"] == "status" && m["agent_id"] == agent_id && m["status"] == "exited"
    })
    .await;
    assert!(
        seen.iter().any(|m| {
            m["type"] == "status" && m["agent_id"] == agent_id && m["status"] == "exited"
        }),
        "the fake Claude process should exit during this test: {seen:?}"
    );
    assert!(
        !seen
            .iter()
            .any(|m| m["type"] == "spawned" && m["fallback_from"] == "claude"),
        "an operator-selected model must not silently move onto another provider: {seen:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn automation_run_follows_workspace_after_board_move() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;

    ws.send(Message::Text(
        json!({"cmd":"create_workspace","name":"moving-automation-ws","repo":d.repo.to_str().unwrap()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "workspace_created"
    })
    .await;
    let workspace_id = seen
        .iter()
        .find(|m| m["type"] == "workspace_created")
        .unwrap()["workspace_id"]
        .as_str()
        .unwrap()
        .to_string();

    ws.send(Message::Text(
        json!({
            "cmd": "create_automation",
            "name": "moving-board-automation",
            "prompt": "",
            "command": "bash",
            "workspace_id": workspace_id,
            "permission": "supervised",
            "idle_secs": 10,
            "on_approval": "deny"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "automation_saved"
    })
    .await;
    let automation_id = seen
        .iter()
        .find(|m| m["type"] == "automation_saved")
        .unwrap()["automation"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    ws.send(Message::Text(
        json!({"cmd":"create_board","name":"release-board"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "board_created"
    })
    .await;
    let board_id = seen.iter().find(|m| m["type"] == "board_created").unwrap()["board_id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Text(
        json!({"cmd":"move_to_board","node_id":workspace_id,"board_id":board_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "board_moved" && m["node_id"] == workspace_id && m["board_id"] == board_id
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "board_moved"),
        "workspace board move was not acknowledged: {seen:?}"
    );

    ws.send(Message::Text(
        json!({"cmd":"run_automation","automation_id":automation_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(6), |m| m["type"] == "spawned").await;
    let spawned = seen
        .iter()
        .find(|m| m["type"] == "spawned")
        .unwrap_or_else(|| panic!("automation did not spawn after board move: {seen:?}"));
    assert_eq!(spawned["workspace_id"], workspace_id);
    assert_eq!(
        spawned["board_id"], board_id,
        "automation must execute on the workspace's current board, not the board captured when it was configured"
    );
    let agent_id = spawned["agent_id"].as_str().unwrap().to_string();
    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
}

/// Issue #78 acceptance: an automation whose CLI dies at launch must
/// respawn as the next chain entry with its guardrails (deny-approvals,
/// idle alert) and its prompt intact. The dying CLI here outlives the
/// synchronous prompt write — so the write lands in the kernel PTY buffer
/// of a process that never reads it, the exact loss the fallback-state
/// copy now survives: it is re-injected into the replacement instead of
/// being cleared on write.
#[cfg(unix)]
#[tokio::test]
async fn automation_fallback_keeps_prompt_and_guardrails() {
    let d = Daemon::start();
    let prompt_log = d.home.join("prompt.log");
    install_fake_clis(
        &d.home,
        &[
            // Alive when the prompt is written (sync injection), dead a
            // second later — the write delivered nothing.
            ("claude", "#!/bin/sh\nsleep 1\nexit 1\n".to_string()),
            ("codex", stdin_logger_script(&prompt_log)),
        ],
    );

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;
    let ws_id = workspace_with_chain(&mut ws, &d, &["claude", "codex"]).await;

    ws.send(Message::Text(
        json!({
            "cmd": "create_automation",
            "name": "nightly-fb",
            "prompt": "harvest the quarterly report",
            "command": "claude",
            "workspace_id": ws_id,
            "permission": "supervised",
            "idle_secs": 10,
            "on_approval": "deny"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "automation_saved"
    })
    .await;
    let auto_id = seen
        .iter()
        .find(|m| m["type"] == "automation_saved")
        .unwrap()["automation"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    ws.send(Message::Text(
        json!({"cmd":"run_automation","automation_id":auto_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    // The original spawn is announced first…
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let first = seen.iter().find(|m| m["type"] == "spawned").unwrap();
    assert_eq!(first["command"].as_str().unwrap_or(""), "claude");
    // …then the chain replacement once claude's early death is processed.
    let seen = collect_until(&mut ws, Duration::from_secs(10), |m| {
        m["type"] == "spawned" && m["fallback_from"].as_str() == Some("claude")
    })
    .await;
    let replacement = seen
        .iter()
        .find(|m| m["type"] == "spawned" && m["fallback_from"].as_str() == Some("claude"))
        .unwrap_or_else(|| panic!("automation must fall back to codex; saw {seen:?}"));
    assert_eq!(replacement["command"].as_str().unwrap_or(""), "codex");
    let replacement_id = replacement["agent_id"].as_str().unwrap().to_string();
    assert_eq!(
        automation_tick_state(&d.repo, &replacement_id),
        "started",
        "fallback must move the active automation occurrence instead of closing it"
    );

    // Prompt intact: although the original write landed in a dead-end
    // buffer, the fallback-state copy survives writes, so the replacement
    // is re-injected (through the gate, ~3s after the respawn).
    assert!(
        file_contains(
            &prompt_log,
            "harvest the quarterly report",
            Duration::from_secs(9)
        )
        .await,
        "replacement never received the automation prompt"
    );

    // Deny-approvals guardrail rode the fallback state: gated input on the
    // REPLACEMENT is dropped by policy, not held for a human.
    ws.send(Message::Binary(
        pty_frame(&replacement_id, b"sudo rm -rf /\n").into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "needs_attention" || m["type"] == "needs_approval"
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "needs_attention"
            && m["reason"]
                .as_str()
                .unwrap_or("")
                .contains("automation policy denied")),
        "replacement must keep the deny-approvals policy; saw {seen:?}"
    );
    assert!(
        !seen.iter().any(|m| m["type"] == "needs_approval"),
        "a policy-denied run must never wait on a human; saw {seen:?}"
    );

    // Idle alert rode too: the logger never prints, so after idle_secs of
    // silence the hang guardrail fires against the replacement.
    let seen = collect_until(&mut ws, Duration::from_secs(14), |m| {
        m["type"] == "needs_attention" && m["reason"].as_str().unwrap_or("").contains("silent")
    })
    .await;
    assert!(
        seen.iter()
            .any(|m| m["agent_id"].as_str() == Some(replacement_id.as_str())
                && m["reason"].as_str().unwrap_or("").contains("silent")),
        "replacement must keep the idle alert; saw {seen:?}"
    );
}

/// Issue #78 acceptance: immediate-exit fallback reliability. A CLI dying
/// during spawn can report its exit before the spawn path finishes
/// registering the fallback state — the registration gate makes the
/// watcher wait, so the chain continues deterministically. One iteration
/// would pass by luck most of the time; three in a row smoke out the
/// race.
#[cfg(unix)]
#[tokio::test]
async fn immediate_exit_fallback_is_reliable() {
    let d = Daemon::start();
    install_fake_clis(
        &d.home,
        &[
            ("claude", "#!/bin/sh\nexit 1\n".to_string()),
            ("codex", "#!/bin/sh\nexec sleep 60\n".to_string()),
        ],
    );

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;
    let ws_id = workspace_with_chain(&mut ws, &d, &["claude", "codex"]).await;

    for i in 0..3 {
        ws.send(Message::Text(
            json!({
                "cmd": "spawn_agent", "name": format!("racer-{i}"), "command": "claude",
                "cwd": ".", "workspace_id": ws_id, "permission": "auto"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    }
    // Every one of the three must produce a codex replacement — a missed
    // registration would end that chain silently.
    let mut replacements = std::collections::HashSet::new();
    let deadline = Instant::now() + Duration::from_secs(12);
    while Instant::now() < deadline && replacements.len() < 3 {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let Some(m) = next_ctrl(&mut ws, remaining).await else {
            break;
        };
        if m["type"] == "spawned" && m["fallback_from"].as_str() == Some("claude") {
            replacements.insert(m["agent_id"].as_str().unwrap().to_string());
        }
    }
    assert_eq!(
        replacements.len(),
        3,
        "every immediate exit must fall back — the registration gate may not outrun registration"
    );
}

/// The delegation ticket is part of the registration the gate protects:
/// a child dying at launch must move its ticket to the replacement, so the
/// result the replacement prints resolves the edge instead of the edge
/// failing with the dead original.
#[cfg(unix)]
#[tokio::test]
async fn delegation_ticket_survives_chain_fallback() {
    let d = Daemon::start();
    install_fake_clis(
        &d.home,
        &[
            ("claude", "#!/bin/sh\nexit 1\n".to_string()),
            (
                "codex",
                "#!/bin/sh\necho 'CANVAS_RESULT: fallback finished'\nexec sleep 30\n".to_string(),
            ),
        ],
    );

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;
    let ws_id = workspace_with_chain(&mut ws, &d, &["claude", "codex"]).await;

    ws.send(Message::Text(
        json!({
            "cmd": "delegate", "from": "orchestrator", "name": "child",
            "command": "claude", "task": "prove it", "cwd": ".",
            "workspace_id": ws_id, "permission": "full"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "delegation"
    })
    .await;
    let edge_id = seen.iter().find(|m| m["type"] == "delegation").unwrap()["edge_id"]
        .as_str()
        .unwrap()
        .to_string();

    let seen = collect_until(&mut ws, Duration::from_secs(12), |m| {
        m["type"] == "result" && m["edge_id"].as_str() == Some(edge_id.as_str())
    })
    .await;
    assert!(
        !seen
            .iter()
            .any(|m| m["type"] == "delegation_failed"
                && m["edge_id"].as_str() == Some(edge_id.as_str())),
        "the ticket must move to the replacement, not fail with the original; saw {seen:?}"
    );
    let result = seen
        .iter()
        .find(|m| m["type"] == "result" && m["edge_id"].as_str() == Some(edge_id.as_str()))
        .unwrap_or_else(|| {
            panic!("replacement's CANVAS_RESULT must resolve the edge; saw {seen:?}")
        });
    assert!(
        result["summary"]
            .as_str()
            .unwrap_or("")
            .contains("fallback finished"),
        "unexpected summary: {result:?}"
    );
}

/// A dead worker that already printed CANVAS_RESULT is finished, not a
/// fallback candidate: respawning it would transfer the ticket away before
/// the original transcript could resolve it.
#[cfg(unix)]
#[tokio::test]
async fn delegation_result_in_dead_worker_transcript_prevents_fallback() {
    let d = Daemon::start();
    install_fake_clis(
        &d.home,
        &[
            (
                "claude",
                "#!/bin/sh
echo 'CANVAS_RESULT: original finished'
exit 1
"
                .to_string(),
            ),
            (
                "codex",
                "#!/bin/sh
exec sleep 30
"
                .to_string(),
            ),
        ],
    );

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;
    let ws_id = workspace_with_chain(&mut ws, &d, &["claude", "codex"]).await;

    ws.send(Message::Text(
        json!({
            "cmd": "delegate", "from": "orchestrator", "name": "finished-child",
            "command": "claude", "task": "prove it", "cwd": ".",
            "workspace_id": ws_id, "permission": "full"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "delegation"
    })
    .await;
    let edge_id = seen.iter().find(|m| m["type"] == "delegation").unwrap()["edge_id"]
        .as_str()
        .unwrap()
        .to_string();

    let seen = collect_until(&mut ws, Duration::from_secs(8), |m| {
        m["type"] == "result" && m["edge_id"].as_str() == Some(edge_id.as_str())
    })
    .await;
    let result = seen
        .iter()
        .find(|m| m["type"] == "result" && m["edge_id"].as_str() == Some(edge_id.as_str()))
        .unwrap_or_else(|| panic!("original worker result must resolve the edge; saw {seen:?}"));
    assert_eq!(result["summary"].as_str(), Some("original finished"));
    assert!(
        !seen
            .iter()
            .any(|m| m["type"] == "spawned" && m["fallback_from"].as_str() == Some("claude")),
        "a finished worker must not fall back to codex: {seen:?}"
    );
}

/// Prompt disposition: input dropped by the deny policy is a deliberate
/// drop — it must NOT re-run on the replacement. The automation's prompt
/// is itself sensitive, so the run is denied at injection; the CLI then
/// dies inside the fallback window, the chain still respawns (the fallback
/// machinery is policy-blind), but the prompt log must stay empty.
#[cfg(unix)]
#[tokio::test]
async fn deny_dropped_prompt_does_not_retry_on_fallback() {
    let d = Daemon::start();
    let prompt_log = d.home.join("denied-prompt.log");
    install_fake_clis(
        &d.home,
        &[
            ("claude", "#!/bin/sh\nsleep 1\nexit 1\n".to_string()),
            ("codex", stdin_logger_script(&prompt_log)),
        ],
    );

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;
    let ws_id = workspace_with_chain(&mut ws, &d, &["claude", "codex"]).await;

    ws.send(Message::Text(
        json!({
            "cmd": "create_automation",
            "name": "denied-run",
            "prompt": "sudo rm -rf /tmp/nope",
            "command": "claude",
            "workspace_id": ws_id,
            "permission": "supervised",
            "idle_secs": 10,
            "on_approval": "deny"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "automation_saved"
    })
    .await;
    let auto_id = seen
        .iter()
        .find(|m| m["type"] == "automation_saved")
        .unwrap()["automation"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    ws.send(Message::Text(
        json!({"cmd":"run_automation","automation_id":auto_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    // The sensitive prompt is denied at injection on the original…
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "needs_attention"
            && m["reason"]
                .as_str()
                .unwrap_or("")
                .contains("automation policy denied")
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "needs_attention"),
        "deny policy must drop the sensitive prompt; saw {seen:?}"
    );
    // …the chain still respawns when the original dies…
    let seen = collect_until(&mut ws, Duration::from_secs(10), |m| {
        m["type"] == "spawned" && m["fallback_from"].as_str() == Some("claude")
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "spawned"),
        "the chain fallback itself is policy-blind and must still respawn; saw {seen:?}"
    );
    // …but the deliberately-dropped prompt never re-runs on the
    // replacement — 8s covers the 3s re-injection delay with margin.
    assert!(
        !file_contains(&prompt_log, "sudo rm -rf", Duration::from_secs(8)).await,
        "a deliberate deny-drop must not retry on the replacement"
    );
}

/// Long-prompt regression: input written while the PTY is still in
/// canonical mode is subject to the kernel's ~4KB canonical line buffer —
/// a long prompt written that early would silently truncate even though
/// write() reports success. The injection defers the bytes until the
/// launcher's stty has reconfigured the terminal, so a 6000-byte prompt
/// must arrive intact. Chain of one: no fallback involved.
#[cfg(unix)]
#[tokio::test]
async fn long_automation_prompt_arrives_untruncated() {
    let d = Daemon::start();
    let prompt_log = d.home.join("long-prompt.log");
    install_fake_clis(&d.home, &[("claude", stdin_logger_script(&prompt_log))]);

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;
    let ws_id = workspace_with_chain(&mut ws, &d, &["claude"]).await;

    // 6000 bytes of prompt — past the 4095-byte canonical line cap.
    let long_prompt = format!("sum{}rise", "x".repeat(6000));
    ws.send(Message::Text(
        json!({
            "cmd": "create_automation",
            "name": "long-runner",
            "prompt": long_prompt,
            "command": "claude",
            "workspace_id": ws_id,
            "permission": "auto",
            "idle_secs": 300,
            "on_approval": "hold"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "automation_saved"
    })
    .await;
    let auto_id = seen
        .iter()
        .find(|m| m["type"] == "automation_saved")
        .unwrap()["automation"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Text(
        json!({"cmd":"run_automation","automation_id":auto_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let _ = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;

    assert!(
        file_contains(&prompt_log, &long_prompt, Duration::from_secs(6)).await,
        "long prompt must arrive untruncated — canonical-mode truncation is silent"
    );
}

/// Held input keyed to a dead agent can never be approved — the exit
/// watcher drops it. Chain of one here (no fallback): the supervised
/// agent's held input must be gone once the process exits, so a late
/// approve finds nothing pending.
#[cfg(unix)]
#[tokio::test]
async fn held_input_is_dropped_when_the_agent_exits() {
    let d = Daemon::start();
    install_fake_clis(
        &d.home,
        &[("claude", "#!/bin/sh\nsleep 2\nexit 1\n".to_string())],
    );

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _ = next_ctrl(&mut ws, Duration::from_secs(5)).await;
    let ws_id = workspace_with_chain(&mut ws, &d, &["claude"]).await;

    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "holder", "command": "claude",
            "cwd": ".", "workspace_id": ws_id, "permission": "supervised"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Sensitive input is held for approval while the agent is still alive.
    ws.send(Message::Binary(
        pty_frame(&agent_id, b"sudo rm -rf /\n").into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "needs_approval"
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "needs_approval"),
        "supervised input must be held first; saw {seen:?}"
    );

    // The agent dies on its own (sleep 2) — wait for the exit, then a
    // late approval must find nothing: the exit watcher dropped the hold.
    let seen = collect_until(&mut ws, Duration::from_secs(8), |m| {
        m["type"] == "status"
            && m["agent_id"].as_str() == Some(agent_id.as_str())
            && m["status"] == "exited"
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "status"),
        "agent must exit on its own; saw {seen:?}"
    );
    ws.send(Message::Text(
        json!({"cmd":"approve_input","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "approval_failed" && m["pending"] == false
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "approval_failed"),
        "held input must be dropped at exit; saw {seen:?}"
    );
}

/// Minimal REST helper over curl: returns (http status, body).
fn api_call(
    d: &Daemon,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
) -> (u16, String) {
    let url = format!("http://127.0.0.1:{}{}", d.port, path);
    let mut args = vec![
        "-s".to_string(),
        "-X".to_string(),
        method.to_string(),
        "-o".to_string(),
        "-".to_string(),
        "-w".to_string(),
        "\n%{http_code}".to_string(),
    ];
    if let Some(t) = token {
        args.push("-H".to_string());
        args.push(format!("Authorization: Bearer {t}"));
    }
    if let Some(b) = body {
        args.push("-H".to_string());
        args.push("content-type: application/json".to_string());
        args.push("-d".to_string());
        args.push(b.to_string());
    }
    args.push(url);
    let out = Command::new("curl").args(&args).output().expect("run curl");
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let (body, status) = text.rsplit_once('\n').expect("curl -w status line");
    (status.trim().parse().unwrap(), body.to_string())
}

#[tokio::test]
async fn direct_pty_fallback_receives_agent_token_not_operator_token() {
    let d = Daemon::start_with(&[("CANVASD_DISABLE_AGENT_SHIM", "1")]);
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut operator, Duration::from_secs(3)).await;
    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"direct-token-agent",
                "command":"bash",
                "cwd":".",
                "permission":"supervised"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned"
    })
    .await;
    let agent_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("direct agent should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    operator
        .send(Message::Binary(
            pty_frame(
                &agent_id,
                b"printf %s \"$CANVAS_TOKEN\" > direct-token.txt; echo direct-token-ready\n",
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(5), b"direct-token-ready").await,
        "direct PTY should expose its scoped token in the environment"
    );
    let token_file = d
        .repo
        .join(".canvas-worktrees")
        .join(&agent_id)
        .join("direct-token.txt");
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline && !token_file.is_file() {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let agent_token = std::fs::read_to_string(&token_file).expect("direct agent token file");
    assert_ne!(agent_token, d.token);
    let (mut agent, _) = tokio_tungstenite::connect_async(d.ws_url(&agent_token))
        .await
        .expect("direct PTY agent token should authenticate");
    let snapshot = next_ctrl(&mut agent, Duration::from_secs(3))
        .await
        .expect("direct agent socket should receive a snapshot");
    assert_eq!(snapshot["type"], "snapshot");
}

#[cfg(unix)]
#[tokio::test]
async fn web_preview_capture_is_operator_authorized_durable_and_requester_direct() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = std::env::temp_dir().join(format!(
        "canvasd-capture-fixture-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&fixture).unwrap();
    let png = fixture.join("source.png");
    std::fs::write(
        &png,
        base64::engine::general_purpose::STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
            .unwrap(),
    )
    .unwrap();
    let browser = fixture.join("fake-browser.sh");
    let browser_script = r#"#!/bin/sh
out=""
for arg in "$@"; do
  case "$arg" in
    --screenshot=*) out="${arg#--screenshot=}" ;;
  esac
done
cp "__PNG__" "$out"
"#
    .replace("__PNG__", &png.display().to_string());
    std::fs::write(&browser, browser_script).unwrap();
    std::fs::set_permissions(&browser, std::fs::Permissions::from_mode(0o755)).unwrap();
    let browser = browser.to_string_lossy().to_string();
    let d = Daemon::start_with(&[("CANVAS_CONTROLLED_BROWSER", browser.as_str())]);

    let (mut watcher, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("second operator socket");
    assert_eq!(
        next_ctrl(&mut watcher, Duration::from_secs(5))
            .await
            .unwrap()["type"],
        "snapshot"
    );
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("operator socket");
    assert_eq!(
        next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap()["type"],
        "snapshot"
    );

    ws.send(Message::Text(
        json!({
            "cmd":"web_preview_capture",
            "board_id":"main",
            "url":"http://127.0.0.1:3100/preview?token=secret#frag",
            "width":800,
            "height":600,
            "request_id":"capture-1"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "web_preview_capture_result" && m["request_id"] == "capture-1"
    })
    .await;
    let result = seen
        .iter()
        .find(|m| m["type"] == "web_preview_capture_result")
        .unwrap_or_else(|| panic!("capture result missing: {seen:?}"));
    assert_eq!(result["success"], true, "{result}");
    let artifact_id = result["artifact_id"].as_str().unwrap();
    let path = result["path"].as_str().unwrap();
    assert_eq!(result["width"], 800);
    assert_eq!(result["height"], 600);
    assert!(result["byte_len"].as_u64().unwrap() > 0);
    assert!(std::path::Path::new(path).is_file());
    assert_eq!(
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let artifact_seen = if seen.iter().any(|m| m["type"] == "artifact_created") {
        seen.clone()
    } else {
        collect_until(&mut ws, Duration::from_secs(2), |m| {
            m["type"] == "artifact_created" && m["artifact"]["artifact_id"] == artifact_id
        })
        .await
    };
    let artifact = artifact_seen
        .iter()
        .find(|m| m["type"] == "artifact_created" && m["artifact"]["artifact_id"] == artifact_id)
        .unwrap_or_else(|| panic!("capture artifact event missing: {artifact_seen:?}"));
    assert_eq!(artifact["artifact"]["kind"], "web-preview-capture");
    assert_eq!(artifact["artifact"]["mime"], "image/png");
    let text = artifact["artifact"]["text"].as_str().unwrap();
    assert!(text.contains("fresh controlled-browser capture"));
    assert!(text.contains("origin: http://127.0.0.1:3100"));
    assert!(!text.contains("token=secret"));

    let watcher_seen = collect_until(&mut watcher, Duration::from_millis(700), |_| false).await;
    assert!(
        !watcher_seen
            .iter()
            .any(|m| m["type"] == "web_preview_capture_result"),
        "capture diagnostics/result must stay requester-direct: {watcher_seen:?}"
    );
    assert!(
        watcher_seen.iter().any(|m| m["type"] == "artifact_created"),
        "the durable artifact itself should replicate normally: {watcher_seen:?}"
    );
    let _ = std::fs::remove_dir_all(&fixture);
}

#[tokio::test]
async fn web_preview_capture_failure_is_correlated_and_requester_direct() {
    let missing = std::env::temp_dir().join(format!(
        "canvasd-missing-controlled-browser-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let missing = missing.to_string_lossy().to_string();
    let d = Daemon::start_with(&[("CANVAS_CONTROLLED_BROWSER", missing.as_str())]);
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("operator socket");
    assert_eq!(
        next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap()["type"],
        "snapshot"
    );

    ws.send(Message::Text(
        json!({
            "cmd":"web_preview_capture",
            "board_id":"main",
            "url":"http://127.0.0.1:3100/preview",
            "width":800,
            "height":600,
            "request_id":"capture-missing-browser"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "web_preview_capture_result" && m["request_id"] == "capture-missing-browser"
    })
    .await;
    let result = seen
        .iter()
        .find(|m| m["type"] == "web_preview_capture_result")
        .unwrap_or_else(|| panic!("capture failure result missing: {seen:?}"));
    assert_eq!(result["success"], false, "{result}");
    assert!(
        result["error"]
            .as_str()
            .unwrap_or("")
            .contains("controlled browser is not executable"),
        "{result}"
    );
    assert!(result["artifact_id"].is_null(), "{result}");
}

#[tokio::test]
async fn agent_tokens_are_scoped_to_self_orchestration() {
    let d = Daemon::start();
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut operator, Duration::from_secs(3)).await;

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"token-parent",
                "command":"bash",
                "cwd":".",
                "permission":"supervised"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned"
    })
    .await;
    let parent_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("parent should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    let agent_token = extract_agent_token(&mut operator, &d, &parent_id).await;
    assert_ne!(
        agent_token, d.token,
        "agent terminals must not receive the launch operator token"
    );

    let (mut agent, _) = tokio_tungstenite::connect_async(d.ws_url(&agent_token))
        .await
        .expect("agent token should authenticate on the control socket");
    let snapshot = next_ctrl(&mut agent, Duration::from_secs(3))
        .await
        .expect("agent socket should receive a snapshot");
    assert_eq!(snapshot["type"], "snapshot");
    assert_eq!(
        snapshot["bot_access"], false,
        "agent credentials must not expose operator-only bot profiles"
    );

    operator
        .send(Message::Text(
            json!({
                "cmd":"repo_read",
                "dir":d.repo.to_string_lossy(),
                "path":"seed.txt"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let file_reply = collect_until(&mut operator, Duration::from_secs(3), |m| {
        m["type"] == "repo_file" && m["path"] == "seed.txt"
    })
    .await;
    assert!(
        file_reply.iter().any(|m| m["type"] == "repo_file"),
        "operator should still receive repository file replies: {file_reply:?}"
    );
    operator
        .send(Message::Text(
            json!({"cmd":"create_board","name":"agent-file-filter-marker"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let agent_messages = collect_until(&mut agent, Duration::from_secs(3), |m| {
        m["type"] == "board_created"
    })
    .await;
    assert!(
        agent_messages.iter().any(|m| m["type"] == "board_created"),
        "agent socket should still receive ordinary board events"
    );
    assert!(
        agent_messages.iter().all(|m| m["type"] != "repo_file"),
        "agent socket must not receive operator-opened file contents: {agent_messages:?}"
    );

    agent
        .send(Message::Text(
            json!({"cmd":"approve_input","agent_id":parent_id})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let denied = collect_until(&mut agent, Duration::from_secs(3), |m| {
        m["type"] == "error"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("operator identity")
    })
    .await;
    assert!(
        denied.iter().any(|m| m["type"] == "error"),
        "agent token must not approve terminal input: {denied:?}"
    );

    agent
        .send(Message::Text(
            json!({"cmd":"artifact_create","kind":"note","title":"agent note","text":"hello"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let artifact = collect_until(&mut agent, Duration::from_secs(3), |m| {
        m["type"] == "artifact_created"
    })
    .await;
    let artifact = artifact
        .iter()
        .find(|m| m["type"] == "artifact_created")
        .expect("agent artifact should be accepted");
    assert_eq!(artifact["artifact"]["agent_id"], parent_id);

    agent
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"token-child",
                "command":"bash",
                "cwd":".",
                "permission":"full"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let child = collect_until(&mut agent, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "token-child"
    })
    .await;
    let child = child
        .iter()
        .find(|m| m["type"] == "spawned" && m["name"] == "token-child")
        .expect("agent spawn should be accepted");
    assert_eq!(
        child["permission"], "supervised",
        "a child must not exceed its authenticated parent's permission"
    );

    agent
        .send(Message::Text(
            json!({
                "cmd":"delegate",
                "from":"someone-else",
                "name":"bad-delegate",
                "command":"bash",
                "task":"escape",
                "cwd":"."
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let delegation_denied = collect_until(&mut agent, Duration::from_secs(3), |m| {
        m["type"] == "error"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("does not match the authenticated agent")
    })
    .await;
    assert!(
        delegation_denied.iter().any(|m| m["type"] == "error"),
        "agent token must not delegate from another parent: {delegation_denied:?}"
    );

    operator
        .send(Message::Binary(
            pty_frame(
                &parent_id,
                b"canvasctl delegate --name delegated-child --cli bash --task say-hi >/dev/null 2>ctl-delegate-error.txt; echo delegate-status:$?\n",
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(8), b"delegate-status:0").await,
        "canvasctl delegate should authenticate and use the authenticated parent"
    );

    operator
        .send(Message::Binary(
            pty_frame(
                &parent_id,
                b"canvasctl agents > ctl-agents.txt 2>ctl-error.txt; echo ctl-status:$?\n",
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(6), b"ctl-status:0").await,
        "canvasctl should authenticate with its agent-bound credential"
    );
    let ctl_listing = d
        .repo
        .join(".canvas-worktrees")
        .join(&parent_id)
        .join("ctl-agents.txt");
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline && !ctl_listing.is_file() {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        std::fs::read_to_string(&ctl_listing)
            .unwrap_or_default()
            .contains(&parent_id),
        "canvasctl agents should still list the board through an agent credential"
    );

    operator
        .send(Message::Binary(pty_frame(&parent_id, b"exit\n").into()))
        .await
        .unwrap();
    let exited = collect_until(&mut operator, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["agent_id"] == parent_id && m["status"] == "exited"
    })
    .await;
    assert!(
        exited.iter().any(|m| m["type"] == "status"),
        "parent shell should exit: {exited:?}"
    );
    agent
        .send(Message::Text(
            json!({"cmd":"artifact_create","kind":"note","title":"post-exit mutation","text":"bad"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let close_deadline = Instant::now() + Duration::from_secs(2);
    let mut socket_closed = false;
    while Instant::now() < close_deadline && !socket_closed {
        let remaining = close_deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(remaining, agent.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let msg: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                assert_ne!(
                    msg["type"], "artifact_created",
                    "revoked agent socket must not mutate the board"
                );
            }
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => {
                socket_closed = true;
            }
            Ok(Some(Ok(_))) => {}
            Err(_) => break,
        }
    }
    assert!(
        socket_closed,
        "revoked agent socket should close before another mutation"
    );

    assert!(
        tokio_tungstenite::connect_async(d.ws_url(&agent_token))
            .await
            .is_err(),
        "the agent credential must die with its terminal"
    );
}

#[tokio::test]
async fn trusted_bot_spawn_failure_is_recorded_without_leaking_success() {
    let d = Daemon::start();
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut operator, Duration::from_secs(3)).await;
    let bot = json!({
        "id":"79682f7d-5ee1-4218-8d35-a70c6e730201",
        "name":"Failing Scout",
        "workspace":"",
        "cli":"claude",
        "instructions":"inspect the repository",
        "memory":"",
        "paused":false,
        "minutes":0,
        "avatar":"",
        "memory_off":false
    });
    let reserve = |request_id: &str| {
        json!({
            "cmd":"bots",
            "board":"main",
            "request_id":request_id,
            "action":{
                "kind":"reserve",
                "bot":bot,
                "ticket":null,
                "task_id":"panel-task-failing-scout",
                "run":"Task failing-scout"
            }
        })
    };
    for (request_id, action) in [
        (
            "save-failing-scout",
            json!({"cmd":"bots","board":"main","request_id":"save-failing-scout","action":{"kind":"save","bot":bot}}),
        ),
        ("reserve-failing-scout", reserve("reserve-failing-scout")),
    ] {
        operator
            .send(Message::Text(action.to_string().into()))
            .await
            .unwrap();
        let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
            m["type"] == "bots" && m["request_id"] == request_id
        })
        .await;
        assert!(answer
            .iter()
            .any(|m| m["type"] == "bots" && m["error"].is_null()));
    }

    async fn list_run_states(
        operator: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        request_id: &str,
    ) -> Vec<Value> {
        operator
            .send(Message::Text(
                json!({"cmd":"bots","board":"main","request_id":request_id,"action":{"kind":"list"}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let answer = collect_until(operator, Duration::from_secs(4), |m| {
            m["type"] == "bots" && m["request_id"] == request_id
        })
        .await;
        let response = answer
            .iter()
            .find(|m| m["type"] == "bots" && m["request_id"] == request_id)
            .expect("bot list should answer");
        response["data"]["runs"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|run| run["task_id"] == "panel-task-failing-scout")
            .cloned()
            .collect()
    }

    // A shell starts but the requested CLI is missing: the process did exist,
    // so the execution ends with a transport error rather than success.
    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"Task failing-scout",
                "command":"definitely-missing-canvas-e2e-cli",
                "cwd":".",
                "permission":"supervised",
                "board_id":"main",
                "bot_task_id":"panel-task-failing-scout"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let exited = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "status" && m["status"] == "exited"
    })
    .await;
    assert!(exited.iter().any(|m| m["type"] == "status"));
    let runs = list_run_states(&mut operator, "check-startup-ended").await;
    assert_eq!(runs.len(), 1);
    assert_eq!(
        runs[0]["state"], "ended",
        "missing CLI must not become success: {runs:?}"
    );
    assert!(
        runs[0]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("failed to start"),
        "startup error should be durable: {runs:?}"
    );

    // A pre-launch failure after a retry is audited separately. The terminal
    // ended row no longer blocks the same panel task/run identity. A deleted
    // workspace fails before any process or worktree exists.
    operator
        .send(Message::Text(
            reserve("reserve-failing-retry").to_string().into(),
        ))
        .await
        .unwrap();
    let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
        m["type"] == "bots" && m["request_id"] == "reserve-failing-retry"
    })
    .await;
    assert!(answer
        .iter()
        .any(|m| m["type"] == "bots" && m["error"].is_null()));
    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"Task failing-scout",
                "command":"bash",
                "cwd":".",
                "workspace_id":"deleted-workspace",
                "permission":"supervised",
                "board_id":"main",
                "bot_task_id":"panel-task-failing-scout"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let failure = collect_until(&mut operator, Duration::from_secs(5), |m| {
        m["type"] == "spawn_failed" && m["name"] == "Task failing-scout"
    })
    .await;
    assert!(
        failure.iter().any(|m| m["type"] == "spawn_failed"),
        "missing workspace should fail before launch: {failure:?}"
    );
    let runs = list_run_states(&mut operator, "check-spawn-failed").await;
    assert_eq!(runs.len(), 2, "{runs:?}");
    let failed = runs
        .iter()
        .find(|run| run["state"] == "spawn_failed")
        .expect("retry should be recorded as spawn_failed");
    assert!(failed["finished_at"].is_string());
    assert!(!failed["error"].as_str().unwrap_or_default().is_empty());
}

#[tokio::test]
async fn atomic_bot_launch_reserves_inside_spawn_without_orphan_gap() {
    let d = Daemon::start();
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let snapshot = next_ctrl(&mut operator, Duration::from_secs(3))
        .await
        .expect("operator should receive a snapshot");
    assert!(
        snapshot["features"]
            .as_array()
            .unwrap()
            .iter()
            .any(|feature| feature == "bot_atomic_launch"),
        "daemon should advertise atomic bot launches: {snapshot:?}"
    );
    let bot = json!({
        "id":"acfc8865-1c15-49db-aa06-cbf7f4460301",
        "name":"Atomic Scout",
        "workspace":"",
        "cli":"claude",
        "instructions":"inspect the repository",
        "memory":"",
        "paused":false,
        "minutes":0,
        "avatar":"",
        "memory_off":false
    });
    operator
        .send(Message::Text(
            json!({"cmd":"bots","board":"main","request_id":"save-atomic-scout","action":{"kind":"save","bot":bot}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
        m["type"] == "bots" && m["request_id"] == "save-atomic-scout"
    })
    .await;
    assert!(answer
        .iter()
        .any(|m| m["type"] == "bots" && m["error"].is_null()));

    let launch = json!({
        "cmd":"spawn_agent",
        "name":"Task atomic-scout",
        "command":"bash",
        "cwd":".",
        "permission":"supervised",
        "board_id":"main",
        "bot_task_id":"panel-task-atomic-scout",
        "bot":bot,
        "bot_ticket":null
    });
    operator
        .send(Message::Text(launch.to_string().into()))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "Task atomic-scout"
    })
    .await;
    let spawned = spawned
        .iter()
        .find(|m| m["type"] == "spawned" && m["name"] == "Task atomic-scout")
        .expect("atomic bot launch should spawn without a separate reserve RPC");
    assert_eq!(spawned["private"], true);

    async fn atomic_runs(
        operator: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        request_id: &str,
    ) -> Vec<Value> {
        operator
            .send(Message::Text(
                json!({"cmd":"bots","board":"main","request_id":request_id,"action":{"kind":"list"}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let answer = collect_until(operator, Duration::from_secs(4), |m| {
            m["type"] == "bots" && m["request_id"] == request_id
        })
        .await;
        answer
            .iter()
            .find(|m| m["type"] == "bots" && m["request_id"] == request_id)
            .expect("bot list should answer")["data"]["runs"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|run| run["task_id"] == "panel-task-atomic-scout")
            .cloned()
            .collect()
    }

    let runs = atomic_runs(&mut operator, "list-atomic-started").await;
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(runs[0]["state"], "started", "{runs:?}");
    assert!(runs[0]["agent_id"].is_string(), "{runs:?}");
    assert_eq!(runs[0]["origin"], "manual", "{runs:?}");

    // A duplicate atomic frame fails before creating another execution row and
    // must not misclassify the live execution as the duplicate's spawn failure.
    operator
        .send(Message::Text(launch.to_string().into()))
        .await
        .unwrap();
    let failure = collect_until(&mut operator, Duration::from_secs(5), |m| {
        m["type"] == "spawn_failed" && m["name"] == "Task atomic-scout"
    })
    .await;
    assert!(
        failure.iter().any(|m| m["type"] == "spawn_failed"),
        "duplicate atomic launch should fail before launch: {failure:?}"
    );
    let runs = atomic_runs(&mut operator, "list-atomic-after-duplicate").await;
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(runs[0]["state"], "started", "{runs:?}");
    assert!(runs[0]["agent_id"].is_string(), "{runs:?}");
}

#[tokio::test]
async fn bot_list_runs_batches_all_boards_in_one_operator_read() {
    let d = Daemon::start();
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let snapshot = next_ctrl(&mut operator, Duration::from_secs(3))
        .await
        .expect("operator should receive a snapshot");
    assert!(
        snapshot["features"]
            .as_array()
            .unwrap()
            .iter()
            .any(|feature| feature == "bot_runs_all_boards"),
        "daemon should advertise batched bot-run reads: {snapshot:?}"
    );
    operator
        .send(Message::Text(
            json!({"cmd":"create_board","name":"batch-second"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let created = collect_until(&mut operator, Duration::from_secs(4), |m| {
        m["type"] == "board_created" && m["name"] == "batch-second"
    })
    .await;
    let second = created
        .iter()
        .find(|m| m["type"] == "board_created" && m["name"] == "batch-second")
        .expect("second board should be created")["board_id"]
        .as_str()
        .unwrap()
        .to_string();

    for (board, suffix) in [("main", "main"), (second.as_str(), "second")] {
        let bot_id = if suffix == "main" {
            "be8abba4-9a67-4ca7-a499-afba251ed201"
        } else {
            "4abdecb2-5c67-43c2-9ef9-43bbef17f202"
        };
        let bot = json!({
            "id":bot_id,
            "name":format!("Batch Scout {suffix}"),
            "workspace":"",
            "cli":"claude",
            "instructions":"inspect the repository",
            "memory":"",
            "paused":false,
            "minutes":0,
            "avatar":"",
            "memory_off":false
        });
        let save_id = format!("save-batch-{suffix}");
        operator
            .send(Message::Text(
                json!({"cmd":"bots","board":board,"request_id":save_id,"action":{"kind":"save","bot":bot}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
            m["type"] == "bots" && m["request_id"] == save_id
        })
        .await;
        assert!(
            answer
                .iter()
                .any(|m| m["type"] == "bots" && m["error"].is_null()),
            "{answer:?}"
        );

        let reserve_id = format!("reserve-batch-{suffix}");
        operator
            .send(Message::Text(
                json!({
                    "cmd":"bots",
                    "board":board,
                    "request_id":reserve_id,
                    "action":{
                        "kind":"reserve",
                        "bot":bot,
                        "ticket":null,
                        "task_id":format!("panel-task-batch-{suffix}"),
                        "run":format!("Task batch-{suffix}")
                    }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
            m["type"] == "bots" && m["request_id"] == reserve_id
        })
        .await;
        assert!(
            answer
                .iter()
                .any(|m| m["type"] == "bots" && m["error"].is_null()),
            "{answer:?}"
        );
    }

    operator
        .send(Message::Text(
            json!({"cmd":"bots","board":"","request_id":"list-all-batch","action":{"kind":"list_runs"}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
        m["type"] == "bots" && m["request_id"] == "list-all-batch"
    })
    .await;
    let response = answer
        .iter()
        .find(|m| m["type"] == "bots" && m["request_id"] == "list-all-batch")
        .expect("batched bot-run list should answer");
    assert!(response["error"].is_null(), "{response:?}");
    assert_eq!(response["data"]["bots"].as_array().unwrap().len(), 0);
    let runs = response["data"]["runs"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|run| {
            run["task_id"]
                .as_str()
                .unwrap_or_default()
                .starts_with("panel-task-batch-")
        })
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(runs.len(), 2, "{runs:?}");
    let boards = runs
        .iter()
        .map(|run| run["board_id"].as_str().unwrap().to_string())
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        boards,
        ["main".to_string(), second.clone()]
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>()
    );
    assert!(runs.iter().all(|run| run["execution_id"].is_string()));
}

#[tokio::test]
async fn atomic_bot_launch_failure_closes_its_own_reservation() {
    let d = Daemon::start();
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut operator, Duration::from_secs(3)).await;
    let bot = json!({
        "id":"8b792c28-7bd8-46b4-a559-edbf8f1e0302",
        "name":"Atomic Failure Scout",
        "workspace":"",
        "cli":"claude",
        "instructions":"inspect the repository",
        "memory":"",
        "paused":false,
        "minutes":0,
        "avatar":"",
        "memory_off":false
    });
    operator
        .send(Message::Text(
            json!({"cmd":"bots","board":"main","request_id":"save-atomic-failure-scout","action":{"kind":"save","bot":bot}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
        m["type"] == "bots" && m["request_id"] == "save-atomic-failure-scout"
    })
    .await;
    assert!(answer
        .iter()
        .any(|m| m["type"] == "bots" && m["error"].is_null()));

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"Task atomic-failure-scout",
                "command":"bash",
                "cwd":".",
                "workspace_id":"deleted-workspace",
                "permission":"supervised",
                "board_id":"main",
                "bot_task_id":"panel-task-atomic-failure-scout",
                "bot":bot,
                "bot_ticket":null
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let failure = collect_until(&mut operator, Duration::from_secs(5), |m| {
        m["type"] == "spawn_failed" && m["name"] == "Task atomic-failure-scout"
    })
    .await;
    assert!(
        failure.iter().any(|m| m["type"] == "spawn_failed"),
        "missing workspace should fail before launch: {failure:?}"
    );

    operator
        .send(Message::Text(
            json!({"cmd":"bots","board":"main","request_id":"list-atomic-failure","action":{"kind":"list"}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
        m["type"] == "bots" && m["request_id"] == "list-atomic-failure"
    })
    .await;
    let runs = answer
        .iter()
        .find(|m| m["type"] == "bots" && m["request_id"] == "list-atomic-failure")
        .expect("bot list should answer")["data"]["runs"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|run| run["task_id"] == "panel-task-atomic-failure-scout")
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(runs[0]["state"], "spawn_failed", "{runs:?}");
    assert!(runs[0]["agent_id"].is_null(), "{runs:?}");
    assert!(runs[0]["finished_at"].is_string(), "{runs:?}");
    assert!(
        !runs[0]["error"].as_str().unwrap_or_default().is_empty(),
        "{runs:?}"
    );
}

#[tokio::test]
async fn agent_spawn_cannot_claim_daemon_bot_reservation() {
    // Bots only accept real provider names. Give the daemon a harmless
    // `claude` shim that execs bash so the legacy profile match is exact
    // without depending on a provider installed on the host.
    let fake_bin = std::env::temp_dir().join(format!(
        "canvasd-e2e-fakebin-{}-{}",
        std::process::id(),
        "daemon-bot-linkage"
    ));
    let _ = std::fs::remove_dir_all(&fake_bin);
    std::fs::create_dir_all(&fake_bin).unwrap();
    let fake_claude = fake_bin.join("claude");
    std::fs::write(&fake_claude, "#!/bin/sh\nexec bash\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake_claude, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let path = format!(
        "{}:{}",
        fake_bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let d = Daemon::start_with(&[("PATH", &path)]);
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut operator, Duration::from_secs(3)).await;

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"daemon-token-parent",
                "command":"bash",
                "cwd":".",
                "permission":"supervised"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "daemon-token-parent"
    })
    .await;
    let parent_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned" && m["name"] == "daemon-token-parent")
        .expect("parent should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    let agent_token = extract_agent_token(&mut operator, &d, &parent_id).await;

    let bot = json!({
        "id":"4b37c26e-83ac-4f1d-a53f-c8f9eb48b201",
        "name":"Daemon Scout",
        "workspace":"",
        "cli":"claude",
        "instructions":"inspect the repository",
        "memory":"",
        "paused":false,
        "minutes":0,
        "avatar":"",
        "memory_off":false
    });
    for (request_id, action) in [
        ("save-daemon-scout", json!({"kind":"save","bot":bot})),
        (
            "reserve-daemon-scout",
            json!({
                "kind":"reserve",
                "bot":bot,
                "ticket":null,
                "task_id":"panel-task-daemon-scout",
                "run":"Task daemon-scout"
            }),
        ),
    ] {
        operator
            .send(Message::Text(
                json!({"cmd":"bots","board":"main","request_id":request_id,"action":action})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
            m["type"] == "bots" && m["request_id"] == request_id
        })
        .await;
        let response = answer
            .iter()
            .find(|m| m["type"] == "bots" && m["request_id"] == request_id)
            .unwrap_or_else(|| panic!("bot action {request_id} was not acknowledged: {answer:?}"));
        assert_eq!(
            response["error"],
            Value::Null,
            "bot action {request_id} failed: {response:?}"
        );
    }

    let (mut agent, _) = tokio_tungstenite::connect_async(d.ws_url(&agent_token))
        .await
        .expect("agent token should authenticate");
    let snapshot = next_ctrl(&mut agent, Duration::from_secs(3))
        .await
        .expect("agent socket should receive a snapshot");
    assert_eq!(snapshot["type"], "snapshot");

    agent
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"Task daemon-scout",
                "command":"claude",
                "cwd":".",
                "permission":"supervised",
                "board_id":"main",
                "bot_task_id":"panel-task-daemon-scout"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let malicious = collect_until(&mut agent, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "Task daemon-scout"
    })
    .await;
    let malicious = malicious
        .iter()
        .find(|m| m["type"] == "spawned" && m["name"] == "Task daemon-scout")
        .expect("agent child should spawn");
    assert_eq!(
        malicious["private"], false,
        "an unlinked agent child must not inherit private bot terminal treatment"
    );
    let malicious_id = malicious["agent_id"].as_str().unwrap().to_string();
    // The operator socket receives the same broadcast asynchronously. Drain it
    // before the legacy operator spawn below: direct bots RPC replies can
    // otherwise overtake the broadcast and make the stale child spawn look
    // like the operator's later same-named spawn.
    let operator_view = collect_until(&mut operator, Duration::from_secs(4), |m| {
        m["type"] == "spawned" && m["agent_id"] == malicious_id
    })
    .await;
    assert!(
        operator_view.iter().any(|m| m["type"] == "spawned"),
        "operator socket should observe the malicious child spawn: {operator_view:?}"
    );

    operator
        .send(Message::Text(
            json!({"cmd":"bots","board":"main","request_id":"check-unclaimed","action":{"kind":"list"}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
        m["type"] == "bots" && m["request_id"] == "check-unclaimed"
    })
    .await;
    let response = answer
        .iter()
        .find(|m| m["type"] == "bots" && m["request_id"] == "check-unclaimed")
        .expect("bot list should answer");
    let run = response["data"]["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|run| run["task_id"] == "panel-task-daemon-scout")
        .expect("reservation should still exist");
    assert_eq!(
        run["agent_id"],
        Value::Null,
        "agent-authenticated spawn claimed the bot reservation: {response:?}"
    );

    // Operator compatibility path: legacy clients still link by the reserved
    // run name when the CLI and workspace profile match exactly.
    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"Task daemon-scout",
                "command":"claude",
                "cwd":".",
                "permission":"supervised"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let operator_spawn = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "Task daemon-scout" && m["fallback_from"].is_null()
    })
    .await;
    let operator_spawn = operator_spawn
        .iter()
        .find(|m| {
            m["type"] == "spawned"
                && m["name"] == "Task daemon-scout"
                && m["fallback_from"].is_null()
        })
        .expect("operator legacy bot spawn should succeed");
    let operator_child = operator_spawn["agent_id"].as_str().unwrap().to_string();

    operator
        .send(Message::Text(
            json!({"cmd":"bots","board":"main","request_id":"check-claimed","action":{"kind":"list"}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
        m["type"] == "bots" && m["request_id"] == "check-claimed"
    })
    .await;
    let response = answer
        .iter()
        .find(|m| m["type"] == "bots" && m["request_id"] == "check-claimed")
        .expect("bot list should answer after operator spawn");
    let run = response["data"]["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|run| run["task_id"] == "panel-task-daemon-scout")
        .expect("reservation should still exist after operator spawn");
    assert_eq!(
        run["agent_id"].as_str(),
        Some(operator_child.as_str()),
        "operator legacy spawn should still claim its matching reservation: spawn={operator_spawn:?} bots={response:?}"
    );
    assert_eq!(run["state"], "started");
    assert_eq!(
        run["thread_id"].as_str(),
        Some(format!("thread-{operator_child}").as_str())
    );
    assert!(run["started_at"].is_string());

    operator
        .send(Message::Text(
            json!({"cmd":"confirm_destructive","agent_id":operator_child,"action":"kill"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let exited = collect_until(&mut operator, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["agent_id"] == operator_child && m["status"] == "exited"
    })
    .await;
    assert!(
        exited.iter().any(|m| m["type"] == "status"),
        "confirmed bot child kill should exit: {exited:?}"
    );
    operator
        .send(Message::Text(
            json!({"cmd":"bots","board":"main","request_id":"check-ended","action":{"kind":"list"}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
        m["type"] == "bots" && m["request_id"] == "check-ended"
    })
    .await;
    let response = answer
        .iter()
        .find(|m| m["type"] == "bots" && m["request_id"] == "check-ended")
        .expect("bot list should answer after child exit");
    let run = response["data"]["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|run| run["task_id"] == "panel-task-daemon-scout")
        .expect("run should remain durable after child exit");
    assert_eq!(
        run["state"], "ended",
        "bot child exit should end the durable run without claiming success: {response:?}"
    );
    assert!(run["finished_at"].is_string());
}

#[tokio::test]
async fn canvasctl_slack_post_honors_exact_bot_grants() {
    let fake_bin = std::env::temp_dir().join(format!(
        "canvasd-e2e-fakebin-{}-{}",
        std::process::id(),
        "bot-slack-grant"
    ));
    let _ = std::fs::remove_dir_all(&fake_bin);
    std::fs::create_dir_all(&fake_bin).unwrap();
    let fake_claude = fake_bin.join("claude");
    std::fs::write(&fake_claude, "#!/bin/sh\nexec bash\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake_claude, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let path = format!(
        "{}:{}",
        fake_bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let (api_base, slack_calls) = mock_slack_server();
    let d = Daemon::start_with(&[("PATH", &path), ("CANVASD_SLACK_API_BASE", &api_base)]);
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut operator, Duration::from_secs(3)).await;

    operator
        .send(Message::Text(
            json!({
                "cmd":"slack_connect",
                "request_id":"connect-bot-grant",
                "label":"Team Slack",
                "token":"xoxb-e2e-token",
                "board_id":"main"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let connect = collect_until(&mut operator, Duration::from_secs(5), |m| {
        m["type"] == "slack_connect_result" && m["request_id"] == "connect-bot-grant"
    })
    .await;
    let connect = connect
        .iter()
        .find(|m| m["type"] == "slack_connect_result")
        .expect("Slack connect should return a result");
    assert_eq!(connect["success"], true, "connect failed: {connect}");

    let bot = json!({
        "id":"4b37c26e-83ac-4f1d-a53f-c8f9eb48b202",
        "name":"Connector Scout",
        "workspace":"",
        "cli":"claude",
        "instructions":"post concise connector updates",
        "memory":"",
        "paused":false,
        "minutes":0,
        "avatar":"",
        "memory_off":false
    });
    for (request_id, action) in [
        ("save-connector-scout", json!({"kind":"save","bot":bot})),
        (
            "reserve-connector-scout",
            json!({
                "kind":"reserve",
                "bot":bot,
                "ticket":null,
                "task_id":"panel-task-connector-scout",
                "run":"Task connector-scout"
            }),
        ),
    ] {
        operator
            .send(Message::Text(
                json!({"cmd":"bots","board":"main","request_id":request_id,"action":action})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let answer = collect_until(&mut operator, Duration::from_secs(4), |m| {
            m["type"] == "bots" && m["request_id"] == request_id
        })
        .await;
        let response = answer
            .iter()
            .find(|m| m["type"] == "bots" && m["request_id"] == request_id)
            .unwrap_or_else(|| panic!("bot action {request_id} was not acknowledged: {answer:?}"));
        assert_eq!(
            response["error"],
            Value::Null,
            "bot action {request_id} failed: {response:?}"
        );
    }

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"Task connector-scout",
                "command":"claude",
                "cwd":".",
                "permission":"supervised"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "Task connector-scout"
    })
    .await;
    let bot_agent_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned" && m["name"] == "Task connector-scout")
        .expect("operator legacy bot spawn should succeed")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        operator
            .send(Message::Text(
                json!({"cmd":"bots","board":"main","request_id":"check-bot-linked","action":{"kind":"list"}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let answer = collect_until(&mut operator, Duration::from_secs(3), |m| {
            m["type"] == "bots" && m["request_id"] == "check-bot-linked"
        })
        .await;
        let linked = answer
            .iter()
            .find(|m| m["type"] == "bots" && m["request_id"] == "check-bot-linked")
            .and_then(|response| {
                response["data"]["runs"].as_array()?.iter().find(|run| {
                    run["task_id"] == "panel-task-connector-scout"
                        && run["agent_id"] == bot_agent_id
                })
            })
            .is_some();
        if linked {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "operator bot spawn should claim its reservation: {answer:?}"
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    operator
        .send(Message::Text(
            json!({
                "cmd":"slack_grant_create",
                "request_id":"grant-bot-e2e",
                "connector_id":"slack:TE2E",
                "channel":"C0123456789",
                "holder_kind":"bot",
                "holder_id":"4b37c26e-83ac-4f1d-a53f-c8f9eb48b202",
                "board_id":"main",
                "mode":"allow_always"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let grant = collect_until(&mut operator, Duration::from_secs(3), |m| {
        m["type"] == "connector_grant_result" && m["request_id"] == "grant-bot-e2e"
    })
    .await;
    let grant = grant
        .iter()
        .find(|m| m["type"] == "connector_grant_result")
        .expect("bot grant should return a result");
    assert_eq!(grant["success"], true, "bot grant failed: {grant}");

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"unlinked-agent",
                "command":"bash",
                "cwd":".",
                "permission":"supervised"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "unlinked-agent"
    })
    .await;
    let unlinked_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned" && m["name"] == "unlinked-agent")
        .expect("unlinked agent should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    operator
        .send(Message::Binary(
            pty_frame(
                &unlinked_id,
                b"canvasctl slack post --channel C0123456789 --text unlinked-should-fail >/dev/null 2>/dev/null; echo unlinked-status:$?\n",
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(10), b"unlinked-status:1").await,
        "an unlinked agent must not use the exact bot grant"
    );

    operator
        .send(Message::Binary(
            pty_frame(
                &bot_agent_id,
                b"canvasctl slack post --channel C0123456789 --text bot-hello >slack-bot-out.txt 2>slack-bot-err.txt; echo bot-slack-status:$?\n",
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(
            &mut operator,
            Duration::from_secs(10),
            b"bot-slack-status:0"
        )
        .await,
        "the linked bot agent should use its exact bot grant"
    );

    operator
        .send(Message::Text(
            json!({"cmd":"connector_list","request_id":"inventory-bot-e2e","board_id":"main"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let inventory = collect_until(&mut operator, Duration::from_secs(3), |m| {
        m["type"] == "connector_list_result" && m["request_id"] == "inventory-bot-e2e"
    })
    .await;
    let inventory = inventory
        .iter()
        .find(|m| m["type"] == "connector_list_result")
        .expect("inventory should return");
    let audit = inventory["audit"].as_array().expect("audit rows");
    assert!(audit.iter().any(|event| event["status"] == "denied"));
    assert!(audit.iter().any(|event| event["status"] == "succeeded"));
    assert!(audit.iter().all(|event| {
        let detail = event["detail"].as_str().unwrap_or("");
        !detail.contains("bot-hello") && !detail.contains("xoxb-e2e-token")
    }));
    assert_eq!(slack_calls.join().unwrap(), 2);
}

#[tokio::test]
async fn private_agent_receives_own_artifact_and_delegation_replies() {
    let d = Daemon::start();
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut operator, Duration::from_secs(3)).await;

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"private-token-parent",
                "command":"bash",
                "cwd":".",
                "permission":"full",
                "bot_task_id":"private-fixture-task"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned"
    })
    .await;
    let parent_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("private parent should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    let agent_token = extract_agent_token(&mut operator, &d, &parent_id).await;

    let (mut agent, _) = tokio_tungstenite::connect_async(d.ws_url(&agent_token))
        .await
        .expect("private agent token should authenticate");
    let snapshot = next_ctrl(&mut agent, Duration::from_secs(3))
        .await
        .expect("private agent should receive a snapshot");
    assert_eq!(snapshot["type"], "snapshot");

    agent
        .send(Message::Text(
            json!({"cmd":"artifact_create","kind":"note","title":"private artifact","text":"hello"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let artifact = collect_until(&mut agent, Duration::from_secs(4), |m| {
        m["type"] == "artifact_created"
    })
    .await;
    assert!(
        artifact.iter().any(|m| m["type"] == "artifact_created"),
        "private agent must receive its own artifact acknowledgement: {artifact:?}"
    );

    agent
        .send(Message::Text(
            json!({
                "cmd":"delegate",
                "from":parent_id,
                "name":"private-child",
                "command":"bash",
                "task":"say-hi",
                "cwd":".",
                "request_id":"private-delegate-req"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let delegation = collect_until(&mut agent, Duration::from_secs(6), |m| {
        m["type"] == "delegation" && m["request_id"] == "private-delegate-req"
    })
    .await;
    assert!(
        delegation.iter().any(|m| m["type"] == "delegation"),
        "private agent must receive its own delegation acknowledgement: {delegation:?}"
    );
}

#[tokio::test]
async fn bot_profiles_are_private_to_requesting_operator() {
    let d = Daemon::start();
    let (status, body) = api_call(
        &d,
        "POST",
        "/api/tokens",
        Some(&d.token),
        Some(r#"{"scope":"observer"}"#),
    );
    assert_eq!(status, 200);
    let token = serde_json::from_str::<Value>(&body).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    let (mut observer, _) = tokio_tungstenite::connect_async(d.ws_url(&token))
        .await
        .unwrap();
    let (mut owner, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let (mut other, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let wait = Duration::from_secs(4);
    assert_eq!(
        next_ctrl(&mut observer, wait).await.unwrap()["bot_access"],
        false
    );
    assert_eq!(
        next_ctrl(&mut owner, wait).await.unwrap()["bot_access"],
        true
    );
    assert_eq!(
        next_ctrl(&mut other, wait).await.unwrap()["bot_access"],
        true
    );
    let request = json!({"cmd":"bots","request_id":"private","board":"main","action":{"kind":"save","bot":{
        "id":uuid::Uuid::new_v4().to_string(),"name":"Fixture","cli":"codex","workspace":"","instructions":"review","memory":"operator-only-fixture"}}});
    owner
        .send(Message::Text(request.to_string().into()))
        .await
        .unwrap();
    let owner_messages = collect_until(&mut owner, wait, |m| {
        m["type"] == "bots" && m["request_id"] == "private"
    })
    .await;
    let answer = owner_messages
        .iter()
        .find(|m| m["type"] == "bots" && m["request_id"] == "private")
        .expect("owner bot save should receive its direct RPC result");
    assert_eq!(answer["data"]["bots"][0]["memory"], "operator-only-fixture");
    let invalidations = collect_until(&mut other, wait, |m| m["type"] == "bots_changed").await;
    assert!(
        invalidations.iter().any(|m| m["type"] == "bots_changed"),
        "other operator clients need the payload-free bot invalidation"
    );
    observer
        .send(Message::Text(
            json!({"cmd":"bots","board":"main","request_id":"poll","action":{"kind":"due"}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let refused_messages = collect_until(&mut observer, wait, |m| m["type"] == "error").await;
    let refused = refused_messages
        .iter()
        .find(|m| m["type"] == "error")
        .expect("observer bot mutation should be refused");
    assert!(refused["message"].as_str().unwrap().contains("read-only"));
    assert!(
        refused_messages.iter().all(|m| m["type"] != "bots_changed"),
        "observer sockets do not need operator-only bot invalidations"
    );
    // The shared board creation event bounds the check without a timing sleep.
    owner
        .send(Message::Text(
            json!({"cmd":"create_board","name":"marker"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    for ws in [&mut owner, &mut observer, &mut other] {
        let messages = collect_until(ws, wait, |m| m["type"] == "board_created").await;
        assert!(messages.iter().any(|m| m["type"] == "board_created"));
        assert!(messages.iter().all(|m| m["type"] != "bots"
            && m["type"] != "error"
            && !m.to_string().contains("operator-only-fixture")));
    }
}

#[tokio::test]
async fn observer_does_not_receive_private_bot_terminal_output() {
    let d = Daemon::start();
    let (status, body) = api_call(
        &d,
        "POST",
        "/api/tokens",
        Some(&d.token),
        Some(r#"{"scope":"observer"}"#),
    );
    assert_eq!(status, 200);
    let observer_token = serde_json::from_str::<Value>(&body).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    let (mut observer, _) = tokio_tungstenite::connect_async(d.ws_url(&observer_token))
        .await
        .unwrap();
    let (mut owner, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let wait = Duration::from_secs(5);
    assert_eq!(
        next_ctrl(&mut observer, wait).await.unwrap()["type"],
        "snapshot"
    );
    assert_eq!(
        next_ctrl(&mut owner, wait).await.unwrap()["type"],
        "snapshot"
    );

    let bot = json!({
        "id":"7f4d1bc8-7c2e-4f39-a17f-bf038b3c6f11",
        "name":"Private Scout",
        "workspace":"",
        "cli":"codex",
        "instructions":"operator-only instructions",
        "memory":"operator-only memory",
        "paused":false,
        "minutes":0,
        "avatar":"",
        "memory_off":false
    });
    for (request_id, action) in [
        ("save-private", json!({"kind":"save","bot":bot})),
        (
            "reserve-private",
            json!({
                "kind":"reserve",
                "bot":bot,
                "ticket":null,
                "task_id":"panel-task-private",
                "run":"Task private-fixture"
            }),
        ),
    ] {
        owner
            .send(Message::Text(
                json!({"cmd":"bots","board":"main","request_id":request_id,"action":action})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let answer = collect_until(&mut owner, wait, |m| {
            m["type"] == "bots" && m["request_id"] == request_id
        })
        .await;
        let response = answer
            .iter()
            .find(|m| m["type"] == "bots" && m["request_id"] == request_id)
            .unwrap_or_else(|| panic!("bot action {request_id} was not acknowledged: {answer:?}"));
        assert_eq!(
            response["error"],
            Value::Null,
            "bot action {request_id} failed: {response:?}"
        );
    }

    owner
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"Task private-fixture",
                "command":"bash",
                "cwd":".",
                "permission":"supervised",
                "initial_input":"printf 'operator-secret-7f3\\n'",
                "bot_task_id":"panel-task-private"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut owner, wait, |m| m["type"] == "spawned").await;
    let spawned = spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("private bot spawn must be announced");
    assert_eq!(spawned["private"], true);
    let agent_id = spawned["agent_id"].as_str().unwrap().to_string();
    assert!(
        collect_pty_until(&mut owner, Duration::from_secs(8), b"operator-secret-7f3").await,
        "operator should receive the private terminal output"
    );

    let (mut observer_fresh, _) = tokio_tungstenite::connect_async(d.ws_url(&observer_token))
        .await
        .unwrap();
    let observer_snapshot = next_ctrl(&mut observer_fresh, wait).await.unwrap();
    assert_eq!(observer_snapshot["type"], "snapshot");
    assert!(
        observer_snapshot["threads"]
            .as_array()
            .map(|threads| threads.is_empty())
            .unwrap_or(true),
        "observer snapshots must not carry conversation thread metadata: {observer_snapshot:?}"
    );
    let (mut owner_fresh, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let owner_snapshot = next_ctrl(&mut owner_fresh, wait).await.unwrap();
    assert!(
        owner_snapshot["threads"]
            .as_array()
            .unwrap()
            .iter()
            .any(|thread| thread["agent_id"] == agent_id),
        "operator snapshots should carry durable thread metadata: {owner_snapshot:?}"
    );

    owner
        .send(Message::Text(
            json!({"cmd":"create_board","name":"private-output-marker"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let deadline = Instant::now() + wait;
    let mut observer_binary = Vec::new();
    let mut saw_marker = false;
    let mut observer_saw_thread_changed = false;
    while Instant::now() < deadline && !saw_marker {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(remaining, observer.next()).await {
            Ok(Some(Ok(Message::Binary(bytes)))) => observer_binary.push(bytes.to_vec()),
            Ok(Some(Ok(Message::Text(text)))) => {
                if let Ok(msg) = serde_json::from_str::<Value>(&text) {
                    if msg["type"] == "board_created" {
                        saw_marker = true;
                    }
                    if msg["type"] == "thread_changed" {
                        observer_saw_thread_changed = true;
                    }
                }
            }
            Ok(Some(Ok(_))) => {}
            _ => break,
        }
    }
    assert!(
        saw_marker,
        "observer should still receive non-private board events"
    );
    assert!(
        observer_binary.is_empty(),
        "observer must not receive private bot PTY frames: {observer_binary:?}"
    );
    assert!(
        !observer_saw_thread_changed,
        "observer must not receive operator-only conversation invalidations"
    );

    owner
        .send(Message::Binary(
            pty_frame(&agent_id, b"rm -rf private-nope.txt\n").into(),
        ))
        .await
        .unwrap();
    let held = collect_until(&mut owner, wait, |m| {
        m["type"] == "needs_approval" && m["agent_id"] == agent_id
    })
    .await;
    assert!(
        held.iter().any(|m| m["type"] == "needs_approval"),
        "private bot input should be held before snapshot replay: {held:?}"
    );

    let store = canvasd::store::Store::open(&d.repo).unwrap();
    store
        .artifact_created(
            "private-artifact",
            "main",
            Some(&agent_id),
            "note",
            "Private artifact",
            None,
            Some("operator-secret artifact"),
        )
        .unwrap();
    store
        .artifact_created(
            "public-artifact",
            "main",
            None,
            "note",
            "Public artifact",
            None,
            Some("public artifact"),
        )
        .unwrap();
    store
        .delegation_created(
            "private-edge",
            "operator-parent",
            &agent_id,
            "operator-only delegated instructions",
            None,
        )
        .unwrap();
    store
        .delegation_created(
            "public-edge",
            "operator-parent",
            "public-child",
            "public task",
            None,
        )
        .unwrap();

    let (mut late_observer, _) = tokio_tungstenite::connect_async(d.ws_url(&observer_token))
        .await
        .unwrap();
    let late_snapshot = next_ctrl(&mut late_observer, wait).await.unwrap();
    let private_row = late_snapshot["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent["agent_id"] == agent_id)
        .expect("private bot agent should remain visible as board state");
    assert_eq!(private_row["private"], true);
    assert!(
        late_snapshot["approvals"].get(&agent_id).is_none(),
        "observer snapshot must not replay held private input: {}",
        late_snapshot["approvals"]
    );
    assert!(
        !late_snapshot["artifacts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|artifact| artifact["artifact_id"] == "private-artifact"),
        "observer snapshot must hide private agent artifacts"
    );
    assert!(
        late_snapshot["artifacts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|artifact| artifact["artifact_id"] == "public-artifact"),
        "observer snapshot should keep unrelated artifacts"
    );
    assert!(
        !late_snapshot["delegations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|edge| edge["edge_id"] == "private-edge"),
        "observer snapshot must hide private agent delegation instructions"
    );
    assert!(
        late_snapshot["delegations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|edge| edge["edge_id"] == "public-edge"),
        "observer snapshot should keep unrelated delegations"
    );
    let replay_deadline = Instant::now() + Duration::from_millis(700);
    let mut replayed_binary = false;
    while Instant::now() < replay_deadline {
        let remaining = replay_deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(remaining, late_observer.next()).await {
            Ok(Some(Ok(Message::Binary(_)))) => replayed_binary = true,
            Ok(Some(Ok(_))) => {}
            _ => break,
        }
    }
    assert!(
        !replayed_binary,
        "late observer must not replay private scrollback"
    );

    observer
        .send(Message::Text(
            json!({"cmd":"transcript","agent_id":agent_id})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let refused = collect_until(&mut observer, wait, |m| {
        m["type"] == "error"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("operator-only")
    })
    .await;
    assert!(
        refused.iter().any(|m| m["type"] == "error"),
        "private transcript request must be rejected: {refused:?}"
    );

    owner
        .send(Message::Text(
            json!({"cmd":"digest","board_id":"main"}).to_string().into(),
        ))
        .await
        .unwrap();
    let operator_digest = collect_until(&mut owner, wait, |m| m["type"] == "session_digest").await;
    let operator_digest = operator_digest
        .iter()
        .find(|m| m["type"] == "session_digest")
        .expect("operator digest should be answered");
    assert!(
        operator_digest["text"]
            .as_str()
            .unwrap_or("")
            .contains("operator-secret-7f3"),
        "operator digest should retain private terminal context: {operator_digest:?}"
    );

    observer
        .send(Message::Text(
            json!({"cmd":"digest","board_id":"main"}).to_string().into(),
        ))
        .await
        .unwrap();
    let observer_digest =
        collect_until(&mut observer, wait, |m| m["type"] == "session_digest").await;
    let observer_digest = observer_digest
        .iter()
        .find(|m| m["type"] == "session_digest")
        .expect("observer digest should be answered");
    let observer_text = observer_digest["text"].as_str().unwrap_or("");
    assert!(
        !observer_text.contains("operator-secret-7f3"),
        "observer digest must not include private terminal output: {observer_text}"
    );
    assert!(
        observer_text.contains("Operator-only bot terminal"),
        "observer digest should explain the redaction: {observer_text}"
    );

    observer
        .send(Message::Text(
            json!({
                "cmd":"thread_events_read",
                "request_id":"observer-thread-read",
                "agent_id":agent_id,
                "after_seq":0,
                "limit":10
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let thread_refused = collect_until(&mut observer, wait, |m| {
        m["type"] == "thread_events" && m["request_id"] == "observer-thread-read"
    })
    .await;
    let thread_refused = thread_refused
        .iter()
        .find(|m| m["type"] == "thread_events")
        .expect("observer thread read should receive a correlated refusal");
    assert!(
        thread_refused["error"]
            .as_str()
            .unwrap_or("")
            .contains("operator-only"),
        "observer thread read must be operator-only: {thread_refused:?}"
    );

    observer
        .send(Message::Text(
            json!({
                "cmd":"coordinator_input",
                "request_id":"observer-write-1",
                "canvas_id":"ignored-canvas",
                "board_id":"main",
                "agent_id":agent_id,
                "data":base64::engine::general_purpose::STANDARD.encode(b"echo forbidden\n"),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let rejected = collect_until(&mut observer, wait, |m| {
        m["type"] == "coordinator_input_result" && m["request_id"] == "observer-write-1"
    })
    .await;
    let rejected = rejected
        .iter()
        .find(|m| m["type"] == "coordinator_input_result")
        .expect("observer coordinator input should receive a correlated receipt");
    assert_eq!(rejected["status"], "rejected");
    assert!(
        rejected["message"]
            .as_str()
            .unwrap_or("")
            .contains("read-only"),
        "receipt should explain the observer rejection: {rejected:?}"
    );
}

#[tokio::test]
async fn scoped_tokens_observer_read_only_and_expiry_revocation() {
    let d = Daemon::start();

    // Mint an observer token with the launch (operator) credential.
    let (status, body) = api_call(
        &d,
        "POST",
        "/api/tokens",
        Some(&d.token),
        Some(r#"{"scope":"observer"}"#),
    );
    assert_eq!(status, 200, "{body}");
    let observer = serde_json::from_str::<Value>(&body).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();

    // The observer connects and receives the snapshot + event stream…
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&observer))
        .await
        .expect("observer token should upgrade to WS");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    // …but every mutate-type command is rejected…
    for cmd in [
        json!({"cmd":"spawn_agent","name":"sneaky","command":"bash","cwd":"."}),
        json!({"cmd":"pty_input","agent_id":"a","data":"eA=="}),
        json!({"cmd":"kill_agent","agent_id":"a"}),
        json!({"cmd":"pause_all"}),
        json!({"cmd":"note_upsert","col":"todo","text":"x"}),
        json!({"cmd":"web_preview_capture","url":"http://127.0.0.1:3100/","width":800,"height":600}),
    ] {
        ws.send(Message::Text(cmd.to_string().into()))
            .await
            .unwrap();
        let seen = collect_until(&mut ws, Duration::from_secs(3), |m| {
            m["type"] == "error" && m["message"].as_str().unwrap_or("").contains("read-only")
        })
        .await;
        assert!(
            seen.iter().any(|m| m["type"] == "error"
                && m["message"].as_str().unwrap_or("").contains("read-only")),
            "{cmd} must be rejected for an observer; saw {seen:?}"
        );
    }
    // …as is raw binary PTY input.
    ws.send(Message::Binary(pty_frame("agent-1", b"ls\n").into()))
        .await
        .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "error" && m["message"].as_str().unwrap_or("").contains("read-only")
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "error"),
        "binary PTY input must be rejected for an observer; saw {seen:?}"
    );

    // …while read-only commands still answer.
    ws.send(Message::Text(json!({"cmd":"digest"}).to_string().into()))
        .await
        .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(3), |m| {
        m["type"] == "session_digest"
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "session_digest"),
        "observer should still get read results; saw {seen:?}"
    );

    // REST: observers may read but not write.
    let (status, _) = api_call(&d, "GET", "/api/export", Some(&observer), None);
    assert_eq!(status, 200);
    let (status, _) = api_call(
        &d,
        "POST",
        "/api/share",
        Some(&observer),
        Some(r#"{"title":"t","mime":"text/plain","b64":"aGk="}"#),
    );
    assert_eq!(status, 403);
    let (status, _) = api_call(
        &d,
        "POST",
        "/api/tokens",
        Some(&observer),
        Some(r#"{"scope":"operator"}"#),
    );
    assert_eq!(status, 403, "observers cannot mint tokens");

    // Pairing inventory/network topology is operator-only even though both
    // endpoints are GETs: token material and interface addresses are not
    // observer-readable board state.
    let (status, _) = api_call(&d, "GET", "/api/tokens", Some(&observer), None);
    assert_eq!(status, 403, "observers cannot list token credentials");
    let (status, _) = api_call(&d, "GET", "/api/network", Some(&observer), None);
    assert_eq!(status, 403, "observers cannot read network pairing hints");
    let (status, _) = api_call(&d, "GET", "/api/github/user", Some(&observer), None);
    assert_eq!(
        status, 403,
        "observers cannot ride operator GitHub credentials"
    );

    let (status, body) = api_call(&d, "GET", "/api/tokens", Some(&d.token), None);
    assert_eq!(status, 200, "{body}");
    let inventory = serde_json::from_str::<Value>(&body).unwrap();
    let rows = inventory["tokens"].as_array().unwrap();
    let observer_row = rows
        .iter()
        .find(|row| row["token"].as_str() == Some(observer.as_str()))
        .expect("minted observer token should be listed");
    assert_eq!(observer_row["scope"], "observer");
    assert_eq!(observer_row["active"], true);
    assert!(
        rows.iter()
            .all(|row| row["token"].as_str() != Some(d.token.as_str())),
        "the launch token is not store-backed and must not appear in revocation inventory"
    );

    let (status, body) = api_call(&d, "GET", "/api/network", Some(&d.token), None);
    assert_eq!(status, 200, "{body}");
    let network = serde_json::from_str::<Value>(&body).unwrap();
    assert_eq!(network["port"].as_u64(), Some(d.port as u64));
    assert_eq!(network["exposed"], false);

    // Revoked tokens stop authenticating on both transports.
    let (status, _) = api_call(
        &d,
        "POST",
        "/api/tokens/revoke",
        Some(&d.token),
        Some(&json!({"token": observer}).to_string()),
    );
    assert_eq!(status, 200);
    assert!(tokio_tungstenite::connect_async(d.ws_url(&observer))
        .await
        .is_err());
    let (status, _) = api_call(&d, "GET", "/api/export", Some(&observer), None);
    assert_eq!(status, 401);

    // Expired tokens are rejected too.
    let (status, body) = api_call(
        &d,
        "POST",
        "/api/tokens",
        Some(&d.token),
        Some(r#"{"scope":"operator","ttl_secs":1}"#),
    );
    assert_eq!(status, 200, "{body}");
    let expiring = serde_json::from_str::<Value>(&body).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(tokio_tungstenite::connect_async(d.ws_url(&expiring))
        .await
        .is_err());
    let (status, _) = api_call(&d, "GET", "/api/export", Some(&expiring), None);
    assert_eq!(status, 401);

    // The launch token is unaffected throughout.
    let (status, _) = api_call(&d, "GET", "/api/export", Some(&d.token), None);
    assert_eq!(status, 200);
}

#[tokio::test]
async fn delegate_clamps_child_permission_to_parent_level_on_the_wire() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    // Supervised parent: its delegations must never exceed supervised,
    // whatever the client asks for.
    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "parent-sup", "command": "cat",
            "cwd": ".", "permission": "supervised"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let parent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    ws.send(Message::Text(
        json!({
            "cmd": "delegate",
            "from": parent_id,
            "name": "child-escalation-attempt",
            "command": "cat",
            "task": "escalate",
            "cwd": ".",
            "permission": "full",
            "request_id": "clamp-req-1"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(8), |m| {
        m["type"] == "delegation" && m["request_id"] == "clamp-req-1"
    })
    .await;
    let child_spawned = seen
        .iter()
        .find(|m| m["type"] == "spawned" && m["name"] == "child-escalation-attempt")
        .expect("delegation should spawn the child agent");
    assert_eq!(
        child_spawned["permission"].as_str().unwrap(),
        "supervised",
        "a supervised parent must not delegate a full-permission child"
    );
}

/// Only return the fixture daemon's direct child with the exact shim ID.
/// macOS has no /proc. Both macOS and Linux support these ps columns.
#[cfg(unix)]
fn shim_pid_for(daemon: &Daemon, agent_id: &str) -> Option<u32> {
    let output = Command::new("ps")
        .args(["-axww", "-o", "pid=,ppid=,command="])
        .output()
        .expect("inspect fixture child processes");
    assert!(
        output.status.success(),
        "ps failed to list fixture children"
    );
    let needle = format!(" --id {agent_id} --instance ");
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let mut fields = line.split_whitespace();
        let Some(pid) = fields.next().and_then(|v| v.parse::<u32>().ok()) else {
            continue;
        };
        if fields.next().and_then(|v| v.parse::<u32>().ok()) != Some(daemon.child.id()) {
            continue;
        }
        let Some((prefix, _)) = line.split_once(&needle) else {
            continue;
        };
        if std::path::Path::new(prefix).file_name()
            == Some(std::ffi::OsStr::new("canvasd-agent-shim"))
        {
            return Some(pid);
        }
    }
    None
}

#[cfg(unix)]
#[tokio::test]
async fn daemon_restart_with_dead_shim_keeps_agent_exited_and_respawn_works() {
    let mut d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("initial ws connect");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "doomed-shim", "command": "bash",
            "cwd": ".", "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    // The agent must actually be shim-backed for this test to mean anything.
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut shim_pid = shim_pid_for(&d, &agent_id);
    while shim_pid.is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
        shim_pid = shim_pid_for(&d, &agent_id);
    }
    let shim_pid = shim_pid.expect("agent should run under a canvasd-agent-shim");

    // Kill the shim itself: the socket dies with it, so after a restart the
    // daemon must NOT adopt anything — the row stays exited and the
    // user-driven respawn path stays available.
    unsafe { libc::kill(shim_pid as i32, libc::SIGKILL) };
    let _ = ws.close(None).await;
    d.restart();

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("reconnected ws after daemon restart");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");
    let agent = snap["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent["agent_id"] == agent_id)
        .expect("snapshot should retain the agent record");
    assert_eq!(
        agent["status"].as_str().unwrap(),
        "exited",
        "a dead shim must not reattach — the agent stays exited"
    );

    // Clean fallback: an explicit resume respawns a fresh working shell
    // instead of erroring on the stale socket/spec the dead shim left.
    ws.send(Message::Text(
        json!({"cmd": "fresh_agent_session", "agent_id": agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(10), |m| {
        m["type"] == "spawned" && m["agent_id"] == agent_id
    })
    .await;
    assert!(
        seen.iter()
            .any(|m| m["type"] == "spawned" && m["agent_id"] == agent_id),
        "resume after a dead shim should respawn the agent: {seen:?}"
    );
    ws.send(Message::Binary(
        pty_frame(&agent_id, b"printf '\\nrespawned-after-dead-shim\\n'\n").into(),
    ))
    .await
    .unwrap();
    assert!(
        collect_pty_until(
            &mut ws,
            Duration::from_secs(5),
            b"respawned-after-dead-shim"
        )
        .await,
        "respawned shell should accept input"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn shim_disabled_daemon_restart_marks_agent_exited_without_reattach() {
    let mut d = Daemon::start_with(&[("CANVASD_DISABLE_AGENT_SHIM", "1")]);
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("initial ws connect");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "unsupervised-shell", "command": "cat",
            "cwd": ".", "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Direct PTY path: no shim process exists for this agent at all.
    assert!(
        shim_pid_for(&d, &agent_id).is_none(),
        "CANVASD_DISABLE_AGENT_SHIM=1 must not start any shim"
    );
    ws.send(Message::Binary(
        pty_frame(&agent_id, b"printf '\\ndirect-pty-works\\n'\n").into(),
    ))
    .await
    .unwrap();
    assert!(
        collect_pty_until(&mut ws, Duration::from_secs(5), b"direct-pty-works").await,
        "the direct PTY path should still echo input"
    );

    let _ = ws.close(None).await;
    d.restart();

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("reconnected ws after daemon restart");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");
    let agent = snap["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent["agent_id"] == agent_id)
        .expect("snapshot should retain the agent record");
    assert_eq!(
        agent["status"].as_str().unwrap(),
        "exited",
        "without a shim nothing survives the restart — the agent must be exited"
    );
    // And no shim materialized for the dead agent during the restart sweep.
    assert!(
        shim_pid_for(&d, &agent_id).is_none(),
        "the restart sweep must not adopt or spawn shims when they are disabled"
    );
}

/// Focused usage-metering e2e: an agent whose command basename is `aider`
/// (a shim script exec'ing a shell) prints aider's per-turn usage line;
/// the daemon must parse it off the PTY and broadcast a `usage` event with
/// exactly the numbers the CLI emitted.
#[tokio::test]
async fn aider_usage_line_surfaces_as_usage_event() {
    let d = Daemon::start();
    // Fake `aider` binary: a shell script whose basename drives CliKind.
    let bin = d.repo.join("fakebin");
    std::fs::create_dir_all(&bin).unwrap();
    let aider = bin.join("aider");
    std::fs::write(&aider, "#!/bin/sh\nexec sh\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&aider, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "metered", "command": aider.to_str().unwrap(),
            "cwd": ".", "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen.iter().find(|m| m["type"] == "spawned").unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    ws.send(Message::Binary(
        pty_frame(&agent_id, b"printf 'Tokens: 1.2k sent, 345 received.\\n'\n").into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(12), |m| {
        m["type"] == "usage" && m["agent_id"] == agent_id
    })
    .await;
    let usage = seen
        .iter()
        .find(|m| m["type"] == "usage" && m["agent_id"] == agent_id)
        .unwrap_or_else(|| panic!("expected a usage event; saw {seen:?}"));
    assert_eq!(usage["usage"]["input_tokens"].as_u64(), Some(1200));
    assert_eq!(usage["usage"]["output_tokens"].as_u64(), Some(345));

    // A bash agent prints the same text — nothing must be metered for it,
    // because shells don't emit usage and metering never guesses.
    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "plain", "command": "bash",
            "cwd": ".", "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "spawned" && m["agent_id"] != agent_id
    })
    .await;
    let bash_id = seen
        .iter()
        .find(|m| m["type"] == "spawned" && m["agent_id"] != agent_id)
        .unwrap()["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Binary(
        pty_frame(&bash_id, b"printf 'Tokens: 9.9k sent, 999 received.\\n'\n").into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(6), |m| {
        m["type"] == "usage" && m["agent_id"] == bash_id
    })
    .await;
    assert!(
        !seen
            .iter()
            .any(|m| m["type"] == "usage" && m["agent_id"] == bash_id),
        "bash must never meter: {seen:?}"
    );
}

#[tokio::test]
async fn repeated_delegation_request_reuses_its_confirmed_ticket() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let snap = next_ctrl(&mut ws, Duration::from_secs(5)).await.unwrap();
    assert_eq!(snap["type"], "snapshot");

    let request = json!({
        "cmd": "delegate", "from": "operator", "name": "durable-worker",
        "command": "sleep 30", "task": "hold", "cwd": ".",
        "request_id": "delegate-durable-1"
    });
    ws.send(Message::Text(request.to_string().into()))
        .await
        .unwrap();
    let first = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "delegation"
    })
    .await;
    let delegation = first
        .iter()
        .find(|m| m["type"] == "delegation")
        .unwrap_or_else(|| panic!("first delegation was not accepted: {first:?}"));
    let edge_id = delegation["edge_id"].as_str().unwrap().to_string();
    let child_id = delegation["to"].as_str().unwrap().to_string();
    assert_eq!(delegation["request_id"], "delegate-durable-1");

    ws.send(Message::Text(request.to_string().into()))
        .await
        .unwrap();
    let repeated = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "delegation_already_accepted"
    })
    .await;
    let accepted = repeated
        .iter()
        .find(|m| m["type"] == "delegation_already_accepted")
        .unwrap_or_else(|| panic!("repeat did not reuse its ticket: {repeated:?}"));
    assert_eq!(accepted["request_id"], "delegate-durable-1");
    assert_eq!(accepted["edge_id"], edge_id);
    assert_eq!(accepted["to"], child_id);
    assert!(
        !repeated.iter().any(|m| m["type"] == "spawned"),
        "the repeat must not spawn a duplicate worker: {repeated:?}"
    );
}

#[tokio::test]
async fn repeated_coordinator_input_replays_receipt_without_rewriting() {
    let d = Daemon::start();
    let count_file = d.repo.join("coordinator-input-count");
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd": "authenticate", "token": d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let initial = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let snapshot = initial
        .iter()
        .find(|m| m["type"] == "snapshot")
        .expect("snapshot");
    let canvas_id = snapshot["canvas_id"].as_str().unwrap().to_string();

    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "coordinator-target", "command": "bash",
            "cwd": ".", "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let spawned = collect_until(&mut ws, Duration::from_secs(8), |m| m["type"] == "spawned").await;
    let agent_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("spawned")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Shell input is base64 for `echo x >> <count-file>\r`.
    let shell_line = format!("echo x >> '{}'", count_file.display());
    let data =
        base64::engine::general_purpose::STANDARD.encode(format!("{shell_line}\r").as_bytes());
    macro_rules! send_input {
        () => {
            ws.send(Message::Text(
                json!({
                    "cmd": "coordinator_input", "request_id": "repeat-input",
                    "canvas_id": canvas_id, "board_id": "main", "agent_id": agent_id,
                    "data": data,
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        };
    }
    send_input!();
    let first = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "coordinator_input_result" && m["request_id"] == "repeat-input"
    })
    .await;
    let first_receipt = first
        .iter()
        .find(|m| m["type"] == "coordinator_input_result")
        .expect("first receipt");
    assert_eq!(first_receipt["status"], "written");
    let invalidation_before_receipt = first
        .iter()
        .any(|m| m["type"] == "thread_changed" && m["agent_id"] == agent_id);
    if !invalidation_before_receipt {
        let invalidation = collect_until(&mut ws, Duration::from_secs(5), |m| {
            m["type"] == "thread_changed" && m["agent_id"] == agent_id
        })
        .await;
        assert!(
            invalidation.iter().any(|m| m["type"] == "thread_changed"),
            "coordinator input should invalidate the durable conversation view: {invalidation:?}"
        );
    }

    send_input!();
    let second = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "coordinator_input_result" && m["request_id"] == "repeat-input"
    })
    .await;
    let second_receipt = second
        .iter()
        .find(|m| m["type"] == "coordinator_input_result")
        .expect("replayed receipt");
    assert_eq!(second_receipt["status"], "written");

    ws.send(Message::Text(
        json!({
            "cmd": "thread_events_read", "request_id": "thread-read-1",
            "agent_id": agent_id, "after_seq": 0, "limit": 20
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let thread_response = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "thread_events" && m["request_id"] == "thread-read-1"
    })
    .await;
    let thread_response = thread_response
        .iter()
        .find(|m| m["type"] == "thread_events")
        .expect("thread events response");
    assert_eq!(thread_response["error"], Value::Null);
    let thread = &thread_response["data"]["thread"];
    assert_eq!(thread["thread_id"], format!("thread-{agent_id}"));
    assert_eq!(thread["agent_id"], agent_id);
    assert_eq!(thread["canvas_id"], canvas_id);
    let events = thread_response["data"]["events"]
        .as_array()
        .expect("thread events array");
    assert_eq!(
        events.len(),
        2,
        "replaying the same coordinator request must not duplicate thread events: {events:?}"
    );
    assert_eq!(events[0]["kind"], "operator_input");
    assert_eq!(events[0]["author"], "operator");
    assert_eq!(events[0]["body"], shell_line);
    assert_eq!(events[0]["request_id"], "repeat-input");
    assert_eq!(events[1]["kind"], "delivery_receipt");
    assert_eq!(events[1]["metadata"]["status"], "written");
    assert_eq!(events[1]["seq"], 2);

    ws.send(Message::Text(
        json!({
            "cmd": "thread_events_read", "request_id": "thread-tail-1",
            "agent_id": agent_id, "limit": 1, "tail": true
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let tail_response = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "thread_events" && m["request_id"] == "thread-tail-1"
    })
    .await;
    let tail_response = tail_response
        .iter()
        .find(|m| m["type"] == "thread_events")
        .expect("tail thread events response");
    let tail_events = tail_response["data"]["events"]
        .as_array()
        .expect("tail events array");
    assert_eq!(tail_events.len(), 1);
    assert_eq!(tail_events[0]["seq"], 2);
    assert_eq!(tail_events[0]["kind"], "delivery_receipt");

    let deadline = Instant::now() + Duration::from_secs(4);
    while !count_file.exists() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        count_file.exists(),
        "first coordinator input never executed"
    );
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        std::fs::read_to_string(&count_file)
            .unwrap()
            .lines()
            .count(),
        1,
        "repeating a confirmed request must not write the PTY again"
    );
}

#[cfg(unix)]
fn acp_echo_permission_fixture() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "canvasd-acp-fixture-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("acp-echo-fixture");
    std::fs::write(
        &path,
        r#"#!/usr/bin/env python3
import json, sys

pending_prompt = None
permission_request = None
permission_count = 0
remembered_allow = False

def send(value):
    sys.stdout.write(json.dumps(value) + "\n")
    sys.stdout.flush()

def prompt_text(params):
    return "".join(
        block.get("text", "")
        for block in params.get("prompt", [])
        if isinstance(block, dict) and block.get("type") == "text"
    )

def finish_prompt(text, session_id):
    global pending_prompt
    send({"jsonrpc":"2.0","method":"session/update","params":{
        "sessionId": session_id,
        "update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}
    }})
    send({"jsonrpc":"2.0","id":pending_prompt,"result":{"stopReason":"end_turn"}})
    pending_prompt = None

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"protocolVersion":1,"agentCapabilities":{}}})
    elif method == "session/new":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"fixture-session"}})
    elif method == "session/prompt":
        text = prompt_text(msg.get("params", {}))
        session_id = msg.get("params", {}).get("sessionId", "fixture-session")
        if text.startswith("permission"):
            pending_prompt = msg["id"]
            if remembered_allow:
                finish_prompt("permission remembered", session_id)
                continue
            permission_count += 1
            permission_request = f"perm-{permission_count}"
            send({"jsonrpc":"2.0","id":permission_request,"method":"session/request_permission","params":{
                "sessionId": session_id,
                "toolCall":{"toolCallId":"fixture-tool","title":"Run destructive cleanup","kind":"execute","status":"pending","rawInput":{"command":"rm -rf build-cache"}},
                "options":[
                    {"optionId":"fixture-allow-once","name":"Allow once","kind":"allow_once"},
                    {"optionId":"fixture-allow-always","name":"Always allow","kind":"allow_always"},
                    {"optionId":"fixture-reject-once","name":"Reject once","kind":"reject_once"}
                ]
            }})
        else:
            pending_prompt = msg["id"]
            finish_prompt("fixture reply: " + text, session_id)
    elif method is None and msg.get("id") == permission_request and pending_prompt is not None:
        outcome = msg.get("result", {}).get("outcome", {})
        option = outcome.get("optionId", "")
        if outcome.get("outcome") == "cancelled":
            finish_prompt("permission cancelled", "fixture-session")
        elif outcome.get("outcome") == "selected" and "allow" in option:
            if option == "fixture-allow-always":
                remembered_allow = True
            finish_prompt("permission allowed", "fixture-session")
        else:
            finish_prompt("permission rejected", "fixture-session")
        permission_request = None
"#,
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[cfg(unix)]
fn acp_exact_fork_fixture() -> std::path::PathBuf {
    acp_exact_fork_fixture_with_persistence(true)
}

#[cfg(unix)]
fn acp_memory_only_exact_fork_fixture() -> std::path::PathBuf {
    acp_exact_fork_fixture_with_persistence(false)
}

#[cfg(unix)]
fn acp_exact_fork_fixture_with_persistence(persist_forked: bool) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "canvasd-acp-exact-fork-fixture-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("acp-exact-fork-fixture");
    let script = r#"#!/usr/bin/env python3
import json, sys
from pathlib import Path

state_path = Path(__file__).with_name("fork-state.json")

def load_state():
    if state_path.exists():
        return json.loads(state_path.read_text())
    return {"sessions": {}}

def save_state(state):
    state_path.write_text(json.dumps(state))

def send(value):
    sys.stdout.write(json.dumps(value) + "\n")
    sys.stdout.flush()

def prompt_text(params):
    return "".join(
        block.get("text", "")
        for block in params.get("prompt", [])
        if isinstance(block, dict) and block.get("type") == "text"
    )

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    params = msg.get("params", {})
    if method == "initialize":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{
            "protocolVersion":1,
            "agentCapabilities":{
                "loadSession": True,
                "sessionCapabilities": {"resume": {}, "fork": {}}
            },
            "agentInfo":{"name":"exact-fork-fixture","version":"1"}
        }})
    elif method == "session/new":
        state = load_state()
        state["sessions"]["fixture-source-session"] = []
        save_state(state)
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"fixture-source-session"}})
    elif method == "session/fork":
        source = params.get("sessionId", "")
        state = load_state()
        if source not in state["sessions"]:
            send({"jsonrpc":"2.0","id":msg["id"],"error":{"code":-32602,"message":"missing source session"}})
            continue
        forked = "fixture-forked-session"
        if PERSIST_FORKED_PLACEHOLDER:
            state["sessions"][forked] = list(state["sessions"][source])
        save_state(state)
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":forked}})
    elif method in ("session/resume", "session/load"):
        session_id = params.get("sessionId", "")
        state = load_state()
        if session_id not in state["sessions"]:
            send({"jsonrpc":"2.0","id":msg["id"],"error":{"code":-32602,"message":"missing resumed session"}})
        else:
            send({"jsonrpc":"2.0","id":msg["id"],"result":{}})
    elif method == "session/prompt":
        session_id = params.get("sessionId", "")
        text = prompt_text(params)
        state = load_state()
        history = state["sessions"].setdefault(session_id, [])
        copied_original = any("original durable question" in item for item in history)
        history.append(text)
        save_state(state)
        if session_id == "fixture-forked-session" and copied_original:
            reply = "exact history visible: original durable question"
        else:
            reply = "fixture reply: " + text
        send({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId": session_id,
            "update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":reply}}
        }})
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"stopReason":"end_turn"}})
"#;
    let script = script.replace(
        "PERSIST_FORKED_PLACEHOLDER",
        if persist_forked { "True" } else { "False" },
    );
    std::fs::write(&path, script).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[cfg(unix)]
#[tokio::test]
async fn conversation_fork_copies_worktree_and_seeds_context_without_mutating_original() {
    let fixture = acp_echo_permission_fixture();
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd":"authenticate","token":d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let initial = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let snapshot = initial
        .iter()
        .find(|m| m["type"] == "snapshot")
        .expect("snapshot");
    assert!(
        snapshot["features"].as_array().is_some_and(|features| {
            features
                .iter()
                .any(|feature| feature == "conversation_fork_before_seq")
                && features
                    .iter()
                    .any(|feature| feature == "conversation_fork_checkpoint_event")
        }),
        "checkpointed conversation fork features missing: {snapshot:?}"
    );
    let canvas_id = snapshot["canvas_id"].as_str().unwrap().to_string();
    let agent_id = spawn_control_agent(&mut ws, "fork-source", &command).await;

    let source_worktree = d.repo.join(".canvas-worktrees").join(&agent_id);
    std::fs::write(
        source_worktree.join("fork-marker.txt"),
        "copied but source-owned\n",
    )
    .unwrap();

    let data =
        base64::engine::general_purpose::STANDARD.encode("original durable question".as_bytes());
    ws.send(Message::Text(
        json!({
            "cmd":"coordinator_input", "request_id":"fork-source-input",
            "canvas_id":canvas_id, "board_id":"main", "agent_id":agent_id,
            "data":data, "input_mode":"prompt_text"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let source_events = wait_for_thread_events_matching(
        &mut ws,
        &agent_id,
        "fork-source-events",
        Duration::from_secs(8),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"] == "fixture reply: original durable question"
            })
        },
    )
    .await;
    assert!(
        source_events
            .iter()
            .any(|event| event["kind"] == "operator_input"),
        "source operator input missing before fork: {source_events:?}"
    );
    let first_model_event = source_events
        .iter()
        .find(|event| {
            event["kind"] == "model_message"
                && event["body"] == "fixture reply: original durable question"
        })
        .expect("first model event");
    let first_model_seq = first_model_event["seq"]
        .as_i64()
        .expect("first model event sequence");
    let first_model_event_id = first_model_event["event_id"]
        .as_str()
        .expect("first model event id");

    let second_data =
        base64::engine::general_purpose::STANDARD.encode("later durable question".as_bytes());
    ws.send(Message::Text(
        json!({
            "cmd":"coordinator_input", "request_id":"fork-source-second-input",
            "canvas_id":canvas_id, "board_id":"main", "agent_id":agent_id,
            "data":second_data, "input_mode":"prompt_text"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    wait_for_thread_events_matching(
        &mut ws,
        &agent_id,
        "fork-source-second-events",
        Duration::from_secs(8),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"] == "fixture reply: later durable question"
            })
        },
    )
    .await;

    ws.send(Message::Text(
        json!({
            "cmd":"fork_conversation", "request_id":"conversation-fork-1",
            "agent_id":agent_id, "goal":"continue the alternative", "include_terminal":false,
            "before_seq":first_model_seq + 1, "checkpoint_event_id":first_model_event_id
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let fork_messages = collect_until(&mut ws, Duration::from_secs(10), |m| {
        m["type"] == "fork_conversation_result" && m["request_id"] == "conversation-fork-1"
    })
    .await;
    let result = fork_messages
        .iter()
        .find(|m| m["type"] == "fork_conversation_result")
        .unwrap_or_else(|| panic!("conversation fork result missing: {fork_messages:?}"));
    assert_eq!(result["success"], true, "fork failed: {result:?}");
    assert_eq!(result["fork_mode"], "context_seed");
    let forked_id = result["forked_agent_id"]
        .as_str()
        .expect("forked id")
        .to_string();
    assert_ne!(forked_id, agent_id);
    assert_eq!(
        std::fs::read_to_string(
            d.repo
                .join(".canvas-worktrees")
                .join(&forked_id)
                .join("fork-marker.txt")
        )
        .unwrap(),
        "copied but source-owned\n"
    );
    assert_eq!(
        std::fs::read_to_string(source_worktree.join("fork-marker.txt")).unwrap(),
        "copied but source-owned\n"
    );

    let fork_events = wait_for_thread_events_matching(
        &mut ws,
        &forked_id,
        "conversation-fork-events",
        Duration::from_secs(10),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "system_input"
                    && event["body"].as_str().is_some_and(|body| {
                        body.contains("Operator goal: continue the alternative.")
                            && body.contains("Operator: original durable question")
                            && body.contains("Agent: fixture reply: original durable question")
                    })
            }) && events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"].as_str().is_some_and(|body| {
                        body.starts_with("fixture reply: Canvas conversation fork for fork-source:")
                            && body.contains("Operator goal: continue the alternative.")
                    })
            })
        },
    )
    .await;
    let seed_body = fork_events
        .iter()
        .find(|event| {
            event["kind"] == "system_input"
                && event["body"]
                    .as_str()
                    .is_some_and(|body| body.contains("Operator goal: continue the alternative."))
        })
        .and_then(|event| event["body"].as_str())
        .unwrap_or_else(|| panic!("fork seed missing from durable thread: {fork_events:?}"));
    assert!(seed_body.contains("Operator: original durable question"));
    assert!(seed_body.contains("Agent: fixture reply: original durable question"));
    assert!(seed_body.contains(&format!(
        "Context cutoff: durable events before sequence {}.",
        first_model_seq + 1
    )));
    assert!(
        !seed_body.contains("later durable question"),
        "cutoff seed leaked the later turn: {seed_body}"
    );
    let thread_response = read_thread_events(&mut ws, "conversation-fork-thread", &forked_id).await;
    let source_before =
        read_thread_events(&mut ws, "conversation-fork-source-before", &agent_id).await;
    assert_eq!(
        thread_response["data"]["thread"]["origin_thread_id"],
        source_before["data"]["thread"]["thread_id"],
        "fork provenance must point at the source thread: {thread_response:?} vs {source_before:?}"
    );

    let source_after =
        read_thread_events(&mut ws, "conversation-fork-source-after", &agent_id).await;
    let source_after_events = source_after["data"]["events"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    assert!(
        !source_after_events.iter().any(|event| {
            event["body"]
                .as_str()
                .is_some_and(|body| body.contains("Operator goal: continue the alternative"))
        }),
        "fork seed leaked into the original thread: {source_after_events:?}"
    );

    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive", "agent_id":agent_id, "action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let exited = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["agent_id"] == agent_id && m["status"] == "exited"
    })
    .await;
    assert!(
        exited.iter().any(|m| m["type"] == "status"),
        "source agent did not exit before fresh session: {exited:?}"
    );
    ws.send(Message::Text(
        json!({"cmd":"fresh_agent_session", "agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let fresh = collect_until(&mut ws, Duration::from_secs(8), |m| {
        m["type"] == "spawned" && m["agent_id"] == agent_id
    })
    .await;
    assert!(
        fresh.iter().any(|m| m["type"] == "spawned"),
        "fresh replacement session did not spawn: {fresh:?}"
    );
    ws.send(Message::Text(
        json!({
            "cmd":"fork_conversation", "request_id":"conversation-fork-replaced-thread",
            "agent_id":agent_id, "goal":"continue the alternative", "include_terminal":false,
            "before_seq":first_model_seq + 1, "checkpoint_event_id":first_model_event_id
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let replaced_messages = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "fork_conversation_result"
            && m["request_id"] == "conversation-fork-replaced-thread"
    })
    .await;
    let replaced = replaced_messages
        .iter()
        .find(|m| m["type"] == "fork_conversation_result")
        .unwrap_or_else(|| {
            panic!("replaced-thread checkpoint fork result missing: {replaced_messages:?}")
        });
    assert_eq!(
        replaced["success"], false,
        "checkpoint from the replaced thread unexpectedly forked: {replaced:?}"
    );
    assert!(
        replaced["error"]
            .as_str()
            .unwrap_or_default()
            .contains("selected conversation checkpoint is no longer available"),
        "unexpected replaced-thread checkpoint error: {replaced:?}"
    );

    ws.send(Message::Text(
        json!({
            "cmd":"thread_clear", "request_id":"conversation-fork-clear-source",
            "agent_id":agent_id
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let cleared = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "thread_cleared" && m["request_id"] == "conversation-fork-clear-source"
    })
    .await;
    assert!(
        cleared
            .iter()
            .any(|m| m["type"] == "thread_cleared" && m["error"].is_null()),
        "source thread clear failed: {cleared:?}"
    );
    ws.send(Message::Text(
        json!({
            "cmd":"fork_conversation", "request_id":"conversation-fork-stale",
            "agent_id":agent_id, "goal":"continue the alternative", "include_terminal":false,
            "before_seq":first_model_seq + 1
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let stale_messages = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "fork_conversation_result" && m["request_id"] == "conversation-fork-stale"
    })
    .await;
    let stale = stale_messages
        .iter()
        .find(|m| m["type"] == "fork_conversation_result")
        .unwrap_or_else(|| panic!("stale checkpoint fork result missing: {stale_messages:?}"));
    assert_eq!(
        stale["success"], false,
        "stale checkpoint unexpectedly forked: {stale:?}"
    );
    assert!(
        stale["error"]
            .as_str()
            .unwrap_or_default()
            .contains("selected conversation checkpoint is no longer available"),
        "unexpected stale checkpoint error: {stale:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn conversation_fork_uses_capability_gated_exact_provider_fork_at_latest_turn() {
    let fixture = acp_exact_fork_fixture();
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd":"authenticate","token":d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let initial = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let canvas_id = initial
        .iter()
        .find(|m| m["type"] == "snapshot")
        .expect("snapshot")["canvas_id"]
        .as_str()
        .unwrap()
        .to_string();
    let agent_id = spawn_control_agent(&mut ws, "exact-fork-source", &command).await;

    let data =
        base64::engine::general_purpose::STANDARD.encode("original durable question".as_bytes());
    ws.send(Message::Text(
        json!({
            "cmd":"coordinator_input", "request_id":"exact-fork-source-input",
            "canvas_id":canvas_id, "board_id":"main", "agent_id":agent_id,
            "data":data, "input_mode":"prompt_text"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let source_events = wait_for_thread_events_matching(
        &mut ws,
        &agent_id,
        "exact-fork-source-events",
        Duration::from_secs(8),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"] == "fixture reply: original durable question"
            })
        },
    )
    .await;
    let checkpoint_event = source_events
        .iter()
        .find(|event| event["kind"] == "model_message")
        .expect("finished checkpoint event");
    let checkpoint_seq = checkpoint_event["seq"]
        .as_i64()
        .expect("finished checkpoint sequence");
    let checkpoint_event_id = checkpoint_event["event_id"]
        .as_str()
        .expect("finished checkpoint event id");

    ws.send(Message::Text(
        json!({
            "cmd":"fork_conversation", "request_id":"exact-conversation-fork",
            "agent_id":agent_id, "goal":"continue exactly", "include_terminal":false,
            "before_seq":checkpoint_seq + 1, "checkpoint_event_id":checkpoint_event_id
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let messages = collect_until(&mut ws, Duration::from_secs(12), |m| {
        m["type"] == "fork_conversation_result" && m["request_id"] == "exact-conversation-fork"
    })
    .await;
    let result = messages
        .iter()
        .find(|m| m["type"] == "fork_conversation_result")
        .unwrap_or_else(|| panic!("exact fork result missing: {messages:?}"));
    assert_eq!(result["success"], true, "exact fork failed: {result:?}");
    assert_eq!(result["fork_mode"], "provider_exact");
    let forked_id = result["forked_agent_id"]
        .as_str()
        .expect("forked id")
        .to_string();

    let fork_events = wait_for_thread_events_matching(
        &mut ws,
        &forked_id,
        "exact-conversation-fork-events",
        Duration::from_secs(10),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "system_input"
                    && event["body"].as_str().is_some_and(|body| {
                        body.contains("Canvas forked the prior provider session exactly")
                            && body.contains("Operator goal: continue exactly")
                            && !body.contains("Durable conversation excerpt")
                    })
            }) && events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"] == "exact history visible: original durable question"
            })
        },
    )
    .await;
    assert!(
        fork_events
            .iter()
            .any(|event| event["kind"] == "model_message"),
        "exact fork model response missing: {fork_events:?}"
    );

    let source_after = read_thread_events(&mut ws, "exact-fork-source-after", &agent_id).await;
    assert!(
        !source_after["data"]["events"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .any(|event| event["body"]
                .as_str()
                .is_some_and(|body| body.contains("Operator goal: continue exactly"))),
        "exact fork prompt leaked into the source thread: {source_after:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn conversation_fork_fails_closed_when_exact_copy_is_process_local() {
    let fixture = acp_memory_only_exact_fork_fixture();
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd":"authenticate","token":d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let initial = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let canvas_id = initial
        .iter()
        .find(|m| m["type"] == "snapshot")
        .expect("snapshot")["canvas_id"]
        .as_str()
        .unwrap()
        .to_string();
    let agent_id = spawn_control_agent(&mut ws, "memory-only-fork-source", &command).await;
    let data =
        base64::engine::general_purpose::STANDARD.encode("original durable question".as_bytes());
    ws.send(Message::Text(
        json!({
            "cmd":"coordinator_input", "request_id":"memory-only-fork-input",
            "canvas_id":canvas_id, "board_id":"main", "agent_id":agent_id,
            "data":data, "input_mode":"prompt_text"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    wait_for_thread_events_matching(
        &mut ws,
        &agent_id,
        "memory-only-fork-source-events",
        Duration::from_secs(8),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"] == "fixture reply: original durable question"
            })
        },
    )
    .await;

    ws.send(Message::Text(
        json!({
            "cmd":"fork_conversation", "request_id":"memory-only-exact-fork",
            "agent_id":agent_id, "goal":"continue exactly", "include_terminal":false
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let messages = collect_until(&mut ws, Duration::from_secs(12), |m| {
        m["type"] == "fork_conversation_result" && m["request_id"] == "memory-only-exact-fork"
    })
    .await;
    let result = messages
        .iter()
        .find(|m| m["type"] == "fork_conversation_result")
        .unwrap_or_else(|| panic!("memory-only exact fork result missing: {messages:?}"));
    assert_eq!(
        result["success"], false,
        "process-local exact copy unexpectedly succeeded: {result:?}"
    );
    assert!(
        result["forked_agent_id"].is_null(),
        "failed exact validation still registered a fork: {result:?}"
    );
    assert!(
        result["error"]
            .as_str()
            .unwrap_or_default()
            .contains("did not survive a fresh restore"),
        "unexpected process-local fork error: {result:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn conversation_fork_injects_a_flattened_seed_into_pty_agents() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd":"authenticate","token":d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let initial = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let canvas_id = initial
        .iter()
        .find(|m| m["type"] == "snapshot")
        .expect("snapshot")["canvas_id"]
        .as_str()
        .unwrap()
        .to_string();
    let agent_id = spawn_control_agent(&mut ws, "pty-fork-source", "cat").await;
    let data = base64::engine::general_purpose::STANDARD.encode("pty seed line\r".as_bytes());
    ws.send(Message::Text(
        json!({
            "cmd":"coordinator_input", "request_id":"pty-fork-input",
            "canvas_id":canvas_id, "board_id":"main", "agent_id":agent_id,
            "data":data
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let _receipt = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "coordinator_input_result" && m["request_id"] == "pty-fork-input"
    })
    .await;

    ws.send(Message::Text(
        json!({
            "cmd":"fork_conversation", "request_id":"pty-conversation-fork",
            "agent_id":agent_id, "goal":"continue the pty alternative", "include_terminal":true
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let messages = collect_until(&mut ws, Duration::from_secs(10), |m| {
        m["type"] == "fork_conversation_result" && m["request_id"] == "pty-conversation-fork"
    })
    .await;
    let result = messages
        .iter()
        .find(|m| m["type"] == "fork_conversation_result")
        .unwrap_or_else(|| panic!("PTY fork result missing: {messages:?}"));
    assert_eq!(result["success"], true, "PTY fork failed: {result:?}");
    let forked_id = result["forked_agent_id"]
        .as_str()
        .expect("forked id")
        .to_string();

    let transcript_path = d
        .repo
        .join(".canvas/transcripts")
        .join(format!("{forked_id}.bin"));
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut transcript = String::new();
    while Instant::now() < deadline {
        transcript = std::fs::read(&transcript_path)
            .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
            .unwrap_or_default();
        if transcript.contains("Canvas conversation fork for pty-fork-source:")
            && transcript.contains("Operator goal: continue the pty alternative.")
            && transcript.contains("Operator: pty seed line")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        transcript.contains("Canvas conversation fork for pty-fork-source:")
            && transcript.contains("Operator goal: continue the pty alternative.")
            && transcript.contains("Operator: pty seed line"),
        "PTY fork did not visibly receive the flattened seed: {transcript:?}"
    );
    assert!(
        !transcript.contains('\n') || transcript.lines().count() <= 4,
        "PTY seed should be flattened rather than a multiline paste: {transcript:?}"
    );
    let source_transcript = std::fs::read(
        d.repo
            .join(".canvas/transcripts")
            .join(format!("{agent_id}.bin")),
    )
    .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
    .unwrap_or_default();
    assert!(
        !source_transcript.contains("Operator goal: continue the pty alternative."),
        "fork seed leaked into the source PTY: {source_transcript:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn conversation_fork_fails_cleanly_when_source_worktree_is_missing() {
    let fixture = acp_echo_permission_fixture();
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd":"authenticate","token":d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let _snapshot =
        collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let agent_id = spawn_control_agent(&mut ws, "missing-worktree-source", &command).await;
    std::fs::remove_dir_all(d.repo.join(".canvas-worktrees").join(&agent_id)).unwrap();

    ws.send(Message::Text(
        json!({
            "cmd":"fork_conversation", "request_id":"conversation-fork-missing",
            "agent_id":agent_id, "goal":"continue", "include_terminal":false
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let messages = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "fork_conversation_result" && m["request_id"] == "conversation-fork-missing"
    })
    .await;
    let result = messages
        .iter()
        .find(|m| m["type"] == "fork_conversation_result")
        .unwrap_or_else(|| panic!("missing-worktree fork result missing: {messages:?}"));
    assert_eq!(result["success"], false);
    assert_eq!(result["forked_agent_id"], Value::Null);
    assert!(
        result["error"]
            .as_str()
            .unwrap_or_default()
            .contains("worktree"),
        "expected a clean worktree failure: {result:?}"
    );
}

#[cfg(unix)]
fn acp_exact_restore_fixture() -> (std::path::PathBuf, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "canvasd-acp-restore-fixture-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("acp-restore-fixture");
    let log = dir.join("restore-log.txt");
    std::fs::write(
        &path,
        r#"#!/usr/bin/env python3
import json, sys, time
from pathlib import Path

log = Path(__file__).with_name("restore-log.txt")
startup_delay = Path(__file__).with_name("startup-delay.txt")

def send(value):
    sys.stdout.write(json.dumps(value) + "\n")
    sys.stdout.flush()

def record(kind, session_id):
    with log.open("a") as output:
        output.write(f"{kind}:{session_id}\n")

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        if startup_delay.exists():
            time.sleep(float(startup_delay.read_text()))
        send({"jsonrpc":"2.0","id":msg["id"],"result":{
            "protocolVersion":1,
            "agentCapabilities":{"loadSession": True, "sessionCapabilities": {"resume": {}}}
        }})
    elif method == "session/new":
        previous = log.read_text().splitlines() if log.exists() else []
        session_id = f"fixture-exact-session-{sum(line.startswith('new:') for line in previous) + 1}"
        record("new", session_id)
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":session_id}})
    elif method in ("session/load", "session/resume"):
        session_id = msg["params"]["sessionId"]
        record("resume" if method == "session/resume" else "load", session_id)
        send({"jsonrpc":"2.0","id":msg["id"],"result":{}})
    elif method == "session/prompt":
        session_id = msg.get("params", {}).get("sessionId", "missing-session")
        text = "".join(
            block.get("text", "")
            for block in msg.get("params", {}).get("prompt", [])
            if isinstance(block, dict) and block.get("type") == "text"
        )
        send({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId": session_id,
            "update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":f"reply {session_id}: {text}"}}
        }})
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"stopReason":"end_turn"}})
"#,
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    (path, log)
}

#[cfg(unix)]
fn acp_load_replay_fixture() -> (std::path::PathBuf, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "canvasd-acp-load-fixture-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("acp-load-fixture");
    let log = dir.join("load-log.txt");
    std::fs::write(
        &path,
        r#"#!/usr/bin/env python3
import json, sys
from pathlib import Path

log = Path(__file__).with_name("load-log.txt")

def send(value):
    sys.stdout.write(json.dumps(value) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{
            "protocolVersion":1,
            "agentCapabilities":{"loadSession": True}
        }})
    elif method == "session/new":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"fixture-load-session"}})
    elif method == "session/load":
        session_id = msg["params"]["sessionId"]
        with log.open("a") as output:
            output.write(f"load:{session_id}\n")
        send({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId": session_id,
            "update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"replay duplicate before"}}
        }})
        send({"jsonrpc":"2.0","id":msg["id"],"result":{}})
    elif method == "session/prompt":
        session_id = msg.get("params", {}).get("sessionId", "missing-session")
        text = "".join(
            block.get("text", "")
            for block in msg.get("params", {}).get("prompt", [])
            if isinstance(block, dict) and block.get("type") == "text"
        )
        send({"jsonrpc":"2.0","method":"session/update","params":{
            "sessionId": session_id,
            "update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":f"reply {session_id}: {text}"}}
        }})
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"stopReason":"end_turn"}})
"#,
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    (path, log)
}

async fn spawn_control_agent(ws: &mut Ws, name: &str, command: &str) -> String {
    spawn_control_agent_scoped(ws, name, command, None).await
}

async fn spawn_control_agent_scoped(
    ws: &mut Ws,
    name: &str,
    command: &str,
    workspace_id: Option<&str>,
) -> String {
    let workspace = workspace_id.map_or(Value::Null, |id| json!(id));
    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": name, "command": command,
            "cwd": ".", "workspace_id": workspace, "permission": "auto", "board_id": "main"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let spawned = collect_until(ws, Duration::from_secs(8), |m| {
        m["type"] == "spawned" && m["name"] == name
    })
    .await;
    spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .unwrap_or_else(|| panic!("agent {name} did not spawn: {spawned:?}"))["agent_id"]
        .as_str()
        .unwrap()
        .to_string()
}

async fn create_workspace_control(ws: &mut Ws, name: &str, repo: &std::path::Path) -> String {
    ws.send(Message::Text(
        json!({"cmd":"create_workspace","name":name,"repo":repo.to_string_lossy()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let created = collect_until(ws, Duration::from_secs(5), |m| {
        m["type"] == "workspace_created"
    })
    .await;
    created
        .iter()
        .find(|m| m["type"] == "workspace_created")
        .unwrap_or_else(|| panic!("workspace {name} was not created: {created:?}"))["workspace_id"]
        .as_str()
        .unwrap()
        .to_string()
}

async fn read_thread_events(ws: &mut Ws, request_id: &str, agent_id: &str) -> Value {
    ws.send(Message::Text(
        json!({
            "cmd":"thread_events_read", "request_id":request_id,
            "agent_id":agent_id, "tail":true, "limit":100
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let response = collect_until(ws, Duration::from_secs(5), |m| {
        m["type"] == "thread_events" && m["request_id"] == request_id
    })
    .await;
    response
        .into_iter()
        .find(|m| m["type"] == "thread_events")
        .expect("thread events response")
}

async fn wait_for_thread_events_matching(
    ws: &mut Ws,
    agent_id: &str,
    request_prefix: &str,
    timeout: Duration,
    pred: impl Fn(&[Value]) -> bool,
) -> Vec<Value> {
    let deadline = Instant::now() + timeout;
    let mut attempt = 0;
    let mut events = Vec::new();
    while Instant::now() < deadline {
        attempt += 1;
        let response =
            read_thread_events(ws, &format!("{request_prefix}-{attempt}"), agent_id).await;
        events = response["data"]["events"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        if pred(&events) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(75)).await;
    }
    events
}

#[cfg(unix)]
#[tokio::test]
async fn acp_spawn_registers_placeholder_before_provider_classification() {
    let (fixture, _restore_log) = acp_exact_restore_fixture();
    std::fs::write(fixture.with_file_name("startup-delay.txt"), "3").unwrap();
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _snapshot = next_ctrl(&mut ws, Duration::from_secs(3))
        .await
        .expect("initial snapshot");
    let agent_id = spawn_control_agent(&mut ws, "acp ordered start", &command).await;

    // The unclassified placeholder must already be durable before the delayed
    // provider handshake can classify the exact replacement. This ordering is
    // what prevents a fast provider classification from being overwritten by
    // the adapter placeholder.
    let db_path = d.repo.join(".canvas/board.db");
    let initial = rusqlite::Connection::open(&db_path)
        .unwrap()
        .query_row(
            "SELECT provider, session_id, strategy FROM agent_sessions WHERE agent_id=?1",
            [&agent_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .expect("ACP placeholder should be persisted before spawn is announced");
    assert_eq!(initial, ("acp".to_string(), None, "acp-v1".to_string()));

    let deadline = Instant::now() + Duration::from_secs(7);
    loop {
        let row = rusqlite::Connection::open(&db_path)
            .unwrap()
            .query_row(
                "SELECT session_id, strategy FROM agent_sessions WHERE agent_id=?1",
                [&agent_id],
                |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?)),
            )
            .ok();
        if matches!(
            row,
            Some((Some(ref session_id), ref strategy))
                if session_id == "fixture-exact-session-1" && strategy == "acp-v1-restore"
        ) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "delayed provider classification did not replace the placeholder"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn acp_respawn_restores_exact_provider_session_and_fresh_starts_new() {
    let (fixture, restore_log) = acp_exact_restore_fixture();
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let snapshot = next_ctrl(&mut ws, Duration::from_secs(3))
        .await
        .expect("initial snapshot");
    let canvas_id = snapshot["canvas_id"].as_str().unwrap().to_string();
    let agent_id = spawn_control_agent(&mut ws, "acp restore", &command).await;

    let db_path = d.repo.join(".canvas/board.db");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let row = rusqlite::Connection::open(&db_path)
            .unwrap()
            .query_row(
                "SELECT session_id, strategy FROM agent_sessions WHERE agent_id=?1",
                [&agent_id],
                |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?)),
            )
            .ok();
        if matches!(
            row,
            Some((Some(ref session_id), ref strategy))
                if session_id == "fixture-exact-session-1" && strategy == "acp-v1-restore"
        ) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "ACP session descriptor was not classified restorable"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let before_data = base64::engine::general_purpose::STANDARD.encode("before restart".as_bytes());
    ws.send(Message::Text(
        json!({"cmd":"coordinator_input","agent_id":agent_id,"canvas_id":canvas_id,"board_id":"main","data":before_data,"input_mode":"prompt_text","request_id":"acp-before-restart"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let before = wait_for_thread_events_matching(
        &mut ws,
        &agent_id,
        "acp-before-events",
        Duration::from_secs(5),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"] == "reply fixture-exact-session-1: before restart"
            })
        },
    )
    .await;
    assert!(
        before.iter().any(|event| event["kind"] == "model_message"),
        "initial exact-session prompt did not complete: {before:?}"
    );

    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let killed = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["agent_id"] == agent_id && m["status"] == "exited"
    })
    .await;
    assert!(
        killed.iter().any(|m| m["type"] == "status"),
        "ACP agent should exit before respawn: {killed:?}"
    );

    ws.send(Message::Text(
        json!({"cmd":"respawn_agent","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let respawned = collect_until(&mut ws, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["agent_id"] == agent_id
    })
    .await;
    assert!(
        respawned.iter().any(|m| m["type"] == "spawned"),
        "ACP agent did not respawn: {respawned:?}"
    );

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let log = std::fs::read_to_string(&restore_log).unwrap_or_default();
        if log
            .lines()
            .any(|line| line == "resume:fixture-exact-session-1")
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "respawn did not use exact provider resume; restore log: {log:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let after_data = base64::engine::general_purpose::STANDARD.encode("after restart".as_bytes());
    ws.send(Message::Text(
        json!({"cmd":"coordinator_input","agent_id":agent_id,"canvas_id":canvas_id,"board_id":"main","data":after_data,"input_mode":"prompt_text","request_id":"acp-after-restart"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let after = wait_for_thread_events_matching(
        &mut ws,
        &agent_id,
        "acp-after-events",
        Duration::from_secs(5),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"] == "reply fixture-exact-session-1: after restart"
            })
        },
    )
    .await;
    assert!(
        after.iter().any(|event| {
            event["kind"] == "model_message"
                && event["body"] == "reply fixture-exact-session-1: after restart"
        }),
        "respawned exact-session prompt did not complete: {after:?}"
    );
    assert_eq!(
        after
            .iter()
            .filter(|event| event["kind"] == "model_message")
            .count(),
        2,
        "restore replay must not duplicate durable model history: {after:?}"
    );

    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let killed_for_resume = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["agent_id"] == agent_id && m["status"] == "exited"
    })
    .await;
    assert!(
        killed_for_resume.iter().any(|m| m["type"] == "status"),
        "ACP agent should exit before explicit resume: {killed_for_resume:?}"
    );
    ws.send(Message::Text(
        json!({"cmd":"resume_agent","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let resumed = collect_until(&mut ws, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["agent_id"] == agent_id
    })
    .await;
    assert!(
        resumed.iter().any(|m| m["type"] == "spawned"),
        "explicit ACP resume did not spawn: {resumed:?}"
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let log = std::fs::read_to_string(&restore_log).unwrap_or_default();
        let resume_count = log
            .lines()
            .filter(|line| *line == "resume:fixture-exact-session-1")
            .count();
        if resume_count == 2 {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "explicit resume did not reuse the exact provider session; restore log: {log:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let resume_data =
        base64::engine::general_purpose::STANDARD.encode("after explicit resume".as_bytes());
    ws.send(Message::Text(
        json!({"cmd":"coordinator_input","agent_id":agent_id,"canvas_id":canvas_id,"board_id":"main","data":resume_data,"input_mode":"prompt_text","request_id":"acp-after-explicit-resume"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let explicit = wait_for_thread_events_matching(
        &mut ws,
        &agent_id,
        "acp-explicit-resume-events",
        Duration::from_secs(5),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"] == "reply fixture-exact-session-1: after explicit resume"
            })
        },
    )
    .await;
    assert!(
        explicit.iter().any(|event| {
            event["kind"] == "model_message"
                && event["body"] == "reply fixture-exact-session-1: after explicit resume"
        }),
        "explicitly resumed exact-session prompt did not complete: {explicit:?}"
    );
    assert_eq!(
        explicit
            .iter()
            .filter(|event| event["kind"] == "model_message")
            .count(),
        3,
        "explicit resume must preserve one continuous durable history: {explicit:?}"
    );

    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let _killed_again = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["agent_id"] == agent_id && m["status"] == "exited"
    })
    .await;
    std::fs::write(fixture.with_file_name("startup-delay.txt"), "2.5").unwrap();
    ws.send(Message::Text(
        json!({"cmd":"fresh_agent_session","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let fresh = collect_until(&mut ws, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["agent_id"] == agent_id
    })
    .await;
    assert!(
        fresh.iter().any(|m| m["type"] == "spawned"),
        "fresh ACP session did not spawn: {fresh:?}"
    );
    let fresh_placeholder = rusqlite::Connection::open(&db_path)
        .unwrap()
        .query_row(
            "SELECT session_id, strategy FROM agent_sessions WHERE agent_id=?1",
            [&agent_id],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?)),
        )
        .expect("fresh ACP placeholder should exist before provider startup");
    assert_eq!(
        fresh_placeholder,
        (None, "acp-v1".to_string()),
        "fresh launch must clear the superseded provider reference before the replacement starts"
    );
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let log = std::fs::read_to_string(&restore_log).unwrap_or_default();
        let new_count = log
            .lines()
            .filter(|line| line.starts_with("new:fixture-exact-session-"))
            .count();
        if new_count == 2 {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "fresh session must not resume the prior provider session; restore log: {log:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let log = std::fs::read_to_string(&restore_log).unwrap_or_default();
    assert!(
        log.lines()
            .any(|line| line == "new:fixture-exact-session-2"),
        "fresh session must allocate a distinct provider session id: {log:?}"
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let session_id = rusqlite::Connection::open(&db_path)
            .unwrap()
            .query_row(
                "SELECT session_id FROM agent_sessions WHERE agent_id=?1",
                [&agent_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten();
        if session_id.as_deref() == Some("fixture-exact-session-2") {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "fresh provider session id did not replace the durable reference"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn acp_legacy_respawn_without_restore_support_degrades_visibly_to_new_session() {
    let fixture = acp_echo_permission_fixture();
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _snapshot = next_ctrl(&mut ws, Duration::from_secs(3))
        .await
        .expect("initial snapshot");
    let agent_id = spawn_control_agent(&mut ws, "acp legacy restore", &command).await;

    let db_path = d.repo.join(".canvas/board.db");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let strategy = rusqlite::Connection::open(&db_path)
            .unwrap()
            .query_row(
                "SELECT strategy FROM agent_sessions WHERE agent_id=?1",
                [&agent_id],
                |row| row.get::<_, String>(0),
            )
            .ok();
        if strategy.as_deref() == Some("acp-v1-no-restore") {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "ACP session descriptor was not classified non-restorable"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    rusqlite::Connection::open(&db_path)
        .unwrap()
        .execute(
            "UPDATE agent_sessions SET strategy='acp-v1' WHERE agent_id=?1",
            [&agent_id],
        )
        .unwrap();

    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let killed = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["agent_id"] == agent_id && m["status"] == "exited"
    })
    .await;
    assert!(
        killed.iter().any(|m| m["type"] == "status"),
        "legacy ACP agent should exit before respawn: {killed:?}"
    );
    ws.send(Message::Text(
        json!({"cmd":"respawn_agent","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let respawned = collect_until(&mut ws, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["agent_id"] == agent_id
    })
    .await;
    assert!(
        respawned.iter().any(|m| m["type"] == "spawned"),
        "legacy ACP agent did not respawn: {respawned:?}"
    );

    let events = wait_for_thread_events_matching(
        &mut ws,
        &agent_id,
        "acp-legacy-restore-fallback",
        Duration::from_secs(5),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "turn_status"
                    && event["body"]
                        .as_str()
                        .is_some_and(|body| body.contains("could not be restored"))
            })
        },
    )
    .await;
    let fallback = events.iter().find(|event| {
        event["kind"] == "turn_status"
            && event["body"]
                .as_str()
                .is_some_and(|body| body.contains("could not be restored"))
    });
    assert!(
        fallback.is_some_and(|event| {
            event["metadata"]["restore_requested"] == "auto"
                && event["metadata"]["restore"] == "new"
        }),
        "unsupported legacy restore must be honestly degraded to a new provider session: {events:?}"
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let strategy = rusqlite::Connection::open(&db_path)
            .unwrap()
            .query_row(
                "SELECT strategy FROM agent_sessions WHERE agent_id=?1",
                [&agent_id],
                |row| row.get::<_, String>(0),
            )
            .ok();
        if strategy.as_deref() == Some("acp-v1-no-restore") {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "fallback provider session was not reclassified non-restorable"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn acp_respawn_load_replay_is_not_duplicated_into_durable_history() {
    let (fixture, load_log) = acp_load_replay_fixture();
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let snapshot = next_ctrl(&mut ws, Duration::from_secs(3))
        .await
        .expect("initial snapshot");
    let canvas_id = snapshot["canvas_id"].as_str().unwrap().to_string();
    let agent_id = spawn_control_agent(&mut ws, "acp load restore", &command).await;

    let data = base64::engine::general_purpose::STANDARD.encode("before load".as_bytes());
    ws.send(Message::Text(
        json!({"cmd":"coordinator_input","agent_id":agent_id,"canvas_id":canvas_id,"board_id":"main","data":data,"input_mode":"prompt_text","request_id":"acp-load-before"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let before = wait_for_thread_events_matching(
        &mut ws,
        &agent_id,
        "acp-load-before-events",
        Duration::from_secs(5),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"] == "reply fixture-load-session: before load"
            })
        },
    )
    .await;
    assert!(
        before.iter().any(|event| event["kind"] == "model_message"),
        "initial load-fixture prompt did not complete: {before:?}"
    );

    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let _killed = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["agent_id"] == agent_id && m["status"] == "exited"
    })
    .await;
    ws.send(Message::Text(
        json!({"cmd":"respawn_agent","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let respawned = collect_until(&mut ws, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["agent_id"] == agent_id
    })
    .await;
    assert!(
        respawned.iter().any(|m| m["type"] == "spawned"),
        "load-only ACP agent did not respawn: {respawned:?}"
    );

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let log = std::fs::read_to_string(&load_log).unwrap_or_default();
        if log.lines().any(|line| line == "load:fixture-load-session") {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "respawn did not fall back to exact session/load; load log: {log:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    tokio::time::sleep(Duration::from_millis(250)).await;
    let restored = read_thread_events(&mut ws, "acp-load-restored-events", &agent_id).await;
    let restored_events = restored["data"]["events"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    assert!(
        !restored_events.iter().any(|event| event["body"]
            .as_str()
            .is_some_and(|body| body.contains("replay duplicate before"))),
        "session/load replay must not be persisted as a new durable turn: {restored_events:?}"
    );

    let data = base64::engine::general_purpose::STANDARD.encode("after load".as_bytes());
    ws.send(Message::Text(
        json!({"cmd":"coordinator_input","agent_id":agent_id,"canvas_id":canvas_id,"board_id":"main","data":data,"input_mode":"prompt_text","request_id":"acp-load-after"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let after = wait_for_thread_events_matching(
        &mut ws,
        &agent_id,
        "acp-load-after-events",
        Duration::from_secs(5),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"] == "reply fixture-load-session: after load"
            })
        },
    )
    .await;
    let model_bodies = after
        .iter()
        .filter(|event| event["kind"] == "model_message")
        .filter_map(|event| event["body"].as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        model_bodies,
        vec![
            "reply fixture-load-session: before load",
            "reply fixture-load-session: after load"
        ],
        "load replay duplicated or corrupted durable model history: {after:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn acp_prompt_survives_operator_disconnect_before_receipt() {
    let fixture = acp_echo_permission_fixture();
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd":"authenticate","token":d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let initial = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let canvas_id = initial
        .iter()
        .find(|m| m["type"] == "snapshot")
        .expect("snapshot")["canvas_id"]
        .as_str()
        .unwrap()
        .to_string();
    let agent_id = spawn_control_agent(&mut ws, "acp-disconnect", &command).await;
    let data = base64::engine::general_purpose::STANDARD.encode("lost receipt probe".as_bytes());
    ws.send(Message::Text(
        json!({
            "cmd":"coordinator_input", "request_id":"lost-receipt",
            "canvas_id":canvas_id, "board_id":"main", "agent_id":agent_id,
            "data":data, "input_mode":"prompt_text"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    // Close before the direct receipt can arrive. SQLite, not that socket, is
    // the authority for both the receipt and the provider answer.
    drop(ws);

    let (mut reconnected, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("reconnected websocket upgrade");
    reconnected
        .send(Message::Text(
            json!({"cmd":"authenticate","token":d.token})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let _snapshot = collect_until(&mut reconnected, Duration::from_secs(5), |m| {
        m["type"] == "snapshot"
    })
    .await;
    let events = wait_for_thread_events_matching(
        &mut reconnected,
        &agent_id,
        "read-after-disconnect",
        Duration::from_secs(8),
        |events| {
            events.iter().any(|event| {
                event["kind"] == "operator_input" && event["body"] == "lost receipt probe"
            }) && events.iter().any(|event| {
                event["kind"] == "delivery_receipt" && event["metadata"]["status"] == "written"
            }) && events.iter().any(|event| {
                event["kind"] == "model_message"
                    && event["body"] == "fixture reply: lost receipt probe"
            })
        },
    )
    .await;
    assert!(
        events.iter().any(|event| event["kind"] == "operator_input" && event["body"] == "lost receipt probe"),
        "operator input missing after disconnect: {events:?}"
    );
    assert!(
        events
            .iter()
            .any(|event| event["kind"] == "delivery_receipt"
                && event["metadata"]["status"] == "written"),
        "written receipt missing after disconnect: {events:?}"
    );
    assert!(
        events.iter().any(|event| event["kind"] == "model_message"
            && event["body"] == "fixture reply: lost receipt probe"),
        "structured reply missing after disconnect: {events:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn acp_threads_are_isolated_between_two_agents() {
    let fixture = acp_echo_permission_fixture();
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd":"authenticate","token":d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let initial = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let canvas_id = initial
        .iter()
        .find(|m| m["type"] == "snapshot")
        .expect("snapshot")["canvas_id"]
        .as_str()
        .unwrap()
        .to_string();
    let first = spawn_control_agent(&mut ws, "acp-isolated-a", &command).await;
    let second = spawn_control_agent(&mut ws, "acp-isolated-b", &command).await;
    for (request_id, agent_id, text) in [
        ("iso-a", first.as_str(), "alpha private prompt"),
        ("iso-b", second.as_str(), "beta private prompt"),
    ] {
        ws.send(Message::Text(
            json!({
                "cmd":"coordinator_input", "request_id":request_id,
                "canvas_id":canvas_id, "board_id":"main", "agent_id":agent_id,
                "data":base64::engine::general_purpose::STANDARD.encode(text.as_bytes()),
                "input_mode":"prompt_text"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    }
    let first_events = wait_for_thread_events_matching(
        &mut ws,
        &first,
        "read-iso-a",
        Duration::from_secs(8),
        |events| {
            events
                .iter()
                .any(|event| event["body"] == "fixture reply: alpha private prompt")
        },
    )
    .await;
    let second_events = wait_for_thread_events_matching(
        &mut ws,
        &second,
        "read-iso-b",
        Duration::from_secs(8),
        |events| {
            events
                .iter()
                .any(|event| event["body"] == "fixture reply: beta private prompt")
        },
    )
    .await;
    assert!(first_events
        .iter()
        .any(|event| event["body"] == "alpha private prompt"));
    assert!(first_events
        .iter()
        .any(|event| event["body"] == "fixture reply: alpha private prompt"));
    assert!(!first_events.iter().any(|event| event["body"]
        .as_str()
        .is_some_and(|body| body.contains("beta private prompt"))));
    assert!(second_events
        .iter()
        .any(|event| event["body"] == "beta private prompt"));
    assert!(second_events
        .iter()
        .any(|event| event["body"] == "fixture reply: beta private prompt"));
    assert!(!second_events.iter().any(|event| event["body"]
        .as_str()
        .is_some_and(|body| body.contains("alpha private prompt"))));
}

#[cfg(unix)]
#[tokio::test]
async fn acp_threads_are_isolated_between_two_projects_with_the_same_name() {
    let fixture = acp_echo_permission_fixture();
    let first_repo = temp_git_repo("acp-same-name-a");
    let second_repo = temp_git_repo("acp-same-name-b");
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd":"authenticate","token":d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let initial = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let canvas_id = initial
        .iter()
        .find(|m| m["type"] == "snapshot")
        .expect("snapshot")["canvas_id"]
        .as_str()
        .unwrap()
        .to_string();
    let first_workspace = create_workspace_control(&mut ws, "same-name-project", &first_repo).await;
    let second_workspace =
        create_workspace_control(&mut ws, "same-name-project", &second_repo).await;
    assert_ne!(first_workspace, second_workspace);
    let first = spawn_control_agent_scoped(
        &mut ws,
        "acp-same-project-a",
        &command,
        Some(&first_workspace),
    )
    .await;
    let second = spawn_control_agent_scoped(
        &mut ws,
        "acp-same-project-b",
        &command,
        Some(&second_workspace),
    )
    .await;
    for (request_id, agent_id, text) in [
        ("same-name-a", first.as_str(), "project alpha prompt"),
        ("same-name-b", second.as_str(), "project beta prompt"),
    ] {
        ws.send(Message::Text(
            json!({
                "cmd":"coordinator_input", "request_id":request_id,
                "canvas_id":canvas_id, "board_id":"main", "agent_id":agent_id,
                "data":base64::engine::general_purpose::STANDARD.encode(text.as_bytes()),
                "input_mode":"prompt_text"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    }
    let first_events = wait_for_thread_events_matching(
        &mut ws,
        &first,
        "read-same-name-a",
        Duration::from_secs(8),
        |events| {
            events
                .iter()
                .any(|event| event["body"] == "fixture reply: project alpha prompt")
        },
    )
    .await;
    let second_events = wait_for_thread_events_matching(
        &mut ws,
        &second,
        "read-same-name-b",
        Duration::from_secs(8),
        |events| {
            events
                .iter()
                .any(|event| event["body"] == "fixture reply: project beta prompt")
        },
    )
    .await;
    assert!(!first_events.iter().any(|event| event["body"]
        .as_str()
        .is_some_and(|body| body.contains("project beta prompt"))));
    assert!(!second_events.iter().any(|event| event["body"]
        .as_str()
        .is_some_and(|body| body.contains("project alpha prompt"))));
}

#[cfg(unix)]
#[tokio::test]
async fn acp_allow_once_does_not_widen_into_provider_remembered_allowance() {
    let fixture = acp_echo_permission_fixture();
    let d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd":"authenticate","token":d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let initial = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let canvas_id = initial
        .iter()
        .find(|m| m["type"] == "snapshot")
        .expect("snapshot")["canvas_id"]
        .as_str()
        .unwrap()
        .to_string();
    let agent_id = spawn_control_agent(&mut ws, "acp-allow-once", &command).await;
    for request_id in ["allow-once-first", "allow-once-second"] {
        ws.send(Message::Text(
            json!({
                "cmd":"coordinator_input", "request_id":request_id,
                "canvas_id":canvas_id, "board_id":"main", "agent_id":agent_id,
                "data":base64::engine::general_purpose::STANDARD.encode("permission cleanup".as_bytes()),
                "input_mode":"prompt_text"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let needed = collect_until(&mut ws, Duration::from_secs(8), |m| {
            m["type"] == "acp_permission_needed" && m["request"]["agent_id"] == agent_id
        })
        .await;
        let request = needed
            .iter()
            .find(|m| m["type"] == "acp_permission_needed")
            .unwrap_or_else(|| panic!("permission request missing for {request_id}: {needed:?}"))
            ["request"]
            .clone();
        let permission_id = request["permission_id"].as_u64().unwrap();
        ws.send(Message::Text(
            json!({
                "cmd":"decide_acp_permission", "agent_id":agent_id,
                "permission_id":permission_id,
                "option_id":"fixture-allow-once", "kind":"allow_once"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let resolved = collect_until(&mut ws, Duration::from_secs(8), |m| {
            m["type"] == "acp_permission_resolved"
                && m["agent_id"] == agent_id
                && m["permission_id"] == permission_id
        })
        .await;
        assert!(
            resolved
                .iter()
                .any(|m| m["type"] == "acp_permission_resolved"),
            "allow-once decision did not resolve: {resolved:?}"
        );
        if request_id == "allow-once-first" {
            let first_turn = wait_for_thread_events_matching(
                &mut ws,
                &agent_id,
                "read-allow-once-first-turn",
                Duration::from_secs(8),
                |events| {
                    events
                        .iter()
                        .any(|event| event["body"] == "permission allowed")
                },
            )
            .await;
            assert!(
                first_turn
                    .iter()
                    .any(|event| event["body"] == "permission allowed"),
                "first fixture turn did not finish: {first_turn:?}"
            );
        }
    }

    let response = read_thread_events(&mut ws, "read-allow-once", &agent_id).await;
    let events = response["data"]["events"]
        .as_array()
        .expect("thread events");
    assert!(
        events
            .iter()
            .filter(|event| event["kind"] == "approval" && event["metadata"]["state"] == "requested")
            .count()
            >= 2,
        "allow-once must not become a provider-remembered always grant: {events:?}"
    );
    assert!(
        !events
            .iter()
            .any(|event| event["body"] == "permission remembered"),
        "allow-once must not activate the fixture's allow-always memory: {events:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn daemon_restart_closes_pending_acp_permission_as_interrupted() {
    let fixture = acp_echo_permission_fixture();
    let mut d = Daemon::start();
    let command = format!("acp:{}", fixture.display());
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd":"authenticate","token":d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let initial = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let canvas_id = initial
        .iter()
        .find(|m| m["type"] == "snapshot")
        .expect("snapshot")["canvas_id"]
        .as_str()
        .unwrap()
        .to_string();
    let agent_id = spawn_control_agent(&mut ws, "acp-restart-permission", &command).await;
    ws.send(Message::Text(
        json!({
            "cmd":"coordinator_input", "request_id":"restart-permission",
            "canvas_id":canvas_id, "board_id":"main", "agent_id":agent_id,
            "data":base64::engine::general_purpose::STANDARD.encode("permission cleanup".as_bytes()),
            "input_mode":"prompt_text"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let needed = collect_until(&mut ws, Duration::from_secs(8), |m| {
        m["type"] == "acp_permission_needed" && m["request"]["agent_id"] == agent_id
    })
    .await;
    assert!(
        needed.iter().any(|m| m["type"] == "acp_permission_needed"),
        "permission request did not reach the operator: {needed:?}"
    );
    drop(ws);

    d.restart();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.bare_ws_url())
        .await
        .expect("restarted websocket upgrade");
    ws.send(Message::Text(
        json!({"cmd":"authenticate","token":d.token})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let _snapshot =
        collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "snapshot").await;
    let response = read_thread_events(&mut ws, "read-after-restart", &agent_id).await;
    let events = response["data"]["events"]
        .as_array()
        .expect("thread events");
    assert!(
        events.iter().any(|event| {
            event["kind"] == "approval"
                && event["metadata"]["state"] == "requested"
                && event["metadata"]["permission_id"] == 1
        }),
        "original permission request missing: {events:?}"
    );
    assert!(
        events.iter().any(|event| {
            event["kind"] == "approval"
                && event["metadata"]["state"] == "resolved"
                && event["metadata"]["decision"] == "interrupted"
                && event["metadata"]["interrupted_by"] == "daemon_restart"
        }),
        "daemon restart did not close the pending permission honestly: {events:?}"
    );
}

#[cfg(unix)]
fn slow_git_path() -> String {
    let bin = std::env::temp_dir().join(format!(
        "canvasd-slow-git-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&bin).unwrap();
    let real_git = Command::new("sh")
        .args(["-c", "command -v git"])
        .output()
        .expect("locate git");
    assert!(real_git.status.success());
    let real_git = String::from_utf8(real_git.stdout)
        .unwrap()
        .trim()
        .to_string();
    let wrapper = bin.join("git");
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nif [ \"$1\" = worktree ] && [ \"$2\" = add ]; then sleep 1; fi\nexec \"{real_git}\" \"$@\"\n"
        ),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    format!(
        "{}:{}",
        bin.display(),
        std::env::var("PATH").unwrap_or_default()
    )
}

#[cfg(unix)]
fn gated_git_path() -> (String, std::path::PathBuf, std::path::PathBuf) {
    let bin = std::env::temp_dir().join(format!(
        "canvasd-gated-git-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&bin).unwrap();
    let started = bin.join("worktree-started");
    let release = bin.join("worktree-release");
    let real_git = Command::new("sh")
        .args(["-c", "command -v git"])
        .output()
        .expect("locate git");
    assert!(real_git.status.success());
    let real_git = String::from_utf8(real_git.stdout)
        .unwrap()
        .trim()
        .to_string();
    let wrapper = bin.join("git");
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nif [ \"$1\" = worktree ] && [ \"$2\" = add ]; then touch \"{}\"; while [ ! -f \"{}\" ]; do sleep 0.05; done; fi\nexec \"{real_git}\" \"$@\"\n",
            started.display(),
            release.display()
        ),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    (
        format!(
            "{}:{}",
            bin.display(),
            std::env::var("PATH").unwrap_or_default()
        ),
        started,
        release,
    )
}

#[cfg(unix)]
#[tokio::test]
async fn slow_worktree_creation_does_not_block_control_messages() {
    let path = slow_git_path();
    let d = Daemon::start_with(&[("PATH", path.as_str())]);
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _snapshot = next_ctrl(&mut ws, Duration::from_secs(3)).await;
    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "slow-worktree", "command": "bash",
            "cwd": ".", "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    ws.send(Message::Text(
        json!({"cmd":"create_board","name":"still-responsive"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let board_first = collect_until(&mut ws, Duration::from_millis(700), |m| {
        m["type"] == "board_created"
    })
    .await;
    assert!(
        board_first.iter().any(|m| m["type"] == "board_created"),
        "board creation waited behind slow git worktree creation: {board_first:?}"
    );
    let spawned = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    assert!(
        spawned.iter().any(|m| m["type"] == "spawned"),
        "slow worktree spawn should still complete: {spawned:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn slow_delegated_worktree_creation_does_not_block_control_messages() {
    let path = slow_git_path();
    let d = Daemon::start_with(&[("PATH", path.as_str())]);
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _snapshot = next_ctrl(&mut ws, Duration::from_secs(3)).await;
    let (mut witness, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("witness ws connect");
    let _witness_snapshot = next_ctrl(&mut witness, Duration::from_secs(3)).await;
    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "delegate-parent", "command": "bash",
            "cwd": ".", "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let spawned = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "spawned" && m["name"] == "delegate-parent"
    })
    .await;
    let parent_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("parent spawned")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    for _ in 0..2 {
        ws.send(Message::Text(
            json!({
                "cmd":"delegate", "from":parent_id, "name":"slow-child", "command":"bash",
                "task":"inspect", "cwd":".", "permission":"auto", "request_id":"slow-delegate"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    }
    ws.send(Message::Text(
        json!({"cmd":"create_board","name":"delegate-responsive"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let board_first = collect_until(&mut ws, Duration::from_millis(700), |m| {
        m["type"] == "board_created"
    })
    .await;
    assert!(
        board_first.iter().any(|m| m["type"] == "board_created"),
        "board creation waited behind delegated worktree creation: {board_first:?}"
    );
    // Direct duplicate replies share the socket writer with forwarded board
    // broadcasts but do not have a guaranteed relative order against them.
    // Wait for both halves instead of assuming the original edge arrives first.
    let saw_delegation = std::cell::Cell::new(false);
    let saw_duplicate = std::cell::Cell::new(false);
    let delegated = collect_until(&mut ws, Duration::from_secs(5), |m| {
        if m["type"] == "delegation" && m["request_id"] == "slow-delegate" {
            saw_delegation.set(true);
        }
        if m["type"] == "delegation_already_accepted" && m["request_id"] == "slow-delegate" {
            saw_duplicate.set(true);
        }
        saw_delegation.get() && saw_duplicate.get()
    })
    .await;
    assert!(
        delegated.iter().any(|m| m["type"] == "delegation"),
        "slow delegated spawn should still complete: {delegated:?}"
    );
    assert!(
        delegated
            .iter()
            .any(|m| m["type"] == "delegation_already_accepted"),
        "the immediate duplicate should reuse the confirmed ticket: {delegated:?}"
    );
    assert_eq!(
        delegated
            .iter()
            .filter(|m| m["type"] == "spawned" && m["name"] == "slow-child")
            .count(),
        1,
        "duplicate delegation must not spawn two children: {delegated:?}"
    );
    let witness_seen = collect_until(&mut witness, Duration::from_millis(500), |_| false).await;
    assert!(
        !witness_seen
            .iter()
            .any(|m| m["type"] == "delegation_already_accepted"),
        "correlated duplicate replies must stay on the requesting socket: {witness_seen:?}"
    );
    ws.send(Message::Text(
        json!({
            "cmd":"delegate", "from":parent_id, "name":"missing-workspace-child", "command":"bash",
            "task":"inspect", "cwd":".", "workspace_id":"missing-workspace", "permission":"auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let error = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "error" && m["agent_id"].is_null()
    })
    .await;
    assert!(
        error.iter().any(|m| m["type"] == "error"),
        "requester should receive the delegation failure: {error:?}"
    );
    let witness_error = collect_until(&mut witness, Duration::from_millis(500), |_| false).await;
    assert!(
        !witness_error
            .iter()
            .any(|m| m["type"] == "error" && m["agent_id"].is_null()),
        "delegation failure details must stay on the requesting socket: {witness_error:?}"
    );
}

#[tokio::test]
async fn forget_removes_clean_worktree_and_merged_branch() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _snapshot = next_ctrl(&mut ws, Duration::from_secs(3)).await;
    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "cleanup-clean", "command": "bash",
            "cwd": ".", "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("spawned")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"forget"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "notice"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("clean worktree")
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "notice"),
        "expected cleanup feedback, saw {seen:?}"
    );
    let worktree = d.repo.join(".canvas-worktrees").join(&agent_id);
    assert!(!worktree.exists(), "clean worktree should be removed");
    let branches = Command::new("git")
        .args(["branch", "--list", "canvas/*"])
        .current_dir(&d.repo)
        .output()
        .expect("list branches");
    assert!(
        String::from_utf8_lossy(&branches.stdout).trim().is_empty(),
        "merged canvas branch should be deleted: {}",
        String::from_utf8_lossy(&branches.stdout)
    );
}

#[tokio::test]
async fn forget_removes_clean_worktree_but_keeps_unmerged_branch() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _snapshot = next_ctrl(&mut ws, Duration::from_secs(3)).await;
    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "cleanup-unmerged", "command": "bash",
            "cwd": ".", "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("spawned")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    let worktree = d.repo.join(".canvas-worktrees").join(&agent_id);
    std::fs::write(worktree.join("committed.txt"), "unfinished work").unwrap();
    for args in [
        vec!["add", "committed.txt"],
        vec![
            "-c",
            "user.name=e2e",
            "-c",
            "user.email=e2e@canvas",
            "commit",
            "-qm",
            "unfinished work",
        ],
    ] {
        let output = Command::new("git")
            .args(args)
            .current_dir(&worktree)
            .output()
            .expect("commit worktree change");
        assert!(
            output.status.success(),
            "git commit failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let branch_output = Command::new("git")
        .args(["branch", "--show-current"])
        .current_dir(&worktree)
        .output()
        .expect("read branch");
    let branch = String::from_utf8_lossy(&branch_output.stdout)
        .trim()
        .to_string();
    assert!(branch.starts_with("canvas/"));
    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"forget"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "notice"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("unmerged branch")
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "notice"),
        "expected unmerged-branch feedback, saw {seen:?}"
    );
    assert!(
        !worktree.exists(),
        "a clean worktree can be removed even when its branch stays"
    );
    let branch_exists = Command::new("git")
        .args(["rev-parse", "--verify", &branch])
        .current_dir(&d.repo)
        .output()
        .expect("check branch");
    assert!(
        branch_exists.status.success(),
        "unmerged branch must be preserved"
    );
}

#[tokio::test]
async fn forget_preserves_dirty_worktree() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _snapshot = next_ctrl(&mut ws, Duration::from_secs(3)).await;
    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "cleanup-dirty", "command": "bash",
            "cwd": ".", "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("spawned")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    let worktree = d.repo.join(".canvas-worktrees").join(&agent_id);
    std::fs::write(worktree.join("uncommitted.txt"), "keep me").unwrap();
    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"forget"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "notice"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("worktree kept")
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "notice"),
        "expected dirty-worktree feedback, saw {seen:?}"
    );
    assert!(
        worktree.join("uncommitted.txt").exists(),
        "uncommitted work must survive forget cleanup"
    );
}

#[tokio::test]
async fn forget_after_workspace_deletion_cleans_original_workspace_worktree() {
    let workspace_repo = temp_git_repo("workspace-cleanup");
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _snapshot = next_ctrl(&mut ws, Duration::from_secs(3)).await;
    ws.send(Message::Text(
        json!({"cmd":"create_workspace","name":"cleanup-workspace","repo":workspace_repo.to_string_lossy()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "workspace_created"
    })
    .await;
    let workspace_id = seen
        .iter()
        .find(|m| m["type"] == "workspace_created")
        .expect("workspace should be created")["workspace_id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Text(
        json!({
            "cmd":"spawn_agent", "name":"workspace-cleanup", "command":"bash",
            "cwd":".", "workspace_id":workspace_id, "permission":"auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = seen
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("agent should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let killed = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["agent_id"] == agent_id && m["status"] == "exited"
    })
    .await;
    assert!(
        killed.iter().any(|m| m["type"] == "status"),
        "agent should exit before workspace deletion: {killed:?}"
    );
    ws.send(Message::Text(
        json!({"cmd":"delete_workspace","workspace_id":workspace_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let deleted = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "workspace_deleted" && m["workspace_id"] == workspace_id
    })
    .await;
    assert!(
        deleted.iter().any(|m| m["type"] == "workspace_deleted"),
        "workspace should delete once the agent is dead: {deleted:?}"
    );
    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"forget"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "notice"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("clean worktree")
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "notice"),
        "expected cleanup feedback, saw {seen:?}"
    );
    assert!(
        !workspace_repo
            .join(".canvas-worktrees")
            .join(&agent_id)
            .exists(),
        "forget must clean the original workspace worktree even after workspace deletion"
    );
}

#[tokio::test]
async fn respawn_after_workspace_deletion_reopens_original_worktree() {
    let workspace_repo = temp_git_repo("workspace-respawn");
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _snapshot = next_ctrl(&mut ws, Duration::from_secs(3)).await;
    ws.send(Message::Text(
        json!({"cmd":"create_workspace","name":"respawn-workspace","repo":workspace_repo.to_string_lossy()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let created = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "workspace_created"
    })
    .await;
    let workspace_id = created
        .iter()
        .find(|m| m["type"] == "workspace_created")
        .expect("workspace should be created")["workspace_id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Text(
        json!({
            "cmd":"spawn_agent", "name":"workspace-respawn", "command":"bash",
            "cwd":".", "workspace_id":workspace_id, "permission":"auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let spawned = collect_until(&mut ws, Duration::from_secs(5), |m| m["type"] == "spawned").await;
    let agent_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("agent should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    let original_worktree = workspace_repo.join(".canvas-worktrees").join(&agent_id);
    std::fs::write(original_worktree.join("marker.txt"), "original work").unwrap();
    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let killed = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["agent_id"] == agent_id && m["status"] == "exited"
    })
    .await;
    assert!(
        killed.iter().any(|m| m["type"] == "status"),
        "agent should exit before workspace deletion: {killed:?}"
    );
    ws.send(Message::Text(
        json!({"cmd":"delete_workspace","workspace_id":workspace_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let deleted = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "workspace_deleted"
    })
    .await;
    assert!(
        deleted.iter().any(|m| m["type"] == "workspace_deleted"),
        "workspace should delete once the agent is dead: {deleted:?}"
    );
    ws.send(Message::Text(
        json!({"cmd":"respawn_agent","agent_id":agent_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let respawned = collect_until(&mut ws, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["agent_id"] == agent_id
    })
    .await;
    assert!(
        respawned.iter().any(|m| m["type"] == "spawned"),
        "detached workspace agent should respawn: {respawned:?}"
    );
    assert!(
        original_worktree.join("marker.txt").exists(),
        "respawn must keep the original workspace checkout"
    );
    assert!(
        !d.repo.join(".canvas-worktrees").join(&agent_id).exists(),
        "respawn must not create a replacement checkout in the board repo"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn workspace_deletion_during_spawn_preserves_original_repo_and_detaches() {
    let (path, started, release) = gated_git_path();
    let workspace_repo = temp_git_repo("racing-workspace-cleanup");
    let d = Daemon::start_with(&[("PATH", path.as_str())]);
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    let _snapshot = next_ctrl(&mut ws, Duration::from_secs(3)).await;
    ws.send(Message::Text(
        json!({"cmd":"create_workspace","name":"racing-workspace","repo":workspace_repo.to_string_lossy()})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let created = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "workspace_created"
    })
    .await;
    let workspace_id = created
        .iter()
        .find(|m| m["type"] == "workspace_created")
        .expect("workspace should be created")["workspace_id"]
        .as_str()
        .unwrap()
        .to_string();
    ws.send(Message::Text(
        json!({
            "cmd":"spawn_agent", "name":"racing-workspace-agent", "command":"bash",
            "cwd":".", "workspace_id":workspace_id, "permission":"auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !started.exists() {
        assert!(
            std::time::Instant::now() < deadline,
            "gated git worktree creation did not start"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    ws.send(Message::Text(
        json!({"cmd":"delete_workspace","workspace_id":workspace_id})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let deleted = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "workspace_deleted"
    })
    .await;
    assert!(
        deleted.iter().any(|m| m["type"] == "workspace_deleted"),
        "workspace deletion should win while the spawn is still unregistered: {deleted:?}"
    );
    std::fs::write(&release, "release").unwrap();
    let spawned = collect_until(&mut ws, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "racing-workspace-agent"
    })
    .await;
    let spawned = spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("spawn should finish after the workspace is deleted");
    assert!(
        spawned["workspace_id"].is_null(),
        "a spawn losing the workspace deletion race must surface as detached: {spawned:?}"
    );
    let agent_id = spawned["agent_id"].as_str().unwrap().to_string();
    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"kill"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let killed = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "status" && m["agent_id"] == agent_id && m["status"] == "exited"
    })
    .await;
    assert!(
        killed.iter().any(|m| m["type"] == "status"),
        "agent should exit before forget: {killed:?}"
    );
    ws.send(Message::Text(
        json!({"cmd":"confirm_destructive","agent_id":agent_id,"action":"forget"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let forgotten = collect_until(&mut ws, Duration::from_secs(5), |m| {
        m["type"] == "notice"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("clean worktree")
    })
    .await;
    assert!(
        forgotten.iter().any(|m| m["type"] == "notice"),
        "expected cleanup feedback, saw {forgotten:?}"
    );
    assert!(
        !workspace_repo
            .join(".canvas-worktrees")
            .join(&agent_id)
            .exists(),
        "forget must clean the original workspace worktree after the deletion race"
    );
}

#[tokio::test]
async fn spawn_with_missing_account_fails_closed_instead_of_using_default_signin() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "missing-account-agent", "command": "bash",
            "cwd": ".", "workspace_id": null, "permission": "auto", "account_id": "deleted-account"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "spawn_failed"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("account no longer exists")
    })
    .await;
    assert!(
        seen.iter().any(|m| {
            m["type"] == "spawn_failed"
                && m["message"]
                    .as_str()
                    .unwrap_or("")
                    .contains("account no longer exists")
        }),
        "expected a fail-closed missing-account error, saw {seen:?}"
    );
    assert!(
        !seen.iter().any(|m| m["type"] == "spawned"),
        "a stale account id must never fall through to the default sign-in: {seen:?}"
    );
}

#[tokio::test]
async fn spawn_with_missing_workspace_fails_instead_of_using_board_repo() {
    let d = Daemon::start();
    let (mut ws, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .expect("ws connect");
    ws.send(Message::Text(
        json!({
            "cmd": "spawn_agent", "name": "missing-workspace-agent", "command": "bash",
            "cwd": ".", "workspace_id": "deleted-workspace", "permission": "auto"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let seen = collect_until(&mut ws, Duration::from_secs(4), |m| {
        m["type"] == "spawn_failed"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("workspace no longer exists")
    })
    .await;
    assert!(
        seen.iter().any(|m| m["type"] == "spawn_failed"),
        "expected a workspace spawn failure, saw {seen:?}"
    );
    assert!(!seen.iter().any(|m| m["type"] == "spawned"));
    assert!(
        !d.repo.join(".canvas-worktrees").exists()
            || std::fs::read_dir(d.repo.join(".canvas-worktrees"))
                .unwrap()
                .next()
                .is_none(),
        "a failed workspace spawn must not create a board-repo worktree"
    );
}

#[tokio::test]
async fn canvasctl_slack_post_uses_agent_grants_end_to_end() {
    let (api_base, slack_calls) = mock_slack_server();
    let d = Daemon::start_with(&[("CANVASD_SLACK_API_BASE", &api_base)]);
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let snapshot = next_ctrl(&mut operator, Duration::from_secs(3)).await;
    assert_eq!(
        snapshot.as_ref().and_then(|m| m["type"].as_str()),
        Some("snapshot")
    );

    operator
        .send(Message::Text(
            json!({
                "cmd":"slack_connect",
                "request_id":"connect-e2e",
                "label":"Team Slack",
                "token":"xoxb-e2e-token",
                "board_id":"main"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let connect = collect_until(&mut operator, Duration::from_secs(5), |m| {
        m["type"] == "slack_connect_result" && m["request_id"] == "connect-e2e"
    })
    .await;
    let connect = connect
        .iter()
        .find(|m| m["type"] == "slack_connect_result")
        .expect("Slack connect should return a result");
    assert_eq!(connect["success"], true, "connect failed: {connect}");
    assert_eq!(connect["connector"]["id"], "slack:TE2E");

    operator
        .send(Message::Text(
            json!({
                "cmd":"slack_grant_create",
                "request_id":"grant-e2e",
                "connector_id":"slack:TE2E",
                "channel":"C0123456789",
                "holder_kind":"agent",
                "holder_id":"*",
                "board_id":"main",
                "mode":"allow_always"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let grant = collect_until(&mut operator, Duration::from_secs(3), |m| {
        m["type"] == "connector_grant_result" && m["request_id"] == "grant-e2e"
    })
    .await;
    let grant = grant
        .iter()
        .find(|m| m["type"] == "connector_grant_result")
        .expect("grant should return a result");
    assert_eq!(grant["success"], true, "grant failed: {grant}");
    let grant_id = grant["grant"]["id"].as_str().expect("grant id").to_string();

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"slack-agent",
                "command":"bash",
                "cwd":".",
                "permission":"supervised"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "slack-agent"
    })
    .await;
    let agent_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned" && m["name"] == "slack-agent")
        .expect("agent should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    operator
        .send(Message::Binary(
            pty_frame(
                &agent_id,
                b"canvasctl slack post --channel C0123456789 --text hello-e2e >slack-out.txt 2>slack-err.txt; echo slack-status:$?\n",
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(10), b"slack-status:0").await,
        "canvasctl slack post should succeed through the agent-scoped grant"
    );
    let output_file = d
        .repo
        .join(".canvas-worktrees")
        .join(&agent_id)
        .join("slack-out.txt");
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline && !output_file.is_file() {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        std::fs::read_to_string(&output_file)
            .unwrap_or_default()
            .contains("slack posted C0123456789 1700000000.000100"),
        "canvasctl should print the Slack receipt"
    );

    operator
        .send(Message::Text(
            json!({"cmd":"slack_grant_delete","request_id":"grant-delete-e2e","grant_id":grant_id})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let deleted = collect_until(&mut operator, Duration::from_secs(3), |m| {
        m["type"] == "connector_grant_result" && m["request_id"] == "grant-delete-e2e"
    })
    .await;
    let deleted = deleted
        .iter()
        .find(|m| m["type"] == "connector_grant_result")
        .expect("grant delete should return a result");
    assert_eq!(deleted["success"], true, "grant delete failed: {deleted}");

    operator
        .send(Message::Binary(
            pty_frame(
                &agent_id,
                b"canvasctl slack post --channel C0123456789 --text hello-after-delete >/dev/null 2>/dev/null; echo deleted-status:$?
",
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(10), b"deleted-status:1").await,
        "canvasctl slack post should be denied after the grant is deleted"
    );

    operator
        .send(Message::Text(
            json!({"cmd":"connector_list","request_id":"inventory-e2e","board_id":"main"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let inventory = collect_until(&mut operator, Duration::from_secs(3), |m| {
        m["type"] == "connector_list_result" && m["request_id"] == "inventory-e2e"
    })
    .await;
    let inventory = inventory
        .iter()
        .find(|m| m["type"] == "connector_list_result")
        .expect("inventory should return");
    assert_eq!(
        inventory["grants"].as_array().expect("grant rows").len(),
        0,
        "deleted grant should disappear from inventory"
    );
    let audit = inventory["audit"].as_array().expect("audit rows");
    assert!(audit.iter().any(|event| event["detail"] == "grant deleted"));
    assert!(audit.iter().any(|event| event["status"] == "denied"));
    assert!(audit.iter().any(|event| event["status"] == "allowed"));
    assert!(audit.iter().any(|event| event["status"] == "succeeded"));
    assert!(audit.iter().all(|event| {
        let detail = event["detail"].as_str().unwrap_or("");
        !detail.contains("hello-e2e") && !detail.contains("xoxb-e2e-token")
    }));
    assert_eq!(slack_calls.join().unwrap(), 2);
}

#[tokio::test]
async fn canvasctl_plan_tasks_roundtrip_and_agent_scoping() {
    let d = Daemon::start();
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let snapshot = next_ctrl(&mut operator, Duration::from_secs(3))
        .await
        .expect("operator snapshot");
    assert_eq!(snapshot["type"], "snapshot");
    assert!(snapshot["features"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f == "plan_tasks"));
    let (mut listener, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    assert_eq!(
        next_ctrl(&mut listener, Duration::from_secs(3))
            .await
            .expect("listener snapshot")["type"],
        "snapshot"
    );

    let proposed = plan_task_request(
        &mut operator,
        "plan-propose-e2e",
        json!({
            "op":"propose",
            "board_id":"main",
            "title":"Implement plan task",
            "brief":"exercise the durable task graph",
            "task_key":"e2e-plan-task",
            "depends_on":[],
            "priority":0,
            "autonomy":"review"
        }),
    )
    .await;
    let task_id = proposed["detail"]["task"]["id"]
        .as_i64()
        .expect("created task id");
    assert_eq!(proposed["created"], json!([task_id]));
    assert_eq!(proposed["detail"]["task"]["state"], "proposed");
    let changed = collect_until(&mut listener, Duration::from_secs(3), |m| {
        m["type"] == "plan_tasks_changed"
    })
    .await;
    let changed = changed
        .iter()
        .find(|m| m["type"] == "plan_tasks_changed")
        .expect("mutation should broadcast a plan refresh");
    assert!(changed["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|task| { task["id"] == task_id && task["task_key"] == "e2e-plan-task" }));

    let accepted = plan_task_request(
        &mut operator,
        "plan-accept-e2e",
        json!({"op":"set_state","task_id":task_id,"state":"todo"}),
    )
    .await;
    assert_eq!(accepted["detail"]["task"]["state"], "todo");
    assert_eq!(accepted["detail"]["task"]["ready"], true);

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"plan-worker",
                "command":"bash",
                "cwd":".",
                "permission":"supervised"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "plan-worker"
    })
    .await;
    let worker_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("worker should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    operator
        .send(Message::Binary(
            pty_frame(
                &worker_id,
                b"canvasctl task ready --board main >task-ready.txt 2>task-ready.err; echo ready-status:$?\n",
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(8), b"ready-status:0").await,
        "canvasctl task ready should authenticate through the agent credential"
    );
    let ready_file = d
        .repo
        .join(".canvas-worktrees")
        .join(&worker_id)
        .join("task-ready.txt");
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline && !ready_file.is_file() {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let ready_listing = std::fs::read_to_string(&ready_file).unwrap_or_default();
    assert!(
        ready_listing.contains(&format!("{task_id}\ttodo\tready")),
        "ready listing should include the accepted task: {ready_listing}"
    );

    let mutations = format!(
        "canvasctl task start {task_id} >/dev/null && canvasctl task note {task_id} --text progress >/dev/null && canvasctl task attach {task_id} --kind note --title Evidence --text artifact >/dev/null; mutation_status=$?; (canvasctl task ask {task_id} --question 'Which API?' --wait >task-answer.txt 2>task-answer.err; echo $? >task-answer.status) & echo task-mutations:$mutation_status\n"
    );
    operator
        .send(Message::Binary(
            pty_frame(&worker_id, mutations.as_bytes()).into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(12), b"task-mutations:0").await,
        "assigned agent should start, note, ask and attach through canvasctl"
    );

    let question_deadline = Instant::now() + Duration::from_secs(6);
    let shown = loop {
        let shown = plan_task_request(
            &mut operator,
            "plan-show-question-e2e",
            json!({"op":"show","task_id":task_id}),
        )
        .await;
        if shown["detail"]["task"]["pending_question"] == "Which API?" {
            break shown;
        }
        assert!(
            Instant::now() < question_deadline,
            "background task ask never registered: {shown}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(shown["detail"]["task"]["agent_id"], worker_id);

    plan_task_request(
        &mut operator,
        "plan-answer-e2e",
        json!({"op":"answer","task_id":task_id,"answer":"Use the control protocol"}),
    )
    .await;

    let worker_root = d.repo.join(".canvas-worktrees").join(&worker_id);
    let answer_deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < answer_deadline && !worker_root.join("task-answer.status").is_file() {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        std::fs::read_to_string(worker_root.join("task-answer.status"))
            .unwrap_or_default()
            .trim(),
        "0",
        "task ask --wait should return after the operator answer: {}",
        std::fs::read_to_string(worker_root.join("task-answer.err")).unwrap_or_default()
    );
    assert!(std::fs::read_to_string(worker_root.join("task-answer.txt"))
        .unwrap_or_default()
        .contains("answer	Use the control protocol"));

    let png = base64::engine::general_purpose::STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
        .unwrap();
    std::fs::write(worker_root.join("finish-evidence.png"), png).unwrap();
    operator
        .send(Message::Binary(
            pty_frame(
                &worker_id,
                format!(
                    "canvasctl task finish {task_id} --summary Implemented --attach finish-evidence.png >/dev/null; echo finish-status:$?\n"
                )
                .as_bytes(),
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(8), b"finish-status:0").await,
        "assigned agent should finish its task"
    );
    let db = rusqlite::Connection::open(d.repo.join(".canvas/board.db")).unwrap();
    let (kind, mime, blob_len, linked): (String, String, i64, i64) = db
        .query_row(
            "SELECT a.kind, a.mime, length(a.blob), EXISTS(
                SELECT 1 FROM plan_task_artifacts p
                WHERE p.task_id = ?1 AND p.artifact_id = a.id
             )
             FROM artifacts a WHERE a.title = 'finish-evidence.png'",
            [task_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(kind, "screenshot");
    assert_eq!(mime, "image/png");
    assert!(blob_len > 0);
    assert_eq!(linked, 1);
    let artifact_events = collect_until(&mut listener, Duration::from_secs(3), |m| {
        m["type"] == "artifact_created" && m["artifact"]["title"] == "finish-evidence.png"
    })
    .await;
    let artifact_event = artifact_events
        .iter()
        .find(|m| {
            m["type"] == "artifact_created" && m["artifact"]["title"] == "finish-evidence.png"
        })
        .expect("visual evidence should broadcast lightweight artifact metadata");
    assert_eq!(artifact_event["artifact"]["mime"], "image/png");
    assert_eq!(artifact_event["artifact"]["has_blob"], true);

    operator
        .send(Message::Binary(
            pty_frame(
                &worker_id,
                format!(
                    "canvasctl task set-state {task_id} --state done >/dev/null 2>task-review.err; echo review-decision:$?\n"
                )
                .as_bytes(),
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(8), b"review-decision:1").await,
        "agent credentials must not approve their own review gate"
    );

    operator
        .send(Message::Binary(
            pty_frame(
                &worker_id,
                b"canvasctl task propose --title autonomous-escape --autonomy yolo >/dev/null 2>task-autonomy.err; echo autonomy-status:$?
",
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(8), b"autonomy-status:1").await,
        "agent credentials must not mint yolo tasks"
    );

    operator
        .send(Message::Binary(
            pty_frame(
                &worker_id,
                format!(
                    "canvasctl task set-autonomy {task_id} --autonomy yolo >/dev/null 2>task-set-autonomy.err; echo set-autonomy-status:$?\n"
                )
                .as_bytes(),
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(
            &mut operator,
            Duration::from_secs(8),
            b"set-autonomy-status:1"
        )
        .await,
        "agent credentials must not change task autonomy"
    );

    operator
        .send(Message::Binary(
            pty_frame(
                &worker_id,
                b"canvasctl task propose --title follow-up --key agent-followup >/dev/null; echo propose-status:$?
",
            )
            .into(),
        ))
        .await
        .unwrap();
    assert!(
        collect_pty_until(&mut operator, Duration::from_secs(8), b"propose-status:0").await,
        "agent credentials should propose review-gated follow-up work"
    );

    let completed = plan_task_request(
        &mut operator,
        "plan-complete-e2e",
        json!({"op":"set_state","task_id":task_id,"state":"done"}),
    )
    .await;
    assert_eq!(completed["detail"]["task"]["state"], "done");
    assert_eq!(completed["detail"]["task"]["finish_summary"], "Implemented");
    assert_eq!(
        completed["detail"]["task"]["artifact_ids"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let events = completed["detail"]["events"].as_array().unwrap();
    for kind in [
        "created", "state", "started", "note", "question", "answer", "attach", "finish",
    ] {
        assert!(
            events.iter().any(|event| event["kind"] == kind),
            "missing {kind} event: {events:?}"
        );
    }

    let listed = plan_task_request(
        &mut operator,
        "plan-list-e2e",
        json!({"op":"list","board_id":"main"}),
    )
    .await;
    assert!(listed["tasks"].as_array().unwrap().iter().any(|task| {
        task["task_key"] == "agent-followup"
            && task["state"] == "proposed"
            && task["autonomy"] == "review"
    }));

    let (mut second_operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let snapshot = next_ctrl(&mut second_operator, Duration::from_secs(3))
        .await
        .expect("second operator snapshot");
    let tasks = snapshot["plan_tasks"].as_array().expect("snapshot tasks");
    assert!(
        tasks
            .iter()
            .any(|task| task["id"] == task_id && task["state"] == "done"),
        "snapshot should carry the durable completed task: {tasks:?}"
    );
}

#[tokio::test]
async fn plan_task_launch_claims_ready_task_and_injects_canvasctl_prompt() {
    let d = Daemon::start();
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut operator, Duration::from_secs(3)).await;

    let proposed = plan_task_request(
        &mut operator,
        "plan-launch-propose",
        json!({
            "op":"propose",
            "board_id":"main",
            "title":"Launch a durable task",
            "brief":"verify the launch prompt and assignment",
            "task_key":"launch-e2e",
            "depends_on":[],
            "priority":0,
            "autonomy":"review"
        }),
    )
    .await;
    let task_id = proposed["detail"]["task"]["id"].as_i64().unwrap();
    plan_task_request(
        &mut operator,
        "plan-launch-accept",
        json!({"op":"set_state","task_id":task_id,"state":"todo"}),
    )
    .await;

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"plan-launch-worker",
                "command":"cat",
                "cwd":".",
                "permission":"supervised",
                "plan_task_id":task_id
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "plan-launch-worker"
    })
    .await;
    let worker_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("plan launch should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();

    let shown = plan_task_request(
        &mut operator,
        "plan-launch-show",
        json!({"op":"show","task_id":task_id}),
    )
    .await;
    assert_eq!(shown["detail"]["task"]["state"], "doing");
    assert_eq!(shown["detail"]["task"]["agent_id"], worker_id);
    assert!(
        collect_pty_until(
            &mut operator,
            Duration::from_secs(8),
            format!("Canvas plan task #{task_id}").as_bytes(),
        )
        .await,
        "the daemon-derived launch prompt should reach the new worker PTY"
    );

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"plan-launch-second",
                "command":"cat",
                "cwd":".",
                "permission":"supervised",
                "plan_task_id":task_id
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let rejected = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawn_failed" && m["name"] == "plan-launch-second"
    })
    .await;
    let rejected = rejected
        .iter()
        .find(|m| m["type"] == "spawn_failed")
        .unwrap_or_else(|| panic!("claimed task should reject a second launch: {rejected:?}"));
    assert!(rejected["message"]
        .as_str()
        .unwrap_or("")
        .contains("only todo tasks can launch"));
}

#[tokio::test]
async fn agent_authenticated_spawns_cannot_claim_plan_tasks() {
    let d = Daemon::start();
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut operator, Duration::from_secs(3)).await;

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"plan-scope-parent",
                "command":"bash",
                "cwd":".",
                "permission":"supervised"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "plan-scope-parent"
    })
    .await;
    let parent_id = spawned
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("parent should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    let agent_token = extract_agent_token(&mut operator, &d, &parent_id).await;
    let (mut agent, _) = tokio_tungstenite::connect_async(d.ws_url(&agent_token))
        .await
        .expect("agent token should authenticate");
    let _ = next_ctrl(&mut agent, Duration::from_secs(3)).await;

    let proposed = plan_task_request(
        &mut operator,
        "plan-agent-scope-propose",
        json!({
            "op":"propose",
            "board_id":"main",
            "title":"Protected launch",
            "brief":"agent credentials must not claim operator launches",
            "task_key":"agent-scope-launch",
            "depends_on":[],
            "priority":0,
            "autonomy":"review"
        }),
    )
    .await;
    let task_id = proposed["detail"]["task"]["id"].as_i64().unwrap();
    plan_task_request(
        &mut operator,
        "plan-agent-scope-accept",
        json!({"op":"set_state","task_id":task_id,"state":"todo"}),
    )
    .await;

    agent
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"agent-plan-escape",
                "command":"bash",
                "cwd":".",
                "permission":"supervised",
                "plan_task_id":task_id
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let denied = collect_until(&mut agent, Duration::from_secs(4), |m| {
        m["type"] == "error"
            && m["message"]
                .as_str()
                .unwrap_or("")
                .contains("plan task launches require operator identity")
    })
    .await;
    assert!(
        denied.iter().any(|m| m["type"] == "error"),
        "agent-authenticated plan launches must be rejected: {denied:?}"
    );
    let shown = plan_task_request(
        &mut operator,
        "plan-agent-scope-show",
        json!({"op":"show","task_id":task_id}),
    )
    .await;
    assert_eq!(shown["detail"]["task"]["state"], "todo");
    assert!(shown["detail"]["task"]["agent_id"].is_null());
}

#[cfg(unix)]
#[tokio::test]
async fn plan_assignment_survives_chain_fallback() {
    let d = Daemon::start();
    install_fake_clis(
        &d.home,
        &[
            ("claude", "#!/bin/sh\nexit 1\n".to_string()),
            ("codex", "#!/bin/sh\nexec sleep 30\n".to_string()),
        ],
    );
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut operator, Duration::from_secs(3)).await;
    let workspace_id = workspace_with_chain(&mut operator, &d, &["claude", "codex"]).await;

    let proposed = plan_task_request(
        &mut operator,
        "plan-fallback-propose",
        json!({
            "op":"propose",
            "board_id":"main",
            "workspace_id":workspace_id,
            "title":"Fallback assignment",
            "brief":"the replacement worker owns the durable task",
            "task_key":"fallback-assignment",
            "depends_on":[],
            "priority":0,
            "autonomy":"review"
        }),
    )
    .await;
    let task_id = proposed["detail"]["task"]["id"].as_i64().unwrap();
    plan_task_request(
        &mut operator,
        "plan-fallback-accept",
        json!({"op":"set_state","task_id":task_id,"state":"todo"}),
    )
    .await;

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"plan-fallback-worker",
                "command":"claude",
                "cwd":".",
                "workspace_id":workspace_id,
                "permission":"supervised",
                "plan_task_id":task_id
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let first = collect_until(&mut operator, Duration::from_secs(6), |m| {
        m["type"] == "spawned" && m["name"] == "plan-fallback-worker"
    })
    .await;
    let first_id = first
        .iter()
        .find(|m| m["type"] == "spawned")
        .expect("initial plan worker should spawn")["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    let replacement = collect_until(&mut operator, Duration::from_secs(10), |m| {
        m["type"] == "spawned" && m["fallback_from"].as_str() == Some("claude")
    })
    .await;
    let replacement_id = replacement
        .iter()
        .find(|m| m["type"] == "spawned" && m["fallback_from"].as_str() == Some("claude"))
        .unwrap_or_else(|| panic!("plan worker should fall back to codex: {replacement:?}"))
        ["agent_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(first_id, replacement_id);

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let shown = plan_task_request(
            &mut operator,
            "plan-fallback-show",
            json!({"op":"show","task_id":task_id}),
        )
        .await;
        if shown["detail"]["task"]["agent_id"] == replacement_id {
            assert_eq!(shown["detail"]["task"]["state"], "doing");
            break;
        }
        assert!(
            Instant::now() < deadline,
            "plan assignment did not move to the fallback worker: {shown}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn plan_task_startup_failure_returns_task_to_todo() {
    let d = Daemon::start();
    let (mut operator, _) = tokio_tungstenite::connect_async(d.ws_url(&d.token))
        .await
        .unwrap();
    let _ = next_ctrl(&mut operator, Duration::from_secs(3)).await;

    let proposed = plan_task_request(
        &mut operator,
        "plan-startup-release-propose",
        json!({
            "op":"propose",
            "board_id":"main",
            "title":"Startup failure release",
            "brief":"a worker that dies before starting must not strand the task",
            "task_key":"startup-release",
            "depends_on":[],
            "priority":0,
            "autonomy":"review"
        }),
    )
    .await;
    let task_id = proposed["detail"]["task"]["id"].as_i64().unwrap();
    plan_task_request(
        &mut operator,
        "plan-startup-release-accept",
        json!({"op":"set_state","task_id":task_id,"state":"todo"}),
    )
    .await;

    operator
        .send(Message::Text(
            json!({
                "cmd":"spawn_agent",
                "name":"plan-startup-failure",
                "command":"sh -c 'exit 0'",
                "cwd":".",
                "permission":"supervised",
                "plan_task_id":task_id
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let spawned = collect_until(&mut operator, Duration::from_secs(5), |m| {
        m["type"] == "spawned" && m["name"] == "plan-startup-failure"
    })
    .await;
    assert!(
        spawned.iter().any(|m| m["type"] == "spawned"),
        "startup-failure worker should spawn before exiting: {spawned:?}"
    );

    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let shown = plan_task_request(
            &mut operator,
            "plan-startup-release-show",
            json!({"op":"show","task_id":task_id}),
        )
        .await;
        if shown["detail"]["task"]["state"] == "todo"
            && shown["detail"]["task"]["agent_id"].is_null()
        {
            assert!(shown["detail"]["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|event| {
                    event["kind"] == "state"
                        && event["body"]
                            .as_str()
                            .unwrap_or("")
                            .contains("worker exited during startup")
                }));
            break;
        }
        assert!(
            Instant::now() < deadline,
            "startup failure did not release the plan task: {shown}"
        );
        tokio::time::sleep(Duration::from_millis(75)).await;
    }
}
