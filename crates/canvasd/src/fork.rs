//! Fork one agent's file output into a freshly-created target worktree.
//! The module deliberately copies git-visible output only: committed branch
//! state, tracked uncommitted edits, and untracked non-ignored files. It does
//! not attempt to fork a provider conversation, which generic PTYs cannot
//! represent safely.

use std::ffi::OsString;
use std::fmt;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output, Stdio};

#[derive(Clone, Debug)]
pub struct ForkCopyOutcome {
    pub source_revision: String,
    pub copied_patch: bool,
    pub untracked_files: usize,
    pub output: String,
}

#[derive(Clone, Debug)]
pub struct ForkError {
    pub stage: &'static str,
    pub message: String,
}

/// A fork target whose worktree and file output are fully prepared while its
/// agent process has not started yet. Callers pass `agent_id` to the exact
/// preallocated spawn path; on spawn failure they discard the prepared fork.
#[derive(Clone, Debug)]
pub struct PreparedFork {
    pub agent_id: String,
    pub target_worktree: PathBuf,
    pub outcome: ForkCopyOutcome,
}

impl ForkError {
    fn new(stage: &'static str, message: impl Into<String>) -> Self {
        Self {
            stage,
            message: message.into(),
        }
    }
}

impl fmt::Display for ForkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.stage, self.message)
    }
}

impl std::error::Error for ForkError {}

fn command(dir: &Path, args: &[&str]) -> Result<Command, ForkError> {
    let mut command =
        crate::git::command().map_err(|error| ForkError::new("git", format!("{error:#}")))?;
    command.arg("-C").arg(dir).args(args);
    Ok(command)
}

fn output(dir: &Path, args: &[&str], stage: &'static str) -> Result<Output, ForkError> {
    let output = command(dir, args)?
        .output()
        .map_err(|error| ForkError::new(stage, format!("git {}: {error}", args.join(" "))))?;
    if output.status.success() {
        Ok(output)
    } else {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(ForkError::new(
            stage,
            if detail.is_empty() {
                format!("git {} failed", args.join(" "))
            } else {
                detail
            },
        ))
    }
}

fn output_with_stdin(
    dir: &Path,
    args: &[&str],
    stdin: &[u8],
    stage: &'static str,
) -> Result<Output, ForkError> {
    let mut child = command(dir, args)?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| ForkError::new(stage, format!("git {}: {error}", args.join(" "))))?;
    child
        .stdin
        .as_mut()
        .ok_or_else(|| ForkError::new(stage, "git stdin unavailable"))?
        .write_all(stdin)
        .map_err(|error| {
            ForkError::new(
                stage,
                format!("failed to write patch to git apply: {error}"),
            )
        })?;
    let output = child
        .wait_with_output()
        .map_err(|error| ForkError::new(stage, format!("git {}: {error}", args.join(" "))))?;
    if output.status.success() {
        Ok(output)
    } else {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(ForkError::new(
            stage,
            if detail.is_empty() {
                format!("git {} failed", args.join(" "))
            } else {
                detail
            },
        ))
    }
}

fn stdout_text(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn validate_relative_path(path: &Path) -> Result<(), ForkError> {
    if path.as_os_str().is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(ForkError::new(
            "untracked",
            format!("unsafe untracked path reported by git: {}", path.display()),
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn os_string_from_git_bytes(bytes: &[u8]) -> Result<OsString, ForkError> {
    use std::os::unix::ffi::OsStringExt;
    Ok(OsString::from_vec(bytes.to_vec()))
}

#[cfg(not(unix))]
fn os_string_from_git_bytes(bytes: &[u8]) -> Result<OsString, ForkError> {
    String::from_utf8(bytes.to_vec())
        .map(OsString::from)
        .map_err(|_| ForkError::new("untracked", "git reported a non-UTF8 untracked path"))
}

fn untracked_paths(source: &Path) -> Result<Vec<PathBuf>, ForkError> {
    let output = output(
        source,
        &["ls-files", "-z", "--others", "--exclude-standard"],
        "untracked",
    )?;
    output
        .stdout
        .split(|byte| *byte == 0)
        .filter(|part| !part.is_empty())
        .map(|part| {
            let path = PathBuf::from(os_string_from_git_bytes(part)?);
            validate_relative_path(&path)?;
            Ok(path)
        })
        .collect()
}

fn copy_untracked_file(source: &Path, target: &Path, relative: &Path) -> Result<bool, ForkError> {
    let from = source.join(relative);
    let to = target.join(relative);
    let metadata = match std::fs::symlink_metadata(&from) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => {
            return Err(ForkError::new(
                "untracked",
                format!("failed to inspect {}: {error}", from.display()),
            ))
        }
    };
    if metadata.is_dir() {
        return Ok(false);
    }
    if metadata.file_type().is_symlink() {
        let link_target = std::fs::read_link(&from).map_err(|error| {
            ForkError::new(
                "untracked",
                format!("failed to read symlink {}: {error}", from.display()),
            )
        })?;
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                ForkError::new(
                    "untracked",
                    format!("failed to create {}: {error}", parent.display()),
                )
            })?;
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&link_target, &to).map_err(|error| {
            ForkError::new(
                "untracked",
                format!(
                    "failed to copy symlink {} to {}: {error}",
                    from.display(),
                    to.display()
                ),
            )
        })?;
        #[cfg(windows)]
        {
            let is_dir = std::fs::metadata(&from)
                .map(|metadata| metadata.is_dir())
                .unwrap_or(false);
            if is_dir {
                std::os::windows::fs::symlink_dir(&link_target, &to)
            } else {
                std::os::windows::fs::symlink_file(&link_target, &to)
            }
            .map_err(|error| {
                ForkError::new(
                    "untracked",
                    format!(
                        "failed to copy symlink {} to {}: {error}",
                        from.display(),
                        to.display()
                    ),
                )
            })?;
        }
        return Ok(true);
    }
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent).map_err(|error| {
            ForkError::new(
                "untracked",
                format!("failed to create {}: {error}", parent.display()),
            )
        })?;
    }
    std::fs::copy(&from, &to).map_err(|error| {
        ForkError::new(
            "untracked",
            format!(
                "failed to copy {} to {}: {error}",
                from.display(),
                to.display()
            ),
        )
    })?;
    Ok(true)
}

/// Copy the source worktree's git-visible output into `target`. The target
/// must be clean and is expected to be a freshly-created Canvas worktree;
/// this guard prevents the operation from erasing unrelated operator work.
fn copy_output(source: &Path, target: &Path) -> Result<ForkCopyOutcome, ForkError> {
    if !source.is_dir() {
        return Err(ForkError::new("validate", "source worktree does not exist"));
    }
    if !target.is_dir() {
        return Err(ForkError::new("validate", "target worktree does not exist"));
    }
    let same = std::fs::canonicalize(source).ok() == std::fs::canonicalize(target).ok();
    if same {
        return Err(ForkError::new(
            "validate",
            "source and target worktrees must differ",
        ));
    }

    let target_status = output(
        target,
        &["status", "--porcelain=v1", "--untracked-files=all"],
        "validate",
    )?;
    if !target_status.stdout.is_empty() {
        return Err(ForkError::new(
            "validate",
            "target worktree is not clean; refusing to overwrite its output",
        ));
    }

    let revision = stdout_text(&output(source, &["rev-parse", "HEAD"], "source")?);
    if revision.is_empty() {
        return Err(ForkError::new(
            "source",
            "source worktree has no HEAD revision",
        ));
    }
    output(target, &["reset", "--hard", &revision], "copy")?;

    let patch = output(
        source,
        &["diff", "--binary", "--no-color", "--no-ext-diff", "HEAD"],
        "copy",
    )?
    .stdout;
    let copied_patch = !patch.is_empty();
    if copied_patch {
        output_with_stdin(
            target,
            &["apply", "--whitespace=nowarn", "-"],
            &patch,
            "copy",
        )?;
    }

    let mut copied_untracked = 0;
    for relative in untracked_paths(source)? {
        if copy_untracked_file(source, target, &relative)? {
            copied_untracked += 1;
        }
    }

    let mut log = vec![format!("reset target to {revision}")];
    if copied_patch {
        log.push("applied uncommitted tracked diff".to_string());
    }
    if copied_untracked > 0 {
        log.push(format!("copied {copied_untracked} untracked files"));
    }
    Ok(ForkCopyOutcome {
        source_revision: revision,
        copied_patch,
        untracked_files: copied_untracked,
        output: log.join("\n"),
    })
}

/// Reserve the fork identity/worktree and copy the source output before any
/// process can write into the target. Copy failures clean up the reservation;
/// spawn failures remain the caller's responsibility because the process may
/// already exist and must be stopped before discarding the worktree.
pub fn prepare_copy(
    agents: &crate::agent::AgentManager,
    repo_root: &Path,
    source_worktree: &Path,
    fork_name: &str,
) -> Result<PreparedFork, ForkError> {
    let prepared = agents
        .prepare_worktree(repo_root, fork_name)
        .map_err(|error| ForkError::new("prepare", format!("{error:#}")))?;
    match copy_output(source_worktree, &prepared.path) {
        Ok(outcome) => Ok(PreparedFork {
            agent_id: prepared.agent_id,
            target_worktree: prepared.path,
            outcome,
        }),
        Err(error) => {
            let _ = remove_failed_worktree(repo_root, &prepared.path);
            Err(error)
        }
    }
}

/// Remove the reserved worktree/branch for a fork whose process never became
/// a registered agent. The caller stops any partial process separately.
pub fn discard_prepared(repo_root: &Path, prepared: &PreparedFork) -> Result<(), ForkError> {
    remove_failed_worktree(repo_root, &prepared.target_worktree)
}

/// Remove a worktree created by a failed fork attempt. This is intentionally
/// a separate small interface so callers only pay for cleanup on the error path.
fn remove_failed_worktree(repo_root: &Path, worktree: &Path) -> Result<(), ForkError> {
    let branch = output(worktree, &["rev-parse", "--abbrev-ref", "HEAD"], "cleanup")
        .ok()
        .map(|output| stdout_text(&output))
        .filter(|branch| branch != "HEAD" && !branch.is_empty());
    output(
        repo_root,
        &[
            "worktree",
            "remove",
            "--force",
            worktree
                .to_str()
                .ok_or_else(|| ForkError::new("cleanup", "non-utf8 worktree path"))?,
        ],
        "cleanup",
    )?;
    if let Some(branch) = branch {
        // Failed forks create a single-purpose branch. Removing it is
        // best-effort cleanup; the worktree itself is already gone.
        let _ = output(repo_root, &["branch", "-D", branch.as_str()], "cleanup");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{copy_output, remove_failed_worktree};
    use std::path::Path;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn fixture() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        std::fs::create_dir(&root).unwrap();
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.email", "canvas@test"]);
        git(&root, &["config", "user.name", "Canvas Test"]);
        std::fs::write(root.join("README.md"), "base\n").unwrap();
        git(&root, &["add", "README.md"]);
        git(&root, &["commit", "-qm", "initial"]);
        git(&root, &["checkout", "-qb", "source-branch"]);
        std::fs::write(root.join("committed.txt"), "committed\n").unwrap();
        git(&root, &["add", "committed.txt"]);
        git(&root, &["commit", "-qm", "source output"]);
        let source_head = git(&root, &["rev-parse", "HEAD"]);
        git(&root, &["checkout", "-q", "master"]);
        let source = root.join("source-wt");
        let target = root.join("target-wt");
        git(
            &root,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "fork-source",
                source.to_str().unwrap(),
                &source_head,
            ],
        );
        git(
            &root,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "fork-target",
                target.to_str().unwrap(),
                "master",
            ],
        );
        (dir, source, target)
    }

    #[test]
    fn copies_committed_output_into_a_clean_target() {
        let (_tmp, source, target) = fixture();
        let outcome = copy_output(&source, &target).unwrap();
        assert_eq!(
            std::fs::read_to_string(target.join("committed.txt")).unwrap(),
            "committed\n"
        );
        assert_eq!(outcome.untracked_files, 0);
        assert!(!outcome.copied_patch);
        assert_eq!(
            git(&target, &["rev-parse", "HEAD"]),
            outcome.source_revision
        );
    }

    #[test]
    fn copies_tracked_and_untracked_uncommitted_output() {
        let (_tmp, source, target) = fixture();
        std::fs::write(source.join("committed.txt"), "edited\n").unwrap();
        std::fs::create_dir_all(source.join("nested")).unwrap();
        std::fs::write(source.join("nested/new.bin"), [0, 159, 146, 150]).unwrap();
        let outcome = copy_output(&source, &target).unwrap();
        assert!(outcome.copied_patch);
        assert_eq!(outcome.untracked_files, 1);
        assert_eq!(
            std::fs::read_to_string(target.join("committed.txt")).unwrap(),
            "edited\n"
        );
        assert_eq!(
            std::fs::read(target.join("nested/new.bin")).unwrap(),
            [0, 159, 146, 150]
        );
        let status = git(
            &target,
            &["status", "--porcelain=v1", "--untracked-files=all"],
        );
        assert!(status.contains("committed.txt"));
        assert!(status.contains("nested/new.bin"));
    }

    #[cfg(unix)]
    #[test]
    fn preserves_untracked_symlinks_instead_of_copying_their_targets() {
        let (_tmp, source, target) = fixture();
        std::os::unix::fs::symlink("committed.txt", source.join("linked.txt")).unwrap();
        let outcome = copy_output(&source, &target).unwrap();
        assert_eq!(outcome.untracked_files, 1);
        assert_eq!(
            std::fs::read_link(target.join("linked.txt"))
                .unwrap()
                .to_string_lossy(),
            "committed.txt"
        );
    }

    #[test]
    fn refuses_to_overwrite_a_dirty_target() {
        let (_tmp, source, target) = fixture();
        std::fs::write(target.join("operator.txt"), "do not erase\n").unwrap();
        let error = copy_output(&source, &target).unwrap_err();
        assert_eq!(error.stage, "validate");
        assert_eq!(
            std::fs::read_to_string(target.join("operator.txt")).unwrap(),
            "do not erase\n"
        );
    }

    #[test]
    fn failed_fork_cleanup_removes_the_worktree_branch() {
        let (_tmp, _source, target) = fixture();
        let root = target.parent().unwrap();
        remove_failed_worktree(root, &target).unwrap();
        assert!(!target.exists());
        assert_eq!(git(root, &["branch", "--list", "fork-target"]), "");
    }
}
