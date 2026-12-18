//! canvasctl client implementation as a library.
//!
//! The standalone `canvasctl` binary is a thin wrapper around this module.
//! Keeping the client here lets the native shell re-enter the same CLI when
//! its generated shim invokes the app executable with `--canvasctl`, so agents
//! get byte-identical behavior whether the board is owned by canvasd or by
//! the desktop app.

use anyhow::{bail, ensure, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::io::Write;
use std::path::Path;
use std::time::Duration;
use tokio_tungstenite::{connect_async, tungstenite::Message};

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn flags(args: &[String], name: &str) -> Vec<String> {
    args.iter()
        .enumerate()
        .filter(|(_, arg)| arg.as_str() == name)
        .filter_map(|(index, _)| args.get(index + 1).cloned())
        .collect()
}

fn canonical_evidence_path(value: &str) -> Result<String> {
    let path = Path::new(value);
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let canonical = std::fs::canonicalize(&absolute)
        .with_context(|| format!("cannot read evidence file {}", path.display()))?;
    ensure!(
        canonical.is_file(),
        "evidence path {} is not a file",
        path.display()
    );
    Ok(canonical.to_string_lossy().to_string())
}

fn evidence_paths(args: &[String], name: &str) -> Result<Vec<String>> {
    let mut paths = Vec::new();
    for value in flags(args, name) {
        for part in value
            .split(',')
            .map(str::trim)
            .filter(|part| !part.is_empty())
        {
            paths.push(canonical_evidence_path(part)?);
        }
    }
    Ok(paths)
}

fn usage() -> ! {
    eprintln!(
        "canvasctl — drive this canvas\n\
         \n  agents                          list agents\n\
           boards                          list boards\n\
           spawn  --name N --cmd C [--cwd .] [--workspace W] [--board B]\n\
           delegate --name N --cli C --task T [--cwd .] [--workspace W] [--permission P]
           artifact --kind K --title T [--path P] [--text T]\n\
           task status|ready [--board B] [--state S]\n\
           task show ID\n\
           task propose --title T [--brief B] [--key K] [--depends id:1,key] [--autonomy A]\n\
           task batch --file F|--json JSON [--board B]\n\
           task start ID | task note ID --text T | task ask ID --question Q [--wait]\n\
           task answer ID --text T | task finish ID --summary S [--attach image.png]\n\
           task attach ID --kind K --title T [--path P] [--text T]\n\
           task set-state ID --state S [--reason R]\n\
           task set-autonomy ID --autonomy A\n\
           task deps ID (--depends id:1,key [--add] | --clear)\n\
           task export [--file F] [--events] [--board B]  export the visible plan as canonical JSON\n\
           thread show AGENT [--after N] [--limit N] [--thread ID]  read durable conversation events\n\
           thread clear AGENT --yes                    explicitly erase all of the agent's thread events\n\
           acp probe --cmd \"gemini --acp\" [--cwd .] [--prompt T] [--restore new|load|resume|auto]\n\
                  [--session-id ID] [--permission reject|allow-once|allow-always] [--timeout N]\n\
           init [--dir .] [--force]  install the portable agent skill files\n\
           slack post --channel C --text T [--connector ID]\n\
           restore-database REPO_ROOT SNAPSHOT  restore SQLite while Canvas and canvasd are closed\n\
           export-backup REPO_ROOT PACKAGE.tar  save board records and terminal transcripts\n\
           restore-backup REPO_ROOT PACKAGE.tar  restore into a separate workspace"
    );
    std::process::exit(2);
}

fn local_backup_paths<'a>(args: &'a [String], usage: &str) -> Result<(&'a Path, &'a Path)> {
    let [repo, file] = args else {
        bail!("{usage}");
    };
    if [repo, file]
        .iter()
        .any(|path| path.is_empty() || path.starts_with('-'))
    {
        bail!("{usage}");
    }
    Ok((Path::new(repo), Path::new(file)))
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect() -> Result<Ws> {
    // The state file (refreshed by the daemon on every boot) wins over env:
    // a shell reattached after a daemon restart carries the dead launch
    // token, while the file always holds the live one.
    let (port, token) = if let Ok(path) = std::env::var("CANVAS_STATE_FILE") {
        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("cannot read CANVAS_STATE_FILE {path}"))?;
        let v: Value = serde_json::from_str(&text).context("invalid CANVAS_STATE_FILE")?;
        (
            v["port"]
                .as_u64()
                .map(|p| p.to_string())
                .context("CANVAS_STATE_FILE missing port")?,
            v["token"]
                .as_str()
                .context("CANVAS_STATE_FILE missing token")?
                .to_string(),
        )
    } else {
        (
            std::env::var("CANVAS_PORT")
                .context("CANVAS_PORT not set (not inside a canvas PTY?)")?,
            std::env::var("CANVAS_TOKEN").context("CANVAS_TOKEN not set")?,
        )
    };
    let url = format!("ws://127.0.0.1:{port}/ws");
    let (mut ws, _) = connect_async(url)
        .await
        .context("cannot reach the canvas control socket")?;
    ws.send(Message::Text(
        serde_json::json!({"cmd": "authenticate", "token": token})
            .to_string()
            .into(),
    ))
    .await
    .context("cannot authenticate the canvas control socket")?;
    Ok(ws)
}

/// Read frames until `pred` matches a text JSON message (skips binary PTY
/// frames), with an overall timeout.
async fn wait_for(
    ws: &mut (impl StreamExt<Item = std::result::Result<Message, tokio_tungstenite::tungstenite::Error>>
              + Unpin),
    timeout: Duration,
    pred: impl Fn(&Value) -> bool,
) -> Result<Value> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            bail!("timeout waiting for control reply");
        }
        match tokio::time::timeout(left, ws.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                let v: Value = serde_json::from_str(&t).unwrap_or(Value::Null);
                if v.get("type").and_then(|t| t.as_str()) == Some("error") {
                    bail!("control error: {}", v["message"].as_str().unwrap_or("?"));
                }
                if pred(&v) {
                    return Ok(v);
                }
            }
            Ok(Some(Ok(_))) => {}
            Ok(Some(Err(e))) => bail!("ws error: {e}"),
            Ok(None) => bail!("control socket closed"),
            Err(_) => bail!("timeout waiting for control reply"),
        }
    }
}

fn control_request_id(prefix: &str) -> String {
    format!(
        "{prefix}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|time| time.as_nanos())
            .unwrap_or_default()
    )
}

async fn connect_ready_with_snapshot() -> Result<(Ws, Value)> {
    let mut ws = connect().await?;
    let snapshot = wait_for(&mut ws, Duration::from_secs(10), |v| {
        v["type"] == "snapshot"
    })
    .await?;
    Ok((ws, snapshot))
}

fn task_board_from_snapshot(snapshot: &Value) -> Option<String> {
    let agent_id = std::env::var("CANVAS_AGENT_ID").ok()?;
    snapshot["agents"]
        .as_array()?
        .iter()
        .find(|agent| agent["agent_id"].as_str() == Some(agent_id.as_str()))
        .map(|agent| agent["board_id"].as_str().unwrap_or("main").to_string())
}

async fn plan_task_roundtrip(ws: &mut Ws, action: Value) -> Result<Value> {
    let request_id = control_request_id("plan-task");
    ws.send(Message::text(
        json!({
            "cmd": "plan_tasks",
            "request_id": request_id,
            "action": action,
        })
        .to_string(),
    ))
    .await?;
    let expected = request_id.clone();
    let reply = wait_for(ws, Duration::from_secs(30), move |v| {
        v["type"] == "plan_tasks" && v["request_id"] == expected
    })
    .await?;
    if let Some(error) = reply["error"].as_str().filter(|error| !error.is_empty()) {
        bail!(error.to_string());
    }
    Ok(reply["data"].clone())
}

fn has_flag(args: &[String], name: &str) -> bool {
    args.iter().any(|arg| arg == name)
}

fn positional_task_id(args: &[String]) -> Result<i64> {
    args.first()
        .filter(|value| !value.starts_with('-'))
        .ok_or_else(|| anyhow::anyhow!("task id is required"))?
        .parse::<i64>()
        .context("task id must be numeric")
}

fn dependency_cli_ref(part: &str) -> Result<Value> {
    if let Some(id) = part.strip_prefix("id:") {
        return Ok(Value::from(
            id.parse::<i64>()
                .context("numeric dependency ids use 'id:N'")?,
        ));
    }
    Ok(Value::from(
        part.strip_prefix("key:").unwrap_or(part).to_string(),
    ))
}

const PLAN_SKILL_MD: &str = r#"---
name: agent-canvas
description: Operate the Agent Canvas Plan-DAG from inside a workspace using canvasctl.
---

# Agent Canvas Plan-DAG

Use `canvasctl task` to coordinate durable work with the operator and other agents. SQLite inside the running Canvas daemon is the source of truth. Never edit exported plan JSON by hand and never treat it as a parallel database.

## Operating loop

1. Inspect the graph with `canvasctl task status` or claimable work with `canvasctl task ready`.
2. Read one task before changing it: `canvasctl task show ID`.
3. Claim a ready task with `canvasctl task start ID`.
4. Leave durable progress with `canvasctl task note ID --text "progress"`.
5. If a product, architecture or scope decision belongs to a human, run `canvasctl task ask ID --question "question" --wait`. Do not treat shell command approvals as answers to product questions.
6. Finish only when the deliverable is real: `canvasctl task finish ID --summary "what changed, validation, remaining risk"`. Include visual proof when useful with `--attach evidence.png`; repeat the flag or comma-separate paths for several captures.
7. Attach evidence without finishing when useful: `canvasctl task attach ID --kind screenshot --title "evidence" --path evidence.png`. Image evidence is copied into the board database, so it survives worktree cleanup.

## Proposing work

Use keys for idempotent automation. Keys and dependencies are scope-local: workspace tasks can reference only tasks in the same workspace, and board-local tasks can reference only board-local tasks.

```sh
canvasctl task propose --title "Implement X" --brief "acceptance criteria" --key implement-x
canvasctl task propose --title "Validate X" --depends implement-x --key validate-x
```

For several tasks use `canvasctl task batch --file plan.json`, where `plan.json` is an array of draft objects such as:

```json
[
  {"title":"Implement X","brief":"acceptance criteria","task_key":"implement-x","depends_on":[],"priority":0,"autonomy":"review"},
  {"title":"Validate X","brief":"run validation","task_key":"validate-x","depends_on":["implement-x"],"priority":0,"autonomy":"review"}
]
```

Numeric dependency ids use the explicit `id:N` CLI form because numeric strings are valid task keys: `--depends id:12,other-key`. Operators can repair graph edges with `canvasctl task deps ID --depends implement-x,id:12`, add edges without replacing concurrent edits using `--add`, or clear them with `--clear`; agents cannot self-edit dependencies.

## Rules

- Agents may propose review-gated follow-ups, claim ready work, and mutate only tasks assigned to them.
- Operators make review, rejection, answer and autonomy decisions. Do not try to self-approve with `set-state`, `answer`, or non-default autonomy.
- `finish` does not bypass command approvals, connectors, publication, push/PR or automation deny policies.
- YOLO and stop-before chains skip only intermediate deliverable reviews; explicit checkpoints still return to human review, and stop-before tasks wait for operator approval.
- Keep notes factual and concise. Include the exact validation command and result in the finish summary.
- If a task is sent back or rejected, read the events with `task show` before retrying.

## Export

`canvasctl task export --file canvas-plan.json` writes a deterministic, git-friendly snapshot of the caller-visible plan. It is derived state for review or committing alongside a change. Do not edit it to mutate the plan; use `canvasctl task` commands instead.
"#;

fn copy_present(
    object: &serde_json::Map<String, Value>,
    key: &str,
    out: &mut serde_json::Map<String, Value>,
) {
    if let Some(value) = object.get(key).filter(|value| !value.is_null()) {
        out.insert(key.to_string(), value.clone());
    }
}

fn sorted_array(values: Option<&Vec<Value>>, numeric: bool) -> Vec<Value> {
    let mut values = values.cloned().unwrap_or_default();
    values.sort_by(|left, right| {
        if numeric {
            left.as_i64()
                .unwrap_or_default()
                .cmp(&right.as_i64().unwrap_or_default())
        } else {
            left.as_str()
                .unwrap_or_default()
                .cmp(right.as_str().unwrap_or_default())
        }
    });
    values
}

fn canonical_plan_task(task: &Value, events: Option<Vec<Value>>) -> Value {
    let mut out = serde_json::Map::new();
    let Some(object) = task.as_object() else {
        return Value::Null;
    };
    for key in [
        "id",
        "task_key",
        "title",
        "brief",
        "state",
        "autonomy",
        "priority",
        "workspace_id",
        "agent_id",
        "pending_question",
        "finish_summary",
        "rejected_reason",
        "created_by",
        "created_at",
        "updated_at",
        "started_at",
        "finished_at",
    ] {
        copy_present(object, key, &mut out);
    }
    out.insert(
        "depends_on".into(),
        Value::Array(sorted_array(
            object.get("depends_on").and_then(Value::as_array),
            true,
        )),
    );
    out.insert(
        "artifact_ids".into(),
        Value::Array(sorted_array(
            object.get("artifact_ids").and_then(Value::as_array),
            false,
        )),
    );
    if let Some(events) = events {
        let mut events = events;
        events.sort_by_key(|event| event["id"].as_i64().unwrap_or_default());
        let events = events
            .iter()
            .map(|event| {
                let mut exported = serde_json::Map::new();
                if let Some(object) = event.as_object() {
                    for key in ["id", "kind", "actor", "body", "created_at"] {
                        copy_present(object, key, &mut exported);
                    }
                }
                Value::Object(exported)
            })
            .collect::<Vec<_>>();
        out.insert("events".into(), Value::Array(events));
    }
    Value::Object(out)
}

fn canonical_plan_export(board_id: &str, tasks: Vec<Value>) -> Value {
    let mut tasks = tasks;
    tasks.sort_by_key(|task| task["id"].as_i64().unwrap_or_default());
    json!({
        "kind": "agent-canvas-plan-export",
        "version": 1,
        "board_id": board_id,
        "tasks": tasks,
    })
}

fn write_text_atomic(path: &Path, text: &str) -> Result<()> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    temporary.write_all(text.as_bytes())?;
    temporary
        .persist(path)
        .map_err(|error| anyhow::anyhow!(error.error))
        .with_context(|| format!("cannot write {}", path.display()))?;
    Ok(())
}

fn skill_path_without_symlinks(root: &Path, relative: &str) -> Result<std::path::PathBuf> {
    let mut current = root.to_path_buf();
    for component in Path::new(relative).components() {
        current.push(component.as_os_str());
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                bail!(
                    "{} is a symlink; refusing to install the skill outside the project",
                    current.display()
                );
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(error) => {
                return Err(error).with_context(|| format!("cannot inspect {}", current.display()))
            }
        }
    }
    Ok(root.join(relative))
}

fn install_plan_skill(root: &Path, force: bool) -> Result<Vec<std::path::PathBuf>> {
    let mut installed = Vec::new();
    for relative in [
        ".agents/skills/agent-canvas/SKILL.md",
        ".claude/skills/agent-canvas/SKILL.md",
    ] {
        let path = skill_path_without_symlinks(root, relative)?;
        if path.exists() {
            let existing = std::fs::read_to_string(&path)
                .with_context(|| format!("cannot read {}", path.display()))?;
            if existing == PLAN_SKILL_MD {
                continue;
            }
            if !force {
                bail!(
                    "{} already exists; rerun with --force to replace it",
                    path.display()
                );
            }
        }
        write_text_atomic(&path, PLAN_SKILL_MD)?;
        installed.push(path);
    }
    Ok(installed)
}

fn print_task_summary(task: &Value) {
    let blocked = task["blocked_by"].as_array().cloned().unwrap_or_default();
    let blocked = blocked
        .iter()
        .filter_map(Value::as_i64)
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(",");
    println!(
        "{}\t{}\t{}\t{}\t{}",
        task["id"].as_i64().unwrap_or_default(),
        task["state"].as_str().unwrap_or(""),
        if task["ready"].as_bool() == Some(true) {
            "ready"
        } else {
            "-"
        },
        if blocked.is_empty() {
            "-".into()
        } else {
            blocked
        },
        task["title"].as_str().unwrap_or("")
    );
}

/// Run one canvasctl invocation. `args` excludes argv[0]: the first item is
/// the subcommand (`agents`, `spawn`, …).
pub async fn run(args: Vec<String>) -> Result<()> {
    let sub = args.first().map(|s| s.as_str()).unwrap_or_else(|| usage());
    let rest: &[String] = if args.len() > 1 { &args[1..] } else { &[] };

    match sub {
        "init" => {
            let root = flag(rest, "--dir").unwrap_or_else(|| ".".into());
            let installed = install_plan_skill(Path::new(&root), has_flag(rest, "--force"))?;
            if installed.is_empty() {
                println!("agent skill files are already up to date");
            } else {
                for path in installed {
                    println!("installed {}", path.display());
                }
            }
        }
        "restore-database" => {
            let (repo_root, snapshot) =
                local_backup_paths(rest, "usage: canvasctl restore-database REPO_ROOT SNAPSHOT")?;
            let previous = crate::store::Store::restore_database_snapshot(repo_root, snapshot)
                .with_context(|| {
                    format!(
                        "could not restore the Canvas database in {}",
                        repo_root.display()
                    )
                })?;
            println!("Restored the Canvas database in {}.", repo_root.display());
            if let Some(path) = previous {
                println!("Previous database snapshot: {}", path.display());
            }
        }
        "export-backup" => {
            let (repo_root, package) =
                local_backup_paths(rest, "usage: canvasctl export-backup REPO_ROOT PACKAGE.tar")?;
            let transcripts =
                crate::backup_package::export(repo_root, package).with_context(|| {
                    format!(
                        "could not export the Canvas backup to {}",
                        package.display()
                    )
                })?;
            println!(
                "Saved the Canvas database and {transcripts} terminal transcripts to {}.",
                package.display()
            );
        }
        "restore-backup" => {
            let (repo_root, package) = local_backup_paths(
                rest,
                "usage: canvasctl restore-backup REPO_ROOT PACKAGE.tar",
            )?;
            let transcripts =
                crate::backup_package::restore(repo_root, package).with_context(|| {
                    format!(
                        "could not restore the Canvas backup in {}",
                        repo_root.display()
                    )
                })?;
            println!(
                "Restored the Canvas database and {transcripts} terminal transcripts in {}.",
                repo_root.display()
            );
        }
        "thread" => {
            let action = rest.first().map(String::as_str).unwrap_or_else(|| usage());
            let agent_id = rest.get(1).map(String::as_str).unwrap_or_else(|| usage());
            ensure!(
                !agent_id.is_empty() && !agent_id.starts_with('-'),
                "usage: canvasctl thread show|clear AGENT"
            );
            let mut ws = connect().await?;
            match action {
                "show" => {
                    let after = flag(rest, "--after")
                        .map(|value| value.parse::<i64>())
                        .transpose()
                        .context("--after must be a sequence number")?
                        .unwrap_or(0);
                    let limit = flag(rest, "--limit")
                        .map(|value| value.parse::<usize>())
                        .transpose()
                        .context("--limit must be a positive count")?
                        .unwrap_or(200);
                    let request_id = control_request_id("thread-read");
                    ws.send(Message::text(
                        json!({
                            "cmd": "thread_events_read",
                            "request_id": request_id,
                            "agent_id": agent_id,
                            "after_seq": after,
                            "limit": limit,
                            "thread_id": flag(rest, "--thread"),
                        })
                        .to_string(),
                    ))
                    .await?;
                    let expected = request_id.clone();
                    let reply = wait_for(&mut ws, Duration::from_secs(10), move |v| {
                        v["type"] == "thread_events" && v["request_id"] == expected
                    })
                    .await?;
                    if let Some(error) = reply["error"].as_str() {
                        bail!("thread read failed: {error}");
                    }
                    let data = &reply["data"];
                    if let Some(thread) = data["thread"].as_object() {
                        println!(
                            "thread\t{}\t{}\t{}\t{}",
                            thread["thread_id"].as_str().unwrap_or(""),
                            thread["agent_id"].as_str().unwrap_or(""),
                            thread["board_id"].as_str().unwrap_or(""),
                            thread["provider"].as_str().unwrap_or("-"),
                        );
                    }
                    for event in data["events"].as_array().cloned().unwrap_or_default() {
                        println!(
                            "{}\t{}\t{}\t{}\t{}",
                            event["seq"].as_i64().unwrap_or_default(),
                            event["kind"].as_str().unwrap_or(""),
                            event["author"].as_str().unwrap_or(""),
                            event["request_id"].as_str().unwrap_or("-"),
                            event["body"].as_str().unwrap_or("").replace('\n', "\\n"),
                        );
                    }
                }
                "clear" => {
                    ensure!(
                        has_flag(rest, "--yes"),
                        "thread clear is destructive; pass --yes explicitly"
                    );
                    let request_id = control_request_id("thread-clear");
                    ws.send(Message::text(
                        json!({
                            "cmd": "thread_clear",
                            "request_id": request_id,
                            "agent_id": agent_id,
                        })
                        .to_string(),
                    ))
                    .await?;
                    let expected = request_id.clone();
                    let reply = wait_for(&mut ws, Duration::from_secs(10), move |v| {
                        v["type"] == "thread_cleared" && v["request_id"] == expected
                    })
                    .await?;
                    if let Some(error) = reply["error"].as_str() {
                        bail!("thread clear failed: {error}");
                    }
                    println!(
                        "cleared {} events from {}",
                        reply["deleted"].as_u64().unwrap_or_default(),
                        agent_id
                    );
                }
                _ => usage(),
            }
        }
        "acp" => {
            let action = rest.first().map(String::as_str).unwrap_or_else(|| usage());
            ensure!(
                action == "probe",
                "usage: canvasctl acp probe --cmd COMMAND"
            );
            let command = flag(rest, "--cmd").context("acp probe requires --cmd")?;
            let timeout_secs = flag(rest, "--timeout")
                .map(|value| value.parse::<u64>())
                .transpose()
                .context("--timeout must be seconds")?
                .unwrap_or(60);
            let report = crate::acp::probe_acp_agent(&crate::acp::AcpProbeOptions {
                command,
                cwd: Path::new(&flag(rest, "--cwd").unwrap_or_else(|| ".".into())).to_path_buf(),
                prompt: flag(rest, "--prompt"),
                restore: crate::acp::AcpRestoreMode::parse(
                    &flag(rest, "--restore").unwrap_or_else(|| "new".into()),
                )?,
                session_id: flag(rest, "--session-id"),
                permission: crate::acp::AcpPermissionPolicy::parse(
                    &flag(rest, "--permission").unwrap_or_else(|| "reject".into()),
                )?,
                timeout: Duration::from_secs(timeout_secs.max(1)),
            })
            .await?;
            println!("{}", serde_json::to_string_pretty(&report)?);
        }
        "agents" | "boards" => {
            let mut ws = connect().await?;
            let snap = wait_for(&mut ws, Duration::from_secs(10), |v| {
                v["type"] == "snapshot"
            })
            .await?;
            if sub == "agents" {
                for a in snap["agents"].as_array().cloned().unwrap_or_default() {
                    println!(
                        "{}\t{}\t{}\t{}",
                        a["agent_id"].as_str().unwrap_or(""),
                        a["status"].as_str().unwrap_or(""),
                        a["command"].as_str().unwrap_or(""),
                        a["name"].as_str().unwrap_or("")
                    );
                }
            } else {
                for b in snap["boards"].as_array().cloned().unwrap_or_default() {
                    println!(
                        "{}\t{}",
                        b["board_id"].as_str().unwrap_or(""),
                        b["name"].as_str().unwrap_or("")
                    );
                }
            }
        }
        "spawn" | "delegate" => {
            let is_delegate = sub == "delegate";
            let name = flag(rest, "--name").unwrap_or_else(|| "agent".into());
            let cmd_flag = if is_delegate { "--cli" } else { "--cmd" };
            // Default shell is platform-native: bash exists on every Unix
            // canvas targets; Windows gets cmd (bash only exists there as
            // an optional git-bash install).
            let default_shell = if cfg!(windows) { "cmd" } else { "bash" };
            let command = flag(rest, cmd_flag).unwrap_or_else(|| default_shell.into());
            let cwd = flag(rest, "--cwd").unwrap_or_else(|| ".".into());
            let mut msg = json!({
                "cmd": if is_delegate { "delegate" } else { "spawn_agent" },
                "name": name,
                "command": command,
                "cwd": cwd,
            });
            for (k, f) in [
                ("workspace_id", "--workspace"),
                ("permission", "--permission"),
                ("board_id", "--board"),
            ] {
                if let Some(v) = flag(rest, f) {
                    msg[k] = json!(v);
                }
            }
            if is_delegate {
                let task = flag(rest, "--task").context("--task is required")?;
                // canvasctl has no separate "brief vs input" surface: the
                // delegated task is both the edge description and the text
                // typed into the child once its CLI has booted.
                msg["initial_input"] = json!(&task);
                msg["task"] = json!(task);
                msg["from"] = json!(std::env::var("CANVAS_AGENT_ID")
                    .context("CANVAS_AGENT_ID not set — delegate must run inside an agent")?);
            }

            let mut ws = connect().await?;
            // Drain the snapshot first, then send.
            let _ = wait_for(&mut ws, Duration::from_secs(10), |v| {
                v["type"] == "snapshot"
            })
            .await?;
            ws.send(Message::text(msg.to_string())).await?;
            let reply = wait_for(&mut ws, Duration::from_secs(30), |v| {
                v["type"] == if is_delegate { "delegation" } else { "spawned" }
            })
            .await?;
            if is_delegate {
                println!(
                    "delegated {} -> {}",
                    reply["edge_id"].as_str().unwrap_or(""),
                    reply["to"].as_str().unwrap_or("")
                );
            } else {
                println!("spawned {}", reply["agent_id"].as_str().unwrap_or(""));
            }
        }
        "task" => {
            let action_name = rest.first().map(String::as_str).unwrap_or_else(|| usage());
            let args: &[String] = if rest.len() > 1 { &rest[1..] } else { &[] };
            let (mut ws, snapshot) = connect_ready_with_snapshot().await?;
            let board = flag(args, "--board").unwrap_or_else(|| {
                task_board_from_snapshot(&snapshot)
                    .or_else(|| std::env::var("CANVAS_BOARD_ID").ok())
                    .unwrap_or_else(|| "main".into())
            });
            if action_name == "export" {
                let include_events = has_flag(args, "--events");
                let data = plan_task_roundtrip(
                    &mut ws,
                    json!({
                        "op":"list",
                        "board_id":board,
                        "include_events":include_events,
                    }),
                )
                .await?;
                let mut exported_tasks = Vec::new();
                for task in data["tasks"].as_array().cloned().unwrap_or_default() {
                    let events = include_events
                        .then(|| task["events"].as_array().cloned().unwrap_or_default());
                    exported_tasks.push(canonical_plan_task(&task, events));
                }
                let export = canonical_plan_export(&board, exported_tasks);
                let mut text = serde_json::to_string_pretty(&export)?;
                text.push('\n');
                if let Some(file) = flag(args, "--file") {
                    write_text_atomic(Path::new(&file), &text)?;
                    println!(
                        "exported {} tasks to {file}",
                        export["tasks"].as_array().map_or(0, Vec::len)
                    );
                } else {
                    print!("{text}");
                }
                return Ok(());
            }
            let finish_attachments = if action_name == "finish" {
                evidence_paths(args, "--attach")?
            } else {
                Vec::new()
            };
            let action = match action_name {
                "status" => {
                    let mut action = json!({"op": "list", "board_id": board});
                    if let Some(state) = flag(args, "--state") {
                        action["state"] = json!(state);
                    }
                    action
                }
                "ready" => json!({"op": "ready", "board_id": board}),
                "show" => json!({"op": "show", "task_id": positional_task_id(args)?}),
                "propose" => {
                    let title = flag(args, "--title").context("--title is required")?;
                    let mut action = json!({
                        "op": "propose",
                        "board_id": board,
                        "title": title,
                        "brief": flag(args, "--brief").unwrap_or_default(),
                    });
                    if let Some(key) = flag(args, "--key") {
                        action["task_key"] = json!(key);
                    }
                    if let Some(depends) = flag(args, "--depends") {
                        action["depends_on"] = json!(depends
                            .split(',')
                            .map(str::trim)
                            .filter(|part| !part.is_empty())
                            .map(dependency_cli_ref)
                            .collect::<Result<Vec<_>>>()?);
                    }
                    if let Some(workspace) = flag(args, "--workspace") {
                        action["workspace_id"] = json!(workspace);
                    }
                    if let Some(priority) = flag(args, "--priority") {
                        action["priority"] = json!(priority
                            .parse::<i64>()
                            .context("--priority must be numeric")?);
                    }
                    if let Some(autonomy) = flag(args, "--autonomy") {
                        action["autonomy"] = json!(autonomy);
                    }
                    action
                }
                "batch" => {
                    let raw = if let Some(file) = flag(args, "--file") {
                        std::fs::read_to_string(&file)
                            .with_context(|| format!("cannot read task batch file {file}"))?
                    } else if let Some(json_text) = flag(args, "--json") {
                        json_text
                    } else {
                        bail!("task batch requires --file or --json");
                    };
                    let tasks: Value =
                        serde_json::from_str(&raw).context("invalid task batch JSON")?;
                    json!({"op": "batch", "board_id": board, "tasks": tasks})
                }
                "start" => {
                    let mut action = json!({"op": "start", "task_id": positional_task_id(args)?});
                    if let Some(agent) = flag(args, "--agent") {
                        action["agent_id"] = json!(agent);
                    }
                    action
                }
                "set-state" => {
                    let state = flag(args, "--state").context("--state is required")?;
                    let mut action = json!({
                        "op": "set_state",
                        "task_id": positional_task_id(args)?,
                        "state": state,
                    });
                    if let Some(reason) = flag(args, "--reason") {
                        action["reason"] = json!(reason);
                    }
                    action
                }
                "set-autonomy" => json!({
                    "op": "set_autonomy",
                    "task_id": positional_task_id(args)?,
                    "autonomy": flag(args, "--autonomy").context("--autonomy is required")?,
                }),
                "deps" => {
                    let task_id = positional_task_id(args)?;
                    let additive = has_flag(args, "--add");
                    let clear = has_flag(args, "--clear");
                    if additive && clear {
                        bail!("task deps cannot combine --add and --clear");
                    }
                    if clear && flag(args, "--depends").is_some() {
                        bail!("task deps cannot combine --clear and --depends");
                    }
                    let depends_on = if clear {
                        Vec::new()
                    } else {
                        let depends_on = flag(args, "--depends")
                            .context("task deps requires --depends or --clear")?
                            .split(',')
                            .map(str::trim)
                            .filter(|part| !part.is_empty())
                            .map(dependency_cli_ref)
                            .collect::<Result<Vec<_>>>()?;
                        if depends_on.is_empty() {
                            bail!("task deps --depends must name at least one dependency; use --clear to remove all edges");
                        }
                        depends_on
                    };
                    json!({
                        "op": if additive { "add_dependencies" } else { "set_dependencies" },
                        "task_id": task_id,
                        "depends_on": depends_on,
                    })
                }
                "note" => json!({
                    "op": "note",
                    "task_id": positional_task_id(args)?,
                    "body": flag(args, "--text").context("--text is required")?,
                }),
                "ask" => {
                    let task_id = positional_task_id(args)?;
                    let question = flag(args, "--question").context("--question is required")?;
                    let mut action = json!({
                        "op": "ask",
                        "task_id": task_id,
                        "question": question,
                    });
                    if has_flag(args, "--wait") {
                        action["wait"] = json!(true);
                    }
                    action
                }
                "answer" => json!({
                    "op": "answer",
                    "task_id": positional_task_id(args)?,
                    "answer": flag(args, "--text").context("--text is required")?,
                }),
                "finish" => json!({
                    "op": "finish",
                    "task_id": positional_task_id(args)?,
                    "summary": flag(args, "--summary").context("--summary is required")?,
                }),
                "attach" => {
                    let kind = flag(args, "--kind").unwrap_or_else(|| "note".into());
                    let visual_kind = matches!(kind.as_str(), "image" | "screenshot");
                    let mut action = json!({
                        "op": "attach",
                        "task_id": positional_task_id(args)?,
                        "kind": kind,
                        "title": flag(args, "--title").context("--title is required")?,
                    });
                    if let Some(path) = flag(args, "--path") {
                        let path = if visual_kind {
                            canonical_evidence_path(&path)?
                        } else {
                            path
                        };
                        action["path"] = json!(path);
                    }
                    if let Some(text) = flag(args, "--text") {
                        action["text"] = json!(text);
                    }
                    action
                }
                _ => usage(),
            };
            let wait_for_answer = action_name == "ask" && has_flag(args, "--wait");
            let mut action = action;
            let asked_task_id = action["task_id"].as_i64();
            if let Some(object) = action.as_object_mut() {
                object.remove("wait");
            }
            let mut data = if wait_for_answer {
                plan_task_roundtrip(&mut ws, action).await?;
                let Some(task_id) = asked_task_id else {
                    bail!("task ask --wait requires a numeric task id");
                };
                loop {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    let shown =
                        plan_task_roundtrip(&mut ws, json!({"op":"show","task_id":task_id}))
                            .await?;
                    let detail = &shown["detail"];
                    if detail["task"]["pending_question"].is_null() {
                        let events = detail["events"].as_array().cloned().unwrap_or_default();
                        let question_id = events
                            .iter()
                            .rev()
                            .find(|event| event["kind"] == "question")
                            .and_then(|event| event["id"].as_i64())
                            .unwrap_or_default();
                        let answer = events
                            .iter()
                            .rev()
                            .find(|event| {
                                event["kind"] == "answer"
                                    && event["id"].as_i64().unwrap_or_default() > question_id
                            })
                            .and_then(|event| event["body"].as_str().map(str::to_string));
                        let Some(answer) = answer else {
                            bail!("task question was cleared without an operator answer");
                        };
                        println!("answer\t{answer}");
                        return Ok(());
                    }
                }
            } else {
                plan_task_roundtrip(&mut ws, action).await?
            };
            if !finish_attachments.is_empty() {
                let Some(task_id) = asked_task_id else {
                    bail!("task finish --attach requires a numeric task id");
                };
                for path in finish_attachments {
                    let title = Path::new(&path)
                        .file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or("visual evidence")
                        .chars()
                        .take(120)
                        .collect::<String>();
                    data = plan_task_roundtrip(
                        &mut ws,
                        json!({
                            "op": "attach",
                            "task_id": task_id,
                            "kind": "screenshot",
                            "title": title,
                            "path": path,
                        }),
                    )
                    .await
                    .context("task finished, but attaching visual evidence failed")?;
                }
            }
            match action_name {
                "status" | "ready" | "batch" => {
                    for task in data["tasks"].as_array().cloned().unwrap_or_default() {
                        print_task_summary(&task);
                    }
                }
                "show" => {
                    let detail = &data["detail"];
                    print_task_summary(&detail["task"]);
                    if let Some(brief) = detail["task"]["brief"]
                        .as_str()
                        .filter(|brief| !brief.is_empty())
                    {
                        println!("brief	{}", brief.replace('\n', " "));
                    }
                    if let Some(question) = detail["task"]["pending_question"].as_str() {
                        println!("pending_question\t{question}");
                    }
                    if let Some(summary) = detail["task"]["finish_summary"].as_str() {
                        println!("finish_summary\t{summary}");
                    }
                    for event in detail["events"].as_array().cloned().unwrap_or_default() {
                        println!(
                            "event\t{}\t{}\t{}\t{}",
                            event["id"].as_i64().unwrap_or_default(),
                            event["kind"].as_str().unwrap_or(""),
                            event["actor"].as_str().unwrap_or(""),
                            event["body"].as_str().unwrap_or("").replace('\n', " ")
                        );
                    }
                }
                _ => {
                    let task = &data["detail"]["task"];
                    println!(
                        "task {} {}",
                        task["id"].as_i64().unwrap_or_default(),
                        task["state"].as_str().unwrap_or("")
                    );
                }
            }
        }
        "slack" => {
            let action = rest.first().map(String::as_str).unwrap_or_else(|| usage());
            if action != "post" {
                usage();
            }
            let channel = flag(&rest[1..], "--channel").context("--channel is required")?;
            let text = flag(&rest[1..], "--text").context("--text is required")?;
            let request_id = format!(
                "slack-post-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|time| time.as_nanos())
                    .unwrap_or_default()
            );
            let mut msg = json!({
                "cmd": "slack_post",
                "request_id": request_id,
                "channel": channel,
                "text": text,
            });
            if let Some(connector) = flag(&rest[1..], "--connector") {
                msg["connector_id"] = json!(connector);
            }

            let mut ws = connect().await?;
            let _ = wait_for(&mut ws, Duration::from_secs(10), |v| {
                v["type"] == "snapshot"
            })
            .await?;
            ws.send(Message::text(msg.to_string())).await?;
            let expected = request_id.clone();
            let reply = wait_for(&mut ws, Duration::from_secs(30), move |v| {
                v["type"] == "slack_post_result" && v["request_id"] == expected
            })
            .await?;
            if reply["success"].as_bool() != Some(true) {
                bail!("{}", reply["error"].as_str().unwrap_or("Slack post failed"));
            }
            println!(
                "slack posted {} {}",
                reply["channel"].as_str().unwrap_or(""),
                reply["ts"].as_str().unwrap_or("")
            );
        }
        "artifact" => {
            let mut ws = connect().await?;
            let kind = flag(rest, "--kind").unwrap_or_else(|| "note".into());
            let title = flag(rest, "--title").unwrap_or_else(|| usage());
            let mut msg = json!({
                "cmd": "artifact_create",
                "kind": kind,
                "title": title,
            });
            if let Some(v) = flag(rest, "--path") {
                msg["path"] = json!(v);
            }
            if let Some(v) = flag(rest, "--text") {
                msg["text"] = json!(v);
            }
            if let Ok(id) = std::env::var("CANVAS_AGENT_ID") {
                msg["agent_id"] = json!(id);
            }
            ws.send(Message::text(msg.to_string())).await?;
            let reply = wait_for(&mut ws, Duration::from_secs(30), |v| {
                v["type"] == "artifact_created" || v["type"] == "error"
            })
            .await?;
            if reply["type"] == "error" {
                anyhow::bail!("{}", reply["message"].as_str().unwrap_or("error"));
            }
            println!(
                "artifact {}",
                reply["artifact"]["artifact_id"].as_str().unwrap_or("")
            );
        }
        _ => usage(),
    }
    Ok(())
}

/// Synchronous entry point for thin binaries embedding the CLI. A
/// current-thread runtime is enough: every invocation is one short-lived
/// websocket client.
pub fn run_blocking(args: Vec<String>) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .context("failed to create canvasctl runtime")?;
    runtime.block_on(run(args))
}

#[cfg(all(test, unix))]
mod acp_command_tests {
    use super::run;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn acp_probe_command_roundtrips_a_fake_agent() {
        let dir = tempfile::tempdir().unwrap();
        let agent = dir.path().join("fake-acp.py");
        std::fs::write(
            &agent,
            r#"#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
    msg=json.loads(line)
    method=msg.get('method')
    def send(v):
        sys.stdout.write(json.dumps(v)+'\n'); sys.stdout.flush()
    if method=='initialize':
        send({'jsonrpc':'2.0','id':msg['id'],'result':{'protocolVersion':1,'agentCapabilities':{}}})
    elif method=='session/new':
        send({'jsonrpc':'2.0','id':msg['id'],'result':{'sessionId':'cli-session'}})
    elif method=='session/prompt':
        send({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':'cli-session','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'ok'}}}})
        send({'jsonrpc':'2.0','id':msg['id'],'result':{'stopReason':'end_turn'}})
"#,
        )
        .unwrap();
        std::fs::set_permissions(&agent, std::fs::Permissions::from_mode(0o755)).unwrap();
        run(vec![
            "acp".into(),
            "probe".into(),
            "--cmd".into(),
            agent.to_string_lossy().to_string(),
            "--cwd".into(),
            dir.path().to_string_lossy().to_string(),
            "--prompt".into(),
            "hello".into(),
        ])
        .await
        .unwrap();
    }
}

#[cfg(test)]
mod local_backup_command_tests {
    use super::run;
    use crate::store::Store;

    #[tokio::test]
    async fn init_installs_the_portable_skill_without_clobbering_edits() {
        let root = tempfile::tempdir().unwrap();
        run(vec![
            "init".into(),
            "--dir".into(),
            root.path().to_string_lossy().into(),
        ])
        .await
        .unwrap();
        let agents_skill = root.path().join(".agents/skills/agent-canvas/SKILL.md");
        let claude_skill = root.path().join(".claude/skills/agent-canvas/SKILL.md");
        assert!(agents_skill.is_file());
        assert_eq!(
            std::fs::read_to_string(&agents_skill).unwrap(),
            std::fs::read_to_string(&claude_skill).unwrap()
        );
        assert!(std::fs::read_to_string(&agents_skill)
            .unwrap()
            .contains("Never edit exported plan JSON"));

        run(vec![
            "init".into(),
            "--dir".into(),
            root.path().to_string_lossy().into(),
        ])
        .await
        .unwrap();
        std::fs::write(&agents_skill, "operator customization").unwrap();
        assert!(run(vec![
            "init".into(),
            "--dir".into(),
            root.path().to_string_lossy().into()
        ])
        .await
        .is_err());
        run(vec![
            "init".into(),
            "--dir".into(),
            root.path().to_string_lossy().into(),
            "--force".into(),
        ])
        .await
        .unwrap();
        assert_ne!(
            std::fs::read_to_string(&agents_skill).unwrap(),
            "operator customization"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn init_rejects_symlinked_skill_directories() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join(".agents")).unwrap();
        let error = run(vec![
            "init".into(),
            "--dir".into(),
            root.path().to_string_lossy().into(),
        ])
        .await
        .unwrap_err();
        assert!(error.to_string().contains("is a symlink"), "{error}");
        assert!(!outside.path().join("skills/agent-canvas/SKILL.md").exists());
    }

    #[test]
    fn canonical_plan_export_is_sorted_and_omits_derived_fields() {
        let task = super::canonical_plan_task(
            &serde_json::json!({
                "id": 2,
                "title": "Later",
                "brief": "",
                "state": "todo",
                "autonomy": "review",
                "priority": 0,
                "created_by": "operator",
                "created_at": "2026-01-01",
                "updated_at": "2026-01-01",
                "depends_on": [3, 1],
                "blocked_by": [9],
                "ready": true,
                "artifact_ids": ["b", "a"]
            }),
            None,
        );
        let export = super::canonical_plan_export("main", vec![task]);
        let task = &export["tasks"][0];
        assert_eq!(task["depends_on"], serde_json::json!([1, 3]));
        assert_eq!(task["artifact_ids"], serde_json::json!(["a", "b"]));
        assert!(task.get("ready").is_none());
        assert!(task.get("blocked_by").is_none());
    }

    #[tokio::test]
    async fn export_restore_package_and_database_commands_roundtrip() {
        let root = tempfile::tempdir().unwrap();
        let package = root.path().join("board.tar");
        let snapshot = root.path().join("snapshot.db");
        {
            let store = Store::open(root.path()).unwrap();
            store
                .note_upsert("note", "main", "todo", "portable backup", 0, None)
                .unwrap();
            store.backup_database(&snapshot).unwrap();
        }

        run(vec![
            "export-backup".into(),
            root.path().to_string_lossy().into(),
            package.to_string_lossy().into(),
        ])
        .await
        .unwrap();
        assert!(package.is_file());
        assert!(run(vec![
            "export-backup".into(),
            root.path().to_string_lossy().into(),
            package.to_string_lossy().into(),
        ])
        .await
        .is_err());

        let imported = tempfile::tempdir().unwrap();
        run(vec![
            "restore-backup".into(),
            imported.path().to_string_lossy().into(),
            package.to_string_lossy().into(),
        ])
        .await
        .unwrap();
        let imported_store = Store::open(imported.path()).unwrap();
        assert_eq!(
            imported_store.notes_snapshot("main").unwrap()[0].3,
            "portable backup"
        );
        drop(imported_store);

        run(vec![
            "restore-database".into(),
            root.path().to_string_lossy().into(),
            snapshot.to_string_lossy().into(),
        ])
        .await
        .unwrap();
        let restored = Store::open(root.path()).unwrap();
        assert_eq!(
            restored.notes_snapshot("main").unwrap()[0].3,
            "portable backup"
        );
    }
}
