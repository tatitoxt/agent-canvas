//! Resolve the Git executable used by Canvas. On macOS the system shim is
//! present even when running it would open a developer-tools installer.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PorcelainStatusEntry {
    pub path: String,
    pub original_path: Option<String>,
    pub index_status: u8,
    pub worktree_status: u8,
}

/// Serializable form of one porcelain status row. Kept alongside the lossless
/// path list so clients can distinguish untracked, added, deleted and renamed
/// files instead of reducing every dirty row to a synthetic "M".
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct DirtyPath {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_path: Option<String>,
    pub index_status: String,
    pub worktree_status: String,
}

impl From<PorcelainStatusEntry> for DirtyPath {
    fn from(entry: PorcelainStatusEntry) -> Self {
        Self {
            path: entry.path,
            original_path: entry.original_path,
            index_status: (entry.index_status as char).to_string(),
            worktree_status: (entry.worktree_status as char).to_string(),
        }
    }
}

/// Parse `git status --porcelain=v1 -z`. The NUL format is the only porcelain
/// shape that preserves filenames exactly; the quoted line format lossily
/// escapes non-ASCII and control characters. For a rename or copy, porcelain
/// emits the destination field first, then the source field.
pub fn parse_porcelain_v1_z(status: &str) -> Vec<PorcelainStatusEntry> {
    let mut fields = status.split('\0').filter(|field| !field.is_empty());
    let mut entries = Vec::new();
    while let Some(field) = fields.next() {
        let bytes = field.as_bytes();
        if bytes.len() < 4 {
            continue;
        }
        let index_status = bytes[0];
        let worktree_status = bytes[1];
        let path = field[3..].to_string();
        let original_path =
            if matches!(index_status, b'R' | b'C') || matches!(worktree_status, b'R' | b'C') {
                fields.next().map(str::to_string)
            } else {
                None
            };
        entries.push(PorcelainStatusEntry {
            path,
            original_path,
            index_status,
            worktree_status,
        });
    }
    entries
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GitAvailability {
    Available,
    Missing,
    MacDeveloperToolsMissing,
}

pub fn availability() -> GitAvailability {
    resolve().map_or_else(|status| status, |_| GitAvailability::Available)
}

pub fn command() -> anyhow::Result<Command> {
    resolve().map(Command::new).map_err(|status| match status {
        GitAvailability::MacDeveloperToolsMissing => anyhow::anyhow!(
            "Git needs the macOS Command Line Tools. Install them or standalone Git, then reopen Canvas."
        ),
        _ => anyhow::anyhow!("Git is not available. Install Git, then reopen Canvas."),
    })
}

fn path_candidates() -> impl Iterator<Item = PathBuf> {
    let binary = if cfg!(windows) { "git.exe" } else { "git" };
    let path = std::env::var_os("PATH");
    path.as_ref()
        .map(|path| {
            std::env::split_paths(path)
                .filter_map(|dir| std::path::absolute(dir.join(binary)).ok())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
        .into_iter()
}

fn is_executable(path: &Path) -> bool {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name().and_then(|n| n.to_str()))
    else {
        return false;
    };
    let candidate = parent.join(name);
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        if !candidate.is_file() {
            return false;
        }
        // Mode bits alone overstate executability: a file can be +x for another
        // user/group while this process is still denied. `access(X_OK)` asks the
        // kernel for the effective permission without executing a macOS shim.
        let Ok(path) = CString::new(candidate.as_os_str().as_bytes()) else {
            return false;
        };
        unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
    }
    #[cfg(not(unix))]
    return candidate.is_file();
}

#[cfg(not(target_os = "macos"))]
fn resolve() -> Result<PathBuf, GitAvailability> {
    path_candidates()
        .find(|path| is_executable(path))
        .ok_or(GitAvailability::Missing)
}

#[cfg(target_os = "macos")]
const APPLE_GIT_SHIM: &str = "/usr/bin/git";

/// When Finder's PATH would choose the unusable Apple shim or find no Git,
/// the native PTY can expose the same standalone Git used for its worktree.
#[cfg(target_os = "macos")]
pub fn terminal_git_override() -> Option<PathBuf> {
    let selected = resolve().ok()?;
    let first = path_candidates().find(|path| is_executable(path));
    match first {
        Some(path) if path == selected => None,
        Some(path) if is_apple_git_shim(&path) && developer_git().as_ref() == Some(&selected) => {
            None
        }
        _ => Some(selected),
    }
}

#[cfg(target_os = "macos")]
fn resolve() -> Result<PathBuf, GitAvailability> {
    // Finder's PATH may omit standalone Git installed in either of these
    // locations. Ordinary PATH precedence still applies.
    let fallback = [
        "/opt/homebrew/bin/git",
        "/usr/local/bin/git",
        APPLE_GIT_SHIM,
    ];
    select_macos_git(
        path_candidates().chain(fallback.map(PathBuf::from)),
        is_executable,
        is_apple_git_shim,
        developer_git,
    )
}

#[cfg(target_os = "macos")]
fn is_apple_git_shim(path: &Path) -> bool {
    path == Path::new(APPLE_GIT_SHIM)
        || path
            .canonicalize()
            .is_ok_and(|target| target == Path::new(APPLE_GIT_SHIM))
}

#[cfg(target_os = "macos")]
fn developer_git() -> Option<PathBuf> {
    static SELECTED_GIT: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    SELECTED_GIT
        .get_or_init(detect_developer_git)
        .as_ref()
        .filter(|path| is_executable(path))
        .cloned()
}

#[cfg(target_os = "macos")]
fn detect_developer_git() -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;

    let output = Command::new("/usr/bin/xcode-select")
        .arg("--print-path")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let bytes = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
    let developer = Path::new(std::ffi::OsStr::from_bytes(bytes));
    if !developer.is_absolute() {
        return None;
    }
    [
        developer.join("usr/bin/git"),
        developer.join("Toolchains/XcodeDefault.xctoolchain/usr/bin/git"),
    ]
    .into_iter()
    .find(|path| is_executable(path) && !is_apple_git_shim(path))
}

#[cfg(any(target_os = "macos", test))]
fn select_macos_git(
    candidates: impl IntoIterator<Item = PathBuf>,
    is_executable: impl Fn(&Path) -> bool,
    is_shim: impl Fn(&Path) -> bool,
    developer_git: impl FnOnce() -> Option<PathBuf>,
) -> Result<PathBuf, GitAvailability> {
    let mut probe = Some(developer_git);
    for path in candidates.into_iter().filter(|path| is_executable(path)) {
        if !is_shim(&path) {
            return Ok(path);
        }
        if let Some(git) = probe.take().and_then(|find| find()) {
            return Ok(git);
        }
    }
    if probe.is_none() {
        Err(GitAvailability::MacDeveloperToolsMissing)
    } else {
        Err(GitAvailability::Missing)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        is_executable, parse_porcelain_v1_z, select_macos_git, DirtyPath, GitAvailability,
    };
    use std::cell::Cell;
    use std::path::{Path, PathBuf};

    #[test]
    fn dirty_path_preserves_porcelain_statuses() {
        let entries = parse_porcelain_v1_z(
            "?? new.txt\0D  gone.txt\0 M edited.txt\0R  renamed.txt\0old.txt\0",
        );
        let details = entries.into_iter().map(DirtyPath::from).collect::<Vec<_>>();
        assert_eq!(details[0].index_status, "?");
        assert_eq!(details[0].worktree_status, "?");
        assert_eq!(details[1].index_status, "D");
        assert_eq!(details[2].worktree_status, "M");
        assert_eq!(details[3].index_status, "R");
        assert_eq!(details[3].original_path.as_deref(), Some("old.txt"));
    }

    #[cfg(unix)]
    #[test]
    fn executable_candidates_need_effective_access_not_just_mode_bits() {
        use std::os::unix::fs::PermissionsExt;

        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let closed = root.path().join("closed");
        std::fs::create_dir(&closed).unwrap();
        let git = closed.join("git");
        std::fs::write(&git, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&git, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(is_executable(&git));
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).unwrap();
        assert!(!is_executable(&git));
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    const SHIM: &str = "/usr/bin/git";
    const STANDALONE: &str = "/opt/homebrew/bin/git";
    const CLT: &str = "/Library/Developer/CommandLineTools/usr/bin/git";

    #[test]
    fn honors_standalone_git_before_the_shim() {
        let found = select_macos_git(
            [STANDALONE, SHIM].map(PathBuf::from),
            |_| true,
            |path| path == Path::new(SHIM),
            || panic!("developer tools are irrelevant when standalone Git is first"),
        );
        assert_eq!(found, Ok(PathBuf::from(STANDALONE)));
    }

    #[test]
    fn skips_an_unavailable_shim_and_uses_later_standalone_git() {
        let probes = Cell::new(0);
        let found = select_macos_git(
            [SHIM, SHIM, STANDALONE].map(PathBuf::from),
            |_| true,
            |path| path == Path::new(SHIM),
            || {
                probes.set(probes.get() + 1);
                None
            },
        );
        assert_eq!(found, Ok(PathBuf::from(STANDALONE)));
        assert_eq!(probes.get(), 1);
    }

    #[test]
    fn resolves_the_selected_developer_binary_without_running_the_shim() {
        let found = select_macos_git(
            [SHIM, STANDALONE].map(PathBuf::from),
            |_| true,
            |path| path == Path::new(SHIM),
            || Some(PathBuf::from(CLT)),
        );
        assert_eq!(found, Ok(PathBuf::from(CLT)));
    }

    #[test]
    fn differentiates_a_missing_git_and_unavailable_developer_tools() {
        for (executable, expected) in [
            (false, GitAvailability::Missing),
            (true, GitAvailability::MacDeveloperToolsMissing),
        ] {
            let found = select_macos_git(
                [SHIM].map(PathBuf::from),
                |_| executable,
                |path| path == Path::new(SHIM),
                || None,
            );
            assert_eq!(found, Err(expected));
        }
    }
}
