//! Filesystem sandbox shared by the daemon and the Tauri shell: every
//! vault/repo path is validated server-side, never trusted from the
//! client. One implementation, two runtimes — previously each maintained
//! a copy and they had already started to drift.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[cfg(not(windows))]
pub const SANDBOX_HINT: &str = " — open the vault from the Vault panel to grant access, or add its path to ~/.config/canvas/allowed-roots (one per line)";
#[cfg(windows)]
pub const SANDBOX_HINT: &str = " — open the vault from the Vault panel to grant access, or add its path to %APPDATA%\\canvas\\allowed-roots (one per line)";

/// Canonicalize a path that may not fully exist yet: canonicalize the
/// deepest existing ancestor and re-append the missing tail. New vault
/// folders inside an allowed root therefore initialize fine, while a
/// missing ancestor outside every root still fails the caller's
/// allowed-roots check.
pub fn canon_through_missing(path: &Path) -> Option<PathBuf> {
    let mut probe = path.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if std::fs::symlink_metadata(&probe).is_ok() {
            break;
        }
        match (probe.file_name(), probe.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name.to_os_string());
                probe = parent.to_path_buf();
            }
            _ => return None,
        }
    }
    let mut resolved = std::fs::canonicalize(&probe).ok()?;
    for comp in tail.iter().rev() {
        resolved.push(comp);
    }
    Some(resolved)
}

/// Is `canon_root` inside an allowed root?
pub fn root_allowed(allowed_roots: &Mutex<Vec<PathBuf>>, canon_root: &Path) -> bool {
    allowed_roots
        .lock()
        .unwrap()
        .iter()
        .any(|root| canon_root.starts_with(root))
}

/// Push a root into the in-memory allowed list unless already covered.
pub fn push_allowed_root(roots: &mut Vec<PathBuf>, canon_root: PathBuf) {
    if !roots.iter().any(|root| canon_root.starts_with(root)) {
        roots.push(canon_root);
    }
}

/// Deska-style sandbox: every vault path is validated in the runtime,
/// never trusted from the client.
///
/// - `path` must be relative — an absolute path would make `root.join`
///   REPLACE the root, escaping the vault entirely.
/// - no `..` components — no traversal above the root.
/// - the canonicalized root must sit inside an allowed root
///   (`.canvas/allowed-roots`, one per line, plus the board repo itself).
/// - the target, canonicalized through its deepest existing ancestor,
///   must stay inside the canonical root — kills symlink escapes, which
///   the naive `!path.contains("..")` check never saw.
pub fn resolve(
    allowed_roots: &Mutex<Vec<PathBuf>>,
    dir: &str,
    path: &str,
) -> Result<PathBuf, String> {
    let rel = Path::new(path);
    if rel.is_absolute() {
        return Err("access denied: absolute paths are not allowed".into());
    }
    // Reject roots/prefixes component-wise too, not just `..`: on Windows
    // `\foo` carries a RootDir without being `is_absolute` (no drive
    // prefix), and `C:` is a drive-relative Prefix — both would bend the
    // probe away from the vault root before the final containment check
    // caught them. Same rule sanitize_relpath already applies to cwd.
    if rel.components().any(|c| {
        matches!(
            c,
            std::path::Component::Prefix(_)
                | std::path::Component::RootDir
                | std::path::Component::ParentDir
        )
    }) {
        return Err("access denied: path escapes the vault".into());
    }
    let canon_root = canon_through_missing(Path::new(dir))
        .ok_or_else(|| format!("access denied: vault root not found: {dir}"))?;
    if !root_allowed(allowed_roots, &canon_root) {
        return Err(format!(
            "access denied: path is outside allowed directories{SANDBOX_HINT}"
        ));
    }
    // Walk the components that exist: any symlink in the chain must
    // resolve inside the vault. `symlink_metadata` (lstat) sees dangling
    // links that `exists()` misses — a dangling symlink is never a
    // legitimate write target, because the write would follow it and
    // create the file wherever it points.
    let mut probe = canon_root.clone();
    for comp in rel.components() {
        probe.push(comp.as_os_str());
        if let Ok(meta) = std::fs::symlink_metadata(&probe) {
            if meta.file_type().is_symlink() {
                match std::fs::canonicalize(&probe) {
                    Ok(canon) if canon.starts_with(&canon_root) => {
                        probe = canon;
                    }
                    // Dangling or escaping link — refuse outright.
                    _ => return Err("access denied: path is outside allowed directories".into()),
                }
            }
        }
    }
    if !probe.starts_with(&canon_root) {
        return Err("access denied: path is outside allowed directories".into());
    }
    Ok(probe)
}

/// The canonical vault root itself, allowed-roots checked.
pub fn dir(allowed_roots: &Mutex<Vec<PathBuf>>, dir: &str) -> Result<PathBuf, String> {
    let canon_root = canon_through_missing(Path::new(dir))
        .ok_or_else(|| format!("access denied: vault root not found: {dir}"))?;
    if root_allowed(allowed_roots, &canon_root) {
        Ok(canon_root)
    } else {
        Err(format!(
            "access denied: path is outside allowed directories{SANDBOX_HINT}"
        ))
    }
}

/// Why an asset write failed. The two runtimes wrap the same failure in
/// slightly different wire/user-facing strings; the enum carries enough
/// information for both to reproduce their established messages exactly.
#[derive(Debug)]
pub enum AssetWriteError {
    /// Exact refusal/sandbox message — identical in both runtimes.
    Refused(String),
    /// The base64 payload did not decode; carries the decode detail.
    /// The daemon reports this as a refusal, the Tauri shell verbatim.
    BadBase64(String),
    /// Decoded bytes exceed the 8 MiB asset cap.
    TooLarge,
    /// IO detail from the write phase ("no free name", permission, …).
    /// The daemon reports these as `vault write-asset failed: {detail}`
    /// while the Tauri shell returns the detail verbatim.
    Io(String),
}

impl std::fmt::Display for AssetWriteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AssetWriteError::Refused(m)
            | AssetWriteError::BadBase64(m)
            | AssetWriteError::Io(m) => f.write_str(m),
            AssetWriteError::TooLarge => f.write_str("vault asset too large"),
        }
    }
}

/// Sandbox-validated, collision-free asset write shared by the daemon's
/// `vault_write_asset` handler and the Tauri command of the same name.
/// Decodes the base64 payload, writes the bytes to the first free name
/// (`foo.png` → `foo-2.png` …) and returns the vault-relative saved path,
/// forward-slash joined. Validation ordering matches what both runtimes
/// established: path refusal and sandbox resolution precede decoding, so
/// a bad path reports as a bad path even when the payload is also bad.
pub fn write_asset_sandboxed(
    allowed_roots: &Mutex<Vec<PathBuf>>,
    vault_dir: &str,
    path: &str,
    data: &str,
) -> Result<String, AssetWriteError> {
    if vault_dir.is_empty() {
        return Err(AssetWriteError::Refused(
            "vault write-asset refused: no vault dir".into(),
        ));
    }
    if path.is_empty() || path.ends_with('/') {
        return Err(AssetWriteError::Refused(format!(
            "vault write-asset refused: {path}"
        )));
    }
    // Assets obey the exact same sandbox as every other vault operation:
    // the destination is resolved through the canonical, allowed vault
    // root before any directory is created or byte is written. In
    // particular `root.join(path)` must never see the client-supplied
    // path directly — an absolute path would replace the root, and an
    // intermediate symlink could point outside it.
    let file = resolve(allowed_roots, vault_dir, path).map_err(AssetWriteError::Refused)?;
    let root = dir(allowed_roots, vault_dir).map_err(AssetWriteError::Refused)?;
    if file == root {
        // Unlike markdown writes, assets have no extension gate. `.` (or a
        // link back to the vault root) resolves to the root directory
        // itself; treating that as a file would make the dedupe parent the
        // vault's PARENT and invent names like `vault-2` outside the
        // sandbox.
        return Err(AssetWriteError::Refused(format!(
            "vault write-asset refused: {path}"
        )));
    }

    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| AssetWriteError::BadBase64(e.to_string()))?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err(AssetWriteError::TooLarge);
    }

    // Never clobber: foo.png → foo-2.png. Open with create_new (O_EXCL)
    // per candidate — atomic, so concurrent drops can't race a
    // check-then-write into an overwrite, and a dangling symlink fails
    // EEXIST instead of being written through.
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| AssetWriteError::Io(e.to_string()))?;
    }
    let stem = file
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    let ext = file
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let parent = file.parent().map(|p| p.to_path_buf()).unwrap_or_default();
    let mut saved_path = None;
    for cand in std::iter::once(file.clone())
        .chain((2..100).map(|i| parent.join(format!("{stem}-{i}{ext}"))))
    {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&cand)
        {
            Ok(f) => {
                // Reserve the name atomically, write the bytes to a sibling tmp
                // file, then rename over the reservation — a failed write never
                // leaves a truncated final file.
                drop(f);
                let tmp = cand.parent().unwrap_or(&root).join(format!(
                    ".{}.tmp-{}",
                    cand.file_name().unwrap_or_default().to_string_lossy(),
                    std::process::id(),
                ));
                // create_new on the tmp too — a vault file that happens to
                // share the tmp name must never be truncated; cleanup only
                // removes files we made.
                let outcome = match std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&tmp)
                {
                    Ok(mut f) => {
                        let r = std::io::Write::write_all(&mut f, &bytes);
                        drop(f);
                        r.and_then(|()| std::fs::rename(&tmp, &cand))
                            .inspect_err(|_| {
                                let _ = std::fs::remove_file(&tmp);
                            })
                    }
                    Err(e) => Err(e), // preexisting tmp — never touch it
                };
                if let Err(e) = outcome {
                    let _ = std::fs::remove_file(&cand); // our empty reservation
                    return Err(AssetWriteError::Io(e.to_string()));
                }
                saved_path = Some(
                    cand.strip_prefix(&root)
                        .unwrap_or(&cand)
                        .to_string_lossy()
                        .replace('\\', "/"),
                );
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(AssetWriteError::Io(e.to_string())),
        }
    }
    saved_path.ok_or_else(|| AssetWriteError::Io(format!("no free name for {path}")))
}
