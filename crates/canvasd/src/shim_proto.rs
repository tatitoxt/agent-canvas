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

/// Instance-capable shim protocol. `2` is the first version whose READY
/// frame carries the per-spawn `instance` token; older supervisors predate it.
pub const SHIM_PROTOCOL_VERSION: &str = "canvasd-agent-shim 2";

fn stable_fnv1a(text: &str) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[cfg(unix)]
fn shim_owner_key() -> u32 {
    unsafe { libc::geteuid() as u32 }
}

#[cfg(not(unix))]
fn shim_owner_key() -> u32 {
    0
}

#[cfg(unix)]
fn shim_temp_root() -> PathBuf {
    // Not std::env::temp_dir: macOS expands that to a long per-user
    // /var/folders path and would recreate the socket-length problem.
    PathBuf::from("/tmp")
}

#[cfg(not(unix))]
fn shim_temp_root() -> PathBuf {
    std::env::temp_dir()
}

/// Directory holding one socket + spec + log per shim. Normal checkouts keep
/// the original repo-relative path so an upgrade still finds live supervisors;
/// deep checkouts use a short stable root because Unix socket paths are
/// limited to roughly 100 bytes.
pub fn shim_dir(transcript_dir: &Path) -> PathBuf {
    let repo_state = transcript_dir.parent().unwrap_or(transcript_dir);
    let legacy = repo_state.join("shims");
    // Reserve 48 bytes for even a UUID-shaped agent id plus `.sock`. A longer
    // base would put some agents over the platform limit while others fit.
    if legacy.as_os_str().len() <= 56 {
        return legacy;
    }
    // Keep the spelling stable even before `.canvas` exists; canonicalizing
    // it later would otherwise move the shim directory across daemon restarts
    // on platforms where components such as /tmp are symlinks.
    let absolute = if repo_state.is_absolute() {
        repo_state.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(repo_state)
    };
    let hash = stable_fnv1a(&absolute.to_string_lossy());
    shim_temp_root().join(format!("canvasd-shims-{}-{hash:016x}", shim_owner_key()))
}

pub fn sock_path(shim_dir: &Path, agent_id: &str) -> PathBuf {
    shim_dir.join(format!("{agent_id}.sock"))
}

pub fn spec_path(shim_dir: &Path, agent_id: &str) -> PathBuf {
    shim_dir.join(format!("{agent_id}.spec.json"))
}

pub fn log_path(shim_dir: &Path, agent_id: &str) -> PathBuf {
    shim_dir.join(format!("{agent_id}.log"))
}

/// Fresh port/token for canvasctl, rewritten by the daemon on every boot.
/// New shim-backed shells do not carry `CANVAS_TOKEN` in their environment;
/// shells launched by older versions may still carry a dead launch-time value.
/// `CANVAS_STATE_FILE` points here and is the authoritative credential source.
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shim_socket_path_stays_short_for_deep_checkouts() {
        let deep = PathBuf::from(format!(
            "/{}deep-checkout/.canvas/transcripts",
            "nested/".repeat(24)
        ));
        let dir = shim_dir(&deep);
        let agent_id = "0123456789abcdef0123456789abcdef";
        let sock = sock_path(&dir, agent_id);
        assert!(
            sock.as_os_str().len() < 96,
            "socket path is too close to the Unix limit: {sock:?}"
        );
        assert_eq!(
            dir,
            shim_dir(&deep),
            "shim root must survive daemon restarts"
        );
        assert!(
            shim_dir(std::path::Path::new("/tmp/canvas/.canvas/transcripts")).ends_with("shims"),
            "short checkouts must keep the legacy repo-relative shim root"
        );
    }
}
