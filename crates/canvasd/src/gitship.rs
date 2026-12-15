//! Git ship pipeline for one agent worktree: commit what is dirty, push the
//! branch, and optionally ensure a GitHub pull request exists. Kept behind one
//! small interface so the daemon, native shell, and tests share identical git
//! semantics instead of each shell reassembling process calls.

use std::fmt;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum ShipTarget {
    Commit,
    #[default]
    Push,
    PullRequest,
}

impl ShipTarget {
    pub fn parse(value: &str) -> Result<Self, ShipError> {
        match value {
            "commit" => Ok(Self::Commit),
            "push" => Ok(Self::Push),
            "pr" | "pull_request" | "pull-request" => Ok(Self::PullRequest),
            other => Err(ShipError::new(
                "validate",
                format!("unknown git ship target: {other}"),
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Commit => "commit",
            Self::Push => "push",
            Self::PullRequest => "pr",
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct ShipRequest {
    pub target: ShipTarget,
    pub message: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    /// Explicit worktree-relative paths selected by the operator. `None`
    /// preserves the legacy "stage every dirty file" behavior; `Some` is an
    /// exact selection, and an empty selection means do not commit dirty work.
    pub paths: Option<Vec<String>>,
}

#[derive(Clone, Debug)]
pub struct ShipOutcome {
    pub target: ShipTarget,
    pub committed: bool,
    pub pushed: bool,
    pub commit_sha: Option<String>,
    pub pr_url: Option<String>,
    /// Dirty paths still present after the pipeline, when a final status scan
    /// succeeded. Clients use this to keep partial selections accurate.
    pub remaining_paths: Option<Vec<String>>,
    pub output: String,
}

#[derive(Clone, Debug)]
pub struct ShipError {
    pub stage: &'static str,
    pub message: String,
    pub committed: bool,
    pub pushed: bool,
    pub commit_sha: Option<String>,
    pub output: String,
}

impl ShipError {
    fn new(stage: &'static str, message: impl Into<String>) -> Self {
        Self {
            stage,
            message: message.into(),
            committed: false,
            pushed: false,
            commit_sha: None,
            output: String::new(),
        }
    }

    fn with_progress(
        mut self,
        committed: bool,
        pushed: bool,
        commit_sha: Option<String>,
        output: String,
    ) -> Self {
        self.committed = committed;
        self.pushed = pushed;
        self.commit_sha = commit_sha;
        self.output = output;
        self
    }
}

impl fmt::Display for ShipError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.stage, self.message)
    }
}

impl std::error::Error for ShipError {}

#[derive(Clone, Debug, Default)]
struct CommandOutput {
    success: bool,
    stdout: String,
    stderr: String,
}

impl CommandOutput {
    fn combined(&self) -> String {
        [self.stdout.trim(), self.stderr.trim()]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    }
}

type Runner<'a> = dyn Fn(&str, &[&str], Option<&Path>) -> Result<CommandOutput, String> + 'a;

fn system_runner(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
) -> Result<CommandOutput, String> {
    let mut command = if program == "git" {
        crate::git::command().map_err(|error| format!("{error:#}"))?
    } else {
        std::process::Command::new(program)
    };
    command.args(args);
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let output = command
        .output()
        .map_err(|error| format!("{program}: {error}"))?;
    Ok(CommandOutput {
        success: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

fn run(
    runner: &Runner<'_>,
    program: &str,
    args: &[&str],
    cwd: &Path,
    stage: &'static str,
) -> Result<CommandOutput, ShipError> {
    let output = runner(program, args, Some(cwd)).map_err(|error| ShipError::new(stage, error))?;
    if output.success {
        Ok(output)
    } else {
        let detail = output.combined();
        Err(ShipError::new(
            stage,
            if detail.is_empty() {
                format!("{program} failed")
            } else {
                detail
            },
        ))
    }
}

fn append_output(log: &mut Vec<String>, label: &str, output: &CommandOutput) {
    let text = output.combined();
    if !text.is_empty() {
        log.push(format!("{label}: {text}"));
    }
}

#[derive(Clone, Debug)]
struct DirtyEntry {
    display_path: String,
    stage_paths: Vec<String>,
    index_status: u8,
    worktree_status: u8,
}

impl DirtyEntry {
    fn staged(&self) -> bool {
        self.index_status != b' ' && self.index_status != b'?'
    }
}

fn dirty_entries(status: &str) -> Vec<DirtyEntry> {
    crate::git::parse_porcelain_v1_z(status)
        .into_iter()
        .filter_map(|entry| {
            if entry.path.is_empty() {
                return None;
            }
            let mut stage_paths = Vec::new();
            if entry.worktree_status == b'R' {
                // A worktree rename has no index entry for the source deletion
                // yet. Stage the missing source before the destination so the
                // commit records a rename rather than only adding a copy.
                if let Some(original) = entry.original_path.clone() {
                    stage_paths.push(original);
                }
            }
            // An index rename's deletion side is already represented in the
            // index. Only the destination path can be used as a valid add
            // pathspec for further worktree changes; the missing source path
            // makes `git add` fail.
            stage_paths.push(entry.path.clone());
            Some(DirtyEntry {
                display_path: entry.path,
                stage_paths,
                index_status: entry.index_status,
                worktree_status: entry.worktree_status,
            })
        })
        .collect()
}

fn valid_relative_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.starts_with('\\')
        && !path
            .split(['/', '\\'])
            .any(|part| part.is_empty() || part == "." || part == "..")
}

#[derive(Default)]
struct StagePlan {
    add_paths: Vec<String>,
    remove_cached_paths: Vec<String>,
}

fn selected_stage_plan(
    entries: &[DirtyEntry],
    requested: &[String],
    worktree: &Path,
) -> Result<StagePlan, ShipError> {
    let mut missing = Vec::new();
    let mut plan = StagePlan::default();
    let mut selected = Vec::new();
    for path in requested {
        let path = path.as_str();
        if !valid_relative_path(path) {
            missing.push(path.to_string());
            continue;
        }
        let Some(entry) = entries.iter().find(|entry| entry.display_path == path) else {
            missing.push(path.to_string());
            continue;
        };
        selected.push(entry);
        let metadata = worktree.join(&entry.display_path).symlink_metadata().ok();
        if entry.index_status == b'D' && entry.worktree_status == b' ' {
            // Already-staged deletions need no add while the path is absent.
            // A recreated file at that path appears as a separate untracked
            // porcelain entry and must be added back; a replacement directory
            // must not be used as a pathspec because that would sweep in its
            // children. Ignored files left behind by `git rm --cached` have no
            // untracked entry and cannot be added explicitly, so the staged
            // deletion must stand on its own.
            let recreated_untracked = entries.iter().any(|candidate| {
                candidate.display_path == entry.display_path
                    && candidate.index_status == b'?'
                    && candidate.worktree_status == b'?'
            });
            if metadata.is_none()
                || metadata.as_ref().is_some_and(|meta| meta.is_dir())
                || !recreated_untracked
            {
                continue;
            }
        }
        let replaced_by_directory =
            entry.worktree_status == b'D' && metadata.as_ref().is_some_and(|meta| meta.is_dir());
        if replaced_by_directory {
            // Pathspecs naming a directory include every descendant, even in
            // literal mode. Remove only the old index entry so an untracked
            // directory that replaced the file is not swept into the commit.
            if !plan.remove_cached_paths.contains(&entry.display_path) {
                plan.remove_cached_paths.push(entry.display_path.clone());
            }
            continue;
        }
        for stage_path in &entry.stage_paths {
            if !plan.add_paths.contains(stage_path) {
                plan.add_paths.push(stage_path.clone());
            }
        }
    }
    if !missing.is_empty() {
        return Err(ShipError::new(
            "validate",
            format!(
                "selected files are no longer dirty or are invalid: {}",
                missing.join(", ")
            ),
        ));
    }
    let unselected_staged = entries
        .iter()
        .filter(|entry| {
            entry.staged()
                && !selected
                    .iter()
                    .any(|picked| picked.display_path == entry.display_path)
        })
        .map(|entry| entry.display_path.as_str())
        .collect::<Vec<_>>();
    if !unselected_staged.is_empty() {
        return Err(ShipError::new(
            "validate",
            format!(
                "unselected files are already staged and would be committed: {}; unstage them or select them too",
                unselected_staged.join(", ")
            ),
        ));
    }
    Ok(plan)
}

fn remaining_dirty_paths(runner: &Runner<'_>, worktree: &Path) -> Option<Vec<String>> {
    let output = runner(
        "git",
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        Some(worktree),
    )
    .ok()
    .filter(|output| output.success)?;
    Some(
        dirty_entries(&output.stdout)
            .into_iter()
            .map(|entry| entry.display_path)
            .take(200)
            .collect(),
    )
}

/// Run the ship pipeline inside `worktree`. Later stages include earlier
/// stages: `push` commits dirty files first when a message is present, and
/// `pr` pushes before ensuring the pull request. A dirty tree never commits
/// with an empty/default message; the caller must make that decision explicit.
pub fn ship(worktree: &Path, request: &ShipRequest) -> Result<ShipOutcome, ShipError> {
    ship_with_runner(worktree, request, &system_runner)
}

fn ship_with_runner(
    worktree: &Path,
    request: &ShipRequest,
    runner: &Runner<'_>,
) -> Result<ShipOutcome, ShipError> {
    let mut log = Vec::new();
    let mut committed = false;
    let mut pushed = false;
    let mut commit_sha = None;
    let mut pr_url = None;

    let status = run(
        runner,
        "git",
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        worktree,
        "status",
    )?;
    let entries = dirty_entries(&status.stdout);
    let dirty = !entries.is_empty();
    if dirty {
        let explicitly_empty = matches!(&request.paths, Some(paths) if paths.is_empty());
        let selected = match &request.paths {
            None => None,
            Some(paths) if paths.is_empty() => None,
            Some(paths) => Some(selected_stage_plan(&entries, paths, worktree)?),
        };
        if explicitly_empty {
            if request.target == ShipTarget::Commit {
                return Err(ShipError::new(
                    "commit",
                    "select at least one file to commit",
                ));
            }
            log.push("commit: no files selected; dirty work left uncommitted".to_string());
        } else {
            let message = request
                .message
                .as_deref()
                .map(str::trim)
                .unwrap_or_default();
            if message.is_empty() {
                return Err(ShipError::new(
                    "commit",
                    "commit message required for uncommitted changes",
                ));
            }
            if let Some(plan) = selected {
                if !plan.remove_cached_paths.is_empty() {
                    let mut args = vec![
                        "--literal-pathspecs",
                        "rm",
                        "--cached",
                        "--ignore-unmatch",
                        "--",
                    ];
                    args.extend(plan.remove_cached_paths.iter().map(String::as_str));
                    let remove = run(runner, "git", &args, worktree, "commit")?;
                    append_output(&mut log, "rm", &remove);
                }
                if !plan.add_paths.is_empty() {
                    let mut args = vec!["--literal-pathspecs", "add", "-A", "--"];
                    args.extend(plan.add_paths.iter().map(String::as_str));
                    let add = run(runner, "git", &args, worktree, "commit")?;
                    append_output(&mut log, "add", &add);
                }
                if plan.remove_cached_paths.is_empty() && plan.add_paths.is_empty() {
                    log.push("add: selection already staged".to_string());
                }
            } else {
                let add = run(runner, "git", &["add", "-A"], worktree, "commit")?;
                append_output(&mut log, "add", &add);
            }
            let commit = run(
                runner,
                "git",
                &["commit", "-m", message],
                worktree,
                "commit",
            )?;
            append_output(&mut log, "commit", &commit);
            let sha = run(runner, "git", &["rev-parse", "HEAD"], worktree, "commit")?;
            commit_sha = Some(sha.stdout.trim().to_string());
            committed = true;
        }
    } else {
        log.push("commit: worktree clean".to_string());
    }

    if request.target == ShipTarget::Commit {
        return Ok(ShipOutcome {
            target: request.target,
            committed,
            pushed,
            commit_sha,
            pr_url,
            remaining_paths: remaining_dirty_paths(runner, worktree),
            output: log.join("\n"),
        });
    }

    let push = run(
        runner,
        "git",
        &["push", "-u", "origin", "HEAD"],
        worktree,
        "push",
    )
    .map_err(|error| error.with_progress(committed, false, commit_sha.clone(), log.join("\n")))?;
    append_output(&mut log, "push", &push);
    pushed = true;

    if request.target == ShipTarget::Push {
        return Ok(ShipOutcome {
            target: request.target,
            committed,
            pushed,
            commit_sha,
            pr_url,
            remaining_paths: remaining_dirty_paths(runner, worktree),
            output: log.join("\n"),
        });
    }

    let branch_out = run(
        runner,
        "git",
        &["rev-parse", "--abbrev-ref", "HEAD"],
        worktree,
        "pr",
    )
    .map_err(|error| error.with_progress(committed, pushed, commit_sha.clone(), log.join("\n")))?;
    let branch = branch_out.stdout.trim().to_string();
    let existing = runner(
        "gh",
        &["pr", "view", &branch, "--json", "url", "--jq", ".url"],
        Some(worktree),
    )
    .ok()
    .filter(|output| output.success)
    .map(|output| output.stdout.trim().to_string())
    .filter(|url| !url.is_empty());
    if let Some(url) = existing {
        pr_url = Some(url.clone());
        log.push(format!("pr: {url}"));
    } else {
        let title = request
            .title
            .as_deref()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .or_else(|| {
                request
                    .message
                    .as_deref()
                    .and_then(|message| message.lines().next())
                    .map(str::trim)
                    .filter(|title| !title.is_empty())
            })
            .unwrap_or(branch.as_str());
        let body = request.body.as_deref().unwrap_or("");
        let create = run(
            runner,
            "gh",
            &[
                "pr",
                "create",
                "--head",
                branch.as_str(),
                "--title",
                title,
                "--body",
                body,
            ],
            worktree,
            "pr",
        )
        .map_err(|error| {
            error.with_progress(committed, pushed, commit_sha.clone(), log.join("\n"))
        })?;
        append_output(&mut log, "pr", &create);
        let url = create
            .stdout
            .lines()
            .map(str::trim)
            .find(|line| line.starts_with("http"));
        pr_url = url.map(str::to_string);
    }

    Ok(ShipOutcome {
        target: request.target,
        committed,
        pushed,
        commit_sha,
        pr_url,
        remaining_paths: remaining_dirty_paths(runner, worktree),
        output: log.join("\n"),
    })
}

pub fn worktree_for_agent(
    repo_root: &Path,
    repo: Option<String>,
    worktree: Option<String>,
) -> Option<PathBuf> {
    let base = repo
        .map(PathBuf::from)
        .unwrap_or_else(|| repo_root.to_path_buf());
    worktree.map(|w| base.join(w)).filter(|path| path.is_dir())
}

#[cfg(test)]
mod tests {
    use super::{ship_with_runner, ShipRequest, ShipTarget};
    use std::path::Path;
    use std::process::Command;
    use std::sync::{Mutex, MutexGuard};

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn env_lock() -> MutexGuard<'static, ()> {
        ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn git(dir: &Path, args: &[&str]) {
        let output = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        git(dir.path(), &["init", "-q"]);
        git(dir.path(), &["config", "user.email", "canvas@test"]);
        git(dir.path(), &["config", "user.name", "Canvas Test"]);
        std::fs::write(dir.path().join("README.md"), "initial\n").unwrap();
        git(dir.path(), &["add", "README.md"]);
        git(dir.path(), &["commit", "-qm", "initial"]);
        dir
    }

    #[test]
    fn commit_target_stages_and_commits_dirty_files() {
        let repo = repo();
        std::fs::write(repo.path().join("feature.txt"), "feature\n").unwrap();
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("add feature".into()),
                title: None,
                body: None,
                paths: None,
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(outcome.committed);
        assert!(!outcome.pushed);
        assert!(outcome.commit_sha.is_some());
        let status = Command::new("git")
            .args(["status", "--porcelain"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert!(status.stdout.is_empty());
    }

    #[test]
    fn dirty_tree_requires_an_explicit_commit_message() {
        let repo = repo();
        std::fs::write(repo.path().join("feature.txt"), "feature\n").unwrap();
        let error = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: None,
                title: None,
                body: None,
                paths: None,
            },
            &super::system_runner,
        )
        .unwrap_err();
        assert_eq!(error.stage, "commit");
        assert!(error.message.contains("commit message"));
    }

    #[test]
    fn push_target_commits_then_pushes_to_origin() {
        let _guard = env_lock();
        let repo = repo();
        let origin = tempfile::tempdir().unwrap();
        git(origin.path(), &["init", "--bare", "-q"]);
        git(
            repo.path(),
            &["remote", "add", "origin", origin.path().to_str().unwrap()],
        );
        std::fs::write(repo.path().join("feature.txt"), "feature\n").unwrap();
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Push,
                message: Some("add feature".into()),
                title: None,
                body: None,
                paths: None,
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(outcome.committed);
        assert!(outcome.pushed);
        let branch = Command::new("git")
            .args(["rev-parse", "--abbrev-ref", "HEAD"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        let branch = String::from_utf8_lossy(&branch.stdout).trim().to_string();
        let remote_refs = Command::new("git")
            .args([
                "--git-dir",
                origin.path().to_str().unwrap(),
                "branch",
                "--list",
            ])
            .output()
            .unwrap();
        assert!(String::from_utf8_lossy(&remote_refs.stdout).contains(&branch));
    }

    #[test]
    fn pr_target_pushes_then_creates_a_noninteractive_pr() {
        let repo = repo();
        let origin = tempfile::tempdir().unwrap();
        git(origin.path(), &["init", "--bare", "-q"]);
        git(
            repo.path(),
            &["remote", "add", "origin", origin.path().to_str().unwrap()],
        );
        std::fs::write(repo.path().join("feature.txt"), "feature\n").unwrap();
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let recorded = calls.clone();
        let runner = move |program: &str, args: &[&str], cwd: Option<&Path>| {
            recorded.lock().unwrap().push(
                std::iter::once(program.to_string())
                    .chain(args.iter().map(|arg| (*arg).to_string()))
                    .collect(),
            );
            if program == "gh" {
                if args.get(1) == Some(&"view") {
                    return Ok(super::CommandOutput {
                        success: false,
                        stdout: String::new(),
                        stderr: "no pull request".into(),
                    });
                }
                return Ok(super::CommandOutput {
                    success: true,
                    stdout: "https://github.com/example/repo/pull/42\n".into(),
                    stderr: String::new(),
                });
            }
            super::system_runner(program, args, cwd)
        };

        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::PullRequest,
                message: Some("add feature".into()),
                title: Some("Add feature".into()),
                body: Some("PR body".into()),
                paths: None,
            },
            &runner,
        )
        .unwrap();

        assert!(outcome.committed);
        assert!(outcome.pushed);
        assert_eq!(
            outcome.pr_url.as_deref(),
            Some("https://github.com/example/repo/pull/42")
        );
        let calls = calls.lock().unwrap();
        let create = calls
            .iter()
            .find(|call| call.iter().any(|arg| arg == "create"))
            .expect("gh pr create call");
        assert!(create.iter().any(|arg| arg == "--title"));
        assert!(create.iter().any(|arg| arg == "Add feature"));
        assert!(create.iter().any(|arg| arg == "--body"));
        assert!(create.iter().any(|arg| arg == "PR body"));
    }

    #[test]
    fn push_failure_reports_that_the_commit_already_happened() {
        let repo = repo();
        std::fs::write(repo.path().join("feature.txt"), "feature\n").unwrap();
        let error = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Push,
                message: Some("add feature".into()),
                title: None,
                body: None,
                paths: None,
            },
            &super::system_runner,
        )
        .unwrap_err();
        assert_eq!(error.stage, "push");
        assert!(error.committed);
        assert!(!error.pushed);
        assert!(error.commit_sha.is_some());
        let status = Command::new("git")
            .args(["status", "--porcelain"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert!(
            status.stdout.is_empty(),
            "the commit must not be rolled back"
        );
    }

    #[test]
    fn selected_paths_commit_only_the_operator_selection() {
        let repo = repo();
        std::fs::write(repo.path().join("selected.txt"), "selected\n").unwrap();
        std::fs::write(repo.path().join("skipped.txt"), "skipped\n").unwrap();
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("add selected".into()),
                title: None,
                body: None,
                paths: Some(vec!["selected.txt".into()]),
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(outcome.committed);
        assert_eq!(outcome.remaining_paths, Some(vec!["skipped.txt".into()]));
        let committed = Command::new("git")
            .args(["ls-tree", "-r", "--name-only", "HEAD"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        let committed = String::from_utf8_lossy(&committed.stdout);
        assert!(committed.contains("selected.txt"));
        assert!(!committed.contains("skipped.txt"));
        let status = Command::new("git")
            .args(["status", "--porcelain"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert!(String::from_utf8_lossy(&status.stdout).contains("skipped.txt"));
    }

    #[test]
    fn worktree_renames_stage_source_and_destination() {
        let entries = super::dirty_entries(" R new-name.txt\0old-name.txt\0");
        assert_eq!(entries.len(), 1);
        assert_eq!(
            entries[0].stage_paths,
            vec!["old-name.txt".to_string(), "new-name.txt".to_string()]
        );
    }

    #[test]
    fn space_padded_filenames_are_selected_exactly() {
        let repo = repo();
        std::fs::write(repo.path().join(" padded.txt"), "padded\n").unwrap();
        std::fs::write(repo.path().join("padded.txt"), "plain\n").unwrap();
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("add padded file".into()),
                title: None,
                body: None,
                paths: Some(vec![" padded.txt".into()]),
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(outcome.committed);
        assert_eq!(outcome.remaining_paths, Some(vec!["padded.txt".into()]));
        let committed = Command::new("git")
            .args(["ls-tree", "-r", "--name-only", "-z", "HEAD"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        let committed = String::from_utf8_lossy(&committed.stdout);
        assert!(committed.split('\0').any(|path| path == " padded.txt"));
        assert!(!committed.split('\0').any(|path| path == "padded.txt"));
    }

    #[test]
    fn unicode_filenames_are_selected_exactly() {
        let repo = repo();
        std::fs::write(repo.path().join("café.md"), "unicode\n").unwrap();
        std::fs::write(repo.path().join("other.md"), "other\n").unwrap();
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("add unicode file".into()),
                title: None,
                body: None,
                paths: Some(vec!["café.md".into()]),
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(outcome.committed);
        assert_eq!(outcome.remaining_paths, Some(vec!["other.md".into()]));
        let committed = Command::new("git")
            .args(["ls-tree", "-r", "--name-only", "-z", "HEAD"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        let committed = String::from_utf8_lossy(&committed.stdout);
        assert!(committed.contains("café.md"));
        assert!(!committed.contains("other.md"));
    }

    #[test]
    fn staged_renames_can_be_committed_selectively() {
        let repo = repo();
        std::fs::write(repo.path().join("old-name.txt"), "rename me\n").unwrap();
        git(repo.path(), &["add", "old-name.txt"]);
        git(repo.path(), &["commit", "-qm", "add old name"]);
        git(repo.path(), &["mv", "old-name.txt", "new-name.txt"]);
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("rename file".into()),
                title: None,
                body: None,
                paths: Some(vec!["new-name.txt".into()]),
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(outcome.committed);
        assert_eq!(outcome.remaining_paths, Some(vec![]));
        let committed = Command::new("git")
            .args(["ls-tree", "-r", "--name-only", "HEAD"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        let committed = String::from_utf8_lossy(&committed.stdout);
        assert!(committed.contains("new-name.txt"));
        assert!(!committed.contains("old-name.txt"));
    }

    #[test]
    fn wildcard_filenames_do_not_expand_to_unselected_files() {
        let repo = repo();
        std::fs::write(repo.path().join("a*.txt"), "literal\n").unwrap();
        std::fs::write(repo.path().join("a1.txt"), "glob sibling\n").unwrap();
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("add literal wildcard file".into()),
                title: None,
                body: None,
                paths: Some(vec!["a*.txt".into()]),
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(outcome.committed);
        assert_eq!(outcome.remaining_paths, Some(vec!["a1.txt".into()]));
        let committed = Command::new("git")
            .args(["ls-tree", "-r", "--name-only", "-z", "HEAD"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        let committed = String::from_utf8_lossy(&committed.stdout);
        assert!(committed.contains("a*.txt"));
        assert!(!committed.contains("a1.txt"));
    }

    #[test]
    fn deleted_file_replaced_by_directory_does_not_stage_its_children() {
        let repo = repo();
        std::fs::write(repo.path().join("foo"), "file\n").unwrap();
        git(repo.path(), &["add", "foo"]);
        git(repo.path(), &["commit", "-qm", "add foo"]);
        std::fs::remove_file(repo.path().join("foo")).unwrap();
        std::fs::create_dir(repo.path().join("foo")).unwrap();
        std::fs::write(repo.path().join("foo").join("child.txt"), "untracked\n").unwrap();
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("delete foo".into()),
                title: None,
                body: None,
                paths: Some(vec!["foo".into()]),
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(outcome.committed);
        assert_eq!(outcome.remaining_paths, Some(vec!["foo/child.txt".into()]));
        let committed = Command::new("git")
            .args(["ls-tree", "-r", "--name-only", "-z", "HEAD"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        let committed = String::from_utf8_lossy(&committed.stdout);
        assert!(!committed.split('\0').any(|path| path == "foo"));
        assert!(!committed.contains("foo/child.txt"));
        let status = Command::new("git")
            .args(["status", "--porcelain=v1", "-z", "--untracked-files=all"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert!(String::from_utf8_lossy(&status.stdout).contains("foo/child.txt"));
    }

    #[test]
    fn already_staged_deletions_can_be_committed_selectively() {
        let repo = repo();
        std::fs::write(repo.path().join("gone.txt"), "delete me\n").unwrap();
        git(repo.path(), &["add", "gone.txt"]);
        git(repo.path(), &["commit", "-qm", "add deletion target"]);
        git(repo.path(), &["rm", "-q", "gone.txt"]);
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("delete file".into()),
                title: None,
                body: None,
                paths: Some(vec!["gone.txt".into()]),
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(outcome.committed);
        assert_eq!(outcome.remaining_paths, Some(vec![]));
        let committed = Command::new("git")
            .args(["ls-tree", "-r", "--name-only", "HEAD"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert!(!String::from_utf8_lossy(&committed.stdout).contains("gone.txt"));
    }

    #[test]
    fn staged_deletion_recreated_as_file_commits_the_replacement() {
        let repo = repo();
        std::fs::write(repo.path().join("same.txt"), "old\n").unwrap();
        git(repo.path(), &["add", "same.txt"]);
        git(repo.path(), &["commit", "-qm", "add same"]);
        git(repo.path(), &["rm", "-q", "same.txt"]);
        std::fs::write(repo.path().join("same.txt"), "recreated\n").unwrap();
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("recreate same".into()),
                title: None,
                body: None,
                paths: Some(vec!["same.txt".into()]),
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(outcome.committed);
        assert_eq!(outcome.remaining_paths, Some(vec![]));
        let committed = Command::new("git")
            .args(["show", "HEAD:same.txt"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&committed.stdout), "recreated\n");
    }

    #[test]
    fn ignored_file_left_by_cached_removal_does_not_block_deletion() {
        let repo = repo();
        std::fs::write(repo.path().join("ignored.txt"), "remove from index\n").unwrap();
        git(repo.path(), &["add", "ignored.txt"]);
        git(repo.path(), &["commit", "-qm", "track ignored file"]);
        std::fs::write(repo.path().join(".gitignore"), "ignored.txt\n").unwrap();
        git(repo.path(), &["add", ".gitignore"]);
        git(repo.path(), &["commit", "-qm", "ignore file"]);
        git(repo.path(), &["rm", "--cached", "-q", "ignored.txt"]);
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("delete ignored file".into()),
                title: None,
                body: None,
                paths: Some(vec!["ignored.txt".into()]),
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(outcome.committed);
        assert_eq!(outcome.remaining_paths, Some(vec![]));
        assert!(repo.path().join("ignored.txt").is_file());
        let committed = Command::new("git")
            .args(["ls-tree", "-r", "--name-only", "HEAD"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert!(!String::from_utf8_lossy(&committed.stdout).contains("ignored.txt"));
    }

    #[test]
    fn empty_selection_pushes_without_committing_dirty_work() {
        let repo = repo();
        let origin = tempfile::tempdir().unwrap();
        git(origin.path(), &["init", "--bare", "-q"]);
        git(
            repo.path(),
            &["remote", "add", "origin", origin.path().to_str().unwrap()],
        );
        std::fs::write(repo.path().join("dirty.txt"), "dirty\n").unwrap();
        let outcome = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Push,
                message: Some("must not be used".into()),
                title: None,
                body: None,
                paths: Some(vec![]),
            },
            &super::system_runner,
        )
        .unwrap();
        assert!(!outcome.committed);
        assert!(outcome.pushed);
        assert_eq!(outcome.remaining_paths, Some(vec!["dirty.txt".into()]));
        let status = Command::new("git")
            .args(["status", "--porcelain"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert!(String::from_utf8_lossy(&status.stdout).contains("dirty.txt"));
    }

    #[test]
    fn invalid_or_stale_selection_fails_before_mutating_the_index() {
        let repo = repo();
        std::fs::write(repo.path().join("actual.txt"), "actual\n").unwrap();
        let before = Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        let error = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("invalid".into()),
                title: None,
                body: None,
                paths: Some(vec!["../outside".into()]),
            },
            &super::system_runner,
        )
        .unwrap_err();
        assert_eq!(error.stage, "validate");
        let after = Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert_eq!(before.stdout, after.stdout);
        let staged = Command::new("git")
            .args(["diff", "--cached", "--name-only"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert!(staged.stdout.is_empty());
    }

    #[test]
    fn selective_commit_refuses_unselected_staged_files() {
        let repo = repo();
        std::fs::write(repo.path().join("selected.txt"), "selected\n").unwrap();
        std::fs::write(repo.path().join("already-staged.txt"), "staged\n").unwrap();
        git(repo.path(), &["add", "already-staged.txt"]);
        let error = ship_with_runner(
            repo.path(),
            &ShipRequest {
                target: ShipTarget::Commit,
                message: Some("partial".into()),
                title: None,
                body: None,
                paths: Some(vec!["selected.txt".into()]),
            },
            &super::system_runner,
        )
        .unwrap_err();
        assert_eq!(error.stage, "validate");
        assert!(error.message.contains("already-staged.txt"));
        let log = Command::new("git")
            .args(["log", "-1", "--pretty=%s"])
            .current_dir(repo.path())
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&log.stdout).trim(), "initial");
    }
}
