use crate::*;

/// Deska-style sandbox: every vault path is validated in the daemon,
/// never trusted from the client. Implementation lives in
/// `canvasd::sandbox` — one copy shared with the Tauri shell.
pub(crate) fn vault_sandbox_resolve(
    state: &AppState,
    dir: &str,
    path: &str,
) -> Result<PathBuf, String> {
    canvasd::sandbox::resolve(&state.allowed_roots, dir, path)
}

pub(crate) fn vault_sandbox_dir(state: &AppState, dir: &str) -> Result<PathBuf, String> {
    canvasd::sandbox::dir(&state.allowed_roots, dir)
}

/// Resolve a repository directory for Code Editor writes — shared
/// implementation in `canvasd::repo`.
pub(crate) fn registered_repo_dir(
    repo_root: &std::path::Path,
    store: &store::Store,
    dir: &str,
) -> Result<PathBuf, String> {
    canvasd::repo::registered_dir(repo_root, store, dir)
}

/// Recursively list `.md` files under a vault root — shared
/// implementation in `canvasd::repo`.
pub(crate) fn vault_list_entries(root: &PathBuf) -> std::io::Result<Vec<String>> {
    canvasd::repo::vault_list_entries(root)
}

/// Recursively list ALL files under a repo root for the explorer panel —
/// shared implementation in `canvasd::repo`.
pub(crate) fn repo_tree_entries(root: &PathBuf) -> Vec<String> {
    canvasd::repo::tree_entries(root)
}

/// Extract link targets from markdown text: `[[name|alias]]` → `name`,
/// `](path.md)` → `path`. No regex dep — manual scanning.
pub(crate) fn vault_links(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("[[") {
        let inner = &rest[start + 2..];
        let Some(end) = inner.find("]]") else { break };
        let name = inner[..end].split('|').next().unwrap_or("").trim();
        if !name.is_empty() {
            out.push(name.to_string());
        }
        rest = &inner[end + 2..];
    }
    let mut rest = text;
    while let Some(pos) = rest.find("](") {
        let inner = &rest[pos + 2..];
        let Some(end) = inner.find(')') else { break };
        let target = inner[..end].trim();
        if target.ends_with(".md") {
            out.push(target.to_string());
        }
        rest = &inner[end..];
    }
    out
}

pub(crate) fn finish_vault_mutation(
    send_control: &impl Fn(ServerMsg),
    request_id: Option<String>,
    operation: &str,
    path: String,
    new_path: Option<String>,
    result: Result<(), String>,
) {
    if let Some(request_id) = request_id {
        let error = result.as_ref().err().cloned();
        send_control(ServerMsg::VaultMutationResult {
            request_id,
            operation: operation.to_string(),
            success: result.is_ok(),
            error,
            path,
            new_path,
        });
    } else if let Err(message) = result {
        send_control(ServerMsg::Error {
            agent_id: None,
            message,
        });
    }
}

pub(crate) fn handle_vault_list(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    scope: TokenScope,
    dir: String,
    request_id: Option<String>,
) {
    // Listing IS the mount gesture for an operator — the user
    // pointed the Vault panel at this directory, so its canonical
    // root is auto-whitelisted (persisted) before the sandbox
    // check. Observers never widen the sandbox: for them an
    // ungranted root just fails the sandbox check below.
    if scope != TokenScope::Observer {
        if let Some(canon) = canvasd::sandbox::canon_through_missing(std::path::Path::new(&dir)) {
            if !root_allowed(state, &canon) {
                persist_allowed_root(state, &canon);
            }
        }
    }
    let result = vault_sandbox_dir(state, &dir).and_then(|root| {
        let mut entries =
            vault_list_entries(&root).map_err(|e| format!("Could not list vault {dir}: {e}"))?;
        entries.truncate(2000);
        Ok(entries)
    });
    match (request_id, result) {
        (Some(request_id), result) => {
            let (entries, error) = match result {
                Ok(entries) => (Some(entries), None),
                Err(error) => (None, Some(error)),
            };
            send_control(ServerMsg::VaultListResult {
                request_id,
                dir,
                entries,
                error,
            });
        }
        (None, Ok(entries)) => send_control(ServerMsg::VaultListing { dir, entries }),
        (None, Err(e)) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e,
        }),
    }
}

pub(crate) fn handle_vault_delete(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    path: String,
    request_id: Option<String>,
) {
    let file = vault_sandbox_resolve(state, &dir, &path);
    let root = vault_sandbox_dir(state, &dir);
    let result = match (file, root) {
        (Ok(file), Ok(root)) if file.is_file() => {
            // Obsidian-style trash: move to <vault>/.trash/ instead of
            // unlinking, so a delete is always recoverable.
            let trash = root.join(".trash");
            // A `.trash` symlink would move notes outside the
            // vault — refuse the delete rather than follow it.
            if std::fs::symlink_metadata(&trash)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            {
                Err("vault delete refused: .trash is a symlink".into())
            } else {
                canvasd::vault::move_note_to_trash(&file, &trash)
                    .map(|_| ())
                    .map_err(|e| format!("vault delete failed: {e}"))
            }
        }
        (Err(e), _) | (Ok(_), Err(e)) => Err(e),
        _ => Err(format!("vault delete refused: {path}")),
    };
    finish_vault_mutation(send_control, request_id, "delete", path, None, result);
    if let Some(mut entries) = vault_sandbox_dir(state, &dir)
        .ok()
        .and_then(|root| vault_list_entries(&root).ok())
    {
        entries.truncate(2000);
        send_control(ServerMsg::VaultListing { dir, entries });
    }
}

pub(crate) fn handle_vault_graph(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
) {
    let root = match vault_sandbox_dir(state, &dir) {
        Ok(r) => r,
        Err(e) => {
            send_control(ServerMsg::Error {
                agent_id: None,
                message: e,
            });
            return;
        }
    };
    let nodes = vault_list_entries(&root)
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| entry.ends_with(".md"))
        .collect::<Vec<_>>();
    let resolve = |name: &str| -> Option<String> {
        let n = name.trim();
        nodes
            .iter()
            .find(|e| {
                e.as_str() == n
                    || **e == format!("{n}.md")
                    || e.ends_with(&format!("/{n}.md"))
                    || e.trim_end_matches(".md") == n
            })
            .cloned()
    };
    let mut edges: Vec<(String, String)> = Vec::new();
    for e in &nodes {
        if let Ok(text) = std::fs::read_to_string(root.join(e)) {
            for name in vault_links(&text) {
                if let Some(t) = resolve(&name) {
                    if t != *e {
                        edges.push((e.clone(), t));
                    }
                }
            }
        }
    }
    edges.sort();
    edges.dedup();
    send_control(ServerMsg::VaultGraph { dir, nodes, edges });
}

pub(crate) fn handle_vault_rename(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    path: String,
    new_path: String,
    request_id: Option<String>,
) {
    let from = vault_sandbox_resolve(state, &dir, &path);
    let to = vault_sandbox_resolve(state, &dir, &new_path);
    let result = match (from, to) {
        (Ok(from), Ok(to))
            if path.ends_with(".md") && new_path.ends_with(".md") && from.is_file() =>
        {
            std::fs::create_dir_all(to.parent().unwrap_or_else(|| std::path::Path::new(".")))
                .and_then(|_| canvasd::vault::rename_note_noreplace(&from, &to))
                .map_err(|error| {
                    if error.kind() == std::io::ErrorKind::AlreadyExists {
                        format!("vault rename refused: {new_path} already exists")
                    } else {
                        format!("vault rename failed: {error}")
                    }
                })
        }
        (Err(e), _) | (_, Err(e)) => Err(e),
        _ => Err(format!("vault rename refused: {path}")),
    };
    let renamed = result.is_ok();
    finish_vault_mutation(
        send_control,
        request_id,
        "rename",
        path.clone(),
        Some(new_path.clone()),
        result,
    );
    if renamed {
        if let Ok(file) = vault_sandbox_resolve(state, &dir, &new_path) {
            if let Ok(text) = std::fs::read_to_string(file) {
                send_control(ServerMsg::VaultFile {
                    dir: Some(dir.clone()),
                    path: new_path.clone(),
                    text,
                });
            }
        }
    }
    if let Some(mut entries) = vault_sandbox_dir(state, &dir)
        .ok()
        .and_then(|root| vault_list_entries(&root).ok())
    {
        entries.truncate(2000);
        send_control(ServerMsg::VaultListing { dir, entries });
    }
}

pub(crate) fn handle_repo_tree(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
) {
    match vault_sandbox_dir(state, &dir) {
        Ok(root) => {
            let mut entries = repo_tree_entries(&root);
            entries.truncate(4000);
            send_control(ServerMsg::RepoListing { dir, entries });
        }
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e,
        }),
    }
}

pub(crate) fn handle_repo_read(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    path: String,
) {
    match vault_sandbox_resolve(state, &dir, &path) {
        Ok(file) => match canvasd::repo::read_viewable_text(&file, &path) {
            Ok(text) => send_control(ServerMsg::RepoFile { dir, path, text }),
            Err(message) => send_control(ServerMsg::Error {
                agent_id: None,
                message,
            }),
        },
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e,
        }),
    }
}

pub(crate) fn handle_repo_write(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    path: String,
    text: String,
    base_text: String,
) {
    let result = (|| -> Result<(), String> {
        // Size first, exactly as before: a payload over the editor
        // limit is refused before any path resolution error.
        if text.len() > 256 * 1024 || text.as_bytes().contains(&0) {
            return Err("file exceeds the 256 KiB text editor limit".into());
        }
        let repo_dir = registered_repo_dir(&state.repo_root, &state.store, &dir)?;
        let file = vault_sandbox_resolve(state, &repo_dir.to_string_lossy(), &path)?;
        canvasd::repo::write_text_if_base_matches(&file, &path, &text, &base_text)
    })();
    match result {
        Ok(()) => send_control(ServerMsg::RepoFile { dir, path, text }),
        Err(message) => send_control(ServerMsg::Error {
            agent_id: None,
            message,
        }),
    }
}

pub(crate) fn handle_vault_read(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    path: String,
    request_id: Option<String>,
) {
    let result = vault_sandbox_resolve(state, &dir, &path).and_then(|file| {
        if path.ends_with(".md") && file.is_file() {
            std::fs::read_to_string(file).map_err(|_| format!("vault read failed: {path}"))
        } else {
            Err(format!("vault read failed: {path}"))
        }
    });
    if let Some(request_id) = request_id {
        let (text, error) = match result {
            Ok(text) => (Some(text), None),
            Err(error) => (None, Some(error)),
        };
        send_control(ServerMsg::VaultReadResult {
            request_id,
            dir,
            path,
            text,
            error,
        });
    } else {
        match result {
            Ok(text) => send_control(ServerMsg::VaultFile {
                dir: Some(dir),
                path,
                text,
            }),
            Err(message) => send_control(ServerMsg::Error {
                agent_id: None,
                message,
            }),
        }
    }
}

pub(crate) fn handle_vault_peek(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    path: String,
    base_sha256: Option<String>,
) {
    match vault_sandbox_resolve(state, &dir, &path) {
        Ok(file) if path.ends_with(".md") && file.is_file() => {
            match std::fs::read_to_string(&file) {
                Ok(text) => {
                    use sha2::{Digest, Sha256};
                    let sha256 = format!("{:x}", Sha256::digest(text.as_bytes()));
                    if base_sha256.as_deref() == Some(sha256.as_str()) {
                        return;
                    }
                    send_control(ServerMsg::VaultPeeked {
                        dir: Some(dir.clone()),
                        path,
                        text,
                        sha256: Some(sha256),
                    });
                }
                _ => send_control(ServerMsg::Error {
                    agent_id: None,
                    message: format!("vault peek failed: {path}"),
                }),
            }
        }
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e,
        }),
        _ => send_control(ServerMsg::Error {
            agent_id: None,
            message: format!("vault peek failed: {path}"),
        }),
    }
}

pub(crate) fn handle_vault_asset(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    path: String,
) {
    let file = vault_sandbox_resolve(state, &dir, &path);
    let mime = canvasd::vault::asset_mime(&path);
    match file {
        Ok(file) if file.is_file() => match std::fs::read(&file) {
            Ok(bytes) if bytes.len() <= 8 * 1024 * 1024 => {
                let data = base64::engine::general_purpose::STANDARD.encode(bytes);
                send_control(ServerMsg::VaultAssetData {
                    dir: Some(dir.clone()),
                    path,
                    mime: mime.to_string(),
                    data,
                });
            }
            _ => send_control(ServerMsg::Error {
                agent_id: None,
                message: format!("vault asset failed: {path}"),
            }),
        },
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e,
        }),
        _ => send_control(ServerMsg::Error {
            agent_id: None,
            message: format!("vault asset failed: {path}"),
        }),
    }
}

pub(crate) fn handle_vault_append(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    path: String,
    text: String,
) {
    let file = vault_sandbox_resolve(state, &dir, &path);
    if !path.ends_with(".md") {
        send_control(ServerMsg::Error {
            agent_id: None,
            message: format!("vault append refused: {path}"),
        });
    } else if let Err(e) = file {
        send_control(ServerMsg::Error {
            agent_id: None,
            message: e,
        });
    } else {
        let file = file.unwrap();
        let result = (|| {
            if let Some(parent) = file.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&file)
                .map_err(|e| e.to_string())?;
            writeln!(f, "{text}").map_err(|e| e.to_string())?;
            std::fs::read_to_string(&file).map_err(|e| e.to_string())
        })();
        match result {
            Ok(text) => send_control(ServerMsg::VaultFile {
                dir: Some(dir.clone()),
                path,
                text,
            }),
            Err(e) => send_control(ServerMsg::Error {
                agent_id: None,
                message: format!("vault append failed: {e}"),
            }),
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn write_vault_text(
    state: &Arc<AppState>,
    dir: &str,
    path: &str,
    text: &str,
    base_text: Option<&str>,
    base_sha256: Option<&str>,
    create_only: bool,
    recreate_missing: bool,
) -> Result<(), String> {
    if !path.ends_with(".md") {
        return Err(format!("vault write refused: {path}"));
    }
    let file = vault_sandbox_resolve(state, dir, path)?;
    if create_only {
        canvasd::vault::create_text_if_absent(&file, text)
    } else if recreate_missing {
        match base_sha256 {
            Some(digest) => canvasd::vault::write_snapshot_text_digest(&file, text, digest),
            None => canvasd::vault::write_snapshot_text(&file, text, base_text),
        }
    } else {
        match base_sha256 {
            Some(digest) => canvasd::vault::write_text_if_digest_matches(&file, text, digest),
            None => canvasd::vault::write_text_if_unchanged(&file, text, base_text),
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_vault_write(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    path: String,
    text: String,
    base_text: Option<String>,
    base_sha256: Option<String>,
    create_only: bool,
    recreate_missing: bool,
    request_id: Option<String>,
) {
    let result = write_vault_text(
        state,
        &dir,
        &path,
        &text,
        base_text.as_deref(),
        base_sha256.as_deref(),
        create_only,
        recreate_missing,
    );

    match result {
        Ok(()) => {
            send_control(ServerMsg::VaultFile {
                dir: Some(dir.clone()),
                path: path.clone(),
                text,
            });
            if let Some(request_id) = request_id {
                send_control(ServerMsg::VaultWriteResult {
                    request_id,
                    path: path.clone(),
                    success: true,
                    error: None,
                });
            }
        }
        Err(error) => {
            if let Some(request_id) = request_id {
                send_control(ServerMsg::VaultWriteResult {
                    request_id,
                    path: path.clone(),
                    success: false,
                    error: Some(error),
                });
            } else {
                send_control(ServerMsg::Error {
                    agent_id: None,
                    message: error,
                });
            }
        }
    }
}

pub(crate) fn handle_vault_write_asset(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    path: String,
    data: String,
    request_id: Option<String>,
) {
    // Older browser clients do not understand vault_asset_failed.
    // Preserve their established error event when they omit the new
    // correlation id; current clients use the typed result below.
    let send_asset_failed = |request_id: Option<String>, message: String| {
        if request_id.is_none() {
            send_control(ServerMsg::Error {
                agent_id: None,
                message: message.clone(),
            });
        }
        send_control(ServerMsg::VaultAssetFailed {
            request_id,
            message,
        });
    };
    if dir.is_empty() {
        send_asset_failed(
            request_id,
            "vault write-asset refused: no vault dir".to_string(),
        );
    } else if path.is_empty() || path.ends_with('/') {
        send_asset_failed(request_id, format!("vault write-asset refused: {path}"));
    } else {
        // Assets obey the exact same sandbox as every other vault
        // operation: the destination is resolved through the canonical,
        // allowed vault root before any directory is created or byte is
        // written. In particular `root.join(path)` must never see the
        // client-supplied path directly — an absolute path would replace
        // the root, and an intermediate symlink could point outside it.
        let file = vault_sandbox_resolve(state, &dir, &path);
        let root = vault_sandbox_dir(state, &dir);
        match (file, root) {
            (Err(e), _) => send_asset_failed(request_id, e),
            (_, Err(e)) => send_asset_failed(request_id, e),
            (Ok(file), Ok(root)) if file == root => {
                // Unlike markdown writes, assets have no extension gate.
                // `.` (or a link back to the vault root) resolves to the
                // root directory itself; treating that as a file would make
                // the dedupe parent the vault's PARENT and invent names like
                // `vault-2` outside the sandbox.
                send_asset_failed(request_id, format!("vault write-asset refused: {path}"));
            }
            (Ok(file), Ok(root)) => {
                match base64::engine::general_purpose::STANDARD.decode(&data) {
                    Ok(bytes) if bytes.len() <= 8 * 1024 * 1024 => {
                        // Never clobber: foo.png → foo-2.png. symlink_metadata
                        // (not exists()) so a dangling symlink also counts as
                        // taken — writing through it would escape the vault.
                        let result = (|| -> Result<String, String> {
                            // Never clobber: foo.png → foo-2.png. Open with
                            // create_new (O_EXCL) per candidate — atomic, so
                            // concurrent drops can't race a check-then-write
                            // into an overwrite, and a dangling symlink fails
                            // EEXIST instead of being written through.
                            if let Some(parent) = file.parent() {
                                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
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
                                        // Reserve the name atomically, write the
                                        // bytes to a sibling tmp file, then rename
                                        // over the reservation — a failed write
                                        // never leaves a truncated final file.
                                        drop(f);
                                        let tmp = cand.parent().unwrap_or(&root).join(format!(
                                            ".{}.tmp-{}",
                                            cand.file_name().unwrap_or_default().to_string_lossy(),
                                            std::process::id(),
                                        ));
                                        // create_new on the tmp too — a vault file that
                                        // happens to share the tmp name must never be
                                        // truncated; cleanup only removes files we made.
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
                                            return Err(e.to_string());
                                        }
                                        saved_path = Some(
                                            cand.strip_prefix(&root)
                                                .unwrap_or(&cand)
                                                .to_string_lossy()
                                                .replace('\\', "/"),
                                        );
                                        break;
                                    }
                                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                                        continue
                                    }
                                    Err(e) => return Err(e.to_string()),
                                }
                            }
                            saved_path.ok_or_else(|| format!("no free name for {path}"))
                        })();
                        match result {
                            Ok(saved_path) => {
                                if let Ok(mut entries) = vault_list_entries(&root) {
                                    entries.truncate(2000);
                                    send_control(ServerMsg::VaultListing { dir, entries });
                                }
                                send_control(ServerMsg::VaultAssetSaved {
                                    request_id,
                                    path: saved_path,
                                });
                            }
                            Err(e) => send_asset_failed(
                                request_id,
                                format!("vault write-asset failed: {e}"),
                            ),
                        }
                    }
                    _ => {
                        send_asset_failed(request_id, format!("vault write-asset refused: {path}"))
                    }
                }
            }
        }
    }
}

pub(crate) fn handle_vault_search(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    query: String,
) {
    let root = match vault_sandbox_dir(state, &dir) {
        Ok(r) => r,
        Err(e) => {
            send_control(ServerMsg::Error {
                agent_id: None,
                message: e,
            });
            return;
        }
    };
    let needle = query.to_lowercase();
    let mut hits = Vec::new();
    let mut scanned = 0usize;
    if needle.len() >= 2 {
        let mut stack = vec![root.clone()];
        while let Some(d) = stack.pop() {
            if hits.len() >= 60 || scanned >= 500 {
                break;
            }
            if let Ok(rd) = std::fs::read_dir(&d) {
                for e in rd.flatten() {
                    if hits.len() >= 60 {
                        break;
                    }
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
                    if p.is_dir() {
                        stack.push(p);
                        continue;
                    }
                    if !name.ends_with(".md") {
                        continue;
                    }
                    scanned += 1;
                    let Ok(text) = std::fs::read_to_string(&p) else {
                        continue;
                    };
                    let Ok(rel) = p.strip_prefix(&root) else {
                        continue;
                    };
                    let rel = canvasd::paths::wire_rel_path(rel);
                    for (i, line) in text.lines().enumerate() {
                        if line.to_lowercase().contains(&needle) {
                            hits.push(protocol::VaultHit {
                                path: rel.clone(),
                                line: (i + 1) as u32,
                                text: line.trim().chars().take(160).collect(),
                            });
                            if hits.len() >= 60 {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
    send_control(ServerMsg::VaultHits { dir, query, hits });
}

pub(crate) fn handle_vault_discover(_state: &Arc<AppState>, send_control: &impl Fn(ServerMsg)) {
    send_control(ServerMsg::VaultDiscovered {
        vaults: canvasd::vault::discover(),
    });
}

pub(crate) fn handle_vault_register(
    _state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
) {
    match canvasd::vault::register(&dir) {
        Ok(vaults) => send_control(ServerMsg::VaultDiscovered { vaults }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: format!("vault register failed: {e}"),
        }),
    }
}

pub(crate) fn handle_obsidian_bridge_install(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
) {
    let result =
        vault_sandbox_dir(state, &dir).and_then(|root| canvasd::vault::install_bridge(&root));
    match result {
        Ok(version) => send_control(ServerMsg::ObsidianBridgeInstalled { dir, version }),
        Err(message) => send_control(ServerMsg::Error {
            agent_id: None,
            message: format!("Canvas Bridge install failed: {message}"),
        }),
    }
}

pub(crate) fn handle_obsidian_bridge_status(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
) {
    match vault_sandbox_dir(state, &dir) {
        Ok(root) => {
            let status = canvasd::vault::bridge_status(&root);
            send_control(ServerMsg::ObsidianBridgeStatus {
                dir,
                installed: status
                    .get("installed")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false),
                version: status
                    .get("version")
                    .and_then(|value| value.as_str())
                    .map(str::to_string),
                state: status
                    .get("state")
                    .cloned()
                    .filter(|value| !value.is_null()),
                graph: status
                    .get("graph")
                    .cloned()
                    .filter(|value| !value.is_null()),
                outbox: status
                    .get("outbox")
                    .and_then(|value| value.as_array())
                    .cloned()
                    .unwrap_or_default(),
            });
        }
        Err(message) => send_control(ServerMsg::Error {
            agent_id: None,
            message,
        }),
    }
}

pub(crate) fn handle_obsidian_bridge_command(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    dir: String,
    id: String,
    command_type: String,
    path: Option<String>,
    create: bool,
) {
    let result = vault_sandbox_dir(state, &dir).and_then(|root| {
        if let Some(path) = path.as_deref() {
            vault_sandbox_resolve(state, &dir, path)?;
        }
        canvasd::vault::queue_bridge_command(&root, &id, &command_type, path.as_deref(), create)
    });
    match result {
        Ok(()) => send_control(ServerMsg::ObsidianBridgeCommandQueued {
            dir,
            id,
            command_type,
            path,
        }),
        Err(message) => send_control(ServerMsg::Error {
            agent_id: None,
            message: format!("Canvas Bridge command failed: {message}"),
        }),
    }
}
