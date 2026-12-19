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
        let auth = control::ControlAuth::new(control::generate_token());
        let token = auth.operator_token().to_string();
        let exit_auth = auth.clone();
        let orchestrator = Orchestrator::new(
            store,
            agents,
            repo.path().to_path_buf(),
            tokio_task_spawner(),
        )
        .with_agent_exit_hook(move |agent_id, exited_at| {
            exit_auth.revoke_agent_exiting_at(agent_id, exited_at);
        });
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
        self.ctl_with_token_env(args, agent_id, token, &[]).await
    }

    async fn ctl_with_token_env(
        &self,
        args: &[&str],
        agent_id: Option<&str>,
        token: &str,
        extra_env: &[(&str, &str)],
    ) -> Output {
        let mut cmd = tokio::process::Command::new(env!("CARGO_BIN_EXE_canvasctl"));
        cmd.args(args)
            .env("CANVAS_PORT", self.port.to_string())
            .env("CANVAS_TOKEN", token);
        if let Some(id) = agent_id {
            cmd.env("CANVAS_AGENT_ID", id);
        }
        for (key, value) in extra_env {
            cmd.env(key, value);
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
async fn canvasctl_operator_set_autonomy_approves_yolo_chain() {
    let server = ControlServer::start().await;

    let root = server
        .ctl(
            &[
                "task",
                "propose",
                "--title",
                "chain root",
                "--key",
                "chain-root",
            ],
            None,
        )
        .await;
    assert!(
        root.status.success(),
        "root propose failed: {}",
        String::from_utf8_lossy(&root.stderr)
    );
    let root_id = String::from_utf8_lossy(&root.stdout)
        .split_whitespace()
        .nth(1)
        .expect("unexpected root propose output")
        .to_string();

    let target = server
        .ctl(
            &[
                "task",
                "propose",
                "--title",
                "chain target",
                "--key",
                "chain-target",
                "--depends",
                "chain-root",
            ],
            None,
        )
        .await;
    assert!(
        target.status.success(),
        "target propose failed: {}",
        String::from_utf8_lossy(&target.stderr)
    );
    let target_id = String::from_utf8_lossy(&target.stdout)
        .split_whitespace()
        .nth(1)
        .expect("unexpected target propose output")
        .to_string();

    let autonomy = server
        .ctl(
            &["task", "set-autonomy", &target_id, "--autonomy", "yolo"],
            None,
        )
        .await;
    assert!(
        autonomy.status.success(),
        "operator set-autonomy failed: {}",
        String::from_utf8_lossy(&autonomy.stderr)
    );
    assert!(
        String::from_utf8_lossy(&autonomy.stdout).contains("todo"),
        "target should become executable: {}",
        String::from_utf8_lossy(&autonomy.stdout)
    );

    let shown = server.ctl(&["task", "show", &root_id], None).await;
    assert!(
        shown.status.success(),
        "show failed: {}",
        String::from_utf8_lossy(&shown.stderr)
    );
    let shown = String::from_utf8_lossy(&shown.stdout);
    assert!(
        shown.contains("\ttodo\tready\t"),
        "upstream proposal should be auto-approved ready: {shown}"
    );
}

#[tokio::test]
async fn canvasctl_task_deps_are_operator_only_and_replace_edges() {
    let server = ControlServer::start().await;
    for (title, key) in [
        ("dependency root", "dep-root"),
        ("dependency extra", "dep-extra"),
        ("dependent work", "dep-dependent"),
    ] {
        let output = server
            .ctl(&["task", "propose", "--title", title, "--key", key], None)
            .await;
        assert!(
            output.status.success(),
            "propose {key} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let dependent_id = server
        .orchestrator
        .store
        .plan_tasks_snapshot()
        .unwrap()
        .into_iter()
        .find(|task| task.task_key.as_deref() == Some("dep-dependent"))
        .map(|task| task.id)
        .expect("dependent task");

    let updated = server
        .ctl(
            &[
                "task",
                "deps",
                &dependent_id.to_string(),
                "--depends",
                "dep-root,dep-root",
            ],
            None,
        )
        .await;
    assert!(
        updated.status.success(),
        "operator deps failed: {}",
        String::from_utf8_lossy(&updated.stderr)
    );
    let detail = server
        .orchestrator
        .store
        .plan_task_detail(dependent_id)
        .unwrap()
        .unwrap();
    assert_eq!(detail.task.depends_on.len(), 1);
    assert!(detail
        .events
        .iter()
        .any(|event| event.kind == "dependencies"));

    let added = server
        .ctl(
            &[
                "task",
                "deps",
                &dependent_id.to_string(),
                "--depends",
                "dep-extra",
                "--add",
            ],
            None,
        )
        .await;
    assert!(
        added.status.success(),
        "operator deps --add failed: {}",
        String::from_utf8_lossy(&added.stderr)
    );
    assert_eq!(
        server
            .orchestrator
            .store
            .plan_task_detail(dependent_id)
            .unwrap()
            .unwrap()
            .task
            .depends_on
            .len(),
        2,
        "--add must union rather than replace the existing edge"
    );

    let blank = server
        .ctl(
            &[
                "task",
                "deps",
                &dependent_id.to_string(),
                "--depends",
                " , ",
            ],
            None,
        )
        .await;
    assert!(
        !blank.status.success(),
        "blank --depends unexpectedly cleared dependency edges"
    );
    assert!(
        String::from_utf8_lossy(&blank.stderr).contains("must name at least one dependency"),
        "unexpected blank-deps error: {}",
        String::from_utf8_lossy(&blank.stderr)
    );
    assert_eq!(
        server
            .orchestrator
            .store
            .plan_task_detail(dependent_id)
            .unwrap()
            .unwrap()
            .task
            .depends_on
            .len(),
        2,
        "a rejected blank edit must preserve existing edges"
    );

    server
        .orchestrator
        .store
        .agent_spawned(
            "agent-deps",
            "worker",
            "bash",
            ".",
            None,
            "auto",
            Some("main"),
            None,
        )
        .unwrap();
    let agent_token = server.auth.issue_agent_token("agent-deps");
    let denied = server
        .ctl_with_token(
            &["task", "deps", &dependent_id.to_string(), "--clear"],
            None,
            &agent_token,
        )
        .await;
    assert!(
        !denied.status.success(),
        "agent unexpectedly replaced dependency edges"
    );
    assert!(
        String::from_utf8_lossy(&denied.stderr).contains("operator identity"),
        "unexpected agent denial: {}",
        String::from_utf8_lossy(&denied.stderr)
    );

    let cleared = server
        .ctl(
            &["task", "deps", &dependent_id.to_string(), "--clear"],
            None,
        )
        .await;
    assert!(
        cleared.status.success(),
        "operator deps --clear failed: {}",
        String::from_utf8_lossy(&cleared.stderr)
    );
    assert!(server
        .orchestrator
        .store
        .plan_task_detail(dependent_id)
        .unwrap()
        .unwrap()
        .task
        .depends_on
        .is_empty());
}

#[tokio::test]
async fn canvasctl_stop_before_waits_for_operator_approval() {
    let server = ControlServer::start().await;
    server
        .orchestrator
        .store
        .agent_spawned(
            "agent-1",
            "worker",
            "bash",
            ".",
            None,
            "auto",
            Some("main"),
            None,
        )
        .unwrap();
    let agent_token = server.auth.issue_agent_token("agent-1");

    let gate = server
        .ctl(
            &[
                "task",
                "propose",
                "--title",
                "stop gate",
                "--key",
                "stop-gate",
                "--autonomy",
                "stop_before",
            ],
            None,
        )
        .await;
    assert!(
        gate.status.success(),
        "gate propose failed: {}",
        String::from_utf8_lossy(&gate.stderr)
    );
    let gate_stdout = String::from_utf8_lossy(&gate.stdout);
    assert!(
        gate_stdout.contains("proposed"),
        "stop-before gate should stay proposed: {gate_stdout}"
    );
    let gate_id = gate_stdout
        .split_whitespace()
        .nth(1)
        .expect("unexpected gate propose output")
        .to_string();

    let approved = server
        .ctl(&["task", "set-state", &gate_id, "--state", "todo"], None)
        .await;
    assert!(
        approved.status.success(),
        "operator approval failed: {}",
        String::from_utf8_lossy(&approved.stderr)
    );

    let started = server
        .ctl_with_token(&["task", "start", &gate_id], None, &agent_token)
        .await;
    assert!(
        started.status.success(),
        "agent start after operator approval failed: {}",
        String::from_utf8_lossy(&started.stderr)
    );
    assert!(String::from_utf8_lossy(&started.stdout).contains("doing"));
}

#[tokio::test]
async fn canvasctl_plan_tasks_roundtrip_through_native_control() {
    let server = ControlServer::start().await;
    server
        .orchestrator
        .store
        .agent_spawned(
            "agent-1",
            "worker",
            "bash",
            ".",
            None,
            "auto",
            Some("main"),
            None,
        )
        .unwrap();
    let agent_token = server.auth.issue_agent_token("agent-1");

    let proposed = server
        .ctl(
            &[
                "task",
                "propose",
                "--title",
                "native plan task",
                "--brief",
                "native instructions",
                "--key",
                "native-plan",
            ],
            None,
        )
        .await;
    assert!(
        proposed.status.success(),
        "propose failed: {}",
        String::from_utf8_lossy(&proposed.stderr)
    );
    let stdout = String::from_utf8_lossy(&proposed.stdout);
    let task_id = stdout
        .split_whitespace()
        .nth(1)
        .expect("unexpected propose output")
        .to_string();

    let accepted = server
        .ctl(&["task", "set-state", &task_id, "--state", "todo"], None)
        .await;
    assert!(
        accepted.status.success(),
        "accept failed: {}",
        String::from_utf8_lossy(&accepted.stderr)
    );

    let ready = server
        .ctl_with_token(&["task", "ready"], None, &agent_token)
        .await;
    assert!(
        ready.status.success(),
        "agent ready failed: {}",
        String::from_utf8_lossy(&ready.stderr)
    );
    assert!(String::from_utf8_lossy(&ready.stdout).contains("native plan task"));

    let started = server
        .ctl_with_token(&["task", "start", &task_id], None, &agent_token)
        .await;
    assert!(
        started.status.success(),
        "agent start failed: {}",
        String::from_utf8_lossy(&started.stderr)
    );

    let finished = server
        .ctl_with_token(
            &[
                "task",
                "finish",
                &task_id,
                "--summary",
                "native control done",
            ],
            None,
            &agent_token,
        )
        .await;
    assert!(
        finished.status.success(),
        "agent finish failed: {}",
        String::from_utf8_lossy(&finished.stderr)
    );
    assert!(String::from_utf8_lossy(&finished.stdout).contains("review"));

    let denied = server
        .ctl_with_token(
            &["task", "set-state", &task_id, "--state", "done"],
            None,
            &agent_token,
        )
        .await;
    assert!(!denied.status.success(), "agent review decision succeeded");
    assert!(
        String::from_utf8_lossy(&denied.stderr).contains("operator identity"),
        "unexpected denial: {}",
        String::from_utf8_lossy(&denied.stderr)
    );

    let denied_autonomy = server
        .ctl_with_token(
            &["task", "set-autonomy", &task_id, "--autonomy", "yolo"],
            None,
            &agent_token,
        )
        .await;
    assert!(
        !denied_autonomy.status.success(),
        "agent autonomy decision succeeded"
    );
    assert!(
        String::from_utf8_lossy(&denied_autonomy.stderr).contains("operator identity"),
        "unexpected autonomy denial: {}",
        String::from_utf8_lossy(&denied_autonomy.stderr)
    );

    let shown = server.ctl(&["task", "show", &task_id], None).await;
    assert!(
        shown.status.success(),
        "show failed: {}",
        String::from_utf8_lossy(&shown.stderr)
    );
    let shown = String::from_utf8_lossy(&shown.stdout);
    assert!(shown.contains("brief	native instructions"), "{shown}");
    assert!(
        shown.contains("finish_summary	native control done"),
        "{shown}"
    );

    let export_path = server._repo.path().join("exports").join("plan.json");
    let exported = server
        .ctl(
            &[
                "task",
                "export",
                "--events",
                "--file",
                &export_path.to_string_lossy(),
            ],
            None,
        )
        .await;
    assert!(
        exported.status.success(),
        "export failed: {}",
        String::from_utf8_lossy(&exported.stderr)
    );
    let first_export = std::fs::read_to_string(&export_path).unwrap();
    let exported_json: serde_json::Value = serde_json::from_str(&first_export).unwrap();
    assert_eq!(exported_json["kind"], "agent-canvas-plan-export");
    assert_eq!(exported_json["version"], 1);
    assert_eq!(exported_json["board_id"], "main");
    let task = exported_json["tasks"]
        .as_array()
        .and_then(|tasks| tasks.first())
        .expect("export should contain the task");
    assert_eq!(task["id"].as_i64().unwrap().to_string(), task_id);
    assert_eq!(task["task_key"], "native-plan");
    assert_eq!(task["finish_summary"], "native control done");
    assert!(
        task.get("ready").is_none(),
        "derived readiness leaked into export"
    );
    assert!(
        task.get("blocked_by").is_none(),
        "derived blocked ids leaked into export"
    );
    assert!(task["events"].as_array().is_some_and(|events| {
        events.iter().any(|event| event["kind"] == "created")
            && events.iter().any(|event| event["kind"] == "started")
            && events.iter().any(|event| event["kind"] == "finish")
    }));

    let exported_again = server
        .ctl(
            &[
                "task",
                "export",
                "--events",
                "--file",
                &export_path.to_string_lossy(),
            ],
            None,
        )
        .await;
    assert!(exported_again.status.success());
    assert_eq!(
        std::fs::read_to_string(&export_path).unwrap(),
        first_export,
        "unchanged exports must be byte stable for git"
    );
}

#[tokio::test]
async fn canvasctl_task_uses_the_agents_current_board() {
    let server = ControlServer::start().await;
    server
        .orchestrator
        .store
        .board_created("other", "Other")
        .unwrap();
    server
        .orchestrator
        .store
        .agent_spawned(
            "agent-other",
            "worker",
            "bash",
            ".",
            None,
            "auto",
            Some("other"),
            None,
        )
        .unwrap();
    let agent_token = server.auth.issue_agent_token("agent-other");

    let proposed = server
        .ctl(
            &[
                "task",
                "propose",
                "--board",
                "other",
                "--title",
                "current board task",
            ],
            None,
        )
        .await;
    assert!(
        proposed.status.success(),
        "propose failed: {}",
        String::from_utf8_lossy(&proposed.stderr)
    );
    let stdout = String::from_utf8_lossy(&proposed.stdout);
    let task_id = stdout.split_whitespace().nth(1).unwrap().to_string();
    let accepted = server
        .ctl(&["task", "set-state", &task_id, "--state", "todo"], None)
        .await;
    assert!(
        accepted.status.success(),
        "accept failed: {}",
        String::from_utf8_lossy(&accepted.stderr)
    );

    // A stale launch env must not pin the CLI to main: the live snapshot
    // carries the agent's current board after moves or non-main spawns.
    let ready = server
        .ctl_with_token_env(
            &["task", "ready"],
            Some("agent-other"),
            &agent_token,
            &[("CANVAS_BOARD_ID", "main")],
        )
        .await;
    assert!(
        ready.status.success(),
        "ready failed: {}",
        String::from_utf8_lossy(&ready.stderr)
    );
    assert!(
        String::from_utf8_lossy(&ready.stdout).contains("current board task"),
        "{}",
        String::from_utf8_lossy(&ready.stdout)
    );
}

#[tokio::test]
async fn canvasctl_numeric_dependency_names_stay_task_keys() {
    let server = ControlServer::start().await;
    async fn propose(server: &ControlServer, args: &[&str]) -> i64 {
        let output = server.ctl(args, None).await;
        assert!(
            output.status.success(),
            "propose failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout)
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse::<i64>()
            .unwrap()
    }

    // Seed id 1, then create a task whose caller-owned key is also "1".
    let seeded_id = propose(&server, &["task", "propose", "--title", "seed"]).await;
    let numeric_key_id = propose(
        &server,
        &["task", "propose", "--title", "numeric key", "--key", "1"],
    )
    .await;
    assert!(numeric_key_id > seeded_id);
    let child_id = propose(
        &server,
        &[
            "task",
            "propose",
            "--title",
            "numeric key child",
            "--depends",
            "1",
        ],
    )
    .await;
    let child = server
        .orchestrator
        .store
        .plan_task_detail(child_id)
        .unwrap()
        .unwrap();
    assert_eq!(child.task.depends_on, vec![numeric_key_id]);

    let explicit_id_child = propose(
        &server,
        &[
            "task",
            "propose",
            "--title",
            "explicit id child",
            "--depends",
            &format!("id:{seeded_id}"),
        ],
    )
    .await;
    let child = server
        .orchestrator
        .store
        .plan_task_detail(explicit_id_child)
        .unwrap()
        .unwrap();
    assert_eq!(child.task.depends_on, vec![seeded_id]);
}

#[tokio::test]
async fn canvasctl_export_with_events_survives_large_graphs() {
    let server = ControlServer::start().await;
    for chunk in 0..2 {
        let start = chunk * 100;
        let end = if chunk == 0 { 100 } else { 130 };
        let drafts = (start..end)
            .map(|index| {
                serde_json::json!({
                    "title": format!("bulk task {index}"),
                    "task_key": format!("bulk-{index}"),
                })
            })
            .collect::<Vec<_>>();
        let output = server
            .ctl(
                &[
                    "task",
                    "batch",
                    "--json",
                    &serde_json::to_string(&drafts).unwrap(),
                ],
                None,
            )
            .await;
        assert!(
            output.status.success(),
            "batch failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    let export_path = server._repo.path().join("bulk-plan.json");
    let exported = server
        .ctl(
            &[
                "task",
                "export",
                "--events",
                "--file",
                &export_path.to_string_lossy(),
            ],
            None,
        )
        .await;
    assert!(
        exported.status.success(),
        "large event export failed: {}",
        String::from_utf8_lossy(&exported.stderr)
    );
    let exported_json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&export_path).unwrap()).unwrap();
    let tasks = exported_json["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 130);
    assert!(tasks.iter().all(|task| {
        task["events"]
            .as_array()
            .is_some_and(|events| events.iter().any(|event| event["kind"] == "created"))
    }));
}

#[tokio::test]
async fn plan_task_replies_and_events_stay_inside_agent_scope() {
    use futures_util::{SinkExt, StreamExt};

    let server = ControlServer::start().await;
    server
        .orchestrator
        .store
        .workspace_created("ws-scope", "Scoped", ".", Some("main"))
        .unwrap();
    for (id, workspace) in [("agent-a", Some("ws-scope")), ("agent-b", None)] {
        server
            .orchestrator
            .store
            .agent_spawned(id, id, "bash", ".", workspace, "auto", Some("main"), None)
            .unwrap();
    }
    let token_a = server.auth.issue_agent_token("agent-a");
    let token_b = server.auth.issue_agent_token("agent-b");
    let connect = |token: String| async move {
        let (mut ws, _) = tokio_tungstenite::connect_async(format!(
            "ws://127.0.0.1:{}/ws?token={token}",
            server.port
        ))
        .await
        .unwrap();
        let snapshot = wait_for(&mut ws, |v| v["type"] == "snapshot").await;
        (ws, snapshot)
    };
    let (mut ws_a, _) = connect(token_a).await;
    let (mut ws_b, _) = connect(token_b).await;

    let proposed = server
        .ctl(
            &[
                "task",
                "propose",
                "--title",
                "workspace secret instructions",
                "--workspace",
                "ws-scope",
            ],
            None,
        )
        .await;
    assert!(
        proposed.status.success(),
        "propose failed: {}",
        String::from_utf8_lossy(&proposed.stderr)
    );

    let visible = wait_for(&mut ws_a, |v| {
        v["type"] == "plan_tasks_changed"
            && v["tasks"].as_array().is_some_and(|tasks| {
                tasks
                    .iter()
                    .any(|task| task["title"] == "workspace secret instructions")
            })
    })
    .await;
    assert_eq!(visible["type"], "plan_tasks_changed");

    let leaked = tokio::time::timeout(Duration::from_millis(300), ws_b.next()).await;
    assert!(
        leaked.is_err(),
        "out-of-scope agent received a plan task frame: {leaked:?}"
    );

    let (mut ws_b_reconnected, snapshot) = connect(server.auth.issue_agent_token("agent-b")).await;
    assert!(
        !snapshot["plan_tasks"].as_array().is_some_and(|tasks| {
            tasks
                .iter()
                .any(|task| task["title"] == "workspace secret instructions")
        }),
        "out-of-scope task appeared in agent snapshot: {snapshot}"
    );

    for (ws, request_id, expect_visible) in [
        (&mut ws_a, "agent-list-a", true),
        (&mut ws_b_reconnected, "agent-list-b", false),
    ] {
        ws.send(tokio_tungstenite::tungstenite::Message::text(
            serde_json::json!({
                "cmd":"plan_tasks",
                "request_id":request_id,
                "action":{"op":"list","board_id":"main"}
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let reply = wait_for(ws, |v| {
            v["type"] == "plan_tasks" && v["request_id"] == request_id
        })
        .await;
        let visible_in_reply = reply["data"]["tasks"].as_array().is_some_and(|tasks| {
            tasks
                .iter()
                .any(|task| task["title"] == "workspace secret instructions")
        });
        assert_eq!(
            visible_in_reply, expect_visible,
            "direct list reply crossed the agent scope: {reply}"
        );
    }
}

#[tokio::test]
async fn agent_control_cannot_move_boards_or_spawn_across_boards() {
    use futures_util::SinkExt;
    let server = ControlServer::start().await;
    server
        .orchestrator
        .store
        .agent_spawned(
            "agent-1",
            "parent",
            "bash",
            ".",
            None,
            "auto",
            Some("main"),
            None,
        )
        .unwrap();
    let token = server.auth.issue_agent_token("agent-1");
    let (mut ws, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{}/ws?token={token}",
        server.port
    ))
    .await
    .unwrap();
    let _snapshot = wait_for(&mut ws, |v| v["type"] == "snapshot").await;

    ws.send(tokio_tungstenite::tungstenite::Message::text(
        serde_json::json!({
            "cmd":"move_to_board",
            "node_id":"agent-1",
            "board_id":"other"
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let error = wait_for(&mut ws, |v| {
        v["type"] == "error"
            && v["message"]
                .as_str()
                .is_some_and(|message| message.contains("operator identity"))
    })
    .await;
    assert_eq!(error["type"], "error");
    assert_eq!(
        server
            .orchestrator
            .store
            .agent_board("agent-1")
            .unwrap()
            .as_deref(),
        Some("main")
    );

    ws.send(tokio_tungstenite::tungstenite::Message::text(
        serde_json::json!({
            "cmd":"spawn_agent",
            "name":"cross-board-child",
            "command":"bash",
            "cwd":".",
            "workspace_id":null,
            "permission":"auto",
            "board_id":"other",
            "account_id":null,
            "initial_input":null,
            "bot_task_id":null
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let error = wait_for(&mut ws, |v| {
        v["type"] == "error"
            && v["message"]
                .as_str()
                .is_some_and(|message| message.contains("spawn board"))
    })
    .await;
    assert_eq!(error["type"], "error");
    assert_eq!(
        server.orchestrator.store.agents_snapshot().unwrap().len(),
        1
    );
}

#[tokio::test]
async fn agent_spawn_cannot_claim_a_bot_reservation() {
    use canvasd::store::bots::{Bot, BotAction};
    use futures_util::SinkExt;
    let server = ControlServer::start().await;
    server
        .orchestrator
        .store
        .agent_spawned(
            "agent-1",
            "parent",
            "bash",
            ".",
            None,
            "auto",
            Some("main"),
            None,
        )
        .unwrap();
    let bot = Bot {
        skin: None,
        id: "11111111-1111-4111-8111-111111111111".into(),
        name: "Scout".into(),
        workspace: "".into(),
        cli: "claude".into(),
        instructions: "inspect the repository".into(),
        memory: "".into(),
        paused: false,
        minutes: 0,
        avatar: "".into(),
        memory_off: false,
        account_id: None,
        model: None,
    };
    server
        .orchestrator
        .store
        .bot_action("main", BotAction::Save { bot: bot.clone() })
        .unwrap();
    server
        .orchestrator
        .store
        .bot_action(
            "main",
            BotAction::Reserve {
                bot,
                ticket: None,
                task_id: "panel-task-native-test".into(),
                run: "Task Scout".into(),
            },
        )
        .unwrap();

    let token = server.auth.issue_agent_token("agent-1");
    let (mut ws, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{}/ws?token={token}",
        server.port
    ))
    .await
    .unwrap();
    let _snapshot = wait_for(&mut ws, |v| v["type"] == "snapshot").await;
    ws.send(tokio_tungstenite::tungstenite::Message::text(
        serde_json::json!({
            "cmd":"spawn_agent",
            "name":"Task Scout",
            "command":"claude",
            "cwd":".",
            "workspace_id":null,
            "permission":"supervised",
            "board_id":"main",
            "account_id":null,
            "initial_input":null,
            "bot_task_id":"panel-task-native-test"
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let deadline = Instant::now() + Duration::from_secs(5);
    let child = loop {
        if let Some(row) = server
            .orchestrator
            .store
            .agents_snapshot()
            .unwrap()
            .into_iter()
            .find(|row| row.0 != "agent-1")
        {
            break row.0;
        }
        assert!(Instant::now() < deadline, "agent spawn row never appeared");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert!(
        !server.orchestrator.store.bot_run_has_agent(&child).unwrap(),
        "agent-authenticated spawn claimed the bot reservation"
    );
}

#[tokio::test]
async fn operator_atomic_bot_launch_reserves_and_links_without_a_prior_rpc() {
    use canvasd::store::bots::{Bot, BotAction};
    use futures_util::SinkExt;

    let server = ControlServer::start().await;
    let bot = Bot {
        skin: None,
        id: "7944d995-c21c-4291-9e42-56d102880301".into(),
        name: "Native Atomic Scout".into(),
        workspace: "".into(),
        cli: "claude".into(),
        instructions: "inspect the repository".into(),
        memory: "".into(),
        paused: false,
        minutes: 0,
        avatar: "".into(),
        memory_off: false,
        account_id: None,
        model: None,
    };
    server
        .orchestrator
        .store
        .bot_action("main", BotAction::Save { bot: bot.clone() })
        .unwrap();

    let (mut ws, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{}/ws?token={}",
        server.port, server.token
    ))
    .await
    .unwrap();
    let _snapshot = wait_for(&mut ws, |v| v["type"] == "snapshot").await;
    ws.send(tokio_tungstenite::tungstenite::Message::text(
        serde_json::json!({
            "cmd":"spawn_agent",
            "name":"Task native-atomic-scout",
            "command":"bash",
            "cwd":".",
            "workspace_id":null,
            "permission":"supervised",
            "board_id":"main",
            "account_id":null,
            "initial_input":null,
            "bot_task_id":"panel-task-native-atomic",
            "bot":bot,
            "bot_ticket":null
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let deadline = Instant::now() + Duration::from_secs(5);
    let child = loop {
        if let Some(row) = server
            .orchestrator
            .store
            .agents_snapshot()
            .unwrap()
            .into_iter()
            .find(|row| row.1 == "Task native-atomic-scout")
        {
            break row.0;
        }
        assert!(
            Instant::now() < deadline,
            "atomic bot spawn row never appeared"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert!(server.orchestrator.store.bot_run_has_agent(&child).unwrap());
    let data = server
        .orchestrator
        .store
        .bot_action("main", BotAction::List)
        .unwrap();
    let run = data
        .runs
        .iter()
        .find(|run| run.task_id == "panel-task-native-atomic")
        .expect("atomic launch should create exactly one execution row");
    assert_eq!(run.state, "started");
    assert_eq!(run.agent_id.as_deref(), Some(child.as_str()));
}

#[tokio::test]
async fn replaced_agent_token_cannot_keep_using_an_open_socket() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{protocol::frame::coding::CloseCode, Message};
    let server = ControlServer::start().await;
    server
        .orchestrator
        .store
        .agent_spawned(
            "agent-1",
            "parent",
            "bash",
            ".",
            None,
            "auto",
            Some("main"),
            None,
        )
        .unwrap();
    let token = server.auth.issue_agent_token("agent-1");
    let (mut ws, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{}/ws?token={token}",
        server.port
    ))
    .await
    .unwrap();
    let _snapshot = wait_for(&mut ws, |v| v["type"] == "snapshot").await;

    let _replacement = server.auth.issue_agent_token("agent-1");
    ws.send(Message::Text(
        serde_json::json!({
            "cmd":"artifact_create",
            "board_id":"main",
            "agent_id":"agent-1",
            "kind":"report",
            "title":"stale token artifact",
            "path":null,
            "text":"must not persist"
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let close_code = tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(Ok(message)) = ws.next().await {
            if let Message::Close(Some(frame)) = message {
                return Some(frame.code);
            }
        }
        None
    })
    .await
    .expect("replaced credential should close promptly");
    assert_eq!(close_code, Some(CloseCode::Policy));
    assert!(server
        .orchestrator
        .store
        .artifacts_snapshot()
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn exited_agent_token_is_revoked_by_the_native_runtime() {
    let server = ControlServer::start().await;
    let shell = if cfg!(windows) { "cmd" } else { "bash" };
    let spawned = server
        .ctl(
            &[
                "spawn",
                "--name",
                "revoke-on-exit",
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
    let token = server.auth.issue_agent_token(&agent);
    assert!(server.auth.identity(&token).is_some());

    let _ = server.orchestrator.confirm_destructive(&agent, "kill");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let exited = server
            .orchestrator
            .store
            .agent_record(&agent)
            .unwrap()
            .is_some_and(|row| row.4 == "exited");
        if exited && server.auth.identity(&token).is_none() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "exited agent credential remained valid"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn paused_agent_token_is_revoked_when_its_pty_exits() {
    let server = ControlServer::start().await;
    let spawned = server
        .ctl(
            &[
                "spawn",
                "--name",
                "paused-revoke-on-exit",
                "--cmd",
                "bash",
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
    assert_eq!(
        server
            .orchestrator
            .agents
            .suspend_many(std::slice::from_ref(&agent))
            .unwrap(),
        1
    );
    let token = server.auth.issue_agent_token(&agent);
    assert!(server.auth.identity(&token).is_some());

    let _ = server.orchestrator.confirm_destructive(&agent, "kill");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let exited = server
            .orchestrator
            .store
            .agent_record(&agent)
            .unwrap()
            .is_some_and(|row| row.4 == "exited");
        if exited && server.auth.identity(&token).is_none() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "paused agent credential remained valid after PTY exit"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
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

#[tokio::test]
async fn canvasctl_thread_show_and_clear_are_operator_only_and_explicit() {
    let server = ControlServer::start().await;
    server
        .orchestrator
        .store
        .agent_spawned(
            "thread-agent",
            "Thread Agent",
            "bash",
            ".canvas-worktrees/thread-agent",
            None,
            "auto",
            None,
            None,
        )
        .unwrap();
    server
        .orchestrator
        .store
        .reserve_coordinator_input("thread-req-1", "thread-agent", "main")
        .unwrap();
    server
        .orchestrator
        .store
        .finish_coordinator_input_with_thread(
            "thread-agent",
            "thread-req-1",
            b"inspect the workspace\r",
            "written",
            None,
            "terminal_pty",
        )
        .unwrap();

    let show = server.ctl(&["thread", "show", "thread-agent"], None).await;
    assert!(
        show.status.success(),
        "thread show failed: {}",
        String::from_utf8_lossy(&show.stderr)
    );
    let stdout = String::from_utf8_lossy(&show.stdout);
    assert!(stdout.contains("thread-thread-agent"), "{stdout}");
    assert!(stdout.contains("operator_input"), "{stdout}");
    assert!(stdout.contains("inspect the workspace"), "{stdout}");
    assert!(stdout.contains("delivery_receipt"), "{stdout}");

    let agent_token = server.auth.issue_agent_token("thread-agent");
    let denied = server
        .ctl_with_token(
            &["thread", "show", "thread-agent"],
            Some("thread-agent"),
            &agent_token,
        )
        .await;
    assert!(!denied.status.success());
    assert!(
        String::from_utf8_lossy(&denied.stderr).contains("operator identity"),
        "{}",
        String::from_utf8_lossy(&denied.stderr)
    );

    let missing_confirmation = server.ctl(&["thread", "clear", "thread-agent"], None).await;
    assert!(!missing_confirmation.status.success());
    assert!(
        String::from_utf8_lossy(&missing_confirmation.stderr).contains("--yes"),
        "{}",
        String::from_utf8_lossy(&missing_confirmation.stderr)
    );

    let clear = server
        .ctl(&["thread", "clear", "thread-agent", "--yes"], None)
        .await;
    assert!(
        clear.status.success(),
        "thread clear failed: {}",
        String::from_utf8_lossy(&clear.stderr)
    );
    assert!(String::from_utf8_lossy(&clear.stdout).contains("cleared 2 events"));
    let empty = server.ctl(&["thread", "show", "thread-agent"], None).await;
    assert!(empty.status.success());
    let empty_stdout = String::from_utf8_lossy(&empty.stdout);
    assert!(
        empty_stdout.contains("thread-thread-agent"),
        "{empty_stdout}"
    );
    assert!(!empty_stdout.contains("operator_input"), "{empty_stdout}");
}
