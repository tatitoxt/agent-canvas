//! Wire protocol between canvasd and a detached `canvasd-agent-shim`.
//!
//! The shim owns the agent's PTY so the shell survives a daemon restart.
//! Both sides speak the same length-prefixed frames over a unix socket:
//! `[tag: u8][len: u32 LE][payload]`.
//!
//! Daemon → shim frames carry operator input and lifecycle requests;
//! shim → daemon frames carry PTY output and process state. The shim is
//! Unix-only for now — Windows keeps the direct portable-pty spawn.

use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// Raw bytes destined for the child's stdin.
pub const TAG_STDIN: u8 = 1;
/// PTY resize: `{"cols": u16, "rows": u16}` JSON.
pub const TAG_RESIZE: u8 = 2;
/// Kill the child process group and exit the shim.
pub const TAG_KILL: u8 = 3;
/// Signal the PTY foreground process group: payload is `i32` LE (SIGSTOP/
/// SIGCONT today). The shim performs the tcgetpgrp lookup on its master fd.
pub const TAG_SIGNAL: u8 = 4;
/// Raw bytes read from the PTY master.
pub const TAG_OUTPUT: u8 = 5;
/// First frame on every accepted connection: `{"child_pid","pgid"}` JSON.
pub const TAG_READY: u8 = 6;
/// Child exited. Payload `{"code": i32|null}` JSON; shim exits shortly after.
pub const TAG_EXIT: u8 = 7;

/// Everything the shim needs to reproduce the daemon's PTY spawn: the
/// already-built command line (the daemon wraps commands in the stty/exec
/// shell shim), working directory, and the full allowlisted env.
#[derive(Serialize, Deserialize)]
pub struct SpawnSpec {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
}

/// Directory holding one socket + spec + log per shim, sibling of the
/// transcript directory (`<repo>/.canvas/shims`).
pub fn shim_dir(transcript_dir: &Path) -> PathBuf {
    transcript_dir
        .parent()
        .unwrap_or(transcript_dir)
        .join("shims")
}

pub fn sock_path(shim_dir: &Path, agent_id: &str) -> PathBuf {
    let local = shim_dir.join(format!("{agent_id}.sock"));
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        if local.as_os_str().as_bytes().len() >= 100 {
            // Fixed FNV-1a keeps the endpoint stable across daemon upgrades.
            let hash = local
                .as_os_str()
                .as_bytes()
                .iter()
                .fold(0xcbf29ce484222325u64, |hash, byte| {
                    (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
                });
            // macOS limits sockaddr_un paths to 104 bytes. Keep only the
            // endpoint here; specs and transcripts remain in the workspace.
            let uid = unsafe { libc::geteuid() };
            return PathBuf::from(format!("/tmp/canvas-shims-{uid}"))
                .join(format!("{hash:016x}.sock"));
        }
    }
    local
}

pub fn spec_path(shim_dir: &Path, agent_id: &str) -> PathBuf {
    shim_dir.join(format!("{agent_id}.spec.json"))
}

pub fn log_path(shim_dir: &Path, agent_id: &str) -> PathBuf {
    shim_dir.join(format!("{agent_id}.log"))
}

/// Fresh port/token for canvasctl, rewritten by the daemon on every boot:
/// a reattached shell's env still carries the launch-time token, which a
/// restarted daemon no longer accepts — the file is how it learns the new
/// one. `CANVAS_STATE_FILE` points here.
pub fn runtime_path(shim_dir: &Path, agent_id: &str) -> PathBuf {
    shim_dir.join(format!("{agent_id}.runtime.json"))
}

/// Write `{port, token}` for canvasctl to pick up. 0600: it is a live
/// operator credential.
#[cfg(unix)]
pub fn write_runtime_file(path: &Path, port: u16, token: &str) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let body = serde_json::json!({"port": port, "token": token});
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(body.to_string().as_bytes())?;
    f.sync_data()
}

/// `None` when the peer went away mid-frame; callers treat that like a
/// closed connection rather than a protocol error.
pub fn read_frame(r: &mut impl Read) -> std::io::Result<Option<(u8, Vec<u8>)>> {
    let mut tag = [0u8; 1];
    if let Err(e) = r.read_exact(&mut tag) {
        if e.kind() == std::io::ErrorKind::UnexpectedEof {
            return Ok(None);
        }
        return Err(e);
    }
    let mut len = [0u8; 4];
    r.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    Ok(Some((tag[0], buf)))
}

pub fn write_frame(w: &mut impl Write, tag: u8, payload: &[u8]) -> std::io::Result<()> {
    // Single contiguous write: callers serialize frames on one stream, and
    // a one-shot buffer keeps the kernel from splitting the frame even if
    // a different fd-level writer raced the lock-free tail.
    let mut frame = Vec::with_capacity(5 + payload.len());
    frame.push(tag);
    frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    frame.extend_from_slice(payload);
    w.write_all(&frame)?;
    w.flush()
}

#[cfg(all(test, unix))]
mod socket_path_tests {
    use super::*;
    use std::os::unix::ffi::OsStrExt;

    #[test]
    fn socket_paths_keep_short_workspaces_and_bound_long_workspace_paths() {
        let short = Path::new("/tmp/canvas/.canvas/shims");
        assert_eq!(sock_path(short, "worker"), short.join("worker.sock"));
        let long = PathBuf::from(format!("/tmp/{}/.canvas/shims", "project".repeat(30)));
        let first = sock_path(&long, "worker");
        assert!(first.as_os_str().as_bytes().len() < 100);
        assert_eq!(first, sock_path(&long, "worker"));
        assert_ne!(first, sock_path(&long, "another-worker"));
        assert_ne!(first, sock_path(&long.join("another"), "worker"));
    }
}
