//! Native Obsidian integration surface: a vault is just a folder of
//! markdown files. Discovery reads Obsidian's own `obsidian.json` registry
//! (macOS/Windows/Linux) and `.obsidian/` markers; registration writes the
//! marker and adds the folder to that registry so the real Obsidian app
//! lists the same vault.

use crate::protocol::VaultLocation;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// Best-effort mime type for a binary vault attachment. Unknown extensions
/// stay generic: the sandbox may disclose them after authentication, but the
/// browser must treat them as downloads rather than active content.
pub fn asset_mime(path: &str) -> &'static str {
    match path
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "ogv" => "video/ogg",
        "txt" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

// Vault writes can arrive on multiple client connections (or through the
// desktop command bridge) at the same time. Keep the compare-and-write window
// serialized inside this process so two stale editors cannot both pass the
// base check and then overwrite one another.
static GUARDED_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

enum BaseCheck<'a> {
    Text(&'a str),
    Sha256(&'a str),
}

/// Write only if the on-disk contents match the editor's base; if they
/// already match the draft, succeed without writing. `None` is reserved
/// for legacy/unconditional writes and creation flows with no loaded base.
pub fn write_text_if_unchanged(
    path: &Path,
    text: &str,
    base_text: Option<&str>,
) -> Result<(), String> {
    write_text_checked(path, text, base_text.map(BaseCheck::Text), false)
}

pub fn write_snapshot_text(path: &Path, text: &str, base_text: Option<&str>) -> Result<(), String> {
    if base_text.is_none() {
        return create_text_if_absent(path, text);
    }
    write_text_checked(path, text, base_text.map(BaseCheck::Text), true)
}

/// Digest-backed variants keep large-note websocket writes small: the client
/// sends 64 hex chars instead of a second copy of the note merely to prove
/// which on-disk revision the edit was based on.
pub fn write_text_if_digest_matches(
    path: &Path,
    text: &str,
    base_sha256: &str,
) -> Result<(), String> {
    write_text_checked(path, text, Some(BaseCheck::Sha256(base_sha256)), false)
}

pub fn write_snapshot_text_digest(
    path: &Path,
    text: &str,
    base_sha256: &str,
) -> Result<(), String> {
    write_text_checked(path, text, Some(BaseCheck::Sha256(base_sha256)), true)
}

fn sha256_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn valid_sha256_hex(digest: &str) -> bool {
    digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn write_text_checked(
    path: &Path,
    text: &str,
    base_check: Option<BaseCheck<'_>>,
    recreate_missing: bool,
) -> Result<(), String> {
    let _write_guard = GUARDED_WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(base_check) = base_check {
        if let BaseCheck::Sha256(digest) = base_check {
            if !valid_sha256_hex(digest) {
                return Err("invalid vault base digest".into());
            }
        }
        match std::fs::read_to_string(path) {
            Ok(current) if current == text => return Ok(()),
            Ok(current) => {
                let matches = match base_check {
                    BaseCheck::Text(base_text) => current == base_text,
                    BaseCheck::Sha256(digest) => sha256_hex(&current).eq_ignore_ascii_case(digest),
                };
                if !matches {
                    return Err("file changed on disk; reload before saving".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && recreate_missing => {
                return create_text_if_absent(path, text);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err("file was removed from disk; reload before saving".into());
            }
            Err(error) => {
                return Err(format!(
                    "could not verify current file before saving: {error}"
                ));
            }
        }
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(path, text).map_err(|error| error.to_string())
}

/// Create a new vault note without replacing a file another editor may have
/// created since the latest vault listing.
pub fn create_text_if_absent(path: &Path, text: &str) -> Result<(), String> {
    use std::io::Write;

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "file already exists; reload before creating".to_string()
            } else {
                error.to_string()
            }
        })?;
    file.write_all(text.as_bytes())
        .map_err(|error| error.to_string())
}

/// Atomically move a file only when the destination does not already exist.
/// Platform APIs make the no-replace check part of the rename itself.
pub fn rename_noreplace(source: &Path, destination: &Path) -> std::io::Result<()> {
    use std::io::Error;

    #[cfg(target_os = "linux")]
    {
        use std::ffi::CString;
        use std::io::ErrorKind;
        use std::os::unix::ffi::OsStrExt;

        let source = CString::new(source.as_os_str().as_bytes())
            .map_err(|_| Error::new(ErrorKind::InvalidInput, "source path contains NUL"))?;
        let destination = CString::new(destination.as_os_str().as_bytes())
            .map_err(|_| Error::new(ErrorKind::InvalidInput, "destination path contains NUL"))?;
        let result = unsafe {
            libc::renameat2(
                libc::AT_FDCWD,
                source.as_ptr(),
                libc::AT_FDCWD,
                destination.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if result == 0 {
            Ok(())
        } else {
            Err(Error::last_os_error())
        }
    }

    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::io::ErrorKind;
        use std::os::unix::ffi::OsStrExt;

        let source = CString::new(source.as_os_str().as_bytes())
            .map_err(|_| Error::new(ErrorKind::InvalidInput, "source path contains NUL"))?;
        let destination = CString::new(destination.as_os_str().as_bytes())
            .map_err(|_| Error::new(ErrorKind::InvalidInput, "destination path contains NUL"))?;
        let result =
            unsafe { libc::renamex_np(source.as_ptr(), destination.as_ptr(), libc::RENAME_EXCL) };
        if result == 0 {
            Ok(())
        } else {
            Err(Error::last_os_error())
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;

        let source: Vec<u16> = source
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let destination: Vec<u16> = destination
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let result = unsafe {
            windows_sys::Win32::Storage::FileSystem::MoveFileExW(
                source.as_ptr(),
                destination.as_ptr(),
                0,
            )
        };
        if result != 0 {
            Ok(())
        } else {
            Err(Error::last_os_error())
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        use std::io::ErrorKind;

        let _ = (source, destination);
        Err(Error::new(
            ErrorKind::Unsupported,
            "atomic no-replace rename is not supported on this platform",
        ))
    }
}

/// Rename a note without replacing a destination, including case-only renames
/// on filesystems where source and destination names resolve to the same file.
pub fn rename_note_noreplace(source: &Path, destination: &Path) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind};
    use std::time::{SystemTime, UNIX_EPOCH};

    if !destination.exists() {
        return rename_noreplace(source, destination);
    }

    // A case-insensitive filesystem reports the old spelling as the existing
    // destination. Canonical paths let us distinguish that from a real second
    // file with a case-different name on a case-sensitive filesystem.
    let same_file = std::fs::canonicalize(source)
        .and_then(|from| std::fs::canonicalize(destination).map(|to| from == to))
        .unwrap_or(false);
    if !same_file {
        return Err(Error::new(
            ErrorKind::AlreadyExists,
            "destination already exists",
        ));
    }

    let parent = source.parent().unwrap_or_else(|| Path::new("."));
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| Error::other(error.to_string()))?
        .as_nanos();

    for attempt in 0..10_000_u32 {
        let temporary = parent.join(format!(".canvas-rename-{stamp}-{attempt}.tmp"));
        match rename_noreplace(source, &temporary) {
            Ok(()) => match rename_noreplace(&temporary, destination) {
                Ok(()) => return Ok(()),
                Err(error) => {
                    if let Err(restore) = rename_noreplace(&temporary, source) {
                        return Err(Error::other(format!(
                            "case-only rename failed ({error}); original note is recoverable at {} because restoration failed ({restore})",
                            temporary.display(),
                        )));
                    }
                    return Err(error);
                }
            },
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }

    Err(Error::new(
        ErrorKind::AlreadyExists,
        "could not reserve a temporary case-only rename path",
    ))
}

/// Move a vault note or attachment into `.trash` without replacing an
/// earlier trash entry or exposing a copy-then-delete window to concurrent saves.
pub fn move_note_to_trash(source: &Path, trash_dir: &Path) -> Result<PathBuf, String> {
    use std::io::ErrorKind;
    use std::time::{SystemTime, UNIX_EPOCH};

    let _write_guard = GUARDED_WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let file_name = source.file_name().ok_or("bad name")?;
    let stem = source.file_stem().ok_or("bad name")?.to_string_lossy();
    let extension = source
        .extension()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "md".to_string());
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    std::fs::create_dir_all(trash_dir).map_err(|error| error.to_string())?;

    for attempt in 0..10_000_u32 {
        let candidate = match attempt {
            0 => file_name.to_os_string(),
            1 => format!("{stem}.{stamp}.{extension}").into(),
            suffix => format!("{stem}.{stamp}-{}.{extension}", suffix - 1).into(),
        };
        let destination = trash_dir.join(candidate);
        match rename_noreplace(source, &destination) {
            Ok(()) => return Ok(destination),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }

    Err("could not reserve a unique vault trash path".into())
}

// Canvas Bridge is an official-Obsidian community plugin installed inside
// the selected vault. The filesystem channel is intentionally boring: it
// works identically for the daemon and the native shell, keeps the vault as
// the source of truth, and does not require reverse-engineering Sync.
pub const BRIDGE_PLUGIN_ID: &str = "canvas-bridge";
pub const BRIDGE_PROTOCOL: u64 = 1;
const BRIDGE_MANIFEST: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../obsidian/canvas-bridge/manifest.json"
));
const BRIDGE_MAIN: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../obsidian/canvas-bridge/main.js"
));

fn bridge_plugin_dir(root: &Path) -> PathBuf {
    root.join(".obsidian")
        .join("plugins")
        .join(BRIDGE_PLUGIN_ID)
}

/// Resolve the hidden plugin directory without following a symlink outside
/// the vault. Bridge installation/status intentionally operate on hidden
/// Obsidian config, so the ordinary markdown path validator cannot protect
/// this location by itself.
fn bridge_plugin_dir_checked(root: &Path) -> Result<PathBuf, String> {
    let canon_root = std::fs::canonicalize(root).map_err(|error| error.to_string())?;
    let candidate = crate::sandbox::canon_through_missing(&bridge_plugin_dir(&canon_root))
        .ok_or_else(|| "could not resolve Canvas Bridge directory".to_string())?;
    if candidate.starts_with(&canon_root) {
        Ok(candidate)
    } else {
        Err("access denied: Canvas Bridge path escapes the vault".into())
    }
}

fn bridge_child_dir_checked(root: &Path, child: &str) -> Result<PathBuf, String> {
    let canon_root = std::fs::canonicalize(root).map_err(|error| error.to_string())?;
    let candidate =
        crate::sandbox::canon_through_missing(&bridge_plugin_dir(&canon_root).join(child))
            .ok_or_else(|| "could not resolve Canvas Bridge directory".to_string())?;
    if candidate.starts_with(&canon_root) {
        Ok(candidate)
    } else {
        Err("access denied: Canvas Bridge path escapes the vault".into())
    }
}

fn write_if_changed(path: &Path, text: &str) -> Result<(), String> {
    if std::fs::read_to_string(path)
        .map(|current| current == text)
        .unwrap_or(false)
    {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "invalid bridge asset file name".to_string())?;
    let tmp = path.with_file_name(format!(".{file_name}.tmp-{}", uuid::Uuid::new_v4()));
    let write_result = std::fs::write(&tmp, text)
        .map_err(|error| error.to_string())
        .and_then(|()| std::fs::rename(&tmp, path).map_err(|error| error.to_string()));
    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_result
}

/// Install or update the bridge assets inside a vault. This never edits
/// `community-plugins.json`: enabling a community plugin is a trust decision
/// that must remain visible in Obsidian's own settings UI.
pub fn install_bridge(root: &Path) -> Result<String, String> {
    if !root.is_dir() {
        return Err(format!("not a directory: {}", root.display()));
    }
    let plugin_dir = bridge_plugin_dir_checked(root)?;
    std::fs::create_dir_all(bridge_child_dir_checked(root, "inbox")?)
        .map_err(|error| error.to_string())?;
    std::fs::create_dir_all(bridge_child_dir_checked(root, "outbox")?)
        .map_err(|error| error.to_string())?;
    write_if_changed(&plugin_dir.join("manifest.json"), BRIDGE_MANIFEST)?;
    write_if_changed(&plugin_dir.join("main.js"), BRIDGE_MAIN)?;
    let manifest: serde_json::Value =
        serde_json::from_str(BRIDGE_MANIFEST).map_err(|error| error.to_string())?;
    manifest
        .get("version")
        .and_then(|version| version.as_str())
        .map(str::to_string)
        .ok_or_else(|| "bridge manifest has no version".to_string())
}

fn read_json_file(path: &Path) -> Option<serde_json::Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn read_bridge_json_file(root: &Path, path: &Path) -> Option<serde_json::Value> {
    let canon_root = std::fs::canonicalize(root).ok()?;
    let contained = crate::sandbox::canon_through_missing(path)?;
    if !contained.starts_with(canon_root) {
        return None;
    }
    if std::fs::metadata(&contained).ok()?.len() > 8 * 1024 * 1024 {
        return None;
    }
    read_json_file(&contained)
}

fn bridge_graph_payload(root: &Path) -> Option<serde_json::Value> {
    let graph = read_bridge_json_file(
        root,
        &bridge_plugin_dir_checked(root)
            .ok()?
            .join("bridge-graph.json"),
    )?;
    let mut nodes = std::collections::BTreeSet::new();
    let mut edges = std::collections::BTreeSet::new();
    for (source, targets) in graph
        .get("resolvedLinks")
        .and_then(|links| links.as_object())
        .into_iter()
        .flatten()
    {
        if !source.to_ascii_lowercase().ends_with(".md") {
            continue;
        }
        nodes.insert(source.clone());
        if let Some(targets) = targets.as_object() {
            for target in targets.keys() {
                if !target.to_ascii_lowercase().ends_with(".md") {
                    continue;
                }
                nodes.insert(target.clone());
                edges.insert((source.clone(), target.clone()));
            }
        }
    }
    let truncated = nodes.len() > 2_500 || edges.len() > 2_500;
    Some(serde_json::json!({
        "updatedAt": graph.get("updatedAt").cloned().unwrap_or(serde_json::Value::Null),
        "nodes": nodes.into_iter().take(2_500).collect::<Vec<_>>(),
        "edges": edges.into_iter().take(2_500).map(|(source, target)| [source, target]).collect::<Vec<_>>(),
        "truncated": truncated,
    }))
}

fn bridge_outbox_payload(root: &Path) -> Vec<serde_json::Value> {
    let Ok(outbox) = bridge_child_dir_checked(root, "outbox") else {
        return Vec::new();
    };
    let mut entries = std::fs::read_dir(outbox)
        .map(|read_dir| {
            read_dir
                .flatten()
                .filter_map(|entry| {
                    let path = entry.path();
                    if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                        return None;
                    }
                    let modified = entry.metadata().and_then(|meta| meta.modified()).ok()?;
                    read_bridge_json_file(root, &path).map(|value| (modified, value))
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    entries.sort_by_key(|(modified, _)| *modified);
    entries
        .into_iter()
        .rev()
        .take(20)
        .map(|(_, value)| value)
        .collect()
}

/// Read-only bridge snapshot. State is the plugin heartbeat; graph is the
/// real Obsidian metadata cache serialized by the plugin, converted to the
/// shape Canvas already renders.
pub fn bridge_status(root: &Path) -> serde_json::Value {
    let Some(plugin_dir) = bridge_plugin_dir_checked(root).ok() else {
        return serde_json::json!({
            "installed": false,
            "version": null,
            "state": null,
            "graph": null,
            "outbox": [],
        });
    };
    let manifest_path = plugin_dir.join("manifest.json");
    let installed = manifest_path.is_file() && plugin_dir.join("main.js").is_file();
    let manifest = read_bridge_json_file(root, &manifest_path);
    let version = manifest
        .as_ref()
        .and_then(|value| value.get("version"))
        .and_then(|version| version.as_str())
        .map(str::to_string);
    let state = read_bridge_json_file(root, &plugin_dir.join("bridge-state.json"));
    serde_json::json!({
        "installed": installed,
        "version": version,
        "state": state,
        "graph": bridge_graph_payload(root),
        "outbox": bridge_outbox_payload(root),
    })
}

fn validate_bridge_note_path(path: &str) -> Result<String, String> {
    let rel = Path::new(path);
    if rel.is_absolute()
        || rel.components().any(|component| {
            matches!(
                component,
                std::path::Component::Prefix(_)
                    | std::path::Component::RootDir
                    | std::path::Component::ParentDir
            )
        })
        || path
            .split(['/', '\\'])
            .any(|part| part.starts_with('.') || part.eq_ignore_ascii_case(".obsidian"))
    {
        return Err("access denied: bridge command path escapes the vault".into());
    }
    let normalized = path.replace('\\', "/");
    let normalized = normalized.trim_matches('/').to_string();
    if normalized.is_empty() {
        return Err("bridge command path must not be empty".into());
    }
    if !normalized.to_ascii_lowercase().ends_with(".md") {
        return Err("bridge commands may only target markdown notes".into());
    }
    Ok(normalized)
}

/// Queue a command for the plugin using an atomic rename, so Obsidian never
/// reads a partially-written JSON command.
pub fn queue_bridge_command(
    root: &Path,
    id: &str,
    command_type: &str,
    path: Option<&str>,
    create: bool,
) -> Result<(), String> {
    if !matches!(
        command_type,
        "open_note" | "create_or_open_note" | "sync_now"
    ) {
        return Err(format!("unsupported bridge command: {command_type}"));
    }
    if id.is_empty()
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err("invalid bridge command id".into());
    }
    let path = path.map(validate_bridge_note_path).transpose()?;
    if matches!(command_type, "open_note" | "create_or_open_note") && path.is_none() {
        return Err("bridge open command requires a note path".into());
    }
    let inbox = bridge_child_dir_checked(root, "inbox")?;
    if !inbox.is_dir() {
        return Err("Canvas Bridge is not installed in this vault".into());
    }
    let command = serde_json::json!({
        "protocol": BRIDGE_PROTOCOL,
        "id": id,
        "type": command_type,
        "path": path,
        "create": create,
    });
    let tmp = inbox.join(format!(".{id}.tmp-{}", uuid::Uuid::new_v4()));
    let write_result = std::fs::write(
        &tmp,
        serde_json::to_string_pretty(&command).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())
    .and_then(|()| {
        std::fs::rename(&tmp, inbox.join(format!("{id}.json"))).map_err(|error| error.to_string())
    });
    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_result
}

#[cfg(test)]
mod bridge_tests {
    use super::{bridge_status, install_bridge, queue_bridge_command};

    #[test]
    fn install_writes_plugin_assets_and_status_reads_state_graph_and_outbox() {
        let dir = tempfile::tempdir().unwrap();
        let version = install_bridge(dir.path()).unwrap();
        assert_eq!(version, "0.1.1");
        let plugin = dir.path().join(".obsidian/plugins/canvas-bridge");
        assert!(plugin.join("manifest.json").is_file());
        assert!(plugin.join("main.js").is_file());
        assert!(plugin.join("inbox").is_dir());
        assert!(plugin.join("outbox").is_dir());

        std::fs::write(
            plugin.join("bridge-state.json"),
            r#"{"protocol":1,"activeFile":"A.md","heartbeatAt":"2026-12-09T00:00:00Z"}"#,
        )
        .unwrap();
        std::fs::write(
            plugin.join("bridge-graph.json"),
            r#"{"resolvedLinks":{"A.md":{"B.md":2,"image.png":1},"B.md":{}},"unresolvedLinks":{}}"#,
        )
        .unwrap();
        std::fs::write(
            plugin.join("outbox/cmd-1.json"),
            r#"{"protocol":1,"id":"cmd-1","ok":true}"#,
        )
        .unwrap();

        let status = bridge_status(dir.path());
        assert_eq!(status["installed"], true);
        assert_eq!(status["version"], "0.1.1");
        assert_eq!(status["state"]["activeFile"], "A.md");
        assert_eq!(status["graph"]["edges"][0][0], "A.md");
        assert_eq!(status["graph"]["edges"][0][1], "B.md");
        assert!(!status["graph"]["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|node| node == "image.png"));
        assert_eq!(status["outbox"][0]["id"], "cmd-1");
    }

    #[test]
    fn queued_commands_are_atomic_json_and_note_paths_are_validated() {
        let dir = tempfile::tempdir().unwrap();
        assert!(queue_bridge_command(
            dir.path(),
            "cmd-1",
            "open_note",
            Some("folder/note.md"),
            false
        )
        .unwrap_err()
        .contains("not installed"));
        install_bridge(dir.path()).unwrap();

        queue_bridge_command(
            dir.path(),
            "cmd-1",
            "open_note",
            Some("folder\\note.md"),
            false,
        )
        .unwrap();
        let inbox = dir
            .path()
            .join(".obsidian/plugins/canvas-bridge/inbox/cmd-1.json");
        let command: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(inbox).unwrap()).unwrap();
        assert_eq!(command["protocol"], 1);
        assert_eq!(command["type"], "open_note");
        assert_eq!(command["path"], "folder/note.md");

        for bad in [
            "../outside.md",
            ".obsidian/plugins/x.md",
            "folder/note.txt",
            "/absolute.md",
        ] {
            assert!(
                queue_bridge_command(dir.path(), "bad-1", "open_note", Some(bad), false).is_err()
            );
        }
        assert!(queue_bridge_command(
            dir.path(),
            "bad-2",
            "reveal_in_finder",
            Some("note.md"),
            false
        )
        .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn bridge_status_does_not_read_symlinked_state_outside_the_vault() {
        let dir = tempfile::tempdir().unwrap();
        install_bridge(dir.path()).unwrap();
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.json");
        std::fs::write(&secret, r#"{"activeFile":"secret.md"}"#).unwrap();
        let state_link = dir
            .path()
            .join(".obsidian/plugins/canvas-bridge/bridge-state.json");
        std::os::unix::fs::symlink(&secret, state_link).unwrap();

        assert!(bridge_status(dir.path())["state"].is_null());
    }

    #[cfg(unix)]
    #[test]
    fn bridge_install_refuses_an_inbox_symlink_escape() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let plugin = dir.path().join(".obsidian/plugins/canvas-bridge");
        std::fs::create_dir_all(&plugin).unwrap();
        std::os::unix::fs::symlink(outside.path(), plugin.join("inbox")).unwrap();

        assert!(install_bridge(dir.path()).is_err());
        assert!(!outside.path().join("cmd-1.json").exists());
    }

    #[cfg(unix)]
    #[test]
    fn bridge_install_refuses_a_hidden_config_symlink_escape() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join(".obsidian")).unwrap();

        assert!(install_bridge(dir.path()).is_err());
        assert!(!outside
            .path()
            .join("plugins/canvas-bridge/main.js")
            .exists());
        assert_eq!(bridge_status(dir.path())["installed"], false);
    }
}

#[cfg(test)]
mod checked_write_tests {
    use super::{
        create_text_if_absent, rename_note_noreplace, write_snapshot_text,
        write_text_if_digest_matches, write_text_if_unchanged,
    };

    #[test]
    fn an_already_saved_draft_succeeds_with_a_stale_base() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("note.md");
        std::fs::write(&note, "canvas draft\r\n").unwrap();

        assert_eq!(
            write_text_if_unchanged(&note, "canvas draft\r\n", Some("original")),
            Ok(())
        );
        assert_eq!(
            write_text_if_unchanged(&note, "canvas draft\n", Some("original")),
            Err("file changed on disk; reload before saving".into())
        );
        assert_eq!(std::fs::read(note).unwrap(), b"canvas draft\r\n");
    }

    #[test]
    fn external_edit_is_preserved_when_the_loaded_base_is_stale() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("note.md");
        std::fs::write(&note, "edited in Obsidian").unwrap();

        let result = write_text_if_unchanged(&note, "canvas draft", Some("original"));

        assert_eq!(
            result,
            Err("file changed on disk; reload before saving".into())
        );
        assert_eq!(std::fs::read_to_string(note).unwrap(), "edited in Obsidian");
    }

    #[test]
    fn an_externally_removed_note_is_not_silently_recreated() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("note.md");

        let result = write_text_if_unchanged(&note, "canvas draft", Some("original"));

        assert_eq!(
            result,
            Err("file was removed from disk; reload before saving".into())
        );
        assert!(!note.exists());
    }

    #[test]
    fn a_deleted_snapshot_can_be_recreated_but_a_replacement_is_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let snapshot = dir.path().join("Snapshot.md");
        write_snapshot_text(&snapshot, "new snapshot", Some("deleted snapshot")).unwrap();
        std::fs::write(&snapshot, "replaced externally").unwrap();

        assert!(write_snapshot_text(&snapshot, "new snapshot", Some("deleted snapshot")).is_err());
        assert!(write_snapshot_text(&snapshot, "new snapshot", None).is_err());
        assert_eq!(
            std::fs::read_to_string(snapshot).unwrap(),
            "replaced externally"
        );
    }

    #[test]
    fn unverifiable_disk_content_is_not_written_or_recreated() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("note.md");
        let unreadable_as_text = [0xff];
        std::fs::write(&note, unreadable_as_text).unwrap();

        let ordinary = write_text_if_unchanged(&note, "draft", Some("original"));
        let snapshot = write_snapshot_text(&note, "draft", Some("original"));
        for result in [ordinary, snapshot] {
            assert!(result
                .unwrap_err()
                .starts_with("could not verify current file before saving"));
        }
        assert_eq!(std::fs::read(note).unwrap(), unreadable_as_text);
    }

    #[test]
    fn digest_base_saves_only_when_the_current_note_matches() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("note.md");
        std::fs::write(&note, "original").unwrap();
        let digest = "0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5";

        write_text_if_digest_matches(&note, "updated", digest).unwrap();
        assert_eq!(std::fs::read_to_string(&note).unwrap(), "updated");

        let stale = write_text_if_digest_matches(&note, "overwrite", digest);
        assert_eq!(
            stale,
            Err("file changed on disk; reload before saving".into())
        );
        assert_eq!(std::fs::read_to_string(&note).unwrap(), "updated");
        assert_eq!(
            write_text_if_digest_matches(&note, "overwrite", "not-a-digest"),
            Err("invalid vault base digest".into())
        );
    }

    #[test]
    fn unchanged_notes_save_and_new_notes_can_be_created() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("nested").join("note.md");
        std::fs::create_dir_all(note.parent().unwrap()).unwrap();
        std::fs::write(&note, "original").unwrap();

        write_text_if_unchanged(&note, "updated", Some("original")).unwrap();
        assert_eq!(std::fs::read_to_string(&note).unwrap(), "updated");

        let created = dir.path().join("new").join("note.md");
        write_text_if_unchanged(&created, "first draft", None).unwrap();
        assert_eq!(std::fs::read_to_string(created).unwrap(), "first draft");
    }

    #[test]
    fn exclusive_create_preserves_a_note_created_by_another_editor() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("nested").join("note.md");
        std::fs::create_dir_all(note.parent().unwrap()).unwrap();
        std::fs::write(&note, "written in Obsidian").unwrap();

        let error = create_text_if_absent(&note, "# note\n").unwrap_err();

        assert!(error.contains("already exists"));
        assert_eq!(
            std::fs::read_to_string(note).unwrap(),
            "written in Obsidian"
        );

        let fresh = dir.path().join("new").join("note.md");
        create_text_if_absent(&fresh, "# new note\n").unwrap();
        assert_eq!(std::fs::read_to_string(fresh).unwrap(), "# new note\n");
    }

    #[test]
    fn case_only_note_rename_preserves_contents() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("CaseNote.md");
        let destination = dir.path().join("casenote.md");
        std::fs::write(&source, "note contents").unwrap();

        rename_note_noreplace(&source, &destination).unwrap();

        assert_eq!(
            std::fs::read_to_string(&destination).unwrap(),
            "note contents"
        );
    }

    #[test]
    fn case_distinct_existing_note_is_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("Source.md");
        let destination = dir.path().join("source.md");
        std::fs::write(&source, "source contents").unwrap();
        // Case-insensitive filesystems resolve both spellings to the same
        // file, so the distinct-destination collision exists only elsewhere.
        if destination.exists() {
            return;
        }
        std::fs::write(&destination, "destination contents").unwrap();

        let error = rename_note_noreplace(&source, &destination).unwrap_err();

        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(&source).unwrap(), "source contents");
        assert_eq!(
            std::fs::read_to_string(&destination).unwrap(),
            "destination contents"
        );
    }
}

/// Every place Obsidian might keep its vault registry on any platform.
/// This is a candidate scan — entries for other platforms simply never
/// exist and cost nothing, which keeps the Unix ordering byte-identical
/// while Windows gains its native locations. Home resolution is portable:
/// `HOME` is typically unset on Windows, where the scan would otherwise
/// have nothing to work with.
fn obsidian_config_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(h) = crate::paths::home_dir() {
        // macOS — chained joins rather than a "/"-laden literal: separator
        // characters belong to the platform path parser, not to our strings.
        out.push(
            h.join("Library")
                .join("Application Support")
                .join("obsidian")
                .join("obsidian.json"),
        );
        // Linux
        out.push(h.join(".config").join("obsidian").join("obsidian.json"));
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        out.push(
            PathBuf::from(appdata)
                .join("obsidian")
                .join("obsidian.json"),
        ); // Windows
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        out.push(PathBuf::from(xdg).join("obsidian").join("obsidian.json"));
    }
    // The platform-preferred config dir as a safety net: on Windows this
    // is the roaming folder resolved through the known-folder API, which
    // still answers when APPDATA is missing from the environment (service
    // accounts, hardened shells). Deduped — on macOS/Linux it usually
    // restates one of the home-based candidates above.
    if let Some(cfg) = dirs::config_dir() {
        let p = cfg.join("obsidian").join("obsidian.json");
        if !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

fn push_vault(out: &mut Vec<VaultLocation>, path: PathBuf) {
    if !path.is_dir() {
        return;
    }
    let canon = std::fs::canonicalize(&path).unwrap_or(path);
    let key = canon.to_string_lossy().to_string();
    if out.iter().any(|v| v.path == key) {
        return;
    }
    let name = canon
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| key.clone());
    out.push(VaultLocation { name, path: key });
}

/// Vaults Obsidian already knows (`obsidian.json`), plus any folder with a
/// `.obsidian/` marker in the usual places (covers vaults Obsidian has not
/// registered yet on this machine).
pub fn discover() -> Vec<VaultLocation> {
    let mut out: Vec<VaultLocation> = Vec::new();
    for cfg in obsidian_config_candidates() {
        if let Ok(text) = std::fs::read_to_string(&cfg) {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(vaults) = json.get("vaults").and_then(|v| v.as_object()) {
                    for v in vaults.values() {
                        if let Some(p) = v.get("path").and_then(|p| p.as_str()) {
                            push_vault(&mut out, PathBuf::from(p));
                        }
                    }
                }
            }
        }
    }
    {
        // Scan bases are platform-aware: Unix scans the profile's
        // Documents/Desktop/root exactly as before; Windows also scans the
        // known-folder locations, which OneDrive redirection moves away
        // from the profile defaults.
        for base in crate::paths::home_scan_bases() {
            if let Ok(rd) = std::fs::read_dir(&base) {
                for e in rd.flatten().take(200) {
                    let p = e.path();
                    if p.join(".obsidian").is_dir() {
                        push_vault(&mut out, p);
                    }
                }
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Make `dir` a first-class Obsidian vault on this machine: creates the
/// `.obsidian/` marker folder and writes the vault into obsidian.json so
/// Obsidian's vault switcher offers it. Returns the refreshed vault list.
pub fn register(dir: &str) -> Result<Vec<VaultLocation>, String> {
    let root = PathBuf::from(dir);
    if !root.is_dir() {
        return Err(format!("not a directory: {dir}"));
    }
    std::fs::create_dir_all(root.join(".obsidian")).map_err(|e| e.to_string())?;

    // No registry anywhere yet: write the fresh one where Obsidian itself
    // looks on this platform. `dirs::config_dir` encodes exactly that —
    // ~/Library/Application Support on macOS (the historical fallback
    // here, byte-identical), $XDG_CONFIG_HOME/~/.config on Linux (the old
    // fallback wrote the macOS path even on Linux, where Obsidian never
    // reads it), %APPDATA% on Windows.
    let cfg = obsidian_config_candidates()
        .into_iter()
        .find(|p| p.is_file())
        .or_else(|| dirs::config_dir().map(|c| c.join("obsidian").join("obsidian.json")))
        .ok_or_else(|| "cannot locate obsidian.json (no user config directory)".to_string())?;

    let mut json = std::fs::read_to_string(&cfg)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .unwrap_or_else(|| serde_json::json!({ "vaults": {} }));
    if !json.is_object() {
        json = serde_json::json!({ "vaults": {} });
    }
    if json.get("vaults").and_then(|v| v.as_object()).is_none() {
        json["vaults"] = serde_json::json!({});
    }
    let canon = std::fs::canonicalize(&root).unwrap_or(root);
    let path = canon.to_string_lossy().to_string();
    let vaults = json["vaults"].as_object_mut().unwrap();
    let known = vaults
        .values()
        .any(|v| v.get("path").and_then(|p| p.as_str()) == Some(path.as_str()));
    if !known {
        let id = uuid::Uuid::new_v4().simple().to_string()[..16].to_string();
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        vaults.insert(
            id,
            serde_json::json!({ "path": path, "ts": ts, "open": false }),
        );
        if let Some(parent) = cfg.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(
            &cfg,
            serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(discover())
}
