//! Native Obsidian integration surface: a vault is just a folder of
//! markdown files. Discovery reads Obsidian's own `obsidian.json` registry
//! (macOS/Windows/Linux) and `.obsidian/` markers; registration writes the
//! marker and adds the folder to that registry so the real Obsidian app
//! lists the same vault.

use crate::protocol::VaultLocation;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// Persist an operator-approved sandbox root without replacing entries that
/// another canvasd/Tauri process may have appended concurrently.
pub fn persist_allowed_root(config_dir: &Path, root: &Path) -> Result<(), String> {
    use std::io::Write;

    let line = root.to_string_lossy();
    if line.contains('\n') || line.contains('\r') {
        return Err("access grant path cannot contain a newline".into());
    }
    std::fs::create_dir_all(config_dir).map_err(|error| {
        format!(
            "could not create Canvas config directory {}: {error}",
            config_dir.display()
        )
    })?;
    let list = config_dir.join("allowed-roots");
    let previous = match std::fs::read_to_string(&list) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => {
            return Err(format!(
                "could not read access grants {}: {error}",
                list.display()
            ))
        }
    };
    if previous.lines().any(|entry| entry.trim() == line) {
        return Ok(());
    }

    let mut addition = String::new();
    if !previous.is_empty() && !previous.ends_with('\n') {
        addition.push('\n');
    }
    addition.push_str(&line);
    addition.push('\n');
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&list)
        .map_err(|error| format!("could not open access grants {}: {error}", list.display()))?;
    file.write_all(addition.as_bytes())
        .map_err(|error| format!("could not persist access grant {}: {error}", list.display()))
}

/// Extract Obsidian wikilinks and local Markdown links for graph/backlink views.
/// Headings and aliases are presentation details; graph edges target notes.
pub fn note_links(text: &str) -> Vec<String> {
    let mut links = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("[[") {
        let inner = &rest[start + 2..];
        let Some(end) = inner.find("]]") else { break };
        let target = inner[..end]
            .split('|')
            .next()
            .unwrap_or("")
            .split('#')
            .next()
            .unwrap_or("")
            .trim();
        if !target.is_empty() {
            links.push(target.to_string());
        }
        rest = &inner[end + 2..];
    }

    let mut rest = text;
    while let Some(start) = rest.find("](") {
        let inner = &rest[start + 2..];
        let Some(end) = inner.find(')') else { break };
        let target = inner[..end]
            .trim()
            .trim_start_matches('<')
            .trim_end_matches('>');
        let target = target.split(['#', '?']).next().unwrap_or("").trim();
        if target.to_lowercase().ends_with(".md") {
            links.push(target.to_string());
        }
        rest = &inner[end + 1..];
    }
    links
}

/// Resolve an Obsidian/Markdown link against vault entries. Explicit paths
/// match from the vault root or source folder; bare names prefer the source
/// folder and only fall back to a vault-wide basename when that name is unique.
/// Ambiguous names stay unresolved instead of producing a false graph edge.
pub fn resolve_note_link(entries: &[String], source: &str, name: &str) -> Option<String> {
    fn normalize(path: &str) -> Option<String> {
        let mut parts: Vec<&str> = Vec::new();
        let normalized = path.replace('\\', "/");
        for part in normalized.split('/') {
            match part {
                "" | "." => {}
                ".." if parts.pop().is_none() => return None,
                ".." => {}
                other => parts.push(other),
            }
        }
        Some(parts.join("/").to_lowercase())
    }
    fn with_extension(name: &str) -> String {
        if name.to_lowercase().ends_with(".md") {
            name.to_string()
        } else {
            format!("{name}.md")
        }
    }

    let raw = name.trim().split('#').next()?.trim();
    if raw.is_empty() {
        return None;
    }
    let target = with_extension(raw.trim_start_matches('/'));
    let target_key = normalize(&target)?;
    let find_path = |candidate: &str| -> Option<String> {
        let key = normalize(candidate)?;
        entries
            .iter()
            .find(|entry| normalize(entry).as_deref() == Some(key.as_str()))
            .cloned()
    };

    if raw.contains('/') || raw.contains('\\') {
        if let Some(path) = find_path(&target) {
            return Some(path);
        }
        let parent = std::path::Path::new(source).parent()?.to_string_lossy();
        return find_path(&format!("{parent}/{target}"));
    }

    let parent = std::path::Path::new(source)
        .parent()
        .unwrap_or_else(|| Path::new(""));
    if let Some(path) = find_path(&parent.join(&target).to_string_lossy()) {
        return Some(path);
    }
    let basename = target_key.rsplit('/').next()?;
    let mut matches = entries.iter().filter(|entry| {
        normalize(entry)
            .and_then(|key| key.rsplit('/').next().map(str::to_string))
            .as_deref()
            == Some(basename)
    });
    let first = matches.next()?.clone();
    if matches.next().is_some() {
        None
    } else {
        Some(first)
    }
}

// Vault writes can arrive on multiple client connections (or through the
// desktop command bridge) at the same time. Keep the compare-and-write window
// serialized inside this process so two stale editors cannot both pass the
// base check and then overwrite one another.
static GUARDED_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// Write only if the on-disk contents match the editor's base; if they
/// already match the draft, succeed without writing. `None` is reserved
/// for legacy/unconditional writes and creation flows with no loaded base.
pub fn write_text_if_unchanged(
    path: &Path,
    text: &str,
    base_text: Option<&str>,
) -> Result<(), String> {
    write_text_checked(path, text, base_text, false)
}

pub fn write_snapshot_text(path: &Path, text: &str, base_text: Option<&str>) -> Result<(), String> {
    if base_text.is_none() {
        return create_text_if_absent(path, text);
    }
    write_text_checked(path, text, base_text, true)
}

fn write_text_checked(
    path: &Path,
    text: &str,
    base_text: Option<&str>,
    recreate_missing: bool,
) -> Result<(), String> {
    let _write_guard = GUARDED_WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(base_text) = base_text {
        match std::fs::read_to_string(path) {
            Ok(current) if current == text => return Ok(()),
            Ok(current) if current == base_text => {}
            Ok(_) => return Err("file changed on disk; reload before saving".into()),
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

/// Move a vault note into `.trash` without replacing an earlier trash entry
/// or exposing a copy-then-delete window to concurrent Obsidian saves.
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

#[cfg(test)]
mod checked_write_tests {
    use super::{
        create_text_if_absent, rename_note_noreplace, write_snapshot_text, write_text_if_unchanged,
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
