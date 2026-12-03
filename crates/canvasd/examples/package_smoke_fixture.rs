//! Seed a disposable workspace for the packaged backup smoke check.

use anyhow::{ensure, Context, Result};
use canvasd::store::Store;
use std::fs;
use std::path::Path;

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let [workspace] = args.as_slice() else {
        anyhow::bail!("usage: package_smoke_fixture <fresh fixture workspace>");
    };
    let workspace = Path::new(workspace);
    ensure!(
        workspace.is_dir(),
        "fixture workspace must be an existing directory"
    );
    let state = workspace.join(".canvas");
    fs::create_dir(&state).context("reserve fresh .canvas fixture directory")?;

    let store = Store::open(workspace)?;
    store.note_upsert(
        "smoke-note",
        "main",
        "todo",
        "Package smoke fixture",
        0,
        None,
    )?;
    store.agent_spawned(
        "smoke-agent",
        "Smoke agent",
        "sh",
        ".",
        None,
        "supervised",
        Some("main"),
        None,
    )?;
    store.delegation_created(
        "smoke-ticket",
        "smoke-parent",
        "smoke-agent",
        "Package smoke delegation",
        Some("smoke-request"),
    )?;

    let transcripts = state.join("transcripts");
    fs::create_dir(&transcripts)?;
    fs::write(
        transcripts.join("smoke-agent.bin"),
        b"package smoke transcript\n",
    )?;
    Ok(())
}
