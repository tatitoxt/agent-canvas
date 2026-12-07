use anyhow::{bail, Context, Result};
use serde::Serialize;
use std::io::ErrorKind;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::{Child, Command};
use tokio::time::{self, MissedTickBehavior};

pub(crate) const READY_FILE_ENV: &str = "CANVAS_WORKSPACE_READY_FILE";
pub(crate) const UNTRUSTED_WORKSPACE_ENV: &str = "CANVAS_UNTRUSTED_WORKSPACE";
pub(crate) const LOCK_FILE_ENV: &str = "CANVAS_WORKSPACE_LOCK_FILE";

const READY_TIMEOUT: Duration = Duration::from_secs(12);
const READY_POLL_INTERVAL: Duration = Duration::from_millis(125);

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LaunchOutcome {
    Ready,
    Starting,
}

pub(crate) async fn launch_workspace(executable: &Path, workspace: &Path) -> Result<LaunchOutcome> {
    let mut temp_dir = tempfile::Builder::new();
    temp_dir.prefix("canvas-workspace-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp_dir.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let marker_dir = temp_dir
        .tempdir()
        .context("Could not create a startup marker directory")?;
    let ready_file = marker_dir
        .path()
        .canonicalize()
        .context("Could not resolve the startup marker directory")?
        .join("ready");

    let mut child = Command::new(executable)
        .current_dir(workspace)
        .env("CANVAS_REPO", workspace)
        .env(UNTRUSTED_WORKSPACE_ENV, "1")
        .env(
            LOCK_FILE_ENV,
            workspace.join(".canvas/.workspace-open"),
        )
        .env_remove("CANVAS_PORT")
        .env_remove("CANVAS_TOKEN")
        .env(READY_FILE_ENV, &ready_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .with_context(|| format!("Could not start the workspace at {}", workspace.display()))?;

    let outcome = wait_for_launch(&mut child, &ready_file, READY_TIMEOUT).await;
    drop(marker_dir);
    tauri::async_runtime::spawn(async move {
        let _ = child.wait().await;
    });
    outcome
}

async fn wait_for_launch(
    child: &mut Child,
    ready_file: &Path,
    timeout: Duration,
) -> Result<LaunchOutcome> {
    let wait = async {
        let mut poll = time::interval(READY_POLL_INTERVAL);
        poll.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                biased;
                status = child.wait() => {
                    let status = status.context("Could not check the workspace process")?;
                    bail!("The workspace closed before it was ready ({status})");
                }
                _ = poll.tick() => {
                    match tokio::fs::symlink_metadata(ready_file).await {
                        Ok(metadata) if metadata.is_file() && metadata.len() == 0 => {
                            return Ok(LaunchOutcome::Ready);
                        }
                        Ok(_) => {}
                        Err(error) if error.kind() == ErrorKind::NotFound => {}
                        Err(error) => return Err(error).context("Could not read the workspace startup marker"),
                    }
                }
            }
        }
    };

    time::timeout(timeout, wait)
        .await
        .unwrap_or(Ok(LaunchOutcome::Starting))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn spawn_fake_app(script: &str, ready_file: &Path) -> Child {
        Command::new("/bin/sh")
            .args(["-c", script])
            .env(READY_FILE_ENV, ready_file)
            .kill_on_drop(true)
            .spawn()
            .unwrap()
    }

    #[tokio::test]
    async fn returns_ready_when_the_child_creates_an_empty_marker() {
        let marker_dir = tempfile::tempdir().unwrap();
        let ready_file = marker_dir.path().join("ready");
        let mut child = spawn_fake_app(
            r#": > "$CANVAS_WORKSPACE_READY_FILE"; exec sleep 30"#,
            &ready_file,
        );

        let outcome = wait_for_launch(&mut child, &ready_file, Duration::from_secs(2)).await;

        assert_eq!(outcome.unwrap(), LaunchOutcome::Ready);
        child.kill().await.unwrap();
    }

    #[tokio::test]
    async fn reports_the_status_when_the_child_exits_before_readiness() {
        let marker_dir = tempfile::tempdir().unwrap();
        let ready_file = marker_dir.path().join("ready");
        let mut child = spawn_fake_app("exit 7", &ready_file);

        let error = wait_for_launch(&mut child, &ready_file, Duration::from_secs(2))
            .await
            .unwrap_err()
            .to_string();

        assert!(error.contains("closed before it was ready"));
        assert!(error.contains("7"));
    }

    #[tokio::test]
    async fn returns_starting_and_leaves_an_unready_child_running() {
        let marker_dir = tempfile::tempdir().unwrap();
        let ready_file = marker_dir.path().join("ready");
        let mut child = spawn_fake_app("exec sleep 30", &ready_file);

        let outcome = wait_for_launch(&mut child, &ready_file, Duration::from_millis(40)).await;

        assert_eq!(outcome.unwrap(), LaunchOutcome::Starting);
        assert!(child.try_wait().unwrap().is_none());
        child.kill().await.unwrap();
    }
}
