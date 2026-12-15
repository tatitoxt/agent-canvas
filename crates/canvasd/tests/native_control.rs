//! Native-control-plane roundtrip: serve the transport-independent control
//! router and drive it with the real `canvasctl` binary. This is the same
//! router the Tauri shell mounts; the test intentionally uses no Tauri runtime.

use canvasd::agent::AgentManager;
use canvasd::connectors::secrets::ConnectorSecretStore;
use canvasd::connectors::service::ConnectorService;
use canvasd::control;
use canvasd::orchestrate::{tokio_task_spawner, Orchestrator};
use canvasd::store::Store;
use std::process::Output;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

async fn wait_for(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    predicate: impl Fn(&serde_json::Value) -> bool,
) -> serde_json::Value {
    use futures_util::StreamExt;
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        assert!(
            !left.is_zero(),
            "timed out waiting for native control reply"
        );
        let msg = tokio::time::timeout(left, ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let tokio_tungstenite::tungstenite::Message::Text(text) = msg {
            let value: serde_json::Value = serde_json::from_str(&text).unwrap();
            if predicate(&value) {
                return value;
            }
        }
    }
}

fn init_repo(path: &std::path::Path) {
    std::process::Command::new("git")
        .args(["init", "-q"])
        .current_dir(path)
        .output()
        .unwrap();
    std::fs::write(path.join("seed.txt"), "seed").unwrap();
    std::process::Command::new("git")
        .args(["add", "."])
        .current_dir(path)
        .output()
        .unwrap();
    std::process::Command::new("git")
        .args(["commit", "-qm", "seed"])
        .current_dir(path)
        .env("GIT_AUTHOR_NAME", "control-test")
        .env("GIT_AUTHOR_EMAIL", "control@test")
        .env("GIT_COMMITTER_NAME", "control-test")
        .env("GIT_COMMITTER_EMAIL", "control@test")
        .output()
        .unwrap();
}

struct ControlServer {
    port: u16,
    token: String,
    auth: control::ControlAuth,
    orchestrator: Orchestrator,
    connector_service: Option<ConnectorService>,
    serve: tokio::task::JoinHandle<()>,
    _repo: tempfile::TempDir,
}

impl ControlServer {
    async fn start() -> Self {
        Self::start_with_connector_api(None).await
    }

    async fn start_with_connector_api(slack_api_base: Option<String>) -> Self {
        let repo = tempfile::tempdir().unwrap();
        init_repo(repo.path());
        let store = Arc::new(Store::open(repo.path()).unwrap());
        let agents = Arc::new(AgentManager::new());
        agents.set_transcript_dir(repo.path().join(".canvas").join("transcripts"));
        let connector_service = slack_api_base.map(|api_base| {
            ConnectorService::new(
                store.clone(),
                Some(Arc::new(ConnectorSecretStore::config_file(
                    &repo.path().join(".connector-test-secrets"),
                ))),
                Arc::new(Mutex::new(api_base)),
            )
        });
        let orchestrator = Orchestrator::new(
            store,
            agents,
            repo.path().to_path_buf(),
            tokio_task_spawner(),
        );
        let auth = control::ControlAuth::new(control::generate_token());
        let token = auth.operator_token().to_string();
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0u16))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = control::router_with_connector_service(
            orchestrator.clone(),
            auth.clone(),
            connector_service.clone(),
        );
        let serve = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        Self {
            port,
            token,
            auth,
            orchestrator,
            connector_service,
            serve,
            _repo: repo,
        }
    }

    async fn ctl(&self, args: &[&str], agent_id: Option<&str>) -> Output {
        self.ctl_with_token(args, agent_id, &self.token).await
    }

    async fn ctl_with_token(&self, args: &[&str], agent_id: Option<&str>, token: &str) -> Output {
        let mut cmd = tokio::process::Command::new(env!("CARGO_BIN_EXE_canvasctl"));
        cmd.args(args)
            .env("CANVAS_PORT", self.port.to_string())
            .env("CANVAS_TOKEN", token);
        if let Some(id) = agent_id {
            cmd.env("CANVAS_AGENT_ID", id);
        }
        cmd.output().await.unwrap()
    }
}

impl Drop for ControlServer {
    fn drop(&mut self) {
        self.serve.abort();
    }
}

#[tokio::test]
async fn canvasctl_roundtrips_snapshot_artifact_spawn_delegate_and_result() {
    let server = ControlServer::start().await;

    // Snapshot-only commands connect, authenticate, and read the first frame.
    let boards = server.ctl(&["boards"], None).await;
    assert!(
        boards.status.success(),
        "boards failed: {}",
        String::from_utf8_lossy(&boards.stderr)
    );
    assert!(
        String::from_utf8_lossy(&boards.stdout).contains("main"),
        "expected main board in {}",
        String::from_utf8_lossy(&boards.stdout)
    );

    // Artifact reporting is a direct canvasctl → control-socket roundtrip.
    let artifact = server
        .ctl(
            &[
                "artifact",
                "--kind",
                "report",
                "--title",
                "control smoke",
                "--text",
                "artifact body",
            ],
            None,
        )
        .await;
    assert!(
        artifact.status.success(),
        "artifact failed: {}",
        String::from_utf8_lossy(&artifact.stderr)
    );
    let artifact_stdout = String::from_utf8_lossy(&artifact.stdout);
    assert!(
        artifact_stdout.starts_with("artifact art-"),
        "{artifact_stdout}"
    );
    assert_eq!(
        server
            .orchestrator
            .store
            .artifacts_snapshot()
            .unwrap()
            .len(),
        1
    );

    // Spawn a real PTY through canvasctl. Permission `auto` keeps the smoke
    // test non-interactive while exercising the same wire path agents use.
    let shell = if cfg!(windows) { "cmd" } else { "bash" };
    let spawned = server
        .ctl(
            &[
                "spawn",
                "--name",
                "parent",
                "--cmd",
                shell,
                "--cwd",
                ".",
                "--permission",
                "auto",
            ],
            None,
        )
        .await;
    assert!(
        spawned.status.success(),
        "spawn failed: {}",
        String::from_utf8_lossy(&spawned.stderr)
    );
    let spawned_stdout = String::from_utf8_lossy(&spawned.stdout);
    let parent = spawned_stdout
        .trim()
        .strip_prefix("spawned ")
        .unwrap_or_else(|| panic!("unexpected spawn output: {spawned_stdout}"))
        .to_string();
    assert!(server
        .orchestrator
        .store
        .agents_snapshot()
        .unwrap()
        .iter()
        .any(|a| a.0 == parent));

    // Delegate from inside that parent identity. The delegation edge and the
    // child spawn both traverse the control protocol.
    let delegated = server
        .ctl(
            &[
                "delegate",
                "--name",
                "child",
                "--cli",
                shell,
                "--task",
                "echo delegate-task-visible",
                "--cwd",
                ".",
                "--permission",
                "auto",
            ],
            Some(&parent),
        )
        .await;
    assert!(
        delegated.status.success(),
        "delegate failed: {}",
        String::from_utf8_lossy(&delegated.stderr)
    );
    let delegated_stdout = String::from_utf8_lossy(&delegated.stdout);
    let rest = delegated_stdout
        .trim()
        .strip_prefix("delegated ")
        .unwrap_or_else(|| panic!("unexpected delegate output: {delegated_stdout}"));
    let (edge, child) = rest
        .split_once(" -> ")
        .unwrap_or_else(|| panic!("unexpected delegate output: {delegated_stdout}"));
    let edge = edge.to_string();
    let child = child.to_string();

    // A credential issued for the parent can delegate as that parent, but
    // cannot claim a different CANVAS_AGENT_ID. The negative command must fail
    // before any child is spawned.
    let parent_token = server.auth.issue_agent_token(&parent);
    let scoped = server
        .ctl_with_token(
            &[
                "delegate",
                "--name",
                "scoped-child",
                "--cli",
                "env",
                "--task",
                "scoped-task",
                "--permission",
                "auto",
            ],
            Some(&parent),
            &parent_token,
        )
        .await;
    assert!(
        scoped.status.success(),
        "authenticated delegate failed: {}",
        String::from_utf8_lossy(&scoped.stderr)
    );
    let forged = server
        .ctl_with_token(
            &[
                "delegate",
                "--name",
                "forged-child",
                "--cli",
                "env",
                "--task",
                "forged-task",
                "--permission",
                "auto",
            ],
            Some("some-other-agent"),
            &parent_token,
        )
        .await;
    assert!(
        !forged.status.success(),
        "forged delegate unexpectedly succeeded"
    );
    assert!(
        String::from_utf8_lossy(&forged.stderr)
            .contains("delegate parent does not match the authenticated agent"),
        "unexpected forged delegate error: {}",
        String::from_utf8_lossy(&forged.stderr)
    );

    // Spawn is permission-clamped against the authenticated caller too: the
    // parent is auto, so a full-access request comes back as auto.
    let clamped = server
        .ctl_with_token(
            &[
                "spawn",
                "--name",
                "clamped-child",
                "--cmd",
                "env",
                "--permission",
                "full",
            ],
            None,
            &parent_token,
        )
        .await;
    assert!(
        clamped.status.success(),
        "clamped spawn failed: {}",
        String::from_utf8_lossy(&clamped.stderr)
    );
    let clamped_id = String::from_utf8_lossy(&clamped.stdout)
        .trim()
        .strip_prefix("spawned ")
        .expect("unexpected clamped spawn output")
        .to_string();
    let clamped_permission = server
        .orchestrator
        .store
        .agents_snapshot()
        .unwrap()
        .into_iter()
        .find(|row| row.0 == clamped_id)
        .map(|row| row.6)
        .expect("clamped child row");
    assert_eq!(clamped_permission, "auto");

    // canvasctl forwards --task as the child's initial input too: after the
    // normal boot delay the shell executes the echo and the transcript proves
    // the brief arrived without the test typing it directly.
    let input_deadline = Instant::now() + Duration::from_secs(7);
    loop {
        let arrived = server
            .orchestrator
            .agents
            .scrollback(&child)
            .map(|buf| String::from_utf8_lossy(&buf).contains("delegate-task-visible"))
            .unwrap_or(false);
        if arrived {
            break;
        }
        assert!(
            Instant::now() < input_deadline,
            "delegated task never reached the child PTY"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // The result protocol is the child PTY printing CANVAS_RESULT and then
    // exiting. This completion input is what the child agent itself would print
    // after finishing the delegated brief.
    server
        .orchestrator
        .agents
        .write(&child, b"echo 'CANVAS_RESULT: native-roundtrip'\nexit\n")
        .unwrap();

    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let row = server
            .orchestrator
            .store
            .delegations_snapshot()
            .unwrap()
            .into_iter()
            .find(|r| r.0 == edge);
        if let Some(row) = row {
            if row.5 == "returned" {
                assert_eq!(row.4.as_deref(), Some("native-roundtrip"));
                break;
            }
        }
        assert!(Instant::now() < deadline, "delegation never returned");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Leave no interactive parent shell behind for the test runner.
    let _ = server.orchestrator.confirm_destructive(&parent, "kill");
}

#[tokio::test]
async fn memory_roundtrips_to_the_board_repo_file_without_spawning_an_agent() {
    use futures_util::SinkExt;
    let server = ControlServer::start().await;
    let text = "# Shared context\n\nKeep the release branch reviewable.\n";
    let mut ws = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{}/ws?token={}",
        server.port, server.token
    ))
    .await
    .unwrap()
    .0;
    let snapshot = wait_for(&mut ws, |v| v["type"] == "snapshot").await;
    assert_eq!(snapshot["type"], "snapshot");
    ws.send(tokio_tungstenite::tungstenite::Message::text(
        serde_json::json!({ "cmd": "memory_write", "node_id": "main", "text": text }).to_string(),
    ))
    .await
    .unwrap();
    let written = wait_for(&mut ws, |v| v["type"] == "memory").await;
    assert_eq!(written["node_id"], "main");
    assert_eq!(written["text"], text);
    assert_eq!(
        std::fs::read_to_string(server._repo.path().join(".canvas/memory.md")).unwrap(),
        text
    );
    ws.send(tokio_tungstenite::tungstenite::Message::text(
        serde_json::json!({ "cmd": "memory_read", "node_id": "main" }).to_string(),
    ))
    .await
    .unwrap();
    let read = wait_for(&mut ws, |v| v["type"] == "memory").await;
    assert_eq!(read["text"], text);
}

#[tokio::test]
async fn spawned_shell_receives_the_scoped_canvas_memory_file() {
    let server = ControlServer::start().await;
    let command = if cfg!(windows) {
        "echo MEMORY_PATH=%CANVAS_MEMORY%"
    } else {
        "printf 'MEMORY_PATH=%s\\n' \"$CANVAS_MEMORY\""
    };
    let spawned = server
        .ctl(
            &[
                "spawn",
                "--name",
                "memory-env",
                "--cmd",
                command,
                "--cwd",
                ".",
                "--permission",
                "auto",
            ],
            None,
        )
        .await;
    assert!(
        spawned.status.success(),
        "spawn failed: {}",
        String::from_utf8_lossy(&spawned.stderr)
    );
    let stdout = String::from_utf8_lossy(&spawned.stdout);
    let agent_id = stdout
        .trim()
        .strip_prefix("spawned ")
        .unwrap_or_else(|| panic!("unexpected spawn output: {stdout}"));

    let expected_path = server._repo.path().join(".canvas").join("memory.md");
    let expected_path = expected_path.to_string_lossy().to_string();
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let output = server
            .orchestrator
            .agents
            .scrollback(agent_id)
            .map(|buf| String::from_utf8_lossy(&buf).to_string())
            .unwrap_or_default();
        if output.contains("MEMORY_PATH=") {
            assert!(
                output.contains(&expected_path),
                "shell did not receive the scoped memory path {expected_path:?}: {output:?}"
            );
            assert_eq!(std::fs::read_to_string(&expected_path).unwrap(), "");
            break;
        }
        assert!(
            Instant::now() < deadline,
            "shell did not confirm the injected CANVAS_MEMORY file; output: {output:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn control_socket_rejects_a_bad_token_before_upgrade() {
    let server = ControlServer::start().await;
    let url = format!("ws://127.0.0.1:{}/ws?token=wrong", server.port);
    assert!(tokio_tungstenite::connect_async(url).await.is_err());
}

#[tokio::test]
async fn control_socket_closes_a_bursty_control_flood_with_policy_code() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{protocol::frame::coding::CloseCode, Message};

    let server = ControlServer::start().await;
    let url = format!("ws://127.0.0.1:{}/ws?token={}", server.port, server.token);
    let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let snapshot = socket.next().await.unwrap().unwrap();
    assert!(matches!(snapshot, Message::Text(_)));

    for _ in 0..160 {
        socket.send(Message::Text("not-json".into())).await.unwrap();
    }

    let close_code = tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(Ok(message)) = socket.next().await {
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

fn mock_slack_connector_server() -> (String, std::thread::JoinHandle<usize>) {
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
            loop {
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
                    if request.len() >= header_end + 4 + len {
                        break;
                    }
                }
                let n = socket.read(&mut chunk).unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..n]);
            }
            let head = String::from_utf8_lossy(&request);
            let body = if head.contains("POST /auth.test") {
                br#"{"ok":true,"team":"Native","team_id":"TNATIVE","user_id":"UNATIVE","bot_id":"BNATIVE"}"#.as_slice()
            } else if head.contains("POST /chat.postMessage") {
                assert!(head
                    .to_lowercase()
                    .contains("authorization: bearer xoxb-native-test"));
                assert!(head.contains("native post succeeded"));
                br#"{"ok":true,"channel":"C0123456789","ts":"1700000000.000100"}"#.as_slice()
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

#[tokio::test]
async fn native_agent_slack_post_uses_grants_secret_store_and_audit() {
    let (api_base, slack_calls) = mock_slack_connector_server();
    let server = ControlServer::start_with_connector_api(Some(api_base)).await;
    let service = server.connector_service.clone().unwrap();

    let shell = if cfg!(windows) { "cmd" } else { "bash" };
    let spawned = server
        .ctl(
            &[
                "spawn",
                "--name",
                "slack-worker",
                "--cmd",
                shell,
                "--cwd",
                ".",
                "--permission",
                "auto",
            ],
            None,
        )
        .await;
    assert!(
        spawned.status.success(),
        "spawn failed: {}",
        String::from_utf8_lossy(&spawned.stderr)
    );
    let agent = String::from_utf8_lossy(&spawned.stdout)
        .trim()
        .strip_prefix("spawned ")
        .expect("unexpected spawn output")
        .to_string();

    let connect_service = service.clone();
    let connector = tokio::task::spawn_blocking(move || {
        connect_service.connect_slack("Native Slack", "xoxb-native-test", Some("main".into()))
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(connector.id, "slack:TNATIVE");
    let grant = service
        .create_slack_grant(
            &connector.id,
            "C0123456789",
            "agent".into(),
            agent.clone(),
            Some("main".into()),
            "allow_always".into(),
        )
        .unwrap();
    assert!(grant.enabled);

    let agent_token = server.auth.issue_agent_token(&agent);
    let denied = server
        .ctl_with_token(
            &[
                "slack",
                "post",
                "--channel",
                "C9999999999",
                "--text",
                "this must not post",
            ],
            Some(&agent),
            &agent_token,
        )
        .await;
    assert!(
        !denied.status.success(),
        "ungranted post unexpectedly succeeded"
    );
    assert!(
        String::from_utf8_lossy(&denied.stderr).contains("not granted"),
        "unexpected denial: {}",
        String::from_utf8_lossy(&denied.stderr)
    );

    let posted = server
        .ctl_with_token(
            &[
                "slack",
                "post",
                "--channel",
                "C0123456789",
                "--text",
                "native post succeeded",
            ],
            Some(&agent),
            &agent_token,
        )
        .await;
    assert!(
        posted.status.success(),
        "granted native slack post failed: {}",
        String::from_utf8_lossy(&posted.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&posted.stdout).trim(),
        "slack posted C0123456789 1700000000.000100"
    );

    let audit = service.store().connector_audit_recent("main", 20).unwrap();
    assert!(audit
        .iter()
        .any(|row| row.status == "denied" && row.agent_id.as_deref() == Some(agent.as_str())));
    assert!(audit
        .iter()
        .any(|row| row.status == "allowed" && row.agent_id.as_deref() == Some(agent.as_str())));
    assert!(audit.iter().any(|row| row.status == "succeeded"
        && row
            .detail
            .as_deref()
            .is_some_and(|detail| detail.contains("1700000000.000100"))));
    let audit_json = serde_json::to_string(&audit).unwrap();
    assert!(!audit_json.contains("xoxb-native-test"));
    assert!(!audit_json.contains("native post succeeded"));
    assert!(!audit_json.contains("this must not post"));
    assert_eq!(slack_calls.join().unwrap(), 2);

    let _ = server.orchestrator.confirm_destructive(&agent, "kill");
}
