//! PTY agent lifecycle: spawn, input/output piping, resize, kill.
//! Each agent runs a real interactive CLI in its own PTY inside its own
//! git worktree, so two agents never share a working directory.

use crate::acp::AcpRestoreMode;
use crate::acp_conversation::{
    AcpConversationEvent, AcpConversationService, AcpConversationStart, ExactForkHold,
};
use crate::acp_runtime::{AcpPermissionDecision, AcpPermissionKind};
use crate::protocol::AcpPermissionRequestSnapshot;
use anyhow::{Context, Result};
use portable_pty::{native_pty_system, Child, CommandBuilder, PtySize};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
};
use tokio::sync::mpsc;
use tracing::{info, warn};

pub type AgentId = String;

/// Explicit structured-agent transport opt-in. The rest of the command is
/// parsed by the ACP SDK without a shell; ordinary commands keep the PTY path.
pub(crate) fn acp_command(command: &str) -> Option<&str> {
    command
        .trim_start()
        .strip_prefix("acp:")
        .map(str::trim)
        .filter(|command| !command.is_empty())
}

/// Whether terminal output after an injected prompt contains anything beyond
/// the terminal's possible local echo of that prompt. Used to re-arm idle
/// loops only after the CLI has responded, not after PTY echo alone.
pub fn has_output_after_prompt_echo(baseline: &str, current: &str, prompt: &str) -> bool {
    let baseline = strip_ansi(baseline).replace('\r', "");
    let current = strip_ansi(current).replace('\r', "");
    fn has_substantive_output(text: &str) -> bool {
        text.chars().any(|c| {
            !(c.is_whitespace()
                || matches!(c, '>' | '$' | '#' | '❯' | '›' | ':' | '⏎')
                || ('\u{2500}'..='\u{259f}').contains(&c))
        })
    }
    fn normalize_terminal_text(text: &str) -> String {
        let mut normalized = String::with_capacity(text.len());
        for c in text.chars() {
            if c.is_whitespace() || ('\u{2500}'..='\u{259f}').contains(&c) {
                continue;
            }
            normalized.push(c);
        }
        normalized
    }
    fn recent(text: &str) -> &str {
        let mut start = text.len().saturating_sub(4096);
        while !text.is_char_boundary(start) {
            start += 1;
        }
        &text[start..]
    }
    let baseline = recent(&baseline);
    let current = recent(&current);
    let max_overlap = baseline.len().min(current.len());
    let overlap = (0..=max_overlap)
        .rev()
        .find(|n| {
            baseline.is_char_boundary(baseline.len() - n)
                && current.is_char_boundary(*n)
                && baseline[baseline.len() - n..] == current[..*n]
        })
        .unwrap_or(0);
    let appended = normalize_terminal_text(&current[overlap..]);
    let echoed_prompt = normalize_terminal_text(prompt.trim_end_matches(['\r', '\n']));
    if echoed_prompt.is_empty() {
        return false;
    }
    let Some(echo_at) = appended.find(&echoed_prompt) else {
        let max_prefix = appended.len().min(echoed_prompt.len());
        for n in (1..=max_prefix).rev() {
            if !appended.is_char_boundary(appended.len() - n)
                || !echoed_prompt.is_char_boundary(n)
                || !appended.ends_with(&echoed_prompt[..n])
            {
                continue;
            }
            return has_substantive_output(&appended[..appended.len() - n]);
        }
        return has_substantive_output(&appended);
    };
    let prefix = &appended[..echo_at];
    let remainder = &appended[echo_at + echoed_prompt.len()..];
    has_substantive_output(prefix) || has_substantive_output(remainder)
}

/// Bound PTY input retained in the dedicated writer, including the write
/// currently blocked on kernel PTY capacity. This keeps a paused or wedged
/// child from turning repeated large pastes into unbounded memory growth.
const MAX_PENDING_PTY_BYTES: usize = 1024 * 1024;

fn reserve_writer_bytes(pending: &AtomicUsize, len: usize) -> Result<()> {
    let mut current = pending.load(Ordering::Acquire);
    loop {
        let Some(next) = current
            .checked_add(len)
            .filter(|next| *next <= MAX_PENDING_PTY_BYTES)
        else {
            anyhow::bail!(
                "pty input queue is full ({} KiB limit); wait for the terminal to catch up",
                MAX_PENDING_PTY_BYTES / 1024
            );
        };
        match pending.compare_exchange_weak(current, next, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => return Ok(()),
            Err(actual) => current = actual,
        }
    }
}

struct PendingPtyWrite {
    data: Vec<u8>,
    pending_bytes: Arc<AtomicUsize>,
}

impl Drop for PendingPtyWrite {
    fn drop(&mut self) {
        self.pending_bytes
            .fetch_sub(self.data.len(), Ordering::AcqRel);
    }
}

/// The interactive CLI a PTY agent runs, derived from its spawn command.
/// Drives per-CLI output parsing: full-screen TUIs (Claude, Codex, Gemini)
/// interleave spinner frames, box chrome and input echoes that a plain
/// shell never emits, so one generic scan misreads all of them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CliKind {
    Claude,
    Codex,
    Gemini,
    Aider,
    Opencode,
    Bash,
    Unknown,
}

impl CliKind {
    /// Derive the CLI kind from the spawn command's binary: the first
    /// token's basename (or the package argument of an `npx`/`bunx`/`uvx`
    /// wrapper), lowercased and stripped of Windows extension suffixes.
    /// Env-assignment prefixes (`FOO=bar claude`) are skipped. Anything
    /// unrecognized is `Unknown` and keeps the generic parser.
    pub fn from_command(command: &str) -> CliKind {
        let command = acp_command(command).unwrap_or(command);
        let words = shell_words(command);
        let mut tokens = words.iter().map(String::as_str);
        let mut token = tokens.next();
        // Skip leading VAR=value env assignments.
        while let Some(t) = token {
            if t.contains('=') && !t.starts_with(['/', '.']) {
                token = tokens.next();
            } else {
                break;
            }
        }
        let mut binary = token.unwrap_or("");
        // Wrapper launchers: the real CLI is the next argument.
        if matches!(
            binary_basename(binary).as_str(),
            "npx" | "bunx" | "uvx" | "pnpm" | "yarn"
        ) {
            for t in tokens.by_ref() {
                if !t.starts_with('-') {
                    binary = t;
                    break;
                }
            }
        }
        match binary_basename(binary).as_str() {
            "claude" | "claude-code" => CliKind::Claude,
            "codex" => CliKind::Codex,
            "gemini" => CliKind::Gemini,
            "aider" => CliKind::Aider,
            "opencode" | "opencode-ai" => CliKind::Opencode,
            "bash" | "sh" | "zsh" | "fish" | "dash" | "ksh" | "pwsh" | "powershell" | "cmd" => {
                CliKind::Bash
            }
            _ => CliKind::Unknown,
        }
    }

    /// Full-screen TUIs redraw spinners, box chrome and input echoes into
    /// the PTY stream; line-oriented programs (aider, shells) do not.
    fn is_fullscreen_tui(self) -> bool {
        matches!(
            self,
            CliKind::Claude | CliKind::Codex | CliKind::Gemini | CliKind::Opencode
        )
    }
}

/// Minimal shell-word split: whitespace-separated, single/double quotes
/// group spaces inside a word and are stripped. Enough for spawn commands
/// like `"/opt/homebrew/bin/claude" --model opus` — no expansions, no
/// escape processing beyond quote removal.
fn shell_words(command: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    for c in command.chars() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), c) => current.push(c),
            (None, '"' | '\'') => quote = Some(c),
            (None, c) if c.is_whitespace() => {
                if !current.is_empty() {
                    words.push(std::mem::take(&mut current));
                }
            }
            (None, c) => current.push(c),
        }
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}

/// Binary name of a command token: basename, lowercase, without the
/// Windows launcher extensions (`.exe`/`.cmd`/`.bat`).
fn binary_basename(token: &str) -> String {
    let base = token
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(token)
        .to_lowercase();
    for ext in [".exe", ".cmd", ".bat"] {
        if let Some(stripped) = base.strip_suffix(ext) {
            return stripped.to_string();
        }
    }
    base
}

pub struct Agent {
    #[allow(dead_code)]
    pub id: AgentId,
    #[allow(dead_code)]
    pub name: String,
    /// CLI driving this PTY — parsed once at spawn from the command.
    pub cli: CliKind,
    #[allow(dead_code)]
    pub command: String,
    #[allow(dead_code)]
    pub worktree: PathBuf,
    /// Permission ladder level — gates PTY input the operator must approve.
    pub permission: String,
    /// Input queue to the per-agent writer thread. Writes never block the
    /// caller: the dedicated OS thread is the only thing that can stall on
    /// PTY capacity (e.g. a SIGSTOPped child with a full kernel buffer),
    /// so neither the agents-map lock nor a tokio worker is ever held
    /// across a blocking write.
    writer_tx: Option<std::sync::mpsc::Sender<PendingPtyWrite>>,
    /// Bytes reserved by queued and in-flight writes. The writer releases the
    /// reservation only after write_all completes or fails.
    writer_pending_bytes: Option<Arc<AtomicUsize>>,
    transport: Transport,
    #[cfg(unix)]
    process_group_leader: Option<u32>,
    /// Last PTY activity + rolling tail for status derivation. Shared with
    /// the reader thread via Arc so output updates land on the live agent.
    pub last_output_at: Arc<Mutex<std::time::Instant>>,
    pub tail: Arc<Mutex<Vec<u8>>>,
    /// True for a respawned PTY: its transcript file holds the whole
    /// session (old output plus everything appended since), so scrollback
    /// reads the file instead of the live tail.
    pub replay_disk: bool,
    /// Whether this process was successfully suspended by the operator.
    suspended: std::sync::atomic::AtomicBool,
}

/// Where the agent's PTY actually lives. `Direct` is the historical model:
/// the daemon holds the master fd, so the shell dies with the daemon.
/// `Shim` delegates PTY ownership to a detached `canvasd-agent-shim`
/// process reachable over a unix socket — the shell then survives daemon
/// restarts and the manager re-attaches instead of respawning.
struct AcpTransport {
    service: AcpConversationService,
    alive: AtomicBool,
    exit_reported: AtomicBool,
    exit_tx: tokio::sync::mpsc::UnboundedSender<AgentId>,
    session_id: Mutex<Option<String>>,
}

enum Transport {
    Direct {
        master: Mutex<Box<dyn portable_pty::MasterPty + Send>>,
        child: Mutex<Box<dyn Child + Send + Sync>>,
    },
    #[cfg(unix)]
    Shim {
        /// Framed control channel (resize / signal / kill). Shared with the
        /// stdin sink: frames must serialize or interleaved writes desync
        /// the shim's reader. Output arrives
        /// on the reader thread's own stream clone.
        control: Arc<Mutex<std::os::unix::net::UnixStream>>,
        child_pid: Option<u32>,
        /// Flipped by the reader thread on an exit frame or socket EOF.
        exited: Arc<std::sync::atomic::AtomicBool>,
    },
    Acp(AcpTransport),
}

impl Agent {
    /// Derive a coarse status from PTY activity — CLI-agnostic. Where a CLI
    /// exposes real hooks later, they override this.
    pub fn derived_status(&self) -> &'static str {
        if self.suspended.load(std::sync::atomic::Ordering::Relaxed) {
            return "paused";
        }
        if !self.is_alive() {
            return "exited";
        }
        let quiet_for = self.last_output_at.lock().unwrap().elapsed();
        if quiet_for < std::time::Duration::from_secs(2) {
            return "working";
        }
        let tail = self.tail.lock().unwrap();
        let text = String::from_utf8_lossy(&tail);
        if looks_like_waiting_prompt(&text) {
            "waiting"
        } else {
            "idle"
        }
    }
}

/// Detect an interactive CLI or shell prompt from the text currently visible
/// at the end of a PTY buffer. PTYs redraw prompts with carriage returns and
/// CLIs commonly color the prompt, so inspect only the final visible segment
/// after removing ANSI escapes.
fn looks_like_waiting_prompt(tail: &str) -> bool {
    let Some(line) = tail.lines().last().and_then(|line| {
        line.split('\r')
            .rev()
            .map(strip_ansi)
            .map(|segment| segment.trim().to_string())
            .find(|segment| !segment.is_empty())
    }) else {
        return false;
    };
    let lower = line.to_lowercase();

    // Shell prompts and the prompt glyphs used by Claude Code and Codex.
    if line.ends_with(['$', '#', '>', '❯', '›']) {
        return true;
    }

    // Only treat approval language as a prompt when the visible line reads
    // like an actual question/action gate; ordinary output can mention these
    // words without waiting for input.
    let asks_for_approval = [
        "(y/n)",
        "[y/n]",
        "[y]",
        "(yes/no)",
        "do you want to proceed",
        "would you like to proceed",
        "needs your approval",
        "press enter to",
    ];
    asks_for_approval
        .iter()
        .any(|phrase| lower.contains(phrase))
        || ((lower.contains("allow") || lower.contains("approve") || lower.contains("permission"))
            && (line.ends_with('?')
                || lower.starts_with("allow ")
                || lower.starts_with("approve ")))
}

impl Agent {
    pub fn write(&self, data: &[u8]) -> Result<()> {
        if matches!(self.transport, Transport::Acp(_)) {
            anyhow::bail!("structured ACP agents require prompt input");
        }
        if data.is_empty() {
            return Ok(());
        }

        let len = data.len();
        let pending_bytes = self
            .writer_pending_bytes
            .as_ref()
            .context("pty writer is unavailable")?;
        reserve_writer_bytes(pending_bytes, len)?;

        let write = PendingPtyWrite {
            data: data.to_vec(),
            pending_bytes: Arc::clone(pending_bytes),
        };
        let Some(writer_tx) = &self.writer_tx else {
            anyhow::bail!("pty writer thread gone");
        };
        if writer_tx.send(write).is_err() {
            anyhow::bail!("pty writer thread gone");
        }
        Ok(())
    }

    pub fn write_prompt(&self, text: &str, request_id: Option<String>) -> Result<()> {
        let Transport::Acp(acp) = &self.transport else {
            anyhow::bail!("terminal agents require PTY input");
        };
        acp.service.send_prompt(&self.id, text, request_id)?;
        *self.last_output_at.lock().unwrap() = std::time::Instant::now();
        Ok(())
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        match &self.transport {
            Transport::Direct { master, .. } => {
                master.lock().unwrap().resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })?;
            }
            #[cfg(unix)]
            Transport::Shim { control, .. } => {
                let payload = serde_json::json!({"cols": cols, "rows": rows}).to_string();
                crate::shim_proto::write_frame(
                    &mut *control.lock().unwrap(),
                    crate::shim_proto::TAG_RESIZE,
                    payload.as_bytes(),
                )?;
            }
            Transport::Acp(_) => {}
        }
        Ok(())
    }

    pub fn kill(&self) {
        #[cfg(unix)]
        if let Transport::Shim {
            control, child_pid, ..
        } = &self.transport
        {
            // Ask the shim to tear the session down cleanly; the killpg
            // below is the belt-and-braces fallback when the shim is wedged.
            let _ = crate::shim_proto::write_frame(
                &mut *control.lock().unwrap(),
                crate::shim_proto::TAG_KILL,
                b"{}",
            );
            if let Some(pid) = child_pid {
                unsafe { libc::kill(*pid as i32, libc::SIGKILL) };
            }
        }

        #[cfg(windows)]
        if let Transport::Direct { child, .. } = &self.transport {
            if let Some(pid) = child.lock().unwrap().process_id() {
                if let Err(error) = kill_windows_process_tree(pid) {
                    tracing::warn!(pid, %error, "failed to terminate agent process tree");
                }
            }
        }

        if let Transport::Acp(acp) = &self.transport {
            let _ = acp.service.shutdown_session(&self.id);
        }

        if let Transport::Direct { child, .. } = &self.transport {
            let _ = child.lock().unwrap().kill();
        }

        #[cfg(unix)]
        if let Some(pgid) = self.process_group_leader {
            // portable-pty starts each PTY in its own session/process group.
            // Kill the group so commands launched by the CLI do not outlive it.
            let result = unsafe { libc::kill(-(pgid as libc::pid_t), libc::SIGKILL) };
            if result != 0 {
                let error = std::io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::ESRCH) {
                    tracing::warn!(pgid, %error, "failed to terminate agent process group");
                }
            }
        }
    }

    /// SIGSTOP/SIGCONT the PTY foreground work — Symvibe's "pause all".
    /// Interactive shells use job control: the foreground pipeline runs in
    /// its OWN process group, so signaling only the shell PID leaves loops
    /// and TUIs running. The honest target is the terminal's foreground
    /// process group (tcgetpgrp on the master fd), plus the shell itself
    /// when it sits in a different group. Returns false when nothing could
    /// be signalled — pause-all must never pretend a freeze happened.
    #[cfg(unix)]
    fn signal(&self, sig: i32) -> bool {
        if let Transport::Shim { control, .. } = &self.transport {
            // The shim owns the master fd, so it runs the same tcgetpgrp +
            // killpg targeting locally. Delivery of the frame is what this
            // bool attests; the shim logs what it actually signalled.
            return crate::shim_proto::write_frame(
                &mut *control.lock().unwrap(),
                crate::shim_proto::TAG_SIGNAL,
                &sig.to_le_bytes(),
            )
            .is_ok();
        }
        let Transport::Direct { master, child } = &self.transport else {
            return false;
        };
        let shell_pid = child.lock().unwrap().process_id();
        let mut signalled = false;
        let fg_pgid = master
            .lock()
            .unwrap()
            .as_raw_fd()
            .map(|fd| unsafe { libc::tcgetpgrp(fd) })
            .filter(|p| *p > 0);
        // Stop/continue the shell BEFORE the foreground job: a running shell
        // can notice its child stopping and tcsetpgrp-reclaim the terminal,
        // after which tcgetpgrp no longer names the job's group and resume
        // would signal the wrong group. A stopped shell cannot reclaim, and
        // the fg pgid is read once up-front so the target stays correct.
        if let Some(pid) = shell_pid {
            // When the shell IS the foreground group this is a harmless
            // duplicate of the killpg below.
            let shell_in_fg = fg_pgid.map(|p| p as u32) == Some(pid);
            if !shell_in_fg && unsafe { libc::kill(pid as i32, sig) } == 0 {
                signalled = true;
            }
        }
        if let Some(pgid) = fg_pgid {
            // Negative pid targets the whole process group (killpg).
            if unsafe { libc::kill(-pgid, sig) } == 0 {
                signalled = true;
            }
        }
        signalled
    }

    #[cfg(unix)]
    pub fn suspend(&self) -> bool {
        let changed = !self.suspended.load(std::sync::atomic::Ordering::Relaxed);
        if changed && self.signal(libc::SIGSTOP) {
            self.suspended
                .store(true, std::sync::atomic::Ordering::Relaxed);
            true
        } else {
            false
        }
    }

    #[cfg(unix)]
    pub fn resume(&self) -> bool {
        if self.suspended.load(std::sync::atomic::Ordering::Relaxed) && self.signal(libc::SIGCONT) {
            self.suspended
                .store(false, std::sync::atomic::Ordering::Relaxed);
            true
        } else {
            false
        }
    }

    /// Windows v1 has no agent pause/resume: SIGSTOP/SIGCONT do not exist
    /// and portable-pty exposes no process suspension primitive. Return
    /// false so pause-all reports zero signalled agents instead of
    /// pretending the freeze happened.
    #[cfg(not(unix))]
    pub fn suspend(&self) -> bool {
        false
    }

    #[cfg(not(unix))]
    pub fn resume(&self) -> bool {
        false
    }

    #[allow(dead_code)]
    pub fn is_alive(&self) -> bool {
        match &self.transport {
            Transport::Direct { child, .. } => {
                matches!(child.lock().unwrap().try_wait(), Ok(None))
            }
            #[cfg(unix)]
            Transport::Shim { exited, .. } => !exited.load(std::sync::atomic::Ordering::SeqCst),
            Transport::Acp(acp) => acp.alive.load(Ordering::SeqCst),
        }
    }
}

#[cfg(windows)]
fn kill_windows_process_tree(pid: u32) -> Result<()> {
    let system_root = std::env::var_os("SystemRoot")
        .context("SystemRoot is unavailable; cannot locate taskkill.exe")?;
    let taskkill = PathBuf::from(system_root)
        .join("System32")
        .join("taskkill.exe");
    let output = std::process::Command::new(taskkill)
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .output()
        .context("failed to start taskkill.exe")?;
    anyhow::ensure!(
        output.status.success(),
        "taskkill.exe failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(())
}

/// Automation run policy attached to a spawned agent (Deska-style
/// guardrails): how silent it may go before the operator is alerted, and
/// whether approval prompts auto-deny instead of waiting forever.
#[derive(Clone, Copy)]
pub struct AutoMeta {
    pub idle_secs: u64,
    pub deny_approvals: bool,
    /// Set once a hang alert fired; reset when output resumes.
    pub hang_notified: bool,
}

type AgentEnvHook = Arc<dyn Fn(&str) -> Vec<(String, String)> + Send + Sync>;

/// A fresh agent identity whose git worktree already exists, but whose PTY
/// has not started yet. Fork-style callers use this gap to prepare files in
/// the target before the agent process can write there.
#[derive(Clone, Debug)]
pub struct PreparedWorktree {
    pub agent_id: AgentId,
    pub path: PathBuf,
}

struct AcpServiceState {
    service: AcpConversationService,
    events: Option<std::sync::mpsc::Receiver<AcpConversationEvent>>,
}

pub struct AgentManager {
    agents: Mutex<HashMap<AgentId, Agent>>,
    automation_meta: Mutex<HashMap<AgentId, AutoMeta>>,
    transcript_dir: Mutex<PathBuf>,
    extra_env: Mutex<HashMap<String, String>>,
    path_entries: Mutex<Vec<PathBuf>>,
    agent_env_hook: Mutex<Option<AgentEnvHook>>,
    /// Detached-supervisor spawn mode (unix): launch each agent's PTY
    /// under `canvasd-agent-shim` so it survives a daemon restart.
    #[cfg(unix)]
    shim_enabled: Mutex<bool>,
    /// Explicit shim binary path — tests and unusual installs; the
    /// default resolution is the executable's own directory.
    #[cfg(unix)]
    shim_exe: Mutex<Option<PathBuf>>,
    /// Lazily created structured-conversation service. Its single event
    /// receiver is claimed by the process control plane, which is the only
    /// writer allowed to persist ACP model output.
    acp_service: Mutex<Option<AcpServiceState>>,
    /// Provider-advertised ACP permission requests awaiting operator choice.
    /// Kept in memory because they are live RPC responder state, not durable
    /// conversation history; reconnecting clients rebuild them from snapshots.
    acp_permissions: Mutex<HashMap<AgentId, Vec<AcpPermissionRequestSnapshot>>>,
}

impl Drop for AgentManager {
    fn drop(&mut self) {
        // The daemon owns the PTY process groups for its lifetime. Terminate
        // them on graceful shutdown so CLI children do not keep running after
        // the canvas process exits. Shim-backed agents are the exception:
        // their PTY belongs to the detached supervisor by design, so a
        // graceful daemon stop releases the socket and leaves the shell
        // running for the next boot to re-attach. SIGKILL cannot run Drop;
        // shim reattachment is the recovery path for that case too.
        let agents = self
            .agents
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for agent in agents.values() {
            #[cfg(unix)]
            if matches!(agent.transport, Transport::Shim { .. }) {
                continue;
            }
            agent.kill();
        }
    }
}

/// Cap transcripts at ~1MB; when exceeded keep the newest 512KB.
const TRANSCRIPT_CAP: u64 = 1_048_576;

/// Append PTY output to the agent's transcript file — best effort, never
/// fails the read loop.
fn append_transcript(path: &Path, chunk: &[u8]) {
    use std::io::Seek;
    let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    else {
        return;
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if len > TRANSCRIPT_CAP {
        // Keep the tail half; a rewrite is rare (once per ~1MB of output).
        if let Ok(data) = std::fs::read(path) {
            let keep = &data[data.len().saturating_sub((TRANSCRIPT_CAP / 2) as usize)..];
            let _ = f.set_len(0);
            let _ = f.seek(std::io::SeekFrom::Start(0));
            let _ = f.write_all(keep);
        }
    }
    let _ = f.write_all(chunk);
}

/// Ensure `cwd` stays inside `repo_root`: reject absolute paths, Windows
/// drive/UNC prefixes, and `..` using the platform's path-component parser
/// (so `..\x` is rejected on Windows as well as `../x` everywhere).
fn sanitize_relpath(cwd: &str) -> Result<PathBuf> {
    use std::path::Component;
    let rel = Path::new(cwd);
    if rel.components().any(|component| {
        matches!(
            component,
            Component::Prefix(_) | Component::RootDir | Component::ParentDir
        )
    }) {
        anyhow::bail!("cwd must be a repo-relative path without '..'");
    }
    Ok(rel.to_path_buf())
}

/// A commitless repository has no HEAD for `git worktree add` to branch
/// from, so every spawn dies before the PTY exists — the first-run failure
/// of a fresh `~/Canvas`. Bootstrap one empty commit so the worktree model
/// holds in scratch repos. Best effort: a missing git binary or a directory
/// that is not a git repo at all falls through to the worktree error, which
/// the caller surfaces to the operator.
fn bootstrap_git(repo_root: &Path) -> anyhow::Result<std::process::Command> {
    let mut command = crate::git::command()?;
    // A terminal launch can inherit repository-local variables. Bootstrap
    // must only touch the checkout passed by the caller.
    command
        .current_dir(repo_root)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES");
    Ok(command)
}

fn bootstrap_output(repo_root: &Path, args: &[&str]) -> Option<std::process::Output> {
    let mut command = bootstrap_git(repo_root).ok()?;
    command.args(args).output().ok()
}

pub fn ensure_initial_commit(repo_root: &Path) {
    let head_resolves = bootstrap_output(repo_root, &["rev-parse", "--verify", "HEAD"])
        .map(|o| o.status.success())
        .unwrap_or(false);
    if head_resolves {
        return;
    }
    // Only bootstrap inside an existing git repository — never `git init`
    // a plain directory as a side effect of spawning a terminal.
    let is_repo = bootstrap_output(repo_root, &["rev-parse", "--is-inside-work-tree"])
        .map(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == "true")
        .unwrap_or(false);
    if !is_repo {
        return;
    }
    // Inline identity: a fresh machine may have no user.name/user.email
    // configured, and --no-gpg-sign keeps commit.gpgsign=true setups from
    // blocking on a key prompt. --only leaves staged operator files in the
    // index instead of folding them into Canvas's empty bootstrap commit.
    let _ = bootstrap_git(repo_root).and_then(|mut command| {
        command.args([
            "-c",
            "user.name=Canvas",
            "-c",
            "user.email=canvas@localhost",
            "-c",
            "core.hooksPath=.git/canvas-disabled-hooks",
            "commit",
            "--only",
            "--allow-empty",
            "--no-gpg-sign",
            "-m",
            "canvas: initial commit",
        ]);
        Ok(command.output()?)
    });
}

fn worktree_branch_component(branch: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in branch.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
            out.push(ch);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches(|ch| ch == '-' || ch == '_');
    if trimmed.is_empty() {
        "agent".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Resolve a registered task workspace without falling back to an unrelated repository.
pub fn task_root(
    store: &crate::store::Store,
    root: &Path,
    workspace: Option<&str>,
) -> Result<PathBuf> {
    match workspace {
        Some(id) => Ok(PathBuf::from(
            store
                .workspace_repo(id)?
                .context("Workspace no longer exists")?,
        )),
        None => Ok(root.to_owned()),
    }
}

pub fn task_branches(root: &Path) -> Result<Vec<String>> {
    let output = bootstrap_git(root)?
        .args([
            "for-each-ref",
            "--format=%(refname)",
            "refs/heads/",
            "refs/remotes/",
        ])
        .output()?;
    anyhow::ensure!(output.status.success(), "Could not list Git branches");
    Ok(String::from_utf8(output.stdout)?
        .lines()
        .filter(|r| !r.ends_with("/HEAD"))
        .map(str::to_owned)
        .collect())
}

/// Create or reuse a worktree under `<repo>/.canvas-worktrees/<agent_id>`.
fn ensure_worktree(repo_root: &Path, agent_id: &str, branch: &str) -> Result<PathBuf> {
    ensure_worktree_from(repo_root, agent_id, branch, "HEAD")
}

fn ensure_worktree_from(
    repo_root: &Path,
    agent_id: &str,
    branch: &str,
    base: &str,
) -> Result<PathBuf> {
    if !repo_root.is_dir() {
        anyhow::bail!(
            "project folder does not exist or is not a directory: {}",
            repo_root.display()
        );
    }
    let dir = repo_root.join(".canvas-worktrees").join(agent_id);
    if dir.exists() {
        if std::fs::symlink_metadata(&dir)
            .with_context(|| {
                format!(
                    "failed to inspect existing agent worktree {}",
                    dir.display()
                )
            })?
            .file_type()
            .is_symlink()
        {
            anyhow::bail!(
                "agent worktree path must not be a symlink: {}. Remove or repair it before retrying.",
                dir.display()
            );
        }
        let canonical_dir = std::fs::canonicalize(&dir).with_context(|| {
            format!(
                "failed to resolve existing agent worktree {}",
                dir.display()
            )
        })?;
        let mut top_command = bootstrap_git(&canonical_dir)
            .context("Git is not available for worktree inspection")?;
        let top = top_command
            .args(["rev-parse", "--show-toplevel"])
            .output()
            .context("failed to inspect existing agent worktree")?;
        let top_root = std::fs::canonicalize(String::from_utf8_lossy(&top.stdout).trim()).ok();
        if !top.status.success() || top_root.as_deref() != Some(canonical_dir.as_path()) {
            anyhow::bail!(
                "existing agent worktree path is invalid: {}. Remove or repair it before retrying.",
                dir.display()
            );
        }
        let mut list_command =
            bootstrap_git(repo_root).context("Git is not available for worktree inspection")?;
        let listed = list_command
            .args(["worktree", "list", "--porcelain"])
            .output()
            .context("failed to list repository worktrees")?;
        if !listed.status.success() {
            anyhow::bail!(
                "could not verify existing agent worktree {}: {}",
                dir.display(),
                String::from_utf8_lossy(&listed.stderr).trim()
            );
        }
        let registered = String::from_utf8_lossy(&listed.stdout)
            .lines()
            .filter_map(|line| line.strip_prefix("worktree "))
            .any(|path| {
                std::fs::canonicalize(path).ok().as_deref() == Some(canonical_dir.as_path())
            });
        if !registered {
            anyhow::bail!(
                "existing agent path is not a worktree of this repository: {}. Remove or repair it before retrying.",
                dir.display()
            );
        }
        return Ok(dir);
    }
    ensure_initial_commit(repo_root);
    let mut worktree_command =
        bootstrap_git(repo_root).context("Git is not available for creating agent worktrees")?;
    let status = worktree_command
        .args([
            "worktree",
            "add",
            "-b",
            &format!("canvas/{}-{agent_id}", worktree_branch_component(branch)),
            dir.to_str().context("non-utf8 worktree path")?,
            base,
        ])
        .output()
        .context("failed to run git worktree add")?;
    if !status.status.success() {
        anyhow::bail!(
            "git worktree add failed: {}",
            String::from_utf8_lossy(&status.stderr)
        );
    }
    Ok(dir)
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WorktreeCleanup {
    Removed {
        branch_deleted: bool,
        branch: Option<String>,
    },
    KeptDirty,
    Missing,
}

/// Best-effort cleanup for a forgotten agent. A worktree is removed only when
/// git proves it has no modified, untracked or otherwise blocking content;
/// Canvas-created branches are deleted with `git branch -d`, which itself
/// refuses unmerged work. Anything uncertain is preserved.
pub fn cleanup_agent_worktree(repo_root: &Path, agent_id: &str) -> Result<WorktreeCleanup> {
    let dir = repo_root.join(".canvas-worktrees").join(agent_id);
    if !dir.exists() {
        return Ok(WorktreeCleanup::Missing);
    }
    if std::fs::symlink_metadata(&dir)
        .with_context(|| format!("failed to inspect agent worktree {}", dir.display()))?
        .file_type()
        .is_symlink()
    {
        anyhow::bail!(
            "agent worktree path must not be a symlink: {}",
            dir.display()
        );
    }
    let branch = bootstrap_git(&dir)
        .and_then(|mut command| {
            command
                .args(["branch", "--show-current"])
                .output()
                .context("failed to inspect agent worktree branch")
        })
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
        .unwrap_or_default();
    let status = bootstrap_git(&dir).and_then(|mut command| {
        command
            .args(["status", "--porcelain=v1", "-z", "--ignored=matching"])
            .output()
            .context("failed to inspect agent worktree status")
    })?;
    if !status.status.success() {
        anyhow::bail!(
            "could not inspect agent worktree {}: {}",
            dir.display(),
            String::from_utf8_lossy(&status.stderr).trim()
        );
    }
    if !status.stdout.is_empty() {
        return Ok(WorktreeCleanup::KeptDirty);
    }
    if branch.is_empty() {
        // A detached checkout has no branch ref protecting HEAD. Remove it only
        // when another ref already contains that commit; otherwise cleanup
        // would drop the last reference to agent work.
        let containing = bootstrap_git(&dir).and_then(|mut command| {
            command
                .args(["for-each-ref", "--contains", "HEAD", "--format=%(refname)"])
                .output()
                .context("failed to inspect detached agent worktree refs")
        })?;
        if !containing.status.success() {
            anyhow::bail!(
                "could not inspect detached agent worktree {}: {}",
                dir.display(),
                String::from_utf8_lossy(&containing.stderr).trim()
            );
        }
        if containing
            .stdout
            .iter()
            .all(|byte| byte.is_ascii_whitespace())
        {
            return Ok(WorktreeCleanup::KeptDirty);
        }
    }
    let removed = bootstrap_git(repo_root).and_then(|mut command| {
        command
            .args([
                "worktree",
                "remove",
                dir.to_str().context("non-utf8 worktree path")?,
            ])
            .output()
            .context("failed to run git worktree remove")
    })?;
    if !removed.status.success() {
        let stderr = String::from_utf8_lossy(&removed.stderr);
        if stderr.contains("modified or untracked") || stderr.contains("is dirty") {
            return Ok(WorktreeCleanup::KeptDirty);
        }
        anyhow::bail!(
            "git worktree remove failed for {}: {}",
            dir.display(),
            stderr.trim()
        );
    }
    let mut branch_deleted = false;
    if branch.starts_with("canvas/") {
        branch_deleted = bootstrap_git(repo_root)
            .and_then(|mut command| {
                command
                    .args(["branch", "-d", &branch])
                    .output()
                    .context("failed to delete merged agent branch")
            })
            .map(|output| output.status.success())
            .unwrap_or(false);
    }
    Ok(WorktreeCleanup::Removed {
        branch_deleted,
        branch: (!branch.is_empty()).then_some(branch),
    })
}

/// Operator-facing summary for a best-effort forget cleanup. `None` means
/// there was no worktree to clean and therefore nothing worth surfacing.
pub fn worktree_cleanup_notice(
    repo_root: &Path,
    agent_id: &str,
    agent_name: &str,
) -> Option<String> {
    match cleanup_agent_worktree(repo_root, agent_id) {
        Ok(WorktreeCleanup::Removed {
            branch_deleted: true,
            ..
        }) => Some(format!(
            "{agent_name}: clean worktree and merged branch removed"
        )),
        Ok(WorktreeCleanup::Removed {
            branch_deleted: false,
            branch: Some(branch),
        }) => Some(format!(
            "{agent_name}: clean worktree removed; unmerged branch {branch} kept"
        )),
        Ok(WorktreeCleanup::Removed {
            branch_deleted: false,
            branch: None,
        }) => Some(format!("{agent_name}: clean worktree removed")),
        Ok(WorktreeCleanup::KeptDirty) => Some(format!(
            "{agent_name}: worktree kept — uncommitted or protected files remain"
        )),
        Ok(WorktreeCleanup::Missing) => None,
        Err(error) => {
            warn!(%error, %agent_id, "worktree cleanup failed");
            Some(format!(
                "{agent_name}: worktree cleanup needs a manual check"
            ))
        }
    }
}

/// Build the platform shell used to launch an agent command inside the PTY.
///
/// Unix needs a bash shim because the slave PTY starts in ECHO+ICANON mode:
/// query replies sent before the child CLI configures termios would otherwise
/// be echoed into the scrollback and line-buffered away from the child. The
/// shim disables both, then `exec`s the requested command so the shell does
/// not remain as an extra process.
#[cfg(unix)]
fn unix_shell_script(command: &str) -> String {
    // bash -l sources login profiles before this script. Those profiles are
    // allowed to customize PATH, but they must not hide the control helper:
    // re-apply the exe/shim prefix after login startup and before exec.
    format!(
        "stty -echo -icanon 2>/dev/null; if [ -n \"$CANVAS_PATH_PREPEND\" ]; then export PATH=\"$CANVAS_PATH_PREPEND:$PATH\"; fi; exec {}",
        command
    )
}

#[cfg(unix)]
fn shell_command(command: &str) -> CommandBuilder {
    let mut cmd = CommandBuilder::new("/bin/bash");
    cmd.arg("-lc");
    cmd.arg(unix_shell_script(command));
    cmd
}

/// Windows uses ConPTY rather than Unix termios, so there is no `stty` race
/// to work around. `cmd /C` preserves the existing command-line shape: agent
/// commands may include flags or cmd shell syntax, and the interactive child
/// still runs attached to the ConPTY.
#[cfg(windows)]
fn shell_command(command: &str) -> CommandBuilder {
    let shell = std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into());
    let mut cmd = CommandBuilder::new(shell);
    cmd.arg("/C");
    cmd.arg(command);
    cmd
}

/// The control-helper directories every PTY should prefer, in order: this
/// executable's directory first (canvasd and canvasctl build side by side),
/// then host-registered helpers such as the native shell's generated shim.
fn control_path_entries(extra_entries: &[PathBuf]) -> Option<Vec<PathBuf>> {
    let exe_dir = std::env::current_exe()
        .ok()?
        .parent()
        .map(|dir| dir.to_path_buf())?;
    let mut entries = vec![exe_dir];
    for dir in extra_entries {
        if !entries.contains(dir) {
            entries.push(dir.clone());
        }
    }
    Some(entries)
}

/// Join just the control-helper prefix. Unix login shells may replace PATH
/// from their profiles, so the PTY also carries this prefix separately and
/// re-applies it after profile startup (see shell_command).
fn control_path_prefix(extra_entries: &[PathBuf]) -> Option<std::ffi::OsString> {
    std::env::join_paths(control_path_entries(extra_entries)?).ok()
}

/// Prepend the control-helper directories to the ambient PATH using the host
/// platform's separator.
fn path_with_exe_dir(extra_entries: &[PathBuf]) -> Option<std::ffi::OsString> {
    let mut entries = control_path_entries(extra_entries)?;
    if let Some(path) = std::env::var_os("PATH") {
        entries.extend(std::env::split_paths(&path));
    }
    std::env::join_paths(entries).ok()
}

/// One chunk of PTY output on its way to clients: bumps activity,
/// refreshes the 64KB scrollback tail, appends the durable transcript
/// when this process owns it (the shim owns it for supervised agents),
/// and forwards to the broadcast channel. Returns false when the
/// broadcast side is gone so the reader thread can exit.
fn ingest_output(
    id: &str,
    buf: &[u8],
    tail: &Arc<Mutex<Vec<u8>>>,
    last_output_at: &Arc<Mutex<std::time::Instant>>,
    transcript_path: Option<&Path>,
    out_tx: &mpsc::Sender<(AgentId, Vec<u8>)>,
) -> bool {
    *last_output_at.lock().unwrap() = std::time::Instant::now();
    {
        let mut t = tail.lock().unwrap();
        t.extend_from_slice(buf);
        // 64KB scrollback: doubles as the transcript replayed to clients
        // on (re)connect.
        let excess = t.len().saturating_sub(65_536);
        if excess > 0 {
            t.drain(..excess);
        }
    }
    if let Some(path) = transcript_path {
        append_transcript(path, buf);
    }
    // Bounded backpressure: the channel caps buffered PTY bytes, so a
    // runaway agent cannot OOM the daemon. The reader thread blocks here
    // until the async forwarder drains — kernel PTY buffers fill and the
    // child's own writes block, which is the correct end-to-end pause.
    // `blocking_send` is safe: ingest only runs on dedicated std reader
    // threads, never inside the tokio runtime.
    out_tx.blocking_send((id.to_string(), buf.to_vec())).is_ok()
}

fn restored_tail(transcript_path: &Path) -> Vec<u8> {
    std::fs::read(transcript_path)
        .map(|data| data[data.len().saturating_sub(65_536)..].to_vec())
        .unwrap_or_default()
}

/// The writable end of an agent's input channel: the PTY master directly,
/// or the framed shim socket when a detached supervisor owns the PTY.
enum PtySink {
    Pty(Box<dyn Write + Send>),
    #[cfg(unix)]
    Sock(Arc<Mutex<std::os::unix::net::UnixStream>>),
}

impl PtySink {
    fn send(&mut self, data: &[u8]) -> std::io::Result<()> {
        match self {
            PtySink::Pty(w) => {
                w.write_all(data)?;
                w.flush()
            }
            #[cfg(unix)]
            PtySink::Sock(s) => {
                // The lock covers the whole frame so control frames
                // (resize/signal/kill) on the same socket can't interleave
                // with the stdin stream's multi-write frame.
                crate::shim_proto::write_frame(
                    &mut *s.lock().unwrap(),
                    crate::shim_proto::TAG_STDIN,
                    data,
                )
            }
        }
    }
}

/// Dedicated writer thread: the ONLY place a write to the PTY (or shim
/// socket) can block. FIFO order is preserved by the single consumer;
/// when the child is killed the write errors out and the thread exits,
/// which makes every future send fail fast.
fn spawn_writer(sink: PtySink) -> (std::sync::mpsc::Sender<PendingPtyWrite>, Arc<AtomicUsize>) {
    let (writer_tx, writer_rx) = std::sync::mpsc::channel::<PendingPtyWrite>();
    let writer_pending_bytes = Arc::new(AtomicUsize::new(0));
    std::thread::spawn(move || {
        let mut sink = sink;
        while let Ok(pending) = writer_rx.recv() {
            if sink.send(&pending.data).is_err() {
                break;
            }
        }
    });
    (writer_tx, writer_pending_bytes)
}

/// Attaching after a replacement shim has already started is not a safe
/// direct-PTY fallback: the supervisor may have launched the same command,
/// so falling back would create an unmanaged duplicate.
#[cfg(unix)]
#[derive(Debug)]
struct ShimStartedButNotAttached(String);

#[cfg(unix)]
impl std::fmt::Display for ShimStartedButNotAttached {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "agent shim started but could not be attached: {}",
            self.0
        )
    }
}

#[cfg(unix)]
impl std::error::Error for ShimStartedButNotAttached {}

/// Create-or-assert the shim dir is ours alone: the socket, the spawn
/// spec and the runtime credential file all live there — a pre-planted
/// foreign-owned dir would turn every one
/// of them into a leak or a hijack. Callers fall back to an unsupervised
/// shell rather than trusting it.
#[cfg(unix)]
fn secure_shim_dir(dir: &Path) -> Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    let mut builder = std::fs::DirBuilder::new();
    builder.mode(0o700).recursive(true).create(dir)?;
    // Reject a planted symlink BEFORE chmod'ing: set_permissions follows
    // links and would 0700 a foreign directory the daemon owns.
    let md = std::fs::symlink_metadata(dir)?;
    if md.file_type().is_symlink() {
        anyhow::bail!("shim dir {} is a symlink", dir.display());
    }
    if md.uid() != unsafe { libc::geteuid() } || md.mode() & 0o077 != 0 {
        // Safe to chmod now: `dir` is verified a real directory, not a
        // link pointing elsewhere.
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        let md = std::fs::metadata(dir)?;
        if md.uid() != unsafe { libc::geteuid() } || md.mode() & 0o077 != 0 {
            anyhow::bail!("shim dir {} is not exclusively owned", dir.display());
        }
    }
    Ok(())
}

/// Reader loop for a shim-backed agent: framed output instead of a raw
/// PTY stream, and the shim owns the transcript file so this side never
/// appends to it. An exit frame or a dead socket both mark the agent
/// exited — the socket going away while the child lives only happens
/// when the shim itself died, in which case the session is over anyway.
#[cfg(unix)]
fn spawn_shim_reader(
    stream: std::os::unix::net::UnixStream,
    id: String,
    tail: Arc<Mutex<Vec<u8>>>,
    last_output_at: Arc<Mutex<std::time::Instant>>,
    exited: Arc<std::sync::atomic::AtomicBool>,
    out_tx: mpsc::Sender<(AgentId, Vec<u8>)>,
    exit_tx: mpsc::UnboundedSender<AgentId>,
) {
    std::thread::spawn(move || {
        let mut stream = stream;
        loop {
            match crate::shim_proto::read_frame(&mut stream) {
                Ok(Some((crate::shim_proto::TAG_OUTPUT, data))) => {
                    if !ingest_output(&id, &data, &tail, &last_output_at, None, &out_tx) {
                        break;
                    }
                }
                Ok(Some((crate::shim_proto::TAG_EXIT, _))) | Ok(None) | Err(_) => break,
                Ok(Some(_)) => {}
            }
        }
        exited.store(true, std::sync::atomic::Ordering::SeqCst);
        let _ = exit_tx.send(id);
    });
}

impl Default for AgentManager {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentManager {
    pub fn new() -> Self {
        Self {
            agents: Mutex::new(HashMap::new()),
            automation_meta: Mutex::new(HashMap::new()),
            transcript_dir: Mutex::new(
                std::env::current_dir()
                    .unwrap_or_else(|_| PathBuf::from("."))
                    .join(".canvas")
                    .join("transcripts"),
            ),
            extra_env: Mutex::new(HashMap::new()),
            path_entries: Mutex::new(Vec::new()),
            agent_env_hook: Mutex::new(None),
            #[cfg(unix)]
            shim_enabled: Mutex::new(true),
            #[cfg(unix)]
            shim_exe: Mutex::new(None),
            acp_service: Mutex::new(None),
            acp_permissions: Mutex::new(HashMap::new()),
        }
    }

    fn acp_service(&self) -> Result<AcpConversationService> {
        let mut slot = self.acp_service.lock().unwrap();
        if slot.is_none() {
            let (service, events) = crate::acp_conversation::acp_conversation_service()?;
            *slot = Some(AcpServiceState {
                service,
                events: Some(events),
            });
        }
        Ok(slot
            .as_ref()
            .expect("ACP service state initialized")
            .service
            .clone())
    }

    pub(crate) fn acp_decide_permission(
        &self,
        agent_id: &str,
        decision: AcpPermissionDecision,
    ) -> Result<()> {
        self.acp_service()?.decide_permission(agent_id, decision)
    }

    pub(crate) fn acp_cancel_prompt(&self, agent_id: &str) -> Result<()> {
        self.acp_service()?.cancel_prompt(agent_id)
    }

    pub fn acp_fork_capable(&self, agent_id: &str) -> bool {
        self.acp_service()
            .map(|service| service.fork_capable(agent_id))
            .unwrap_or(false)
    }

    pub fn acp_provider_session_id(&self, agent_id: &str) -> Option<String> {
        self.acp_service()
            .ok()
            .and_then(|service| service.provider_session_id(agent_id))
    }

    pub fn acp_try_begin_exact_fork(&self, agent_id: &str) -> Option<ExactForkHold> {
        self.acp_service()
            .ok()
            .and_then(|service| service.try_begin_exact_fork(agent_id))
    }

    pub fn acp_mark_turn_durable(&self, agent_id: &str) {
        if let Ok(service) = self.acp_service() {
            service.mark_turn_durable(agent_id);
        }
    }

    /// Claim the single ordered ACP event stream. Exactly one control-plane
    /// consumer may persist model output; a second claim is an error rather
    /// than a silently duplicated durable writer.
    pub fn take_acp_event_receiver(
        &self,
    ) -> Result<std::sync::mpsc::Receiver<AcpConversationEvent>> {
        let _ = self.acp_service()?;
        self.acp_service
            .lock()
            .unwrap()
            .as_mut()
            .and_then(|state| state.events.take())
            .context("ACP control-plane event stream is already claimed")
    }

    pub fn is_acp(&self, agent_id: &str) -> bool {
        self.agents
            .lock()
            .unwrap()
            .get(agent_id)
            .is_some_and(|agent| matches!(agent.transport, Transport::Acp(_)))
    }

    pub fn write_prompt(
        &self,
        agent_id: &str,
        text: &str,
        request_id: Option<String>,
    ) -> Result<()> {
        let agents = self.agents.lock().unwrap();
        let agent = agents.get(agent_id).context("no such agent")?;
        agent.write_prompt(text, request_id)
    }

    pub fn acp_permission_requested(&self, request: AcpPermissionRequestSnapshot) -> bool {
        if !self.is_acp(&request.agent_id) {
            return false;
        }
        const MAX_QUEUED_PERMISSIONS: usize = 32;
        let mut pending = self.acp_permissions.lock().unwrap();
        let queue = pending.entry(request.agent_id.clone()).or_default();
        if queue.len() >= MAX_QUEUED_PERMISSIONS
            || queue
                .iter()
                .any(|existing| existing.permission_id == request.permission_id)
        {
            return false;
        }
        queue.push(request);
        true
    }

    pub fn acp_permission_resolved(
        &self,
        agent_id: &str,
        permission_id: u64,
    ) -> Option<AcpPermissionRequestSnapshot> {
        let mut pending = self.acp_permissions.lock().unwrap();
        let queue = pending.get_mut(agent_id)?;
        let index = queue
            .iter()
            .position(|request| request.permission_id == permission_id)?;
        let removed = queue.remove(index);
        if queue.is_empty() {
            pending.remove(agent_id);
        }
        Some(removed)
    }

    pub fn clear_acp_permissions(&self, agent_id: &str) -> Vec<AcpPermissionRequestSnapshot> {
        self.acp_permissions
            .lock()
            .unwrap()
            .remove(agent_id)
            .unwrap_or_default()
    }

    pub fn acp_permission_snapshots(&self) -> Vec<AcpPermissionRequestSnapshot> {
        let mut requests = self
            .acp_permissions
            .lock()
            .unwrap()
            .values()
            .flatten()
            .cloned()
            .collect::<Vec<_>>();
        requests.sort_by(|a, b| {
            a.agent_id
                .cmp(&b.agent_id)
                .then(a.permission_id.cmp(&b.permission_id))
        });
        requests
    }

    pub fn acp_permission_lines(&self) -> HashMap<String, String> {
        self.acp_permissions
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(agent_id, queue)| {
                let first = queue.first()?;
                let suffix = if queue.len() > 1 {
                    format!(" (+{} more)", queue.len() - 1)
                } else {
                    String::new()
                };
                Some((
                    agent_id.clone(),
                    format!("ACP permission: {}{}", first.title, suffix),
                ))
            })
            .collect()
    }

    pub fn acp_permission_pending(&self, agent_id: &str, permission_id: u64) -> bool {
        self.acp_permissions
            .lock()
            .unwrap()
            .get(agent_id)
            .is_some_and(|queue| {
                queue
                    .iter()
                    .any(|request| request.permission_id == permission_id)
            })
    }

    pub fn cancel_acp_permission(&self, agent_id: &str, permission_id: u64) -> Result<()> {
        anyhow::ensure!(
            self.acp_permission_pending(agent_id, permission_id),
            "ACP permission {permission_id} is not pending"
        );
        self.acp_cancel_prompt(agent_id)
    }

    pub fn decide_acp_permission(
        &self,
        agent_id: &str,
        permission_id: u64,
        option_id: &str,
        kind: AcpPermissionKind,
    ) -> Result<()> {
        let request = self
            .acp_permissions
            .lock()
            .unwrap()
            .get(agent_id)
            .and_then(|queue| {
                queue
                    .iter()
                    .find(|request| request.permission_id == permission_id)
                    .cloned()
            })
            .with_context(|| format!("ACP permission {permission_id} is not pending"))?;
        let option = request
            .options
            .iter()
            .find(|option| option.option_id == option_id)
            .with_context(|| format!("the agent did not offer permission option {option_id}"))?;
        anyhow::ensure!(
            option.kind == kind,
            "permission option {option_id} is {}, not {}",
            option.kind.name(),
            kind.name()
        );
        self.acp_decide_permission(
            agent_id,
            AcpPermissionDecision {
                permission_id,
                option_id: option_id.to_string(),
                kind,
            },
        )
    }

    pub(crate) fn acp_session_started(&self, agent_id: &str, session_id: &str) {
        if let Some(agent) = self.agents.lock().unwrap().get(agent_id) {
            if let Transport::Acp(acp) = &agent.transport {
                acp.alive.store(true, Ordering::SeqCst);
                *acp.session_id.lock().unwrap() = Some(session_id.to_string());
                *agent.last_output_at.lock().unwrap() = std::time::Instant::now();
            }
        }
    }

    pub(crate) fn acp_session_activity(&self, agent_id: &str) {
        if let Some(agent) = self.agents.lock().unwrap().get(agent_id) {
            if matches!(agent.transport, Transport::Acp(_)) {
                *agent.last_output_at.lock().unwrap() = std::time::Instant::now();
            }
        }
    }

    pub(crate) fn acp_session_closed(&self, agent_id: &str) {
        if let Some(agent) = self.agents.lock().unwrap().get(agent_id) {
            if let Transport::Acp(acp) = &agent.transport {
                acp.alive.store(false, Ordering::SeqCst);
                if !acp.exit_reported.swap(true, Ordering::SeqCst) {
                    let _ = acp.exit_tx.send(agent_id.to_string());
                }
            }
        }
    }

    /// Extra env injected into every spawned PTY — the daemon seeds
    /// CANVAS_PORT here so `canvasctl` can reach it. Its agent hook later
    /// replaces the compatibility CANVAS_TOKEN seed with a per-agent credential.
    pub fn set_env(&self, key: &str, value: &str) {
        self.extra_env
            .lock()
            .unwrap()
            .insert(key.to_string(), value.to_string());
    }

    /// Prepend an extra directory when constructing each PTY's PATH. The
    /// native shell uses this for its generated canvasctl shim; the daemon
    /// needs no entry because canvasctl already sits beside canvasd.
    pub fn prepend_path_entry(&self, dir: impl Into<PathBuf>) {
        let dir = dir.into();
        let mut entries = self.path_entries.lock().unwrap();
        if !entries.contains(&dir) {
            entries.push(dir);
        }
    }

    /// Register a hook that contributes identity-scoped environment to every
    /// PTY after its agent id is known. The native shell uses this for the
    /// per-agent control token; the daemon leaves it unset and keeps its
    /// historical shared-token injection through set_env.
    pub fn set_agent_env_hook(
        &self,
        hook: impl Fn(&str) -> Vec<(String, String)> + Send + Sync + 'static,
    ) {
        *self.agent_env_hook.lock().unwrap() = Some(Arc::new(hook));
    }

    /// Where per-agent transcript files live (`<dir>/<agent_id>.bin`).
    /// Overridable because the Tauri app's cwd is not the repo.
    pub fn set_transcript_dir(&self, dir: impl Into<PathBuf>) {
        *self.transcript_dir.lock().unwrap() = dir.into();
    }

    fn transcript_path(&self, id: &str) -> PathBuf {
        self.transcript_dir
            .lock()
            .unwrap()
            .join(format!("{id}.bin"))
    }

    /// Detached-supervisor mode is Unix-only and can be pinned off with
    /// CANVASD_DISABLE_AGENT_SHIM=1 for debugging or constrained hosts,
    /// or per-manager for tests and embedders that can't ship the shim.
    #[cfg(unix)]
    pub fn set_shim_enabled(&self, enabled: bool) {
        *self.shim_enabled.lock().unwrap() = enabled;
    }

    #[cfg(unix)]
    fn shim_enabled(&self) -> bool {
        *self.shim_enabled.lock().unwrap()
            && std::env::var_os("CANVASD_DISABLE_AGENT_SHIM").is_none()
    }

    /// Pin the shim binary location (tests point it at the cargo target
    /// dir; production finds it beside the canvasd binary).
    #[cfg(unix)]
    pub fn set_shim_exe(&self, path: impl Into<PathBuf>) {
        *self.shim_exe.lock().unwrap() = Some(path.into());
    }

    /// Locate the shim binary: a pinned path, the CANVASD_AGENT_SHIM
    /// override, then the directory holding this executable (canvasd and
    /// the shim build side by side). `None` when it isn't installed —
    /// the caller falls back to the direct PTY.
    #[cfg(unix)]
    fn shim_exe(&self) -> Option<PathBuf> {
        if let Some(p) = self.shim_exe.lock().unwrap().clone() {
            return Some(p);
        }
        if let Some(p) = std::env::var_os("CANVASD_AGENT_SHIM") {
            return Some(PathBuf::from(p));
        }
        if let Ok(exe) = std::env::current_exe() {
            let sibling = exe.with_file_name("canvasd-agent-shim");
            if sibling.is_file() {
                return Some(sibling);
            }
        }
        None
    }

    /// Spawn the agent under a detached `canvasd-agent-shim`: the shim owns
    /// the PTY, so a daemon restart re-attaches instead of respawning.
    /// `Ok(None)` means the shim could not be started at all and the
    /// caller should use the direct PTY path.
    #[cfg(unix)]
    #[allow(clippy::too_many_arguments)]
    fn launch_shim(
        &self,
        id: &str,
        name: &str,
        command: &str,
        spawn_dir: &Path,
        worktree: &Path,
        permission: &str,
        env: &[(String, String)],
        out_tx: mpsc::Sender<(AgentId, Vec<u8>)>,
        exit_tx: mpsc::UnboundedSender<AgentId>,
        replay_disk: bool,
    ) -> Result<Option<AgentId>> {
        use crate::shim_proto::*;
        let Some(exe) = self.shim_exe() else {
            return Ok(None);
        };
        // Older supervisors silently ignore --instance and therefore cannot
        // be told apart from the zombie they replace. Never start one for a
        // new agent; fall back to a direct PTY before a command can become
        // unmanaged. Existing old supervisors can still be reattached with no
        // expected instance when the daemon restarts.
        let compatible = std::process::Command::new(&exe)
            .arg("--version")
            .output()
            .map(|out| {
                out.status.success()
                    && String::from_utf8_lossy(&out.stdout).trim() == SHIM_PROTOCOL_VERSION
            })
            .unwrap_or(false);
        if !compatible {
            tracing::warn!(shim = %exe.display(), "agent shim does not support instance handshakes — direct PTY fallback");
            return Ok(None);
        }
        let dir = shim_dir(&self.transcript_dir.lock().unwrap());
        // 0700: the dir holds the control socket, spawn spec and runtime
        // credential file. Other local accounts must not reach them.
        secure_shim_dir(&dir)?;
        let sock = sock_path(&dir, id);
        let spec_file = spec_path(&dir, id);
        let transcript = self.transcript_path(id);
        // The shell may outlive this daemon; canvasctl re-reads this file
        // for the fresh port/token instead of trusting its stale env.
        // Absolute: the agent's cwd is its worktree, not the daemon's.
        let runtime = runtime_path(&std::fs::canonicalize(&dir).unwrap_or(dir.clone()), id);
        let port = env
            .iter()
            .find(|(k, _)| k == "CANVAS_PORT")
            .and_then(|(_, v)| v.parse::<u16>().ok());
        let token = env.iter().find(|(k, _)| k == "CANVAS_TOKEN");
        if let (Some(port), Some((_, token))) = (port, token) {
            if let Err(error) = write_runtime_file(&runtime, port, token) {
                // The shim env no longer carries CANVAS_TOKEN, so launching
                // without this file would silently break canvasctl. Degrade
                // to the direct PTY path, where the inherited env still works.
                tracing::warn!(agent_id = %id, %error, "could not write canvasctl runtime credential");
                return Ok(None);
            }
        }
        // Shim-backed shells authenticate through the runtime file alone.
        // Keeping CANVAS_TOKEN out of their environment also keeps it out of
        // the on-disk spawn spec, `/proc/<pid>/environ`, child processes and
        // crash dumps. The direct-PTY fallback still receives the inherited
        // env because it has no runtime-file bootstrap.
        let mut shim_env: Vec<(String, String)> = env
            .iter()
            .filter(|(key, _)| key != "CANVAS_TOKEN" && key != "CANVAS_STATE_FILE")
            .cloned()
            .collect();
        shim_env.push((
            "CANVAS_STATE_FILE".into(),
            runtime.to_string_lossy().to_string(),
        ));
        let spec = SpawnSpec {
            program: "/bin/bash".into(),
            args: vec!["-lc".into(), unix_shell_script(command)],
            cwd: spawn_dir.to_path_buf(),
            env: shim_env,
            cols: 80,
            rows: 24,
        };
        {
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&spec_file)?;
            f.write_all(&serde_json::to_vec(&spec)?)?;
            f.sync_data()?;
        }

        // Detached: its own session, stdio to a shim log — the daemon is
        // free to die without taking the agent's PTY with it.
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_path(&dir, id))?;
        let log_err = log.try_clone()?;
        let mut cmd = std::process::Command::new(exe);
        let instance = uuid_like();
        cmd.arg("--id")
            .arg(id)
            .arg("--instance")
            .arg(&instance)
            .arg("--sock")
            .arg(&sock)
            .arg("--spec")
            .arg(&spec_file)
            .arg("--transcript")
            .arg(&transcript)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::from(log))
            .stderr(std::process::Stdio::from(log_err));
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        // Captured before the shim exists: the transcript here is exactly
        // the previous session's history. Everything the child prints
        // after birth arrives through the shim's own backlog flush, so
        // seeding from this snapshot neither loses nor duplicates a byte.
        let pre_birth_tail = restored_tail(&transcript);
        let mut shim_process = match cmd.spawn() {
            Ok(child) => child,
            Err(error) => {
                let _ = std::fs::remove_file(&spec_file);
                tracing::warn!(agent_id = %id, %error, "could not start agent shim");
                return Ok(None);
            }
        };

        let attach_result = self.attach_shim(
            id,
            name,
            command,
            worktree,
            permission,
            out_tx,
            exit_tx,
            replay_disk,
            Some(pre_birth_tail),
            Some(&instance),
            75,
        );
        // The shim prepares its transcript, socket, PTY and IO endpoints
        // before spawning the command. Therefore a supervisor that already
        // exited without answering READY never created an unmanaged child,
        // and the direct-PTY fallback is safe.
        let shim_exited_before_startup = matches!(shim_process.try_wait(), Ok(Some(_)));
        match attach_result {
            Ok(Some((agent_id, _))) => Ok(Some(agent_id)),
            result if shim_exited_before_startup => {
                if let Err(error) = result {
                    tracing::warn!(agent_id = %id, %error, "agent shim exited before startup — direct PTY fallback");
                }
                Ok(None)
            }
            Ok(None) => Err(ShimStartedButNotAttached(format!(
                "replacement shim for {id} did not become attachable"
            ))
            .into()),
            Err(error) => Err(ShimStartedButNotAttached(error.to_string()).into()),
        }
    }

    /// Connect to a shim's socket and register the agent in the live map.
    /// Used both right after `launch_shim` and to re-attach after a
    /// daemon restart. `Ok(None)` = no live shim for this id.
    #[cfg(unix)]
    #[allow(clippy::too_many_arguments)]
    fn attach_shim(
        &self,
        id: &str,
        name: &str,
        command: &str,
        worktree: &Path,
        permission: &str,
        out_tx: mpsc::Sender<(AgentId, Vec<u8>)>,
        exit_tx: mpsc::UnboundedSender<AgentId>,
        replay_disk: bool,
        // Transcript bytes the in-memory tail starts with, when the
        // caller can snapshot them earlier than the connect (the launch
        // path captures them before the shim is even born). `None` reads
        // the transcript after the READY handshake instead — right for a
        // reattach probe, which may find no shim at all and must not pay
        // for a discarded history read.
        seed_tail: Option<Vec<u8>>,
        // Launch passes a per-spawn instance token so a retry never mistakes
        // the zombie supervisor being replaced for the replacement shim.
        expected_instance: Option<&str>,
        // Connect attempts (~40ms apart): a just-spawned shim needs time
        // to bind; a reattach probe of a stale socket gives up fast.
        retries: u32,
    ) -> Result<Option<(AgentId, PathBuf)>> {
        use crate::shim_proto::*;
        use std::os::unix::net::UnixStream;
        let transcript_dir = self.transcript_dir.lock().unwrap().clone();
        let dirs = shim_search_dirs(&transcript_dir);
        let mut socks = Vec::new();
        for (index, dir) in dirs.iter().enumerate() {
            // Same ownership check as launch: on reattach, a foreign-owned dir
            // means the socket (and the READY pid we'd later kill) is forged.
            // A bad legacy fallback must not mask a valid primary dir.
            if dir.exists() {
                if let Err(error) = secure_shim_dir(dir) {
                    if index == 0 {
                        return Err(error);
                    }
                    continue;
                }
            }
            socks.push(sock_path(dir, id));
        }
        // The socket file only exists after the shim binds, and a just-
        // spawned shim needs a moment: connect-retry handles both cases.
        let mut connected = None;
        'attempts: for _ in 0..retries {
            for sock in &socks {
                let Ok(mut candidate) = UnixStream::connect(sock) else {
                    continue;
                };
                candidate.set_read_timeout(Some(std::time::Duration::from_secs(5)))?;
                // A zombie can disappear between connect and READY. Treat that
                // like a not-yet-bound replacement socket instead of abandoning
                // the launch while the healthy replacement is still starting.
                let ready = match read_frame(&mut candidate) {
                    Ok(Some((TAG_READY, payload))) => payload,
                    _ => continue,
                };
                let Ok(ready_json) = serde_json::from_slice::<serde_json::Value>(&ready) else {
                    continue;
                };
                if expected_instance
                    .is_some_and(|expected| ready_json["instance"].as_str() != Some(expected))
                {
                    continue;
                }
                candidate.set_read_timeout(None)?;
                connected = Some((candidate, ready_json, sock.clone()));
                break 'attempts;
            }
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
        let Some((stream, ready, connected_sock)) = connected else {
            return Ok(None);
        };
        let child_pid = ready["child_pid"].as_u64().map(|p| p as u32);
        let pgid = ready["pgid"].as_u64().map(|p| p as u32);
        // A shim can outlive its child briefly because the daemon still has
        // the old control socket open. Re-attaching to that zombie supervisor
        // would register a dead PTY and swallow the caller's respawn request.
        // A just-launched instance is different: registering it lets its
        // already-queued exit frame drive chain fallback instead of losing
        // the agent entirely when the CLI dies before the first attach.
        let shim_says_exited = ready["exited"].as_bool().unwrap_or(false);
        let child_alive = child_pid.map(|pid| unsafe { libc::kill(pid as i32, 0) } == 0);
        if expected_instance.is_none() && (shim_says_exited || child_alive == Some(false)) {
            return Ok(None);
        }
        // A shell paused (SIGSTOP) when the daemon died comes back
        // suspended=false; without SIGCONT its foreground work would stay
        // frozen while Resume All thinks nothing is paused. killpg covers
        // both the shell's group and a stopped foreground pipeline.
        if let Some(g) = pgid {
            unsafe { libc::killpg(g as libc::pid_t, libc::SIGCONT) };
        }

        // One mutex for BOTH directions of the control socket: stdin frames
        // from the writer thread and resize/signal/kill frames share the
        // same byte stream, so every write_frame must hold the same lock.
        let control = Arc::new(Mutex::new(stream.try_clone()?));
        let sink = PtySink::Sock(control.clone());
        let exited = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let last_output_at = Arc::new(Mutex::new(std::time::Instant::now()));
        // Every byte the shim streams after this point — backlog flush
        // first, then live output — appends to the tail exactly once, so
        // the seed must not overlap the stream: launch passes the
        // pre-birth snapshot, reattach reads the transcript now.
        let seed_tail = seed_tail.unwrap_or_else(|| restored_tail(&self.transcript_path(id)));
        let tail = Arc::new(Mutex::new(seed_tail));
        spawn_shim_reader(
            stream,
            id.to_string(),
            tail.clone(),
            last_output_at.clone(),
            exited.clone(),
            out_tx,
            exit_tx,
        );
        let (writer_tx, writer_pending_bytes) = spawn_writer(sink);
        let agent = Agent {
            id: id.to_string(),
            name: name.to_string(),
            cli: CliKind::from_command(command),
            command: command.to_string(),
            worktree: worktree.to_path_buf(),
            permission: permission.to_string(),
            writer_tx: Some(writer_tx),
            writer_pending_bytes: Some(writer_pending_bytes),
            transport: Transport::Shim {
                control,
                child_pid,
                exited,
            },
            process_group_leader: pgid,
            last_output_at,
            tail,
            replay_disk,
            suspended: std::sync::atomic::AtomicBool::new(false),
        };
        self.agents.lock().unwrap().insert(id.to_string(), agent);
        info!(agent_id = %id, name, command, "agent attached via shim");
        let shim_root = connected_sock
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| shim_dir(&transcript_dir));
        Ok(Some((id.to_string(), shim_root)))
    }

    /// Re-attach to a still-running supervised shell after a daemon
    /// restart. `false` means no live shim exists for this id — the
    /// caller proceeds with the ordinary respawn path. Public for the
    /// daemon's startup sweep over persisted agent rows.
    #[cfg(unix)]
    #[allow(clippy::too_many_arguments)]
    pub fn reattach_detached(
        &self,
        id: &str,
        name: &str,
        command: &str,
        worktree: &Path,
        permission: &str,
        out_tx: mpsc::Sender<(AgentId, Vec<u8>)>,
        exit_tx: mpsc::UnboundedSender<AgentId>,
    ) -> Option<PathBuf> {
        if !self.shim_enabled() || self.agents.lock().unwrap().contains_key(id) {
            return None;
        }
        match self.attach_shim(
            id, name, command, worktree, permission, out_tx, exit_tx, true, None, None, 5,
        ) {
            Ok(Some((_, shim_root))) => Some(shim_root),
            _ => None,
        }
    }

    /// Reserve a fresh agent identity and create its git worktree without
    /// starting a process. The caller must either spawn that identity or
    /// remove the worktree; this is the preparation half of copy-before-launch
    /// flows such as forking output.
    pub fn prepare_worktree(&self, repo_root: &Path, branch: &str) -> Result<PreparedWorktree> {
        let agent_id = uuid_like();
        let path = ensure_worktree(repo_root, &agent_id, branch)?;
        Ok(PreparedWorktree { agent_id, path })
    }

    pub fn prepare_task_base(
        &self,
        root: &Path,
        name: &str,
        base: &str,
    ) -> Result<PreparedWorktree> {
        anyhow::ensure!(
            task_branches(root)?.iter().any(|r| r == base),
            "Base branch no longer exists"
        );
        let agent_id = uuid_like();
        let path = ensure_worktree_from(root, &agent_id, name, base)?;
        Ok(PreparedWorktree { agent_id, path })
    }

    /// Spawn `command` in a PTY inside a fresh worktree of `repo_root`.
    /// Returns the agent id; output frames stream through `out_tx` as
    /// `(agent_id, raw_bytes)`.
    #[allow(clippy::too_many_arguments)]
    pub fn spawn(
        &self,
        name: &str,
        command: &str,
        cwd: &str,
        repo_root: &Path,
        permission: &str,
        out_tx: mpsc::Sender<(AgentId, Vec<u8>)>,
        exit_tx: mpsc::UnboundedSender<AgentId>,
        pty_env: &[(String, String)],
    ) -> Result<AgentId> {
        let id = new_agent_id();
        self.spawn_with_id(
            &id, name, command, cwd, repo_root, permission, out_tx, exit_tx, pty_env,
        )
    }

    /// Spawn a new PTY for a previously persisted agent identity. The caller
    /// must explicitly authorize resume and ensure no process is live for it.
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_with_id(
        &self,
        id: &str,
        name: &str,
        command: &str,
        cwd: &str,
        repo_root: &Path,
        permission: &str,
        out_tx: mpsc::Sender<(AgentId, Vec<u8>)>,
        exit_tx: mpsc::UnboundedSender<AgentId>,
        pty_env: &[(String, String)],
    ) -> Result<AgentId> {
        self.spawn_with_id_and_acp_session(
            id, name, command, cwd, repo_root, permission, out_tx, exit_tx, pty_env, None, None,
        )
    }

    /// Respawn a persisted identity, optionally carrying the opaque provider
    /// session reference for structured ACP restoration. Non-ACP commands
    /// ignore the extra context; `acp:` runtimes use it to prefer exact
    /// provider resume/load instead of silently starting a fresh conversation.
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_with_id_and_acp_session(
        &self,
        id: &str,
        name: &str,
        command: &str,
        cwd: &str,
        repo_root: &Path,
        permission: &str,
        out_tx: mpsc::Sender<(AgentId, Vec<u8>)>,
        exit_tx: mpsc::UnboundedSender<AgentId>,
        pty_env: &[(String, String)],
        acp_session_id: Option<String>,
        acp_fork_source_session_id: Option<String>,
    ) -> Result<AgentId> {
        let rel = sanitize_relpath(cwd)?;
        let mut replay_disk = false;
        {
            let mut agents = self.agents.lock().unwrap();
            if let Some(previous) = agents.get(id) {
                if previous.is_alive() {
                    anyhow::bail!("agent process is already active");
                }
                // Exited PTYs remain in the manager for their transcript and
                // status card. Replace that stale handle only after confirming
                // the child is gone; the durable transcript remains on disk.
                agents.remove(id);
                // The transcript file holds the earlier session plus whatever
                // the new PTY prints — scrollback replays from disk.
                replay_disk = true;
            }
        }
        let id = id.to_string();
        // A supervised shell may still be alive under its shim even though
        // the daemon (or this manager entry) went away: re-attach instead
        // of respawning whenever the socket answers.
        #[cfg(unix)]
        {
            let wt = repo_root.join(".canvas-worktrees").join(&id);
            if self
                .reattach_detached(
                    &id,
                    name,
                    command,
                    &wt,
                    permission,
                    out_tx.clone(),
                    exit_tx.clone(),
                )
                .is_some()
            {
                return Ok(id);
            }
        }
        let worktree = ensure_worktree(repo_root, &id, name)?;
        let mut spawn_dir = worktree.join(&rel);
        // A renamed/deleted launch subdirectory must not silently land the
        // PTY in $HOME (portable-pty's fallback) — relaunch at the root.
        if !spawn_dir.is_dir() {
            spawn_dir = worktree.clone();
        }
        self.launch(
            id,
            name,
            command,
            &spawn_dir,
            worktree,
            permission,
            out_tx,
            exit_tx,
            pty_env,
            replay_disk,
            acp_session_id,
            acp_fork_source_session_id,
        )
    }

    /// Shared PTY launch: env-allowlisted shell command, dedicated
    /// reader/writer threads, agent registered in the live map.
    #[allow(clippy::too_many_arguments)]
    fn launch(
        &self,
        id: String,
        name: &str,
        command: &str,
        spawn_dir: &Path,
        worktree: PathBuf,
        permission: &str,
        out_tx: mpsc::Sender<(AgentId, Vec<u8>)>,
        exit_tx: mpsc::UnboundedSender<AgentId>,
        pty_env: &[(String, String)],
        replay_disk: bool,
        acp_session_id: Option<String>,
        acp_fork_source_session_id: Option<String>,
    ) -> Result<AgentId> {
        // Allowlisted env: the PTY does not inherit arbitrary session env.
        // Collected into a Vec so the identical list can either populate a
        // local CommandBuilder (direct spawn) or be handed to the shim.
        let mut env: Vec<(String, String)> = vec![
            ("TERM".into(), "xterm-256color".into()),
            ("CANVAS_AGENT_ID".into(), id.clone()),
        ];
        // The PTY's HOME comes from the portable resolver: $HOME verbatim
        // when set (identical to before), the passwd entry when unset —
        // the old `/` fallback only ever applied on a home-less system.
        #[cfg(unix)]
        env.push((
            "HOME".into(),
            crate::paths::home_dir()
                .unwrap_or_else(|| PathBuf::from("/"))
                .to_string_lossy()
                .to_string(),
        ));
        // Many agent CLIs read HOME even on Windows. Populate it from the
        // real user profile instead of the Unix-only `/` fallback — env
        // first (an intentional USERPROFILE redirect must win), then the
        // known-folder API for environments where the variables are absent.
        #[cfg(windows)]
        if let Some(home) = std::env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
            .or_else(crate::paths::home_dir)
        {
            env.push(("HOME".into(), home.to_string_lossy().to_string()));
        }
        for (k, v) in self.extra_env.lock().unwrap().iter() {
            env.push((k.clone(), v.clone()));
        }
        // Identity-scoped values replace process-wide extra_env entries so a
        // per-agent credential — not the daemon launch credential — is the
        // value the spawn spec and direct-PTY fallback carry for this PTY.
        let env_hook = self.agent_env_hook.lock().unwrap().clone();
        if let Some(hook) = env_hook {
            for (k, v) in hook(&id) {
                env.retain(|(existing, _)| existing != &k);
                env.push((k, v));
            }
        }
        for (k, v) in pty_env {
            env.push((k.clone(), v.clone()));
        }
        // Put the directory holding this binary (canvasd / the app) first
        // on PATH so `canvasctl` is reachable inside every PTY. If the exe
        // path is unavailable, CommandBuilder still inherits the ambient PATH.
        let extra_path_entries = self.path_entries.lock().unwrap().clone();
        if let Some(prefix) = control_path_prefix(&extra_path_entries) {
            // Read by unix_shell_script after login profiles have run.
            env.push((
                "CANVAS_PATH_PREPEND".into(),
                prefix.to_string_lossy().to_string(),
            ));
        }
        if let Some(path) = path_with_exe_dir(&extra_path_entries) {
            env.push(("PATH".into(), path.to_string_lossy().to_string()));
        }
        #[cfg(windows)]
        // cmd.exe otherwise searches the worktree itself before PATH for a
        // bare command, letting checkout content impersonate canvasctl and
        // steal the control token. Defining this variable (any value) makes
        // NeedCurrentDirectoryForExePath omit the current directory.
        env.push(("NoDefaultCurrentDirectoryInExePath".into(), "1".into()));

        if let Some(structured_command) = acp_command(command) {
            return self.launch_acp(
                id,
                name,
                command,
                structured_command,
                spawn_dir,
                worktree,
                permission,
                &env,
                exit_tx,
                acp_session_id,
                acp_fork_source_session_id,
            );
        }

        // Unix: prefer the detached supervisor so the shell survives a
        // daemon restart. Any failure — missing shim binary, refused
        // socket, spawn error — falls through to the direct PTY below.
        #[cfg(unix)]
        if self.shim_enabled() {
            match self.launch_shim(
                &id,
                name,
                command,
                spawn_dir,
                &worktree,
                permission,
                &env,
                out_tx.clone(),
                exit_tx.clone(),
                replay_disk,
            ) {
                Ok(Some(agent_id)) => return Ok(agent_id),
                Ok(None) => {}
                Err(error) => {
                    if error.downcast_ref::<ShimStartedButNotAttached>().is_some() {
                        return Err(error);
                    }
                    tracing::warn!(agent_id = %id, %error, "agent shim launch failed — direct PTY fallback")
                }
            }
        }

        let pty_system = native_pty_system();
        let pair = pty_system.openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })?;

        let mut cmd = shell_command(command);
        cmd.cwd(spawn_dir);
        for (k, v) in &env {
            cmd.env(k, v);
        }

        let child = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);
        #[cfg(unix)]
        let process_group_leader = pair.master.process_group_leader().map(|pid| pid as u32);

        let mut reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;

        let (writer_tx, writer_pending_bytes) = spawn_writer(PtySink::Pty(writer));

        let agent_id = id.clone();
        let last_output_at = Arc::new(Mutex::new(std::time::Instant::now()));
        let transcript_path = self.transcript_path(&id);
        let tail = Arc::new(Mutex::new(restored_tail(&transcript_path)));
        let last_for_reader = last_output_at.clone();
        let tail_for_reader = tail.clone();
        let id_for_reader = id.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let _ = std::fs::create_dir_all(transcript_path.parent().unwrap());
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => {
                        let _ = exit_tx.send(id_for_reader.clone());
                        break;
                    }
                    Ok(n) => {
                        if !ingest_output(
                            &id_for_reader,
                            &buf[..n],
                            &tail_for_reader,
                            &last_for_reader,
                            Some(&transcript_path),
                            &out_tx,
                        ) {
                            break;
                        }
                    }
                }
            }
        });

        let agent = Agent {
            id: id.clone(),
            name: name.to_string(),
            cli: CliKind::from_command(command),
            command: command.to_string(),
            worktree,
            permission: permission.to_string(),
            writer_tx: Some(writer_tx),
            writer_pending_bytes: Some(writer_pending_bytes),
            transport: Transport::Direct {
                master: Mutex::new(pair.master),
                child: Mutex::new(child),
            },
            #[cfg(unix)]
            process_group_leader,
            last_output_at,
            tail,
            replay_disk,
            suspended: std::sync::atomic::AtomicBool::new(false),
        };
        self.agents.lock().unwrap().insert(agent_id.clone(), agent);
        info!(agent_id, name, command, "agent spawned");
        Ok(agent_id)
    }

    #[allow(clippy::too_many_arguments)]
    fn launch_acp(
        &self,
        id: String,
        name: &str,
        command: &str,
        structured_command: &str,
        spawn_dir: &Path,
        worktree: PathBuf,
        permission: &str,
        env: &[(String, String)],
        exit_tx: tokio::sync::mpsc::UnboundedSender<AgentId>,
        acp_session_id: Option<String>,
        acp_fork_source_session_id: Option<String>,
    ) -> Result<AgentId> {
        let service = self.acp_service()?;
        let control_plane_claimed = self
            .acp_service
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|state| state.events.is_none());
        anyhow::ensure!(
            control_plane_claimed,
            "ACP control plane is not initialized for this agent manager"
        );
        let acp_session_id = if let Some(source_session_id) = acp_fork_source_session_id {
            Some(crate::acp::fork_session_blocking(
                structured_command,
                spawn_dir,
                &source_session_id,
                env,
                std::time::Duration::from_secs(30),
            )?)
        } else {
            acp_session_id
        };
        let agent = Agent {
            id: id.clone(),
            name: name.to_string(),
            cli: CliKind::from_command(command),
            command: command.to_string(),
            worktree,
            permission: permission.to_string(),
            writer_tx: None,
            writer_pending_bytes: None,
            transport: Transport::Acp(AcpTransport {
                service: service.clone(),
                alive: AtomicBool::new(true),
                exit_reported: AtomicBool::new(false),
                exit_tx,
                session_id: Mutex::new(None),
            }),
            #[cfg(unix)]
            process_group_leader: None,
            last_output_at: Arc::new(Mutex::new(std::time::Instant::now())),
            tail: Arc::new(Mutex::new(Vec::new())),
            replay_disk: false,
            suspended: std::sync::atomic::AtomicBool::new(false),
        };
        self.agents.lock().unwrap().insert(id.clone(), agent);
        if let Err(error) = service.start_session(AcpConversationStart {
            agent_id: id.clone(),
            command: structured_command.to_string(),
            cwd: spawn_dir.to_path_buf(),
            restore: if acp_session_id.is_some() {
                AcpRestoreMode::Auto
            } else {
                AcpRestoreMode::New
            },
            session_id: acp_session_id,
            startup_timeout: std::time::Duration::from_secs(30),
            env: env.to_vec(),
        }) {
            self.agents.lock().unwrap().remove(&id);
            return Err(error);
        }
        info!(agent_id = %id, name, command, "structured ACP agent spawned");
        Ok(id)
    }

    pub fn write(&self, agent_id: &str, data: &[u8]) -> Result<()> {
        let agents = self.agents.lock().unwrap();
        let agent = agents.get(agent_id).context("no such agent")?;
        agent.write(data)
    }

    pub fn resize(&self, agent_id: &str, cols: u16, rows: u16) -> Result<()> {
        let agents = self.agents.lock().unwrap();
        let agent = agents.get(agent_id).context("no such agent")?;
        agent.resize(cols, rows)
    }

    /// Suspend/resume a set of live agents (pause-all on a board).
    /// Returns how many were actually signalled, or an error when the platform
    /// cannot suspend the targeted agent processes.
    pub fn suspend_many(&self, ids: &[String]) -> Result<usize, String> {
        let agents = self.agents.lock().unwrap();
        if let Some(error) =
            pause_resume_support_error(cfg!(windows), ids.iter().any(|id| agents.contains_key(id)))
        {
            return Err(error.into());
        }
        let count = ids
            .iter()
            .filter(|id| agents.get(*id).map(|a| a.suspend()).unwrap_or(false))
            .count();
        Ok(count)
    }

    pub fn resume_many(&self, ids: &[String]) -> Result<usize, String> {
        let agents = self.agents.lock().unwrap();
        if let Some(error) =
            pause_resume_support_error(cfg!(windows), ids.iter().any(|id| agents.contains_key(id)))
        {
            return Err(error.into());
        }
        let count = ids
            .iter()
            .filter(|id| agents.get(*id).map(|a| a.resume()).unwrap_or(false))
            .count();
        Ok(count)
    }

    /// Kill is gated: callers must have received an explicit ConfirmDestructive
    /// first — enforced by the caller in main.rs, not by prompt text.
    pub fn kill(&self, agent_id: &str) -> Result<()> {
        let mut agents = self.agents.lock().unwrap();
        let agent = agents.remove(agent_id).context("no such agent")?;
        drop(agents);
        self.automation_meta.lock().unwrap().remove(agent_id);
        agent.kill();
        info!(agent_id, "agent killed");
        Ok(())
    }

    /// Attach automation guardrails to a live agent.
    pub fn set_automation(&self, id: &str, idle_secs: u64, deny_approvals: bool) {
        self.automation_meta.lock().unwrap().insert(
            id.to_string(),
            AutoMeta {
                idle_secs,
                deny_approvals,
                hang_notified: false,
            },
        );
    }

    /// The agent's automation policy, if it was spawned by a run.
    pub fn automation(&self, id: &str) -> Option<AutoMeta> {
        self.automation_meta.lock().unwrap().get(id).copied()
    }

    /// Drop automation guardrails for an agent that exited on its own.
    /// A dead agent is never "hung" — without this its metadata keeps
    /// aging in the hang ticker and fires a spurious idle alert. On a
    /// chain fallback the guardrails already ride the replacement.
    pub fn clear_automation(&self, id: &str) {
        self.automation_meta.lock().unwrap().remove(id);
    }

    /// Hang detection for the ticker: seconds since the agent's last PTY
    /// output — `None` for unknown agents.
    pub fn silent_for(&self, id: &str) -> Option<u64> {
        self.agents
            .lock()
            .unwrap()
            .get(id)
            .map(|a| a.last_output_at.lock().unwrap().elapsed().as_secs())
    }

    /// Current heuristic status for one live agent.
    pub fn status(&self, id: &str) -> Option<&'static str> {
        self.agents
            .lock()
            .unwrap()
            .get(id)
            .map(Agent::derived_status)
    }

    pub fn set_hang_notified(&self, id: &str, notified: bool) {
        if let Some(m) = self.automation_meta.lock().unwrap().get_mut(id) {
            m.hang_notified = notified;
        }
    }

    /// Rolling PTY scrollback (last ~64KB) for transcript replay. Falls
    /// back to the on-disk transcript for agents that already exited (or
    /// lived under a previous daemon run).
    pub fn scrollback(&self, id: &str) -> Option<Vec<u8>> {
        // IDs are generated hex, but this method is also reachable with wire
        // input. Never let separators or dot components become a transcript
        // path — otherwise ../../… can read unrelated *.bin files.
        if id.is_empty()
            || id.len() > 128
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        {
            return None;
        }
        if let Some(a) = self.agents.lock().unwrap().get(id) {
            if !a.replay_disk {
                let tail = a.tail.lock().unwrap().clone();
                if !tail.is_empty() {
                    return Some(tail);
                }
            }
            // A respawned agent replays from its transcript file — it holds
            // the earlier session plus everything the new PTY printed since.
        }
        let path = self
            .transcript_dir
            .lock()
            .unwrap()
            .join(format!("{}.bin", id));
        let data = std::fs::read(&path).ok()?;
        let start = data.len().saturating_sub(65_536);
        Some(data[start..].to_vec())
    }

    /// Agent ids that carry automation guardrails — the hang ticker scans
    /// only these.
    pub fn automation_ids(&self) -> Vec<AgentId> {
        self.automation_meta
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect()
    }

    #[allow(dead_code)]
    pub fn list(&self) -> Vec<AgentId> {
        self.agents.lock().unwrap().keys().cloned().collect()
    }

    /// Snapshot of `(agent_id, derived_status)` for the status ticker.
    pub fn statuses(&self) -> Vec<(AgentId, &'static str)> {
        self.agents
            .lock()
            .unwrap()
            .iter()
            .map(|(id, a)| (id.clone(), a.derived_status()))
            .collect()
    }

    /// Whether this agent id currently owns a live process. Unlike
    /// `statuses()`, pause state does not mask a dead PTY.
    pub fn is_alive(&self, id: &str) -> bool {
        self.agents
            .lock()
            .unwrap()
            .get(id)
            .map(|agent| agent.is_alive())
            .unwrap_or(false)
    }

    /// Live agent ids — for the activity ticker.
    pub fn ids(&self) -> Vec<String> {
        self.agents.lock().unwrap().keys().cloned().collect()
    }

    /// Change a live agent's permission level in place.
    pub fn set_permission(&self, id: &str, level: &str) {
        if let Some(a) = self.agents.lock().unwrap().get_mut(id) {
            a.permission = level.to_string();
        }
    }

    /// Agent's worktree path — for the diff ticker (`git status`).
    /// Permission level for a live agent — `None` if it already exited.
    pub fn permission(&self, id: &str) -> Option<String> {
        self.agents
            .lock()
            .unwrap()
            .get(id)
            .map(|a| a.permission.clone())
    }

    pub fn worktree(&self, id: &str) -> Option<PathBuf> {
        self.agents
            .lock()
            .unwrap()
            .get(id)
            .map(|a| a.worktree.clone())
    }

    /// CLI kind of a live agent — `Unknown` once it is gone, which
    /// safely degrades parsing to the generic fallback.
    pub fn cli_kind(&self, id: &str) -> CliKind {
        self.agents
            .lock()
            .unwrap()
            .get(id)
            .map(|a| a.cli)
            .unwrap_or(CliKind::Unknown)
    }

    /// Rolling PTY tail as text, for the CANVAS_RESULT scanner.
    pub fn tail_text(&self, id: &str) -> Option<String> {
        self.agents
            .lock()
            .unwrap()
            .get(id)
            .map(|a| String::from_utf8_lossy(&a.tail.lock().unwrap()).to_string())
    }
}

fn pause_resume_support_error(windows: bool, has_agent_targets: bool) -> Option<&'static str> {
    (windows && has_agent_targets).then_some("Pause and resume are not supported on Windows")
}

/// True when a visible line is TUI noise rather than agent output:
/// full-screen CLIs (Claude, Codex, Gemini) animate spinners and draw
/// their composer as a bordered box, all of which lands in the PTY
/// stream interleaved with real content. Formats verified against the
/// CLIs' own sources:
/// - Codex's status row renders `Working (3s • esc to interrupt)`
///   (codex-rs/tui/src/status_indicator_widget.rs).
/// - Claude Code and Gemini CLI show the same `esc to interrupt` /
///   `esc to cancel` hints next to a braille spinner.
/// - Braille glyphs (U+2800–U+28FF) only ever appear as spinner frames.
/// - Box-drawing-only lines are composer/chrome borders (`╭──╮`, `│`).
fn is_tui_noise(cli: CliKind, visible: &str) -> bool {
    if visible.is_empty() {
        return true;
    }
    // Chrome: nothing but box-drawing glyphs and whitespace.
    if visible.chars().all(|c| {
        matches!(
            c,
            '╭' | '╮'
                | '╰'
                | '╯'
                | '│'
                | '─'
                | '┌'
                | '┐'
                | '└'
                | '┘'
                | '├'
                | '┤'
                | ' '
        )
    }) {
        return true;
    }
    if !cli.is_fullscreen_tui() {
        return false;
    }
    // A line carrying the delegation result is never noise, even if its
    // summary text mentions the interrupt/cancel hint verbatim.
    if visible.contains("CANVAS_RESULT:") {
        return false;
    }
    // A leading braille glyph is a spinner frame.
    if visible
        .chars()
        .next()
        .is_some_and(|c| ('\u{2800}'..='\u{28ff}').contains(&c))
    {
        return true;
    }
    // Interrupt/cancel hints only render on the working-status row.
    let lower = visible.to_lowercase();
    lower.contains("esc to interrupt") || lower.contains("esc to cancel")
}

/// True when a visible line echoes operator input in a full-screen TUI:
/// text typed into the composer renders inside the box (prefixed by the
/// `│` border or the input prompt glyph), so instructions mentioning
/// CANVAS_RESULT must never scan as the agent's own result.
fn is_tui_input_echo(cli: CliKind, visible: &str) -> bool {
    cli.is_fullscreen_tui()
        && (visible.starts_with('│')
            || visible.starts_with("> ")
            || visible.starts_with('❯')
            || visible.starts_with('›'))
}

/// Strip the response bullet a CLI prepends to its own output lines, so
/// the preview and the result scanner see the content itself. Claude
/// Code prefixes assistant lines with `⏺`; Codex renders markdown
/// bullets as `•`.
fn strip_response_bullet(cli: CliKind, visible: &str) -> &str {
    let bullet = match cli {
        CliKind::Claude => visible.strip_prefix('⏺'),
        CliKind::Codex => visible.strip_prefix('•'),
        _ => None,
    };
    bullet.map(str::trim_start).unwrap_or(visible)
}

/// Last non-empty PTY line with ANSI sequences stripped — the one-line
/// preview the node card shows (Deska-style background summaries).
pub fn last_visible_line(tail: &str) -> Option<String> {
    last_visible_line_for(CliKind::Unknown, tail)
}

/// Usage emitted by a CLI itself. PTY byte counts are deliberately excluded:
/// they measure terminal rendering, not model tokens.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct AgentUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

impl AgentUsage {
    pub fn total(self) -> u64 {
        self.input_tokens.saturating_add(self.output_tokens)
    }
}

/// Parse only documented, machine-readable/native usage markers already in
/// the PTY transcript. Missing markers mean unknown usage, never an estimate.
pub fn usage_for(cli: CliKind, tail: &str) -> Option<AgentUsage> {
    let mut usage = AgentUsage::default();
    let mut found = false;
    for line in tail.lines().map(strip_ansi) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
            continue;
        };
        let candidate = value.get("usage").or_else(|| value.get("stats"));
        if let Some(u) = candidate {
            let input = u
                .get("input_tokens")
                .or_else(|| u.get("prompt_tokens"))
                .and_then(|v| v.as_u64());
            let output = u
                .get("output_tokens")
                .or_else(|| u.get("completion_tokens"))
                .and_then(|v| v.as_u64());
            if let Some(n) = input {
                usage.input_tokens = usage.input_tokens.max(n);
                found = true;
            }
            if let Some(n) = output {
                usage.output_tokens = usage.output_tokens.max(n);
                found = true;
            }
        }
    }
    if found {
        return Some(usage);
    }
    // Line-oriented fallbacks for CLIs that print human-readable counts.
    let mut codex_tokens_next_line = false;
    for line in tail.lines().map(strip_ansi) {
        let lower = line.to_lowercase();
        match cli {
            CliKind::Codex => {
                // codex exec prints "tokens used" followed by the count on
                // the next line; its exit summary uses key=value pairs.
                if lower.contains("token usage:") {
                    for (key, dst) in [
                        ("input=", &mut usage.input_tokens),
                        ("output=", &mut usage.output_tokens),
                    ] {
                        if let Some(pos) = lower.find(key) {
                            if let Some(n) = first_number(&lower[pos + key.len()..]) {
                                *dst = (*dst).max(n);
                                found = true;
                            }
                        }
                    }
                }
                let trimmed = lower.trim();
                if let Some(rest) = trimmed.strip_prefix("tokens used") {
                    if let Some(n) = first_number(rest) {
                        usage.output_tokens = usage.output_tokens.max(n);
                        found = true;
                    } else {
                        codex_tokens_next_line = true;
                    }
                } else if codex_tokens_next_line {
                    if let Some(n) = standalone_number(trimmed) {
                        usage.output_tokens = usage.output_tokens.max(n);
                        found = true;
                    }
                    codex_tokens_next_line = false;
                }
            }
            CliKind::Gemini => {
                // Gemini /stats prints model rows with both long and short
                // labels, sometimes one count per line.
                let trimmed = lower.trim_start();
                for key in ["input tokens", "prompt tokens", "input"] {
                    if let Some(rest) = trimmed.strip_prefix(key) {
                        if let Some(n) = first_number(rest) {
                            usage.input_tokens = usage.input_tokens.max(n);
                            found = true;
                            break;
                        }
                    }
                }
                for key in ["output tokens", "response tokens", "output"] {
                    if let Some(rest) = trimmed.strip_prefix(key) {
                        if let Some(n) = first_number(rest) {
                            usage.output_tokens = usage.output_tokens.max(n);
                            found = true;
                            break;
                        }
                    }
                }
            }
            CliKind::Aider => {
                // aider prints "Tokens: 1.2k sent, 345 received" per turn.
                if let Some(rest) = lower.split("tokens:").nth(1) {
                    if let Some(n) = first_number(rest) {
                        usage.input_tokens = usage.input_tokens.max(n);
                        found = true;
                    }
                    if lower.contains("received") {
                        if let Some(rpos) = lower.find("received") {
                            if let Some(n) = last_number(&lower[..rpos]) {
                                usage.output_tokens = usage.output_tokens.max(n);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    if found {
        Some(usage)
    } else {
        None
    }
}

/// First integer in a string, tolerating thousands separators and a
/// trailing "k" suffix (aider prints "1.2k").
fn first_number(s: &str) -> Option<u64> {
    let mut digits = String::new();
    let mut frac_digits = 0usize;
    let mut frac_seen = false;
    let mut started = false;
    let mut k_suffix = false;
    for c in s.trim_start_matches([':', '=']).chars() {
        match c {
            '0'..='9' => {
                started = true;
                digits.push(c);
                if frac_seen {
                    frac_digits += 1;
                }
            }
            ',' if started && !frac_seen => {}
            '.' if started && !frac_seen => frac_seen = true,
            'k' | 'K' if started => {
                k_suffix = true;
                break;
            }
            _ if !started => continue,
            _ => break,
        }
    }
    if !started {
        return None;
    }
    if frac_seen && frac_digits > 0 {
        let split = digits.len().saturating_sub(frac_digits);
        digits.insert(split, '.');
    }
    let v: f64 = digits.parse().ok()?;
    Some(if k_suffix {
        (v * 1000.0) as u64
    } else {
        v as u64
    })
}

/// Parse a line containing only one integer, allowing thousands separators.
fn standalone_number(s: &str) -> Option<u64> {
    let clean: String = s
        .trim()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != ',')
        .collect();
    (!clean.is_empty() && clean.chars().all(|c| c.is_ascii_digit()))
        .then(|| clean.parse().ok())
        .flatten()
}

/// Last integer embedded in a string (scanning backwards).
fn last_number(s: &str) -> Option<u64> {
    let chars: Vec<char> = s.chars().collect();
    let mut i = chars.len();
    while i > 0 {
        i -= 1;
        if chars[i].is_ascii_digit() {
            let mut start = i;
            while start > 0 && (chars[start - 1].is_ascii_digit() || chars[start - 1] == ',') {
                start -= 1;
            }
            let digits: String = chars[start..=i].iter().filter(|c| **c != ',').collect();
            if let Ok(n) = digits.parse() {
                return Some(n);
            }
        }
    }
    None
}

/// [`last_visible_line`] aware of the CLI producing the output: spinner
/// frames, box chrome and input echoes are skipped, response bullets
/// stripped — the preview shows real content instead of redraw noise.
pub fn last_visible_line_for(cli: CliKind, tail: &str) -> Option<String> {
    tail.lines()
        .rev()
        .map(strip_ansi)
        .map(|l| l.trim().to_string())
        .filter(|l| !is_tui_noise(cli, l) && !is_tui_input_echo(cli, l))
        .map(|l| {
            strip_response_bullet(cli, &l)
                .chars()
                .take(160)
                .collect::<String>()
        })
        .find(|l| !l.is_empty())
}

/// `CANVAS_RESULT: <summary>` from a child PTY — the delegation edge's
/// return value. ANSI-stripped first: real PTYs wrap output in escape
/// sequences (bracketed paste, colors), so a raw prefix match misses.
/// `\r` inside a line is a cursor return (prompt redraw before the real
/// output) — only the last segment is what the screen actually shows.
pub fn canvas_result_line(tail: &str) -> Option<String> {
    canvas_result_line_for(CliKind::Unknown, tail)
}

/// [`canvas_result_line`] aware of the CLI producing the output:
/// full-screen TUIs echo operator instructions inside their composer,
/// so echo lines and redraw noise never count as results, while the
/// CLI's response bullet (`⏺` for Claude, `•` for Codex) is stripped
/// before matching so bulleted results are found at all.
pub fn canvas_result_line_for(cli: CliKind, tail: &str) -> Option<String> {
    tail.lines()
        .rev()
        .find_map(|l| {
            // Check the last non-empty \r-segment BEFORE stripping:
            // strip_ansi drops carriage returns, which would fuse a redrawn
            // prompt with the real output. Only the final segment is what
            // the screen actually shows — a result overwritten by later
            // output on the same line doesn't count, while a CRLF-writing
            // child leaves \r\r\n and its empty tail must be skipped.
            let segments: Vec<String> = l
                .split('\r')
                .map(strip_ansi)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let visible = segments.last()?;
            if is_tui_noise(cli, visible) || is_tui_input_echo(cli, visible) {
                return None;
            }
            let content = strip_response_bullet(cli, visible);
            if let Some(result) = content.strip_prefix("CANVAS_RESULT:") {
                return Some(result.trim().to_string());
            }
            if let Some((prefix, result)) = content.split_once("CANVAS_RESULT:") {
                if prefix.trim_end().ends_with(['$', '#']) {
                    return Some(result.trim().to_string());
                }
                // Anything else leading into the marker is prose discussing
                // it, not the result — the child is instructed to print the
                // marker at the start of a line.
            }
            if visible.ends_with(['$', '#']) {
                let previous = segments.iter().rev().nth(1)?;
                let (prefix, result) = previous.split_once("CANVAS_RESULT:")?;
                if prefix.trim_end().ends_with(['$', '#']) {
                    return Some(result.trim().to_string());
                }
            }

            None
        })
        .filter(|s| !s.is_empty())
}

/// Destructive patterns gated on `supervised` agents: if the operator
/// (or a script via `pty_input`) sends a command line containing one of
/// these, the daemon holds it and asks for explicit approval instead of
/// writing it to the PTY. Supervised means supervised.
const SENSITIVE_PATTERNS: &[&str] = &[
    "rm -rf",
    "rm -fr",
    "rm -r ",
    "sudo ",
    "su -",
    "git push -f",
    "git push --force",
    "git reset --hard",
    "git clean -f",
    "drop table",
    "drop database",
    "truncate table",
    "mkfs",
    "dd if=",
    "> /dev/",
    "chmod -r",
    "chown -r",
    "kill -9",
    "pkill -9",
    "killall",
    "npm publish",
    "cargo publish",
    "gh release",
    "shutdown",
    "reboot",
    ":(){ :|:& };:",
];

/// Returns the offending line (trimmed, ≤160 chars) when a PTY-input
/// payload contains a gated command, else `None`.
pub fn sensitive_line(payload: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(payload);
    let clean = strip_ansi(&text);
    for line in clean.lines() {
        let l = line.trim().to_lowercase();
        if l.len() < 3 {
            continue;
        }
        if SENSITIVE_PATTERNS.iter().any(|p| l.contains(p)) {
            return Some(l.chars().take(160).collect());
        }
    }
    None
}

pub fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            match chars.peek() {
                Some(&'[') => {
                    // CSI: ESC [ params…final-byte.
                    chars.next();
                    while let Some(&p) = chars.peek() {
                        chars.next();
                        if p.is_ascii_alphabetic() || p == '@' {
                            break;
                        }
                    }
                }
                Some(&']') => {
                    // OSC: ESC ] … BEL or ESC \ terminator.
                    chars.next();
                    let mut prev = '\0';
                    while let Some(&p) = chars.peek() {
                        chars.next();
                        if p == '\u{7}' || (prev == '\u{1b}' && p == '\\') {
                            break;
                        }
                        prev = p;
                    }
                }
                _ => {
                    chars.next();
                }
            }
        } else if c != '\r' && c != '\u{7}' {
            out.push(c);
        }
    }
    out
}

/// Paths with uncommitted changes in a worktree — parsed from
/// `git status --porcelain` (handles `??` and `old -> new` renames).
/// `-uall` expands untracked directories into their files — otherwise a
/// new dir counts as one entry and hides what the child actually wrote.
pub fn dirty_entries(worktree: &Path) -> Vec<crate::git::DirtyPath> {
    let Ok(mut command) = crate::git::command() else {
        return Vec::new();
    };
    let Ok(out) = command
        .args(["status", "--porcelain=v1", "-z", "--untracked-files=all"])
        .current_dir(worktree)
        .output()
    else {
        return Vec::new();
    };
    crate::git::parse_porcelain_v1_z(&String::from_utf8_lossy(&out.stdout))
        .into_iter()
        .map(crate::git::DirtyPath::from)
        .take(200)
        .collect()
}

pub fn dirty_files(worktree: &Path) -> Vec<String> {
    dirty_entries(worktree)
        .into_iter()
        .map(|entry| entry.path)
        .collect()
}

/// Unified diff of uncommitted work in a worktree — what the delegation
/// edge actually produced. Includes untracked files via `git add -N` so
/// new files show up; capped so a huge diff can't flood the socket.
pub fn dirty_diff(worktree: &Path) -> String {
    let Ok(mut add) = crate::git::command() else {
        return String::new();
    };
    // Intent-to-add makes `git diff` cover untracked files too.
    let _ = add.args(["add", "-N", "."]).current_dir(worktree).output();
    let Ok(mut command) = crate::git::command() else {
        return String::new();
    };
    let Ok(out) = command
        .args(["diff", "--no-color", "--no-ext-diff", "HEAD"])
        .current_dir(worktree)
        .output()
    else {
        return String::new();
    };
    let text = String::from_utf8_lossy(&out.stdout);
    const CAP: usize = 96_000;
    if text.len() > CAP {
        let mut cut = text[..CAP].to_string();
        cut.push_str("\n… diff truncated\n");
        cut
    } else {
        text.into_owned()
    }
}

/// Files with uncommitted changes in a worktree — the node's "files
/// changed" badge. Untracked files count too (`??` lines).
pub fn dirty_file_count(worktree: &Path) -> u32 {
    dirty_files(worktree).len() as u32
}

/// Current branch of the agent's worktree (`canvas/<name>-<id>`) — the
/// node's branch badge; empty string when git can't answer.
pub fn worktree_branch(worktree: &Path) -> String {
    crate::git::command()
        .ok()
        .and_then(|mut command| {
            command
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .current_dir(worktree)
                .output()
                .ok()
        })
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty() && s != "HEAD")
        .unwrap_or_default()
}

fn uuid_like() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_string()
}

/// Allocate the same agent identity shape used by [`AgentManager::spawn`].
/// Spawn orchestration uses this when durable provider metadata must be
/// registered before an asynchronous structured runtime can start.
#[doc(hidden)]
pub fn new_agent_id() -> String {
    uuid_like()
}

/// Env var that points a CLI at a per-account config dir, so two
/// accounts of the same CLI keep separate auth. `None` = the CLI has no
/// documented config-dir override.
pub fn account_env_key(cli: &str) -> Option<&'static str> {
    match cli {
        c if c.contains("codex") => Some("CODEX_HOME"),
        c if c.contains("claude") => Some("CLAUDE_CONFIG_DIR"),
        c if c.contains("gemini") => Some("GEMINI_CLI_HOME"),
        _ => None,
    }
}

/// Detect a shell startup failure at the launch `exec` boundary. Ordinary
/// command-not-found output later in an interactive CLI is not a startup
/// failure and must not rewrite execution history.
pub fn shell_startup_failure(output: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(output);
    let failure = text.lines().rev().find(|line| {
        let line = line.trim().to_ascii_lowercase();
        (line.contains("exec:")
            && (line.contains(": not found")
                || line.contains("no such file or directory")
                || line.contains("cannot execute")))
            || line.contains("is not recognized as an internal or external command")
    })?;
    let detail = failure
        .chars()
        .filter(|ch| !ch.is_control())
        .take(200)
        .collect::<String>();
    Some(format!(
        "Agent failed to start: {detail}. Check that the selected CLI is installed and available on PATH."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pause_resume_reports_platform_limit_only_for_live_windows_agents() {
        assert_eq!(
            pause_resume_support_error(true, true),
            Some("Pause and resume are not supported on Windows")
        );
        assert_eq!(pause_resume_support_error(true, false), None);
        assert_eq!(pause_resume_support_error(false, true), None);
    }

    #[test]
    fn registered_path_entry_is_prepended_after_the_exe_dir() {
        let extra = PathBuf::from("/tmp/canvas-test-shim-dir");
        let path = path_with_exe_dir(std::slice::from_ref(&extra)).unwrap();
        let entries: Vec<PathBuf> = std::env::split_paths(&path).collect();
        let exe_dir = std::env::current_exe()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        assert_eq!(entries[0], exe_dir);
        assert_eq!(entries[1], extra);
    }

    #[cfg(unix)]
    #[test]
    fn unix_shell_script_reapplies_control_path_after_login_profiles() {
        let script = unix_shell_script("claude --help");
        let export = "export PATH=\"$CANVAS_PATH_PREPEND:$PATH\"";
        assert!(script.contains(export), "{script}");
        assert!(script.find(export).unwrap() < script.find("exec claude").unwrap());
    }

    #[test]
    fn scrollback_rejects_path_like_agent_ids() {
        let manager = AgentManager::new();
        assert!(manager.scrollback("../../outside").is_none());
        assert!(manager.scrollback("..").is_none());
        assert!(manager.scrollback("a/b").is_none());
        assert!(manager.scrollback("").is_none());
    }

    #[test]
    fn canvas_result_survives_pty_escapes() {
        // Real PTYs wrap output: bracketed-paste end + \r precede the line.
        let tail =
            "$ echo 'CANVAS_RESULT: shipped it'\r\n\u{1b}[?2004l\rCANVAS_RESULT: shipped it\r\n$ ";
        assert_eq!(canvas_result_line(tail).as_deref(), Some("shipped it"));
        // A real shell prints its prompt, then \r-overwrites with output —
        // the visible line is only what follows the last carriage return.
        let tail = "user@box:~/repo$ \u{1b}[?2004l\rCANVAS_RESULT: shipped it\r\nuser@box:~/repo$ ";
        assert_eq!(canvas_result_line(tail).as_deref(), Some("shipped it"));
        // A child that writes CRLF gets its LF expanded again by the PTY
        // (\r\r\n on the wire): the empty last segment must not hide it.
        let tail = "user@box:~/repo$ \rCANVAS_RESULT: shipped it\r\r\nuser@box:~/repo$ ";
        assert_eq!(canvas_result_line(tail).as_deref(), Some("shipped it"));
        // Result-looking text overwritten by later output on the same
        // line is not a result — the screen no longer shows it.
        assert_eq!(
            canvas_result_line("x \rCANVAS_RESULT: stale\rnext output"),
            None
        );
        assert_eq!(
            canvas_result_line("bash-3.2$ CANVAS_RESULT: shipped it\rbash-3.2$ "),
            Some("shipped it".to_string())
        );
        let macos_bash_tail = concat!(
            "\r\nThe default interactive shell is now zsh.\r\n",
            "To update your account to use zsh.\r\n",
            "\u{1b}[?1034hbash-3.2$ CANVAS_RESULT: shipped it\r\n",
            "bash-3.2$ "
        );
        assert_eq!(
            canvas_result_line(macos_bash_tail).as_deref(),
            Some("shipped it")
        );
        assert_eq!(canvas_result_line("$ echo hi\r\nhi\r\n$ "), None);
    }

    #[test]
    fn sensitive_input_is_detected_through_escapes() {
        assert_eq!(
            sensitive_line(b"rm -rf ~/work\r").as_deref(),
            Some("rm -rf ~/work")
        );
        assert!(sensitive_line(b"sudo apt install x\n").is_some());
        assert!(sensitive_line(b"git push --force origin main\n").is_some());
        assert!(sensitive_line(b"ls -la\n").is_none());
        assert!(sensitive_line(b"git push origin feature\n").is_none());
        // ANSI-wrapped input still matches (real PTYs interleave escapes).
        assert!(sensitive_line("\u{1b}[?2004lrm -rf x\r".as_bytes()).is_some());
    }

    #[test]
    fn cli_kind_detection_covers_dex_clis_and_wrappers() {
        assert_eq!(CliKind::from_command("claude"), CliKind::Claude);
        assert_eq!(
            CliKind::from_command("claude --model opus"),
            CliKind::Claude
        );
        assert_eq!(CliKind::from_command("codex"), CliKind::Codex);
        assert_eq!(CliKind::from_command("gemini"), CliKind::Gemini);
        assert_eq!(
            CliKind::from_command("aider --model sonnet"),
            CliKind::Aider
        );
        assert_eq!(CliKind::from_command("bash"), CliKind::Bash);
        assert_eq!(CliKind::from_command("zsh -l"), CliKind::Bash);
        // Paths, wrappers, env prefixes and Windows suffixes.
        assert_eq!(
            CliKind::from_command("/usr/local/bin/claude"),
            CliKind::Claude
        );
        assert_eq!(
            CliKind::from_command("npx -y @anthropic-ai/claude-code"),
            CliKind::Claude
        );
        assert_eq!(CliKind::from_command("npx claude"), CliKind::Claude);
        assert_eq!(CliKind::from_command("bunx codex"), CliKind::Codex);
        assert_eq!(
            CliKind::from_command("ANTHROPIC_API_KEY=x claude"),
            CliKind::Claude
        );
        assert_eq!(
            CliKind::from_command("C:\\tools\\codex.exe"),
            CliKind::Codex
        );
        assert_eq!(CliKind::from_command("CLAUDE.EXE"), CliKind::Claude);
        // Quoted binary paths (spaces in the install location).
        assert_eq!(
            CliKind::from_command("\"/opt/homebrew/bin/claude\" --model opus"),
            CliKind::Claude
        );
        assert_eq!(
            CliKind::from_command("'C:\\Program Files\\codex\\codex.exe'"),
            CliKind::Codex
        );
        // Unknown commands keep the generic parser.
        assert_eq!(CliKind::from_command("python3 agent.py"), CliKind::Unknown);
        assert_eq!(CliKind::from_command(""), CliKind::Unknown);
    }

    #[test]
    fn usage_for_parses_only_cli_emitted_counts() {
        // Codex status line.
        let u = usage_for(CliKind::Codex, "working...\ntokens used: 12,345\nmore").unwrap();
        assert_eq!(u.output_tokens, 12345);
        assert_eq!(u.input_tokens, 0);
        let u = usage_for(CliKind::Codex, "tokens used\n12,345").unwrap();
        assert_eq!(u.output_tokens, 12345);
        let u = usage_for(CliKind::Codex, "tokens used\n12\u{202f}345").unwrap();
        assert_eq!(u.output_tokens, 12345);
        assert!(usage_for(CliKind::Codex, "tokens used\nThe script writes 500 rows").is_none());
        let u = usage_for(
            CliKind::Codex,
            "Token usage: total=999 input=321 output=678",
        )
        .unwrap();
        assert_eq!(u.input_tokens, 321);
        assert_eq!(u.output_tokens, 678);
        // Gemini stats lines.
        let u = usage_for(CliKind::Gemini, "Input Tokens 1,204\nOutput Tokens 87").unwrap();
        assert_eq!(u.input_tokens, 1204);
        assert_eq!(u.output_tokens, 87);
        let u = usage_for(
            CliKind::Gemini,
            "Model: gemini-pro\n  Input: 2,048\n  Output: 96",
        )
        .unwrap();
        assert_eq!(u.input_tokens, 2048);
        assert_eq!(u.output_tokens, 96);
        assert!(usage_for(CliKind::Gemini, "The script writes 500 output rows").is_none());
        // Aider per-turn line with k suffixes.
        let u = usage_for(CliKind::Aider, "Tokens: 1.2k sent, 345 received.").unwrap();
        assert_eq!(u.input_tokens, 1200);
        assert_eq!(u.output_tokens, 345);
        // JSON usage markers win regardless of CLI.
        let json = r#"{"type":"result","usage":{"input_tokens":500,"output_tokens":42}}"#;
        let u = usage_for(CliKind::Claude, json).unwrap();
        assert_eq!(u.input_tokens, 500);
        assert_eq!(u.output_tokens, 42);
        // ANSI-wrapped output still parses.
        let u = usage_for(CliKind::Codex, "\u{1b}[32mtokens used: 9,001\u{1b}[0m").unwrap();
        assert_eq!(u.output_tokens, 9001);
        // CLIs that emit nothing parseable degrade to None, never a guess.
        assert!(usage_for(CliKind::Claude, "some ordinary output\n").is_none());
        assert!(usage_for(CliKind::Opencode, "hello\n").is_none());
        assert!(usage_for(CliKind::Bash, "").is_none());
    }

    #[test]
    fn claude_spinner_and_chrome_are_not_preview_content() {
        // Realistic Claude Code redraw: composer box, braille spinner with
        // the interrupt hint, then an assistant bullet above it.
        let tail = concat!(
            "\u{1b}[38;5;245m\u{23fa} Drafting the patch now\u{1b}[0m\r\n",
            "\u{280b} Thinking… (esc to interrupt)\r\n",
            "\u{256d}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{256e}\r\n",
            "\u{2502} > \u{2502}\r\n",
            "\u{2570}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{256f}",
        );
        assert_eq!(
            last_visible_line_for(CliKind::Claude, tail).as_deref(),
            Some("Drafting the patch now")
        );
        // The generic scan keeps the old behavior for unknown CLIs.
        assert_eq!(
            last_visible_line(tail),
            last_visible_line_for(CliKind::Unknown, tail)
        );
    }

    #[test]
    fn codex_status_row_is_not_preview_content() {
        // Verbatim format from codex-rs/tui/src/status_indicator_widget.rs:
        // `Working (3s • esc to interrupt)` behind a braille frame.
        let tail = concat!(
            "\u{2022} Edited crates/canvasd/src/agent.rs\r\n",
            "\u{280b} Working (3s \u{2022} esc to interrupt)",
        );
        assert_eq!(
            last_visible_line_for(CliKind::Codex, tail).as_deref(),
            Some("Edited crates/canvasd/src/agent.rs")
        );
    }

    #[test]
    fn gemini_cancel_hint_is_not_preview_content() {
        let tail = "Here is the summary you asked for.\r\n\u{2819} Thinking... (esc to cancel, 4s)";
        assert_eq!(
            last_visible_line_for(CliKind::Gemini, tail).as_deref(),
            Some("Here is the summary you asked for.")
        );
    }

    #[test]
    fn claude_result_behind_response_bullet_is_found() {
        // Claude Code prints assistant output behind the ⏺ bullet.
        let tail = "\u{23fa} CANVAS_RESULT: shipped the fix\r\n\u{256d}\u{2500}\u{2500}\u{256e}\r\n\u{2570}\u{2500}\u{2500}\u{256f}";
        assert_eq!(
            canvas_result_line_for(CliKind::Claude, tail).as_deref(),
            Some("shipped the fix")
        );
        // Prose discussing the marker is not a result: the child prints
        // it at the start of a line, so a bullet leading with other text
        // must not close the delegation early.
        let tail = "\u{23fa} All done — CANVAS_RESULT: shipped the fix";
        assert_eq!(canvas_result_line_for(CliKind::Claude, tail), None);
        let tail = "\u{23fa} I will print CANVAS_RESULT: when finished";
        assert_eq!(canvas_result_line_for(CliKind::Claude, tail), None);
    }

    #[test]
    fn codex_result_behind_bullet_is_found() {
        let tail = "\u{2022} CANVAS_RESULT: migrated the parser\r\n";
        assert_eq!(
            canvas_result_line_for(CliKind::Codex, tail).as_deref(),
            Some("migrated the parser")
        );
    }

    #[test]
    fn tui_input_echo_never_counts_as_result() {
        // The delegation instructions echo inside the Claude composer —
        // the marker there is operator input, not the child's result.
        let tail = concat!(
            "\u{2502} > print CANVAS_RESULT: done when finished \u{2502}\r\n",
            "\u{280b} Thinking… (esc to interrupt)",
        );
        assert_eq!(canvas_result_line_for(CliKind::Claude, tail), None);
        // Submitted-input echoes carry the prompt glyph.
        assert_eq!(
            canvas_result_line_for(CliKind::Gemini, "> echo CANVAS_RESULT: fake"),
            None
        );
    }

    #[test]
    fn result_mentioning_interrupt_hint_still_scans() {
        // The summary text itself may mention the hint verbatim — a real
        // result line is never noise.
        let tail = "\u{23fa} CANVAS_RESULT: fixed esc to interrupt handling\r\n";
        assert_eq!(
            canvas_result_line_for(CliKind::Claude, tail).as_deref(),
            Some("fixed esc to interrupt handling")
        );
    }

    #[test]
    fn spinner_frames_never_count_as_result() {
        let tail = "\u{280b} Working (7s \u{2022} esc to interrupt)";
        assert_eq!(canvas_result_line_for(CliKind::Codex, tail), None);
    }

    #[test]
    fn aider_and_bash_keep_generic_result_scanning() {
        // Aider is line-oriented: no TUI chrome, plain output lines scan
        // exactly as before.
        let tail = "Tokens: 12k sent, 430 received.\r\nCANVAS_RESULT: added the tests\r\n";
        assert_eq!(
            canvas_result_line_for(CliKind::Aider, tail).as_deref(),
            Some("added the tests")
        );
        assert_eq!(
            canvas_result_line_for(CliKind::Bash, "$ echo hi\r\nhi\r\n$ "),
            None
        );
        // Unknown CLIs behave identically to the generic entry point.
        let tail = "noise\r\nCANVAS_RESULT: done\r\n";
        assert_eq!(
            canvas_result_line_for(CliKind::Unknown, tail),
            canvas_result_line(tail)
        );
    }

    #[test]
    fn ansi_stripping_yields_last_visible_line() {
        let tail = "\u{1b}[32mok\u{1b}[0m\r\n\u{1b}[1mworking…\u{1b}[0m\n";
        assert_eq!(last_visible_line(tail).as_deref(), Some("working…"));
    }

    #[test]
    fn waiting_prompt_detection_handles_cli_glyphs_and_pty_redraws() {
        assert!(looks_like_waiting_prompt("\u{1b}[32m❯\u{1b}[0m "));
        assert!(looks_like_waiting_prompt("\u{1b}[34m›\u{1b}[0m "));
        assert!(looks_like_waiting_prompt("user@box:~/repo$ "));
        assert!(looks_like_waiting_prompt(
            "working…\r\u{1b}[33mAllow this action?\u{1b}[0m "
        ));
        assert!(looks_like_waiting_prompt("Continue? [Y/n]"));
        assert!(!looks_like_waiting_prompt(
            "The agent will allow this when ready"
        ));
        assert!(!looks_like_waiting_prompt("Implemented approval handling."));
        assert!(!looks_like_waiting_prompt("working…"));
    }

    #[test]
    fn rejects_unsafe_cwd() {
        assert!(sanitize_relpath("../etc").is_err());
        assert!(sanitize_relpath("/tmp").is_err());
        assert!(sanitize_relpath("a/../b").is_err());
        assert!(sanitize_relpath("src/lib").is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn respawn_reuses_id_and_replays_transcript() {
        let dir = git_temp_root();
        let transcripts = dir.join("transcripts");
        std::fs::create_dir_all(&transcripts).unwrap();
        // An existing registered worktree dir is reused as-is — no `git worktree add`.
        let id = "agent-respawn01";
        let worktree = dir.join(".canvas-worktrees").join(id);
        assert!(git(&["init"], &dir).status.success());
        ensure_initial_commit(&dir);
        assert!(git(
            &[
                "worktree",
                "add",
                "-b",
                "preexisting-respawn",
                worktree.to_str().unwrap(),
                "HEAD",
            ],
            &dir,
        )
        .status
        .success());
        std::fs::write(
            transcripts.join(format!("{id}.bin")),
            b"old session output\r\n",
        )
        .unwrap();

        let manager = AgentManager::new();
        manager.set_transcript_dir(transcripts.clone());
        let (out_tx, _out_rx) = mpsc::channel(1024);
        let (exit_tx, _exit_rx) = mpsc::unbounded_channel();
        manager
            .spawn_with_id(
                id,
                "respawned",
                "sleep 30",
                ".",
                &dir,
                "supervised",
                out_tx,
                exit_tx,
                &[],
            )
            .unwrap();
        // Same id is live again, in the same worktree.
        assert!(manager.statuses().iter().any(|(a, _)| a == id));
        assert_eq!(manager.worktree(id).as_deref(), Some(worktree.as_path()));
        // The new tail is empty, so scrollback falls back to the saved
        // transcript — reconnects still get the earlier session.
        assert!(manager
            .scrollback(id)
            .map(|b| b.starts_with(b"old session output"))
            .unwrap_or(false));
        // A live id cannot be respawned a second time.
        let (out_tx, _out_rx) = mpsc::channel(1024);
        let (exit_tx, _exit_rx) = mpsc::unbounded_channel();
        assert!(manager
            .spawn_with_id(
                id,
                "again",
                "echo nope",
                ".",
                &dir,
                "supervised",
                out_tx,
                exit_tx,
                &[]
            )
            .is_err());
        manager.kill(id).unwrap();
    }

    fn git_temp_root() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "canvas-agent-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn initialized_git_root() -> PathBuf {
        let dir = git_temp_root();
        assert!(git(&["init"], &dir).status.success());
        ensure_initial_commit(&dir);
        dir
    }

    fn git(args: &[&str], cwd: &Path) -> std::process::Output {
        std::process::Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap()
    }

    fn head_resolves(repo: &Path) -> bool {
        git(&["rev-parse", "--verify", "HEAD"], repo)
            .status
            .success()
    }

    #[test]
    fn worktree_bootstraps_commitless_repo() {
        // The first-run ~/Canvas failure: `git init` happened but no commit
        // exists, so HEAD is unborn and plain `git worktree add … HEAD` dies.
        let repo = git_temp_root();
        assert!(git(&["init"], &repo).status.success());
        assert!(!head_resolves(&repo));

        let wt = ensure_worktree(&repo, "testagent01", "Terminal").unwrap();
        assert!(wt.exists());
        assert!(head_resolves(&repo));
        // Exactly one commit — the empty bootstrap — and the worktree branch
        // forked off it.
        let log = git(&["log", "--oneline"], &repo);
        assert_eq!(String::from_utf8_lossy(&log.stdout).lines().count(), 1);
        let branch = git(&["rev-parse", "--abbrev-ref", "HEAD"], &wt);
        assert_eq!(
            String::from_utf8_lossy(&branch.stdout).trim(),
            "canvas/Terminal-testagent01"
        );
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[test]
    fn task_base_uses_existing_branch_without_changing_checkout() {
        let repo = git_temp_root();
        assert!(git(&["init"], &repo).status.success());
        ensure_initial_commit(&repo);
        assert!(git(&["branch", "topic/review"], &repo).status.success());
        std::fs::write(repo.join("only-head"), "local").unwrap();
        assert!(git(&["add", "only-head"], &repo).status.success());
        assert!(git(
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.org",
                "commit",
                "-m",
                "head"
            ],
            &repo
        )
        .status
        .success());
        let manager = AgentManager::new();
        for invalid in [
            "--help",
            "HEAD~1",
            "refs/heads/missing",
            "refs/heads/topic/review^",
        ] {
            assert!(manager.prepare_task_base(&repo, "draft", invalid).is_err());
        }
        let prepared = manager
            .prepare_task_base(&repo, "draft", "refs/heads/topic/review")
            .unwrap();
        assert!(!prepared.path.join("only-head").exists());
        assert!(repo.join("only-head").exists());
        assert!(worktree_branch(&prepared.path).starts_with("canvas/draft-"));
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[test]
    fn worktree_branch_sanitizes_display_names_with_spaces() {
        let repo = git_temp_root();
        assert!(git(&["init"], &repo).status.success());
        let wt = ensure_worktree(&repo, "testagent02", "amp fork").unwrap();
        let branch = git(&["rev-parse", "--abbrev-ref", "HEAD"], &wt);
        assert_eq!(
            String::from_utf8_lossy(&branch.stdout).trim(),
            "canvas/amp-fork-testagent02"
        );
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[test]
    fn bootstrap_leaves_staged_operator_files_out_of_the_empty_commit() {
        let repo = git_temp_root();
        assert!(git(&["init"], &repo).status.success());
        std::fs::write(repo.join("operator.txt"), "do not adopt").unwrap();
        assert!(git(&["add", "operator.txt"], &repo).status.success());

        ensure_initial_commit(&repo);

        let show = git(&["show", "--name-only", "--format=", "HEAD"], &repo);
        assert!(!String::from_utf8_lossy(&show.stdout).contains("operator.txt"));
        let status = git(&["status", "--short"], &repo);
        assert!(String::from_utf8_lossy(&status.stdout).contains("A  operator.txt"));
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[test]
    fn existing_plain_directory_is_not_accepted_as_a_worktree() {
        let repo = git_temp_root();
        assert!(git(&["init"], &repo).status.success());
        ensure_initial_commit(&repo);
        let path = repo.join(".canvas-worktrees").join("testagent03");
        std::fs::create_dir_all(&path).unwrap();

        let error = ensure_worktree(&repo, "testagent03", "Terminal").unwrap_err();
        assert!(error
            .to_string()
            .contains("existing agent worktree path is invalid"));
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn existing_symlink_is_not_accepted_as_a_worktree() {
        let repo = git_temp_root();
        assert!(git(&["init"], &repo).status.success());
        ensure_initial_commit(&repo);
        let outside = git_temp_root();
        let path = repo.join(".canvas-worktrees").join("testagent04");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&outside, &path).unwrap();

        let error = ensure_worktree(&repo, "testagent04", "Terminal").unwrap_err();
        assert!(error.to_string().contains("must not be a symlink"));
        std::fs::remove_dir_all(&repo).unwrap();
        std::fs::remove_dir_all(&outside).unwrap();
    }

    #[test]
    fn cleanup_preserves_ignored_files() {
        let repo = initialized_git_root();
        let wt = ensure_worktree(&repo, "testagent05", "Terminal").unwrap();
        std::fs::write(repo.join(".git/info/exclude"), "ignored.log\n").unwrap();
        std::fs::write(wt.join("ignored.log"), "keep me").unwrap();

        assert_eq!(
            cleanup_agent_worktree(&repo, "testagent05").unwrap(),
            WorktreeCleanup::KeptDirty
        );
        assert!(wt.join("ignored.log").exists());
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[test]
    fn cleanup_preserves_unreferenced_detached_head() {
        let repo = initialized_git_root();
        let wt = ensure_worktree(&repo, "testagent06", "Terminal").unwrap();
        std::fs::write(wt.join("detached.txt"), "unique work").unwrap();
        assert!(git(&["add", "detached.txt"], &wt).status.success());
        assert!(git(
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.org",
                "commit",
                "-qm",
                "detached work"
            ],
            &wt
        )
        .status
        .success());
        let branch = git(&["branch", "--show-current"], &wt);
        let branch = String::from_utf8_lossy(&branch.stdout).trim().to_string();
        assert!(git(&["checkout", "--detach", "HEAD"], &wt).status.success());
        assert!(git(&["branch", "-D", &branch], &repo).status.success());

        assert_eq!(
            cleanup_agent_worktree(&repo, "testagent06").unwrap(),
            WorktreeCleanup::KeptDirty
        );
        assert!(wt.join("detached.txt").exists());
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[test]
    fn bootstrap_does_not_add_commits_to_a_committed_repo() {
        let repo = git_temp_root();
        assert!(git(&["init"], &repo).status.success());
        ensure_initial_commit(&repo);
        assert!(head_resolves(&repo));
        // Second run is a no-op — one commit total, not one per spawn.
        ensure_initial_commit(&repo);
        let log = git(&["log", "--oneline"], &repo);
        assert_eq!(String::from_utf8_lossy(&log.stdout).lines().count(), 1);
        std::fs::remove_dir_all(&repo).unwrap();
    }

    /// Spawn a throwaway `cat` agent against a temp git repo. The receivers
    /// are returned and must outlive the test: dropping them kills the
    /// reader thread (its send fails), the kernel output buffer fills and
    /// the child stalls mid-echo — exactly what production avoids by holding
    /// them in the daemon event loop.
    #[cfg(unix)]
    #[allow(clippy::type_complexity)]
    fn spawn_cat(
        mgr: &AgentManager,
        repo: &Path,
    ) -> (
        AgentId,
        mpsc::Receiver<(AgentId, Vec<u8>)>,
        mpsc::UnboundedReceiver<AgentId>,
    ) {
        let (out_tx, out_rx) = mpsc::channel(1024);
        let (exit_tx, exit_rx) = mpsc::unbounded_channel();
        let id = mgr
            .spawn("Terminal", "cat", ".", repo, "full", out_tx, exit_tx, &[])
            .unwrap();
        (id, out_rx, exit_rx)
    }

    #[cfg(unix)]
    #[test]
    fn kill_terminates_descendants_in_the_pty_process_group() {
        use std::time::{Duration, Instant};

        let repo = git_temp_root();
        assert!(git(&["init"], &repo).status.success());
        let pid_file = repo.join("descendant.pid");
        let command = format!(
            "sh -c 'trap \"\" HUP; sleep 60 & echo $! > \"{0}.tmp\" && mv \"{0}.tmp\" \"{0}\"; wait'",
            pid_file.display()
        );
        let mgr = AgentManager::new();
        let (out_tx, out_rx) = mpsc::channel(1024);
        let (exit_tx, exit_rx) = mpsc::unbounded_channel();
        let id = mgr
            .spawn(
                "Kill-tree",
                &command,
                ".",
                &repo,
                "full",
                out_tx,
                exit_tx,
                &[],
            )
            .unwrap();
        let _keep_receivers_alive = (out_rx, exit_rx);

        let deadline = Instant::now() + Duration::from_secs(5);
        while !pid_file.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(25));
        }
        let child_pid: i32 = std::fs::read_to_string(&pid_file)
            .expect("agent should write descendant PID")
            .trim()
            .parse()
            .unwrap();

        mgr.kill(&id).unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let status = std::process::Command::new("ps")
                .args(["-o", "stat=", "-p", &child_pid.to_string()])
                .output()
                .unwrap();
            let state = String::from_utf8_lossy(&status.stdout).trim().to_string();
            if state.is_empty() || state.starts_with('Z') {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "descendant {child_pid} still alive: {state}"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn dropping_agent_manager_terminates_descendants_in_the_pty_process_group() {
        use std::time::{Duration, Instant};

        let repo = git_temp_root();
        assert!(git(&["init"], &repo).status.success());
        let pid_file = repo.join("descendant.pid");
        let command = format!(
            "sh -c 'trap \"\" HUP; sleep 60 & echo $! > \"{0}.tmp\" && mv \"{0}.tmp\" \"{0}\"; wait'",
            pid_file.display()
        );
        let mgr = AgentManager::new();
        let (out_tx, out_rx) = mpsc::channel(1024);
        let (exit_tx, exit_rx) = mpsc::unbounded_channel();
        mgr.spawn(
            "Drop-tree",
            &command,
            ".",
            &repo,
            "full",
            out_tx,
            exit_tx,
            &[],
        )
        .unwrap();
        let _keep_receivers_alive = (out_rx, exit_rx);

        let deadline = Instant::now() + Duration::from_secs(5);
        while !pid_file.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(25));
        }
        let child_pid: i32 = std::fs::read_to_string(&pid_file)
            .expect("agent should write descendant PID")
            .trim()
            .parse()
            .unwrap();

        drop(mgr);

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let status = std::process::Command::new("ps")
                .args(["-o", "stat=", "-p", &child_pid.to_string()])
                .output()
                .unwrap();
            let state = String::from_utf8_lossy(&status.stdout).trim().to_string();
            if state.is_empty() || state.starts_with('Z') {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "descendant {child_pid} still alive after manager drop: {state}"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn kill_terminates_descendants_on_windows() {
        use std::time::{Duration, Instant};

        let repo = git_temp_root();
        assert!(git(&["init"], &repo).status.success());
        let pid_file = repo.join("descendant.pid");
        let script = repo.join("spawn-child.ps1");
        std::fs::write(
            &script,
            "$child = Start-Process -FilePath $env:ComSpec -ArgumentList '/c','ping -t 127.0.0.1 > nul' -PassThru; Set-Content -Path $env:CANVAS_TEST_CHILD_PID -Value $child.Id; while ($true) { Start-Sleep -Seconds 1 }",
        )
        .unwrap();
        let command = format!(
            "powershell.exe -NoProfile -ExecutionPolicy Bypass -File \"{}\"",
            script.display()
        );
        let mgr = AgentManager::new();
        let (out_tx, out_rx) = mpsc::channel(1024);
        let (exit_tx, exit_rx) = mpsc::unbounded_channel();
        let id = mgr
            .spawn_with_id(
                "windows-kill-tree-test",
                "Kill-tree",
                &command,
                ".",
                &repo,
                "full",
                out_tx,
                exit_tx,
                &[(
                    "CANVAS_TEST_CHILD_PID".into(),
                    pid_file.to_string_lossy().into_owned(),
                )],
            )
            .unwrap();
        let _keep_receivers_alive = (out_rx, exit_rx);

        let deadline = Instant::now() + Duration::from_secs(15);
        while !pid_file.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        let child_pid = std::fs::read_to_string(&pid_file)
            .expect("agent should write descendant PID")
            .trim()
            .to_string();
        mgr.kill(&id).unwrap();

        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let output = std::process::Command::new("tasklist.exe")
                .args(["/FI", &format!("PID eq {child_pid}"), "/FO", "CSV", "/NH"])
                .output()
                .unwrap();
            let listing = String::from_utf8_lossy(&output.stdout);
            if !listing.contains(&format!("\"{child_pid}\"")) {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "descendant {child_pid} still running"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn large_write_never_blocks_resume() {
        use std::time::{Duration, Instant};

        let repo = git_temp_root();
        assert!(git(&["init"], &repo).status.success());
        let mgr = AgentManager::new();
        // Receivers stay alive for the whole test (unbounded sends never
        // need polling) — dropping them would kill the reader thread.
        let (id, out_rx, exit_rx) = spawn_cat(&mgr, &repo);
        // Let `cat` exec and block on stdin before we freeze it.
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(mgr.suspend_many(std::slice::from_ref(&id)).unwrap(), 1);

        // 256 KiB is far beyond the kernel PTY input buffer (~4-64 KiB), so
        // a direct write_all would stall until the child drains — and the
        // child is SIGSTOPped. Run the write on a side thread so a blocking
        // implementation is observed as "not finished", not a hung test.
        // Canonical-mode PTYs cap a single input line at 4096 bytes, so the
        // payload is line-shaped (as any real paste is): 100-byte lines.
        let marker = b"EOMARKER-canvas-82";
        let mut payload = Vec::new();
        while payload.len() < 256 * 1024 {
            payload.extend_from_slice(&[b'x'; 99]);
            payload.push(b'\n');
        }
        payload.extend_from_slice(marker);
        payload.push(b'\n');

        let write_done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        // Scoped threads borrow the manager directly — no unsafe, and the
        // scope join at the end guarantees the writer thread is done before
        // the manager drops.
        std::thread::scope(|scope| {
            let write_done2 = write_done.clone();
            let id2 = id.clone();
            let payload2 = payload.clone();
            let mgr_ref = &mgr;
            scope.spawn(move || {
                mgr_ref.write(&id2, &payload2).unwrap();
                write_done2.store(true, std::sync::atomic::Ordering::SeqCst);
            });

            std::thread::sleep(Duration::from_secs(2));
            assert!(
                write_done.load(std::sync::atomic::Ordering::SeqCst),
                "write() must return immediately even with a stopped child — \
                 before the fix it blocked inside write_all holding the map lock"
            );

            // The exact deadlock from the issue: the writer thread is now
            // parked on PTY capacity while the child is stopped. Resume All
            // MUST still return — before the fix it waited on the same
            // agents-map lock.
            let t = Instant::now();
            let n = mgr.resume_many(std::slice::from_ref(&id)).unwrap();
            assert_eq!(n, 1);
            assert!(
                t.elapsed() < Duration::from_secs(2),
                "resume_many wedged behind the in-flight write — the deadlock"
            );
        });

        // Payload integrity: once the child drains, cat echoes everything and
        // the end marker lands in the rolling tail.
        let tail_arc = {
            let agents = mgr.agents.lock().unwrap();
            agents.get(&id).unwrap().tail.clone()
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut arrived = false;
        while Instant::now() < deadline {
            {
                let tail = tail_arc.lock().unwrap();
                if tail.windows(marker.len()).any(|w| w == marker) {
                    arrived = true;
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        if !arrived {
            let tail = tail_arc.lock().unwrap();
            eprintln!(
                "DEBUG tail len={} head={:?} end={:?}",
                tail.len(),
                String::from_utf8_lossy(&tail[..tail.len().min(120)]),
                String::from_utf8_lossy(&tail[tail.len().saturating_sub(120)..])
            );
        }
        assert!(arrived, "full payload must echo after resume");

        mgr.kill(&id).ok();
        drop((out_rx, exit_rx));
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[test]
    fn writer_queue_byte_budget_rejects_overflow_and_recovers() {
        const CHUNK: usize = 128 * 1024;
        let pending = Arc::new(AtomicUsize::new(0));
        let accepted = Arc::new(AtomicUsize::new(0));
        std::thread::scope(|scope| {
            for _ in 0..16 {
                let pending = Arc::clone(&pending);
                let accepted = Arc::clone(&accepted);
                scope.spawn(move || {
                    if reserve_writer_bytes(&pending, CHUNK).is_ok() {
                        accepted.fetch_add(1, Ordering::AcqRel);
                    }
                });
            }
        });

        assert_eq!(accepted.load(Ordering::Acquire), 8);
        assert_eq!(pending.load(Ordering::Acquire), MAX_PENDING_PTY_BYTES);
        let error = reserve_writer_bytes(&pending, 1).unwrap_err();
        assert!(error.to_string().contains("pty input queue is full"));

        pending.fetch_sub(CHUNK, Ordering::AcqRel);
        reserve_writer_bytes(&pending, CHUNK).unwrap();
        assert_eq!(pending.load(Ordering::Acquire), MAX_PENDING_PTY_BYTES);
    }

    #[test]
    fn pending_pty_write_releases_its_reservation_when_dropped() {
        let pending_bytes = Arc::new(AtomicUsize::new(0));
        reserve_writer_bytes(&pending_bytes, 32).unwrap();
        let write = PendingPtyWrite {
            data: vec![b'x'; 32],
            pending_bytes: Arc::clone(&pending_bytes),
        };
        assert_eq!(pending_bytes.load(Ordering::Acquire), 32);
        drop(write);
        assert_eq!(pending_bytes.load(Ordering::Acquire), 0);
    }

    #[test]
    fn bootstrap_never_inits_a_plain_directory() {
        let dir = git_temp_root();
        ensure_initial_commit(&dir);
        assert!(!dir.join(".git").exists());
        // …and the worktree failure still surfaces rather than being hidden.
        assert!(ensure_worktree(&dir, "testagent02", "Terminal").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The shim binary cargo builds under target/<profile>. The unit-test
    /// executable can live in deps/ or a build-script out dir, so walk up
    /// until the binary is found.
    #[cfg(unix)]
    fn shim_test_exe() -> PathBuf {
        let mut dir = std::env::current_exe()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        loop {
            let candidate = dir.join("canvasd-agent-shim");
            if candidate.is_file() {
                return candidate;
            }
            if !dir.pop() {
                panic!("canvasd-agent-shim not built alongside the test binary");
            }
        }
    }

    /// Collect PTY output until `needle` appears or the deadline passes.
    #[cfg(unix)]
    fn drain_until(
        rx: &mut mpsc::Receiver<(AgentId, Vec<u8>)>,
        needle: &str,
        timeout: std::time::Duration,
    ) -> String {
        let start = std::time::Instant::now();
        let mut acc = Vec::new();
        while start.elapsed() < timeout {
            match rx.try_recv() {
                Ok((_, bytes)) => {
                    acc.extend_from_slice(&bytes);
                    if String::from_utf8_lossy(&acc).contains(needle) {
                        break;
                    }
                }
                Err(_) => std::thread::sleep(std::time::Duration::from_millis(20)),
            }
        }
        String::from_utf8_lossy(&acc).to_string()
    }

    #[cfg(unix)]
    #[test]
    fn restart_reattaches_to_live_shim_shell() {
        let dir = initialized_git_root();
        let transcripts = dir.join("transcripts");
        std::fs::create_dir_all(&transcripts).unwrap();
        let id = "agent-shim-reatt";

        // First "daemon run": spawn a shell under the detached shim.
        let manager = AgentManager::new();
        manager.set_transcript_dir(transcripts.clone());
        manager.set_shim_exe(shim_test_exe());
        let (out_tx, mut out_rx) = mpsc::channel(1024);
        let (exit_tx, _exit_rx) = mpsc::unbounded_channel();
        manager
            .spawn_with_id(
                id,
                "sup",
                "cat",
                ".",
                &dir,
                "supervised",
                out_tx,
                exit_tx,
                &[],
            )
            .unwrap();
        manager.write(id, b"echo boot-marker\n").unwrap();
        assert!(
            drain_until(
                &mut out_rx,
                "boot-marker",
                std::time::Duration::from_secs(10)
            )
            .contains("boot-marker"),
            "shim-backed shell did not echo input"
        );
        // The recorded child pid proves the SAME shell survives — a respawn
        // would get a new pid. Capture it before dropping the manager.
        let pid_before = match &manager.agents.lock().unwrap()[id].transport {
            Transport::Shim { child_pid, .. } => *child_pid,
            _ => panic!("agent did not launch under the shim"),
        };
        // Simulate daemon death: Drop releases the socket but must not kill
        // the supervised shell.
        drop(manager);
        assert!(unsafe { libc::kill(pid_before.unwrap() as i32, 0) } == 0);

        // Second "daemon run": a fresh manager reattaches instead of
        // respawning — same shim socket, same child pid.
        let manager2 = AgentManager::new();
        manager2.set_transcript_dir(transcripts.clone());
        manager2.set_shim_exe(shim_test_exe());
        let (out_tx2, mut out_rx2) = mpsc::channel(1024);
        let (exit_tx2, mut exit_rx2) = mpsc::unbounded_channel();
        manager2
            .spawn_with_id(
                id,
                "sup",
                "cat",
                ".",
                &dir,
                "supervised",
                out_tx2,
                exit_tx2,
                &[],
            )
            .unwrap();
        let pid_after = match &manager2.agents.lock().unwrap()[id].transport {
            Transport::Shim { child_pid, .. } => *child_pid,
            _ => panic!("reattach did not produce a shim agent"),
        };
        assert_eq!(pid_before, pid_after, "reattach spawned a new shell");
        // IO flows through the reattached socket.
        manager2.write(id, b"echo after-restart\n").unwrap();
        assert!(
            drain_until(
                &mut out_rx2,
                "after-restart",
                std::time::Duration::from_secs(10)
            )
            .contains("after-restart"),
            "no output through the reattached socket"
        );
        // Output that ran while the daemon was down sits in the transcript.
        let disk = std::fs::read(transcripts.join(format!("{id}.bin"))).unwrap();
        assert!(String::from_utf8_lossy(&disk).contains("boot-marker"));

        manager2.kill(id).unwrap();
        let _ = exit_rx2.try_recv();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn incompatible_shim_falls_back_before_spawning_unmanaged_agent() {
        let dir = initialized_git_root();
        let transcripts = dir.join("transcripts");
        std::fs::create_dir_all(&transcripts).unwrap();
        let id = "agent-shim-old00";

        let manager = AgentManager::new();
        manager.set_transcript_dir(transcripts.clone());
        // An old supervisor exits nonzero for --version after missing its
        // required launch flags. /bin/false exercises the same rejection path
        // without depending on a stale binary.
        manager.set_shim_exe("/bin/false");
        let (out_tx, mut out_rx) = mpsc::channel(1024);
        let (exit_tx, _exit_rx) = mpsc::unbounded_channel();
        manager
            .spawn_with_id(
                id,
                "sup",
                "cat",
                ".",
                &dir,
                "supervised",
                out_tx,
                exit_tx,
                &[],
            )
            .unwrap();
        assert!(
            matches!(
                manager.agents.lock().unwrap().get(id).unwrap().transport,
                Transport::Direct { .. }
            ),
            "incompatible shim did not fall back to a managed direct PTY"
        );
        manager.write(id, b"echo managed-fallback\n").unwrap();
        assert!(drain_until(
            &mut out_rx,
            "managed-fallback",
            std::time::Duration::from_secs(5)
        )
        .contains("managed-fallback"));
        manager.kill(id).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn shim_exiting_before_startup_falls_back_to_managed_direct_pty() {
        let dir = initialized_git_root();
        let transcripts = dir.join("transcripts");
        std::fs::create_dir_all(&transcripts).unwrap();
        let id = "agent-shim-start0";
        let fake_shim = dir.join("startup-failing-shim");
        std::fs::write(
            &fake_shim,
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo canvasd-agent-shim 2; exit 0; fi\nexit 1\n",
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake_shim, std::fs::Permissions::from_mode(0o755)).unwrap();

        let manager = AgentManager::new();
        manager.set_transcript_dir(transcripts.clone());
        manager.set_shim_exe(&fake_shim);
        let (out_tx, mut out_rx) = mpsc::channel(1024);
        let (exit_tx, _exit_rx) = mpsc::unbounded_channel();
        manager
            .spawn_with_id(
                id,
                "sup",
                "cat",
                ".",
                &dir,
                "supervised",
                out_tx,
                exit_tx,
                &[],
            )
            .unwrap();
        assert!(
            matches!(
                manager.agents.lock().unwrap().get(id).unwrap().transport,
                Transport::Direct { .. }
            ),
            "startup failure did not fall back to a managed direct PTY"
        );
        manager.write(id, b"echo startup-fallback\n").unwrap();
        assert!(drain_until(
            &mut out_rx,
            "startup-fallback",
            std::time::Duration::from_secs(5)
        )
        .contains("startup-fallback"));
        manager.kill(id).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn shim_shell_scrubs_canvas_token_env() {
        let dir = initialized_git_root();
        let transcripts = dir.join("transcripts");
        std::fs::create_dir_all(&transcripts).unwrap();
        let id = "agent-shim-env00";

        let manager = AgentManager::new();
        manager.set_transcript_dir(transcripts.clone());
        manager.set_shim_exe(shim_test_exe());
        manager.set_env("CANVAS_PORT", "43210");
        manager.set_env("CANVAS_TOKEN", "launch-secret");
        manager.set_agent_env_hook(|agent_id| {
            vec![(
                "CANVAS_TOKEN".to_string(),
                format!("agent-secret-{agent_id}"),
            )]
        });
        let (out_tx, mut out_rx) = mpsc::channel(1024);
        let (exit_tx, _exit_rx) = mpsc::unbounded_channel();
        manager
            .spawn_with_id(
                id,
                "sup",
                "bash",
                ".",
                &dir,
                "supervised",
                out_tx,
                exit_tx,
                &[],
            )
            .unwrap();
        manager
            .write(id, b"env | grep '^CANVAS_' | sort\n")
            .unwrap();
        let output = drain_until(
            &mut out_rx,
            "CANVAS_STATE_FILE",
            std::time::Duration::from_secs(10),
        );
        assert!(
            output.contains("CANVAS_STATE_FILE"),
            "shim shell did not report its runtime file: {output:?}"
        );
        assert!(
            !output.contains("CANVAS_TOKEN=launch-secret"),
            "shim shell inherited the launch token: {output:?}"
        );
        let runtime =
            crate::shim_proto::runtime_path(&crate::shim_proto::shim_dir(&transcripts), id);
        let runtime_json = std::fs::read_to_string(&runtime).unwrap();
        assert!(
            runtime_json.contains(&format!("agent-secret-{id}")),
            "runtime credential should be agent-scoped: {runtime_json}"
        );
        assert!(
            !runtime_json.contains("launch-secret"),
            "runtime credential leaked the launch token: {runtime_json}"
        );

        manager.kill(id).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn exited_shim_is_not_reattached_for_respawn() {
        let dir = initialized_git_root();
        let transcripts = dir.join("transcripts");
        std::fs::create_dir_all(&transcripts).unwrap();
        let id = "agent-shim-exit0";
        let worktree = dir.join(".canvas-worktrees").join(id);

        let manager = AgentManager::new();
        manager.set_transcript_dir(transcripts.clone());
        manager.set_shim_exe(shim_test_exe());
        let (out_tx, _out_rx) = mpsc::channel(1024);
        let (exit_tx, mut exit_rx) = mpsc::unbounded_channel();
        manager
            .spawn_with_id(
                id,
                "sup",
                "/bin/sh -c 'sleep 1; exit 0'",
                ".",
                &dir,
                "supervised",
                out_tx,
                exit_tx,
                &[],
            )
            .unwrap();
        let exit_deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let exited = loop {
            match exit_rx.try_recv() {
                Ok(agent) => break Some(agent),
                Err(_) if std::time::Instant::now() < exit_deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                Err(_) => break None,
            }
        };
        assert_eq!(
            exited.as_deref(),
            Some(id),
            "short-lived shim child never reported exit"
        );

        // Keep the dead supervisor alive on a second client, the same way the
        // stale control socket in the exited agent entry does until respawn
        // replaces that entry. The READY frame proves the shim accepted it.
        let sock = crate::shim_proto::sock_path(&crate::shim_proto::shim_dir(&transcripts), id);
        let mut held_client = std::os::unix::net::UnixStream::connect(&sock).unwrap();
        assert!(matches!(
            crate::shim_proto::read_frame(&mut held_client),
            Ok(Some((crate::shim_proto::TAG_READY, _)))
        ));
        manager.agents.lock().unwrap().remove(id);

        let (out_tx2, _out_rx2) = mpsc::channel(1024);
        let (exit_tx2, _exit_rx2) = mpsc::unbounded_channel();
        let attached = manager
            .attach_shim(
                id,
                "sup",
                "/bin/sh -c 'sleep 1; exit 0'",
                &worktree,
                "supervised",
                out_tx2,
                exit_tx2,
                true,
                None,
                None,
                1,
            )
            .unwrap();
        assert!(attached.is_none(), "respawn reattached to a dead shim");

        // The replacement launch must attach to its own shim even while the
        // zombie socket still answers. Falling back to a direct PTY here
        // would duplicate the command once the replacement supervisor starts.
        let (out_tx3, _out_rx3) = mpsc::channel(1024);
        let (exit_tx3, _exit_rx3) = mpsc::unbounded_channel();
        manager
            .spawn_with_id(
                id,
                "sup",
                "/bin/sh -c 'sleep 30'",
                ".",
                &dir,
                "supervised",
                out_tx3,
                exit_tx3,
                &[],
            )
            .unwrap();
        assert!(
            matches!(
                manager.agents.lock().unwrap().get(id).unwrap().transport,
                Transport::Shim { .. }
            ),
            "replacement fell back to a direct PTY while its shim was live"
        );
        manager.kill(id).unwrap();
        drop(held_client);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn shell_startup_failure_only_matches_the_exec_boundary() {
        let missing = b"bash: exec: definitely-missing-cli: not found\n";
        let failure = super::shell_startup_failure(missing).unwrap();
        assert!(failure.contains("failed to start"));
        assert!(failure.contains("definitely-missing-cli"));
        assert!(super::shell_startup_failure(b"command not found: npm\n").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn dead_shim_falls_back_to_respawn() {
        // No shim socket for this id: spawn_with_id must respawn normally.
        let dir = initialized_git_root();
        let transcripts = dir.join("transcripts");
        std::fs::create_dir_all(&transcripts).unwrap();
        let id = "agent-shim-dead0";

        let manager = AgentManager::new();
        manager.set_transcript_dir(transcripts.clone());
        manager.set_shim_exe(shim_test_exe());
        let (out_tx, _out_rx) = mpsc::channel(1024);
        let (exit_tx, _exit_rx) = mpsc::unbounded_channel();
        manager
            .spawn_with_id(
                id,
                "sup",
                "sleep 30",
                ".",
                &dir,
                "supervised",
                out_tx,
                exit_tx,
                &[],
            )
            .unwrap();
        assert!(manager.statuses().iter().any(|(a, _)| a == id));
        manager.kill(id).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
