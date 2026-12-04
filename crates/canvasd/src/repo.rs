//! Repository explorer primitives shared by the daemon and the Tauri
//! shell: file listing, capped text reads, base-matched atomic writes and
//! registered-workspace resolution. Authorization differs per runtime
//! (the daemon gates reads through the vault sandbox, the native shell
//! through workspace registration) — what lives here is the part that
//! must never drift: what happens once a file is resolved.

use std::path::{Path, PathBuf};

use crate::paths::{expand_tilde, wire_rel_path};
use crate::store::Store;

/// Recursively list `.md` files under a vault root. Skips dotfiles,
/// node_modules/target/dist/build, never follows symlinks, caps the
/// traversal at 5000 pending+found paths.
pub fn vault_list_entries(root: &PathBuf) -> std::io::Result<Vec<String>> {
    let mut entries = Vec::new();
    let mut stack = vec![root.clone()];
    while let Some(d) = stack.pop() {
        let listing = match std::fs::read_dir(&d) {
            Err(error) if &d == root => return Err(error),
            listing => listing,
        };
        if let Ok(rd) = listing {
            for e in rd.flatten() {
                let p = e.path();
                let name = e.file_name().to_string_lossy().to_string();
                if name.starts_with('.')
                    || matches!(name.as_str(), "node_modules" | "target" | "dist" | "build")
                {
                    continue;
                }
                // Never follow symlinks — a vault must not escape
                // itself through a linked dir.
                if e.file_type().map(|t| t.is_symlink()).unwrap_or(true) {
                    continue;
                }
                if p.is_dir() && stack.len() + entries.len() < 5000 {
                    stack.push(p);
                } else if name.ends_with(".md") || is_vault_image(&name) {
                    if let Ok(rel) = p.strip_prefix(root) {
                        // Wire format is forward-slash on every platform —
                        // the client splits/matches on `/` (Obsidian style).
                        entries.push(wire_rel_path(rel));
                    }
                }
            }
        }
    }
    entries.sort();
    Ok(entries)
}

/// Image attachments Obsidian shows in the file explorer — listed beside
/// the notes so `![[img.png]]` embeds can resolve them.
fn is_vault_image(name: &str) -> bool {
    matches!(
        name.rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "ico"
    )
}

/// Recursively list ALL files under a repo root for the explorer panel.
/// Same discipline as the vault walker: no dotfiles, no heavy build
/// dirs, never follow symlinks, capped.
pub fn tree_entries(root: &PathBuf) -> Vec<String> {
    let mut entries = Vec::new();
    let mut stack = vec![root.clone()];
    while let Some(d) = stack.pop() {
        if let Ok(rd) = std::fs::read_dir(&d) {
            for e in rd.flatten() {
                let p = e.path();
                let name = e.file_name().to_string_lossy().to_string();
                if name.starts_with('.')
                    || matches!(name.as_str(), "node_modules" | "target" | "dist" | "build")
                {
                    continue;
                }
                if e.file_type().map(|t| t.is_symlink()).unwrap_or(true) {
                    continue;
                }
                if p.is_dir() && stack.len() + entries.len() < 6000 {
                    stack.push(p);
                } else if p.is_file() {
                    if let Ok(rel) = p.strip_prefix(root) {
                        entries.push(wire_rel_path(rel));
                    }
                }
            }
        }
    }
    entries.sort();
    entries
}

/// Read a resolved repo file as viewable text: regular file, at most
/// 256 KiB, no NUL in the first chunk (binary refusal), valid UTF-8.
/// `path` is the client-facing relative name used in error messages.
/// Authorization is the caller's job — this only decides viewability.
pub fn read_viewable_text(file: &Path, path: &str) -> Result<String, String> {
    if !file.is_file() {
        return Err(format!("read failed: {path}"));
    }
    // 256 KiB cap — the viewer is for code, not binaries or minified
    // bundles. Size-check BEFORE reading: an oversized file must never
    // enter runtime memory.
    let too_big = std::fs::metadata(file)
        .map(|md| md.len() > 256 * 1024)
        .unwrap_or(false);
    if too_big {
        return Err(format!("file too large to view (256 KiB cap): {path}"));
    }
    let bytes = std::fs::read(file).map_err(|_| format!("read failed: {path}"))?;
    if bytes.len() > 256 * 1024 {
        return Err(format!("file too large to view (256 KiB cap): {path}"));
    }
    // A NUL in the first chunk means binary: refuse.
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return Err(format!("binary file — not viewable: {path}"));
    }
    String::from_utf8(bytes).map_err(|_| format!("file is not UTF-8 text: {path}"))
}

/// Write `text` over `file` after verifying the on-disk content still
/// matches the editor's base — the shared save core behind both
/// runtimes' `repo_write`. Authorization/path resolution is the caller's
/// job; `path` is the client-facing name for error messages.
pub fn write_text_if_base_matches(
    file: &Path,
    path: &str,
    text: &str,
    base_text: &str,
) -> Result<(), String> {
    if text.len() > 256 * 1024 || text.as_bytes().contains(&0) {
        return Err("file exceeds the 256 KiB text editor limit".into());
    }
    if !file.is_file() {
        return Err(format!("write refused: file does not exist: {path}"));
    }
    // Keep the save path bounded too: a file can grow after the editor's
    // initial read, and must not be loaded unboundedly just to compare the
    // optimistic-concurrency base text.
    let too_big = std::fs::metadata(file)
        .map(|metadata| metadata.len() > 256 * 1024)
        .unwrap_or(false);
    if too_big {
        return Err(format!("file too large to view (256 KiB cap): {path}"));
    }
    let current =
        std::fs::read_to_string(file).map_err(|_| format!("file is not UTF-8 text: {path}"))?;
    if current != base_text {
        return Err(format!(
            "file changed on disk; reload before saving: {path}"
        ));
    }
    atomic_replace_text(file, text)
}

/// Crash-safe text replacement: write a sibling temp file with the
/// original permissions, fsync, rename over the target. Never truncates
/// the original on failure.
pub fn atomic_replace_text(path: &Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
    let parent = path
        .parent()
        .ok_or_else(|| "write failed: missing parent directory".to_string())?;
    let name = path
        .file_name()
        .ok_or_else(|| "write failed: missing file name".to_string())?
        .to_string_lossy();
    let permissions = std::fs::metadata(path)
        .map_err(|e| format!("write failed: {e}"))?
        .permissions();
    for _ in 0..8 {
        let temp = parent.join(format!(
            ".{name}.canvas-save-{}-{}",
            std::process::id(),
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
        ));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            use std::os::unix::fs::PermissionsExt;
            options.mode(permissions.mode());
        }
        match options.open(&temp) {
            Ok(mut file) => {
                let result = (|| {
                    file.write_all(text.as_bytes())
                        .map_err(|e| format!("write failed: {e}"))?;
                    file.sync_all().map_err(|e| format!("write failed: {e}"))?;
                    std::fs::set_permissions(&temp, permissions)
                        .map_err(|e| format!("write failed: {e}"))?;
                    std::fs::rename(&temp, path).map_err(|e| format!("write failed: {e}"))
                })();
                if result.is_err() {
                    let _ = std::fs::remove_file(&temp);
                }
                return result;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("write failed: {error}")),
        }
    }
    Err("write failed: could not allocate temporary file".into())
}

/// Resolve `path` inside `root` with containment enforcement: no
/// absolute paths, no `..`, canonicalized target must stay inside the
/// canonical root. Used by the native shell, whose repo access is gated
/// by workspace registration rather than the vault sandbox.
pub fn resolve_within(root: &Path, path: &str) -> Result<PathBuf, String> {
    let rel = Path::new(path);
    if rel.is_absolute()
        || rel.components().any(|c| {
            matches!(
                c,
                std::path::Component::Prefix(_)
                    | std::path::Component::RootDir
                    | std::path::Component::ParentDir
            )
        })
    {
        return Err("access denied: path escapes the repository".into());
    }
    let canonical =
        std::fs::canonicalize(root.join(rel)).map_err(|_| format!("read failed: {path}"))?;
    let root = std::fs::canonicalize(root).map_err(|e| e.to_string())?;
    if !canonical.starts_with(&root) || !canonical.is_file() {
        return Err("access denied: path is outside the repository".into());
    }
    Ok(canonical)
}

/// Resolve a repository directory for Code Editor access. Vault roots are
/// intentionally broader than writable repository roots, so access is
/// limited to the board repo and repos explicitly registered as
/// workspaces.
pub fn registered_dir(repo_root: &Path, store: &Store, dir: &str) -> Result<PathBuf, String> {
    // Tilde expansion is portable: HOME is typically unset on Windows,
    // where the profile folder is the home — see paths::expand_tilde.
    let requested = expand_tilde(dir);
    let mut roots = vec![repo_root.to_path_buf()];
    let workspaces = store.workspaces_snapshot().map_err(|e| e.to_string())?;
    roots.extend(
        workspaces
            .into_iter()
            .map(|(_, _, repo, _)| expand_tilde(&repo)),
    );

    for root in roots {
        let Ok(root) = std::fs::canonicalize(root) else {
            continue;
        };
        let candidate = if requested.is_absolute() {
            requested.clone()
        } else {
            root.join(&requested)
        };
        let Ok(candidate) = std::fs::canonicalize(candidate) else {
            continue;
        };
        if candidate.starts_with(&root) && candidate.is_dir() {
            return Ok(candidate);
        }
    }
    Err(format!(
        "access denied: repository is not registered or not found: {dir}"
    ))
}
