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

#[cfg(unix)]
fn shim_temp_root() -> PathBuf {
    // Not std::env::temp_dir: macOS expands that to a long per-user
    // /var/folders path and would recreate the socket-length problem.
    PathBuf::from("/tmp")
}

/// Canonicalize the deepest existing ancestor, then reappend the missing
/// tail. Unlike canonicalizing `.canvas` only after it appears, this is stable
/// across restarts and collapses spellings such as `crates/../.canvas`.
fn normalize_repo_state(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut missing = Vec::new();
    let mut cursor = absolute.clone();
    loop {
        if let Ok(canonical) = std::fs::canonicalize(&cursor) {
            let mut normalized = canonical;
            for component in missing.iter().rev() {
                normalized.push(component);
            }
            return normalized;
        }
        let Some(name) = cursor.file_name().map(|name| name.to_os_string()) else {
            return absolute;
        };
        missing.push(name);
        if !cursor.pop() {
            return absolute;
        }
    }
}

#[cfg(unix)]
fn valid_shim_key(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Secret that makes a deep checkout's short shim root unguessable before it
/// is created. It lives in the repo's private state rather than in `/tmp`, so
/// another local account cannot learn it and win a precreation race after tmp
/// cleaning. The key is not a runtime credential; the 0700 shim directory is
/// still what protects sockets and spec files.
#[cfg(unix)]
fn repo_shim_key(repo_state: &Path) -> Option<String> {
    use std::os::unix::fs::OpenOptionsExt;
    if std::fs::create_dir_all(repo_state).is_err() {
        return None;
    }
    let mut key_path = repo_state.join("shim-key");
    if std::fs::read_to_string(&key_path)
        .ok()
        .is_some_and(|existing| !valid_shim_key(existing.trim()))
    {
        // Never delete or replace a key in place: two daemons repairing an
        // interrupted legacy write concurrently could otherwise split shells
        // across different roots. A stable recovery name gives the same
        // compare-and-create race below a single winner.
        key_path = repo_state.join("shim-key-recovered");
    }
    for _ in 0..20 {
        if let Ok(existing) = std::fs::read_to_string(&key_path) {
            let existing = existing.trim();
            if valid_shim_key(existing) {
                return Some(existing.to_string());
            }
            // Atomic creation cannot leave a partial final key; corruption or
            // a foreign file is safer as a direct-PTY fallback than replacement.
            return None;
        }
        let key = uuid::Uuid::new_v4().simple().to_string();
        // The temporary filename must be independent randomness: state dirs
        // are commonly listable even though the eventual key file is 0600.
        let temp_name = uuid::Uuid::new_v4().simple().to_string();
        let temp_path = repo_state.join(format!(".shim-key-{temp_name}.tmp"));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true).mode(0o600);
        let written = options.open(&temp_path).and_then(|mut file| {
            file.write_all(key.as_bytes())?;
            file.sync_all()
        });
        if written.is_err() {
            let _ = std::fs::remove_file(&temp_path);
            return None;
        }
        // Atomic creation: hard_link fails if another daemon already won, and
        // readers never observe a partially written key at the final path.
        match std::fs::hard_link(&temp_path, &key_path) {
            Ok(()) => {
                let _ = std::fs::remove_file(&temp_path);
                return Some(key);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let _ = std::fs::remove_file(&temp_path);
            }
            Err(_) => {
                let _ = std::fs::remove_file(&temp_path);
                return None;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    None
}

pub fn legacy_shim_dir(transcript_dir: &Path) -> PathBuf {
    let repo_state = transcript_dir.parent().unwrap_or(transcript_dir);
    normalize_repo_state(repo_state).join("shims")
}

/// Directory holding one socket + spec + log per shim. Normal checkouts keep
/// the original repo-relative path so an upgrade still finds live supervisors;
/// deep checkouts use a short stable root because Unix socket paths are
/// limited to roughly 100 bytes.
pub fn shim_dir(transcript_dir: &Path) -> PathBuf {
    let repo_state = transcript_dir.parent().unwrap_or(transcript_dir);
    let normalized = normalize_repo_state(repo_state);
    let legacy = normalized.join("shims");
    // Reserve 48 bytes for even a UUID-shaped agent id plus `.sock`. A longer
    // base would put some agents over the platform limit while others fit.
    if legacy.as_os_str().len() <= 56 {
        return legacy;
    }
    #[cfg(unix)]
    if let Some(key) = repo_shim_key(&normalized) {
        return shim_temp_root().join(format!("canvasd-shims-{key}"));
    }
    // Without a persistent key there is no safe stable short root. Use the
    // overlong legacy path instead: startup atomically fails before the child
    // exists and the caller falls back to a managed direct PTY.
    legacy
}

/// Directories to probe, primary first. The legacy repo-relative dir remains
/// searchable even when new launches use the short root: a checkout whose base
/// was already long may still have live sockets that fit for short agent ids.
pub fn shim_search_dirs(transcript_dir: &Path) -> Vec<PathBuf> {
    let primary = shim_dir(transcript_dir);
    let legacy = legacy_shim_dir(transcript_dir);
    if legacy == primary {
        vec![primary]
    } else {
        vec![primary, legacy]
    }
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
/// agent-scoped control credential.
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
mod tests {
    use super::*;

    fn deep_checkout() -> (tempfile::TempDir, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp
            .path()
            .join("a-very-deeply-nested-checkout-component".repeat(5));
        std::fs::create_dir_all(repo.join("crates")).unwrap();
        std::fs::create_dir_all(repo.join(".canvas").join("transcripts")).unwrap();
        (temp, repo)
    }

    #[test]
    fn shim_socket_path_stays_short_and_private_for_deep_checkouts() {
        let (_temp, repo) = deep_checkout();
        let transcripts = repo.join(".canvas").join("transcripts");
        let dir = shim_dir(&transcripts);
        let agent_id = "0123456789abcdef0123456789abcdef";
        let sock = sock_path(&dir, agent_id);
        assert!(
            sock.as_os_str().len() < 96,
            "socket path is too close to the Unix limit: {sock:?}"
        );
        assert_eq!(
            dir,
            shim_dir(&transcripts),
            "shim root must survive daemon restarts"
        );

        use std::os::unix::fs::PermissionsExt;
        let key_mode = std::fs::metadata(repo.join(".canvas").join("shim-key"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(
            key_mode, 0o600,
            "shim root key must not leak to local accounts"
        );
        assert_ne!(
            dir,
            legacy_shim_dir(&transcripts),
            "deep checkout should not use its overlong repo-relative root"
        );
        if dir.exists() {
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[test]
    fn interrupted_shim_key_is_recovered_atomically() {
        let (_temp, repo) = deep_checkout();
        let key_path = repo.join(".canvas").join("shim-key");
        std::fs::write(&key_path, "interrupted").unwrap();
        let transcripts = repo.join(".canvas").join("transcripts");
        let dir = shim_dir(&transcripts);
        assert!(
            dir.to_string_lossy().starts_with("/tmp/canvasd-shims-"),
            "invalid key left the deep checkout without a short shim root: {dir:?}"
        );
        assert_eq!(std::fs::read_to_string(&key_path).unwrap(), "interrupted");
        let recovered =
            std::fs::read_to_string(repo.join(".canvas").join("shim-key-recovered")).unwrap();
        assert!(valid_shim_key(recovered.trim()));
        if dir.exists() {
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[test]
    fn shim_root_ignores_dotdot_spelling_and_searches_legacy() {
        let (_temp, repo) = deep_checkout();
        let direct = repo.join(".canvas").join("transcripts");
        let indirect = repo
            .join("crates")
            .join("..")
            .join(".canvas")
            .join("transcripts");
        assert_eq!(shim_dir(&direct), shim_dir(&indirect));
        let search = shim_search_dirs(&direct);
        assert_eq!(search.len(), 2);
        assert_eq!(search[1], legacy_shim_dir(&direct));
        if search[0].exists() {
            std::fs::remove_dir_all(&search[0]).unwrap();
        }
    }

    #[test]
    fn short_checkouts_keep_legacy_repo_relative_root() {
        assert!(
            shim_dir(std::path::Path::new("/tmp/canvas/.canvas/transcripts")).ends_with("shims"),
            "short checkouts must keep the legacy repo-relative shim root"
        );
    }
}
