//! Offline portable backups of the board database and its terminal history.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

use crate::store::Store;

mod queue;
mod read;

pub use queue::{
    apply_scheduled_export, cancel_export, pending_export, schedule_export, ScheduledExport,
};

const FORMAT: &str = "agent-canvas-backup";
const VERSION: u32 = 1;
const MAX_PACKAGE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_FILES: usize = 4096;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PackageManifest {
    format: String,
    version: u32,
    canvas_id: String,
    entries: Vec<PackageFile>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PackageFile {
    path: String,
    size: u64,
    sha256: String,
    #[serde(default)]
    truncated: bool,
}

fn private_staging(parent: &Path, prefix: &str) -> Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(prefix);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    Ok(builder.tempdir_in(parent)?)
}

fn describe_file(staging: &Path, path: String) -> Result<PackageFile> {
    let mut file = File::open(staging.join(&path))?;
    let mut digest = Sha256::new();
    let size = io::copy(&mut file, &mut digest)?;
    Ok(PackageFile {
        path,
        size,
        sha256: format!("{:x}", digest.finalize()),
        truncated: false,
    })
}

/// Export one tar archive while no Canvas runtime is using the workspace.
/// Returns the number of captured terminal transcripts.
pub fn export(repo_root: &Path, destination: &Path) -> Result<usize> {
    anyhow::ensure!(
        repo_root.join(".canvas/board.db").is_file(),
        "workspace has no Canvas board database"
    );
    Store::with_offline_board(repo_root, |board_dir| {
        export_locked(board_dir, destination, None)
    })
}

fn export_locked(
    board_dir: &Path,
    destination: &Path,
    expected_canvas_id: Option<&str>,
) -> Result<usize> {
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    let staging = private_staging(parent, ".canvas-export-")?;
    let database = staging.path().join("board.db");
    let (canvas_id, agent_ids) = Store::package_database(board_dir, &database)?;
    anyhow::ensure!(
        expected_canvas_id.is_none_or(|expected| expected == canvas_id),
        "board changed since this backup was scheduled"
    );
    let transcript_dir = board_dir.join("transcripts");
    match transcript_dir.symlink_metadata() {
        Ok(metadata) => anyhow::ensure!(
            metadata.is_dir(),
            "transcript directory must be local to this board"
        ),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error).context("read transcript directory"),
    }
    fs::create_dir(staging.path().join("transcripts"))?;
    let database_size = database.metadata()?.len();
    anyhow::ensure!(
        database_size <= MAX_PACKAGE_BYTES,
        "database exceeds backup size limit"
    );
    let mut total = database_size;
    let mut entries = vec![describe_file(staging.path(), "board.db".into())?];
    let mut names = HashSet::new();
    for id in agent_ids {
        anyhow::ensure!(read::is_transcript_id(&id), "board has an invalid agent id");
        let source = transcript_dir.join(format!("{id}.bin"));
        let metadata = match source.symlink_metadata() {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error).context("read transcript metadata"),
        };
        anyhow::ensure!(
            metadata.is_file(),
            "transcript for {id} must be a regular file"
        );
        anyhow::ensure!(
            names.insert(id.to_ascii_lowercase()),
            "board has conflicting transcript filenames"
        );
        anyhow::ensure!(entries.len() < MAX_FILES, "board exceeds backup file limit");
        let captured = metadata.len().min(MAX_TRANSCRIPT_BYTES);
        anyhow::ensure!(
            total + captured <= MAX_PACKAGE_BYTES,
            "transcript for {id} exceeds backup size limit"
        );
        let path = format!("transcripts/{id}.bin");
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let mut file = options.open(&source)?;
        anyhow::ensure!(
            file.metadata()?.is_file(),
            "transcript for {id} must be a regular file"
        );
        let truncated = metadata.len() > captured;
        if truncated {
            // Terminal history is append-only operational context, not the
            // board's source of truth. Keep the newest bounded tail so one
            // long-running shell cannot make every board backup impossible.
            file.seek(SeekFrom::End(-(captured as i64)))?;
        }
        let mut input = file.take(captured);
        let mut output = File::create(staging.path().join(&path))?;
        let copied = io::copy(&mut input, &mut output)?;
        anyhow::ensure!(
            copied == captured,
            "transcript for {id} changed during backup"
        );
        total += copied;
        let mut entry = describe_file(staging.path(), path)?;
        entry.truncated = truncated;
        entries.push(entry);
    }
    let count = entries.len() - 1;
    let manifest = PackageManifest {
        format: FORMAT.into(),
        version: VERSION,
        canvas_id,
        entries,
    };
    let json = serde_json::to_vec(&manifest)?;
    anyhow::ensure!(
        json.len() as u64 <= MAX_MANIFEST_BYTES,
        "backup manifest exceeds size limit"
    );
    let mut output = tempfile::NamedTempFile::new_in(parent)?;
    let mut archive = tar::Builder::new(output.as_file_mut());
    append_file(
        &mut archive,
        "manifest.json",
        json.len() as u64,
        json.as_slice(),
    )?;
    for entry in &manifest.entries {
        append_file(
            &mut archive,
            &entry.path,
            entry.size,
            File::open(staging.path().join(&entry.path))?,
        )?;
    }
    archive.finish()?;
    drop(archive);
    output.as_file().sync_all()?;
    output
        .persist_noclobber(destination)
        .context("publish backup to a new file")?;
    #[cfg(unix)]
    File::open(parent)?
        .sync_all()
        .context("backup was written but its directory could not be synced")?;
    Ok(count)
}

fn append_file(
    archive: &mut tar::Builder<&mut File>,
    path: &str,
    size: u64,
    data: impl Read,
) -> Result<()> {
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::Regular);
    header.set_mode(0o600);
    header.set_size(size);
    archive.append_data(&mut header, path, data)?;
    Ok(())
}

/// Restore a complete package into a workspace without existing Canvas data.
/// Publishes the database and transcript directory together after verification.
pub fn restore(repo_root: &Path, source: &Path) -> Result<usize> {
    let root = repo_root
        .canonicalize()
        .context("resolve destination workspace")?;
    anyhow::ensure!(root.is_dir(), "destination workspace must be a directory");
    let target = root.join(".canvas");
    match target.symlink_metadata() {
        Ok(_) => anyhow::bail!(
            "destination already has Canvas data. Choose a workspace without a .canvas folder"
        ),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error).context("check destination workspace"),
    }

    let staging = private_staging(&root, ".canvas-import-")?;
    let manifest = read::unpack(source, staging.path())?;
    let database = staging.path().join("board.db");
    let expected_transcripts = Store::verify_package_database(&database, &manifest.canvas_id)?
        .into_iter()
        .map(|id| format!("transcripts/{id}.bin"))
        .collect::<HashSet<_>>();
    anyhow::ensure!(
        manifest
            .entries
            .iter()
            .skip(1)
            .all(|file| expected_transcripts.contains(&file.path)),
        "backup contains a transcript without a matching agent"
    );
    let state = staging.path().join("state");
    let mut create_state = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        create_state.mode(0o700);
    }
    create_state.create(&state)?;
    Store::restore_database_snapshot_locked(&state, &database)?;
    Store::isolate_portable_canvas(&state.join("board.db"))?;
    let transcripts = staging.path().join("transcripts");
    if transcripts.is_dir() {
        #[cfg(unix)]
        File::open(&transcripts)?.sync_all()?;
        fs::rename(transcripts, state.join("transcripts"))?;
    }
    #[cfg(unix)]
    File::open(&state)?.sync_all()?;
    // Both staged paths are on the destination filesystem. A racing app
    // that has already taken the board lock leaves a nonempty .canvas,
    // which the directory rename cannot replace.
    fs::rename(state, target).context("publish restored workspace")?;
    #[cfg(unix)]
    File::open(&root)?
        .sync_all()
        .context("workspace was restored but its directory could not be synced")?;
    Ok(manifest.entries.len() - 1)
}

#[cfg(test)]
mod tests {
    use super::{export, restore};
    use crate::store::connectors::{NewConnector, NewConnectorGrant};
    use crate::store::Store;
    use std::fs;

    #[test]
    fn package_restores_board_and_terminal_history_together() {
        let original = tempfile::tempdir().unwrap();
        let package = original.path().join("board.tar");
        let store = Store::open(original.path()).unwrap();
        let canvas_id = store.canvas_id().to_string();
        let agent_id = "agent_with_a_very_long_id_".repeat(4);
        store
            .agent_spawned(
                &agent_id,
                "Agent",
                "codex",
                ".canvas-worktrees/agent",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        store
            .note_upsert("note", "main", "todo", "from package", 0, None)
            .unwrap();
        store
            .token_insert("shared-operator-token", "operator", None)
            .unwrap();
        let transcripts = original.path().join(".canvas/transcripts");
        let history = b"initial output\x00\r\n\x1b[0msecond line";
        fs::create_dir(&transcripts).unwrap();
        fs::write(transcripts.join(format!("{agent_id}.bin")), history).unwrap();
        fs::write(transcripts.join("removed-agent.bin"), b"orphan transcript").unwrap();
        assert!(export(original.path(), &package).is_err());
        assert!(!package.exists());
        drop(store);
        assert_eq!(export(original.path(), &package).unwrap(), 1);
        let old_package = fs::read(&package).unwrap();
        assert!(export(original.path(), &package).is_err());
        assert_eq!(fs::read(&package).unwrap(), old_package);

        let destination = tempfile::tempdir().unwrap();
        assert_eq!(restore(destination.path(), &package).unwrap(), 1);
        let restored = Store::open(destination.path()).unwrap();
        assert_ne!(restored.canvas_id(), canvas_id);
        assert_eq!(
            restored.notes_snapshot("main").unwrap()[0].3,
            "from package"
        );
        let restored_transcripts = destination.path().join(".canvas/transcripts");
        assert_eq!(
            fs::read(restored_transcripts.join(format!("{agent_id}.bin"))).unwrap(),
            history
        );
        assert!(!restored_transcripts.join("removed-agent.bin").exists());
        let token_count: i64 =
            rusqlite::Connection::open(destination.path().join(".canvas/board.db"))
                .unwrap()
                .query_row("SELECT COUNT(*) FROM tokens", [], |row| row.get(0))
                .unwrap();
        assert_eq!(
            token_count, 0,
            "portable backups must not carry bearer tokens"
        );
        assert!(restore(destination.path(), &package).is_err());
    }

    #[test]
    fn portable_backups_disable_connector_access() {
        let original = tempfile::tempdir().unwrap();
        let package = original.path().join("board.tar");
        {
            let store = Store::open(original.path()).unwrap();
            store
                .connector_save(&NewConnector {
                    id: "slack:t123".into(),
                    service: "slack".into(),
                    label: "Slack workspace".into(),
                    external_account: Some("T123".into()),
                    scopes: vec!["chat:write".into()],
                })
                .unwrap();
            store
                .connector_grant_create(&NewConnectorGrant {
                    id: "grant-1".into(),
                    connector_id: "slack:t123".into(),
                    capability: "slack.post".into(),
                    resource: "#dev".into(),
                    holder_kind: "bot".into(),
                    holder_id: "bot-1".into(),
                    board_id: "main".into(),
                    mode: "allow_always".into(),
                    expires_at: None,
                })
                .unwrap();
        }

        export(original.path(), &package).unwrap();
        let destination = tempfile::tempdir().unwrap();
        restore(destination.path(), &package).unwrap();
        let conn = rusqlite::Connection::open(destination.path().join(".canvas/board.db")).unwrap();
        let state: String = conn
            .query_row(
                "SELECT state FROM connectors WHERE id='slack:t123'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let enabled: i64 = conn
            .query_row(
                "SELECT enabled FROM connector_grants WHERE id='grant-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(state, "disabled");
        assert_eq!(enabled, 0);
    }

    #[test]
    fn older_board_without_token_tables_exports_portably() {
        let original = tempfile::tempdir().unwrap();
        let package = original.path().join("board.tar");
        {
            let store = Store::open(original.path()).unwrap();
            store
                .note_upsert("note", "main", "todo", "older board", 0, None)
                .unwrap();
        }
        let conn = rusqlite::Connection::open(original.path().join(".canvas/board.db")).unwrap();
        conn.execute_batch("DROP TABLE tokens; PRAGMA user_version=16")
            .unwrap();
        drop(conn);

        assert_eq!(export(original.path(), &package).unwrap(), 0);
        let destination = tempfile::tempdir().unwrap();
        restore(destination.path(), &package).unwrap();
        let restored = Store::open(destination.path()).unwrap();
        assert_eq!(restored.notes_snapshot("main").unwrap()[0].3, "older board");
    }

    #[test]
    fn oversized_terminal_history_exports_its_newest_bounded_tail() {
        let original = tempfile::tempdir().unwrap();
        let package = original.path().join("board.tar");
        let store = Store::open(original.path()).unwrap();
        store
            .agent_spawned(
                "long-output-agent",
                "Agent",
                "bash",
                ".canvas-worktrees/agent",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        let transcripts = original.path().join(".canvas/transcripts");
        fs::create_dir(&transcripts).unwrap();
        let mut history = vec![b'x'; crate::backup_package::MAX_TRANSCRIPT_BYTES as usize + 16];
        let tail_start = history.len() - crate::backup_package::MAX_TRANSCRIPT_BYTES as usize;
        history[tail_start..].copy_from_slice(&vec![
            b'y';
            crate::backup_package::MAX_TRANSCRIPT_BYTES
                as usize
        ]);
        fs::write(transcripts.join("long-output-agent.bin"), &history).unwrap();
        drop(store);

        assert_eq!(export(original.path(), &package).unwrap(), 1);
        let destination = tempfile::tempdir().unwrap();
        assert_eq!(restore(destination.path(), &package).unwrap(), 1);
        let restored = fs::read(
            destination
                .path()
                .join(".canvas/transcripts/long-output-agent.bin"),
        )
        .unwrap();
        assert_eq!(restored, history[tail_start..]);
    }

    #[test]
    fn rejected_package_does_not_create_destination_board() {
        let original = tempfile::tempdir().unwrap();
        let package = original.path().join("board.tar");
        drop(Store::open(original.path()).unwrap());
        assert_eq!(export(original.path(), &package).unwrap(), 0);
        let mut data = fs::read(&package).unwrap();
        data.truncate(data.len() - 1);
        fs::write(&package, data).unwrap();

        let destination = tempfile::tempdir().unwrap();
        assert!(restore(destination.path(), &package).is_err());
        assert!(fs::read_dir(destination.path()).unwrap().next().is_none());
    }
}
