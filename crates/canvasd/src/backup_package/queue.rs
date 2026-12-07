//! A desktop export runs before the next Store opens, while the board is idle.

use super::export_locked;
use crate::store::Store;
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

const PENDING: &str = "backup-export-pending.json";
const APPLYING: &str = "backup-export-applying.json";
const MAX_REQUEST_BYTES: u64 = 65_536;

#[derive(Debug)]
pub enum ScheduledExport {
    Exported {
        destination: PathBuf,
        transcripts: usize,
    },
    Deferred,
    Interrupted {
        destination: PathBuf,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Request {
    destination: PathBuf,
    canvas_id: String,
}

pub fn schedule_export(store: &Store, destination: &Path) -> Result<()> {
    let dir = board_dir(store)?;
    ensure!(
        !present(&dir.join(PENDING))?,
        "a backup is already scheduled"
    );
    let request = Request {
        destination: absolute_destination(destination)?,
        canvas_id: store.canvas_id().to_owned(),
    };

    let encoded = serde_json::to_vec(&request)?;
    ensure!(
        encoded.len() as u64 <= MAX_REQUEST_BYTES,
        "scheduled backup request is too large"
    );
    let mut temporary = tempfile::NamedTempFile::new_in(dir)?;
    temporary.write_all(&encoded)?;
    temporary.as_file().sync_all()?;
    temporary
        .persist_noclobber(dir.join(PENDING))
        .context("save scheduled backup request")?;
    sync_directory(dir)
}

pub fn pending_export(store: &Store) -> Result<Option<PathBuf>> {
    Ok(read_request(&board_dir(store)?.join(PENDING))?.map(|request| request.destination))
}

pub fn cancel_export(store: &Store) -> Result<()> {
    let dir = board_dir(store)?;
    remove_request(&dir.join(PENDING)).context("cancel scheduled backup")?;
    sync_directory(dir)
}

pub fn apply_scheduled_export(repo_root: &Path) -> Result<Option<ScheduledExport>> {
    let dir = repo_root.join(".canvas");
    if !present(&dir.join(PENDING))? && !present(&dir.join(APPLYING))? {
        return Ok(None);
    }

    // Keep errors from the actual export distinct from failure to take the
    // board lock. Only contention for that lock leaves the request queued.
    match Store::with_offline_board(repo_root, |dir| Ok(apply_locked(dir))) {
        Ok(result) => result,
        Err(error)
            if error.downcast_ref::<io::Error>().is_some_and(|error| {
                error.raw_os_error() == fs2::lock_contended_error().raw_os_error()
            }) =>
        {
            Ok(Some(ScheduledExport::Deferred))
        }
        Err(error) => Err(error),
    }
}

fn apply_locked(dir: &Path) -> Result<Option<ScheduledExport>> {
    let applying = dir.join(APPLYING);
    if present(&applying)? {
        let request = read_request(&applying);
        finish_attempt(dir, &applying);
        return Ok(request?.map(|request| ScheduledExport::Interrupted {
            destination: request.destination,
        }));
    }
    let pending = dir.join(PENDING);
    if !present(&pending)? {
        return Ok(None);
    }
    fs::rename(&pending, &applying).context("claim scheduled backup request")?;
    // Persist the claim before writing the archive. Even a power loss must
    // lead to an interrupted status, rather than silently rerunning it.
    sync_directory(dir)?;

    let result = (|| {
        let request = read_request(&applying)?.context("scheduled backup request disappeared")?;
        ensure!(
            absolute_destination(&request.destination)? == request.destination,
            "scheduled backup destination changed"
        );
        let transcripts = export_locked(dir, &request.destination, Some(&request.canvas_id))
            .with_context(|| {
                format!(
                    "export scheduled backup to {}",
                    request.destination.display()
                )
            })?;
        Ok(Some(ScheduledExport::Exported {
            destination: request.destination,
            transcripts,
        }))
    })();
    finish_attempt(dir, &applying);
    result
}

fn absolute_destination(path: &Path) -> Result<PathBuf> {
    let name = path
        .file_name()
        .context("backup destination needs a filename")?;
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .canonicalize()
        .context("resolve backup destination folder")?;
    ensure!(parent.is_dir(), "backup destination must be in a folder");
    let destination = parent.join(name);
    ensure!(!present(&destination)?, "backup destination already exists");
    Ok(destination)
}

fn read_request(path: &Path) -> Result<Option<Request>> {
    let metadata = match path.symlink_metadata() {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context("read scheduled backup request metadata"),
    };
    ensure!(
        metadata.is_file(),
        "scheduled backup request must be a file"
    );
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context("read scheduled backup request"),
    };
    ensure!(
        file.metadata()?.is_file(),
        "scheduled backup request must be a file"
    );
    let mut encoded = Vec::new();
    file.take(MAX_REQUEST_BYTES + 1).read_to_end(&mut encoded)?;
    ensure!(
        encoded.len() as u64 <= MAX_REQUEST_BYTES,
        "scheduled backup request is too large"
    );
    let request: Request =
        serde_json::from_slice(&encoded).context("parse scheduled backup request")?;
    ensure!(
        request.destination.is_absolute() && !request.canvas_id.is_empty(),
        "invalid scheduled backup request"
    );
    Ok(Some(request))
}

fn board_dir(store: &Store) -> Result<&Path> {
    store
        .database_path()
        .parent()
        .context("board directory is missing")
}

fn present(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn remove_request(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn finish_attempt(dir: &Path, applying: &Path) {
    if let Err(error) = remove_request(applying).and_then(|_| sync_directory(dir)) {
        tracing::warn!(%error, "could not clear the claimed backup request");
    }
}

#[cfg(unix)]
fn sync_directory(dir: &Path) -> Result<()> {
    fs::File::open(dir)?
        .sync_all()
        .context("sync scheduled backup directory")
}

#[cfg(not(unix))]
fn sync_directory(_dir: &Path) -> Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup_package;

    #[test]
    fn queued_export_waits_for_the_board_and_includes_late_edits() -> Result<()> {
        let workspace = tempfile::tempdir()?;
        let destination = workspace.path().join("board.tar");
        let store = Store::open(workspace.path())?;
        schedule_export(&store, &destination)?;
        let canonical = workspace.path().canonicalize()?.join("board.tar");
        assert_eq!(pending_export(&store)?, Some(canonical.clone()));
        assert!(schedule_export(&store, &workspace.path().join("different.tar")).is_err());
        assert!(matches!(
            apply_scheduled_export(workspace.path())?,
            Some(ScheduledExport::Deferred)
        ));
        assert!(!destination.exists());
        store.note_upsert("note", "main", "todo", "edited before exit", 0, None)?;
        drop(store);

        assert!(matches!(
            apply_scheduled_export(workspace.path())?,
            Some(ScheduledExport::Exported { destination: written, transcripts: 0 })
                if written == canonical
        ));
        assert!(apply_scheduled_export(workspace.path())?.is_none());

        let restored = tempfile::tempdir()?;
        backup_package::restore(restored.path(), &destination)?;
        let restored_store = Store::open(restored.path())?;
        assert_eq!(
            restored_store.notes_snapshot("main")?[0].3,
            "edited before exit"
        );
        Ok(())
    }

    #[test]
    fn cancellation_and_an_existing_destination_leave_no_retry() -> Result<()> {
        let workspace = tempfile::tempdir()?;
        let destination = workspace.path().join("board.tar");
        let store = Store::open(workspace.path())?;
        schedule_export(&store, &destination)?;
        cancel_export(&store)?;
        assert!(pending_export(&store)?.is_none());
        schedule_export(&store, &destination)?;
        fs::write(&destination, b"another export")?;
        drop(store);

        assert!(apply_scheduled_export(workspace.path()).is_err());
        assert_eq!(fs::read(&destination)?, b"another export");
        assert!(apply_scheduled_export(workspace.path())?.is_none());
        Ok(())
    }

    #[test]
    fn a_claimed_export_is_reported_as_interrupted_without_replaying_it() -> Result<()> {
        let workspace = tempfile::tempdir()?;
        let destination = workspace.path().join("board.tar");
        let store = Store::open(workspace.path())?;
        schedule_export(&store, &destination)?;
        let dir = board_dir(&store)?.to_path_buf();
        drop(store);
        fs::rename(dir.join(PENDING), dir.join(APPLYING))?;

        assert!(matches!(
            apply_scheduled_export(workspace.path())?,
            Some(ScheduledExport::Interrupted { destination: written })
                if written == workspace.path().canonicalize()?.join("board.tar")
        ));
        assert!(!destination.exists());
        assert!(apply_scheduled_export(workspace.path())?.is_none());
        Ok(())
    }
}
