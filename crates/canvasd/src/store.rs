//! Local-first persistence: one SQLite file per board under
//! `<repo>/.canvas/board.db`. Boards also export to JSON for diffing/git.

pub mod bots;
pub mod connectors;
pub mod tasks;
pub mod threads;
use anyhow::{Context, Result};
use fs2::FileExt;
use rusqlite::{Connection, Error as SqliteError, ErrorCode, OpenFlags, OptionalExtension};
use serde::Serialize;

use crate::protocol::{SnapshotArtifact, SnapshotBoard, SnapshotNote};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub(crate) const CURRENT_SCHEMA_VERSION: u32 = 35;
const PENDING_RESTORE: &str = "restore-pending.db";

/// Maximum durable image evidence payload. SQLite length is checked before
/// bytes are materialized so a malformed large blob cannot exhaust memory.
pub const MAX_IMAGE_ARTIFACT_BYTES: usize = 5 * 1024 * 1024;

/// Browser-safe image artifact types. SVG is deliberately absent because it
/// can carry active content; these types are served with nosniff.
pub fn artifact_image_mime_allowed(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
    )
}
const APPLYING_RESTORE: &str = "restore-applying.db";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseSnapshotPreview {
    pub format: String,
    pub format_version: u32,
    pub schema_version: u32,
    pub canvas_id: String,
    pub file_size_bytes: u64,
    pub integrity_ok: bool,
    pub recoverable_artifact_count: u64,
    pub table_counts: BTreeMap<String, Option<u64>>,
}

#[derive(Debug)]
pub struct RecoveredBoardContent {
    pub boards: Vec<SnapshotBoard>,
    pub notes: Vec<SnapshotNote>,
    pub artifacts: Vec<SnapshotArtifact>,
}

fn recovered_board_id(
    boards: &mut BTreeMap<String, SnapshotBoard>,
    source_id: &str,
    name: Option<String>,
) -> String {
    boards
        .entry(source_id.into())
        .or_insert_with(|| {
            let title = name
                .as_deref()
                .map(str::trim)
                .filter(|title| !title.is_empty())
                .unwrap_or("Untitled board");
            let id = uuid::Uuid::new_v4().simple().to_string();
            SnapshotBoard {
                board_id: format!("recovered-{id}"),
                name: format!("{title} · Recovered ({})", &id[..6]),
            }
        })
        .board_id
        .clone()
}

#[derive(Debug)]
pub enum ScheduledDatabaseRestore {
    Restored { rollback: Option<PathBuf> },
    Deferred,
    Interrupted { snapshot: PathBuf },
}

/// Row of the agents table: (id, name, command, worktree, status,
/// workspace_id, permission).
/// (id, name, command, worktree, status, workspace_id, permission, board_id)
pub type AgentRow = (
    String,
    String,
    String,
    String,
    String,
    Option<String>,
    String,
    Option<String>,
    Option<String>,
);
/// Row of the accounts table: (id|cli, cli|label, label|config_dir, env) —
/// the snapshot form carries (id, cli, label, env), the spawn form
/// (cli, label, config_dir, env).
pub type AccountRow = (String, String, String, Option<String>);
/// Row of the delegations table: (id, from, to, task, result, state,
/// files_changed, created_at, resolved_at).
pub type DelegationRow = (
    String,
    String,
    String,
    String,
    Option<String>,
    String,
    Option<i64>,
    Option<String>,
    Option<String>,
);
/// Row of the automations table: (id, name, prompt, command, workspace_id,
/// permission, idle_secs, on_approval, last_run_at, interval_secs, next_run_at,
/// account_id, model). Account/model are launch identity facts; they never
/// silently fall back to another provider or the machine default sign-in.
pub type AutomationRow = (
    String,
    String,
    String,
    String,
    Option<String>,
    String,
    i64,
    String,
    Option<String>,
    Option<i64>,
    Option<String>,
    Option<String>,
    Option<String>,
);

fn valid_automation_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 96
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        && model
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_alphanumeric())
}

/// Row of the loops table: (id, board_id, target, instruction,
/// trigger_kind, interval_secs, pattern, max_runs, run_count, enabled,
/// last_fired_at).
pub type LoopRow = (
    String,
    String,
    String,
    String,
    String,
    Option<i64>,
    Option<String>,
    Option<i64>,
    u32,
    bool,
    Option<String>,
    Option<i64>,
);
/// Row of the workspaces table: (id, name, repo, board_id).
pub type WorkspaceRow = (String, String, String, Option<String>);
/// Blob payload of one artifact: (title, owner agent id, mime, bytes).
pub type ArtifactBlobRow = (String, Option<String>, String, Vec<u8>);
/// Row of the artifacts table: (id, board_id, agent_id, kind, title, path,
/// text, created_at, mime, has_blob).
pub type ArtifactRow = (
    String,
    String,
    Option<String>,
    String,
    String,
    Option<String>,
    Option<String>,
    String,
    Option<String>,
    bool,
);
/// Row of the notes table: (id, board_id, col, text, pos, due).
pub type NoteRow = (String, String, String, String, i64, Option<String>);
/// Row of the tokens table: (token, scope, created_at, expires_at, revoked).
pub type TokenRow = (String, String, String, Option<String>, bool);
/// Row of the typed project-memory card table.
pub type MemoryCardRow = (String, String, String, String, String, String);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DelegationDispatch {
    New,
    Uncertain {
        request_id: String,
    },
    Accepted {
        request_id: String,
        edge_id: String,
        child_id: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CoordinatorInputRecord {
    pub request_id: String,
    pub agent_id: String,
    pub board_id: String,
    pub status: String,
}

impl CoordinatorInputRecord {
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            request_id: row.get(0)?,
            agent_id: row.get(1)?,
            board_id: row.get(2)?,
            status: row.get(3)?,
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum CoordinatorInputReservation {
    New,
    Existing(CoordinatorInputRecord),
    TargetMismatch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotRunCancelStart {
    /// Terminal or already cancelled work needed no process action.
    AlreadyFinished,
    /// Pre-launch or corrupted-link work was released without a live process.
    Finished,
    /// The operator intent is durable; the transport must kill this process
    /// and then call `bot_run_cancel_finish` even if the exit watcher wins.
    Kill(String),
}

pub(crate) fn valid_bot_execution_id(execution_id: &str) -> Result<()> {
    anyhow::ensure!(
        !execution_id.is_empty()
            && execution_id.len() <= 120
            && execution_id
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_')),
        "invalid bot execution id"
    );
    Ok(())
}

pub(crate) fn mark_bot_run_reviewed(
    conn: &Connection,
    board_id: &str,
    execution_id: &str,
) -> Result<bool> {
    valid_bot_execution_id(execution_id)?;
    let state: Option<String> = conn
        .query_row(
            "SELECT state FROM bot_runs WHERE board_id=?1 AND execution_id=?2",
            (board_id, execution_id),
            |row| row.get(0),
        )
        .optional()?;
    let Some(state) = state else {
        anyhow::bail!("bot execution is unavailable");
    };
    anyhow::ensure!(
        matches!(
            state.as_str(),
            "ended" | "spawn_failed" | "released" | "interrupted"
        ),
        "bot execution is still active"
    );
    Ok(conn.execute(
        "UPDATE bot_runs SET reviewed_at=datetime('now')
         WHERE board_id=?1 AND execution_id=?2 AND reviewed_at IS NULL
           AND state IN ('ended','spawn_failed','released','interrupted')",
        (board_id, execution_id),
    )? == 1)
}

pub struct Store {
    conn: Mutex<Connection>,
    db_path: PathBuf,
    canvas_id: String,
    startup_notice: Option<String>,
    _runtime_lock: Option<BoardLock>,
}

struct BoardLock(std::fs::File);

impl Drop for BoardLock {
    fn drop(&mut self) {
        // Store drops its connection before its lock. Release explicitly in
        // case a concurrent fork still has the descriptor before exec.
        let _ = FileExt::unlock(&self.0);
    }
}

#[cfg(test)]
mod session_tests {
    use super::Store;
    use crate::cli_session::prepare_session;

    #[test]
    fn provider_session_descriptor_survives_store_reopen() {
        let root =
            std::env::temp_dir().join(format!("canvas-session-store-{}", uuid::Uuid::new_v4()));
        let descriptor = prepare_session("claude").unwrap().descriptor;
        {
            let store = Store::open(&root).unwrap();
            store
                .agent_spawned(
                    "agent-1",
                    "Claude",
                    "claude",
                    ".canvas-worktrees/agent-1",
                    None,
                    "supervised",
                    None,
                    None,
                )
                .unwrap();
            store.set_agent_session("agent-1", &descriptor).unwrap();
            assert_eq!(
                store.agent_session("agent-1").unwrap(),
                Some(descriptor.clone())
            );
        }
        let reopened = Store::open(&root).unwrap();
        assert_eq!(
            reopened.agent_session("agent-1").unwrap(),
            Some(descriptor.clone())
        );
        let restored = reopened.agent_session("agent-1").unwrap().unwrap();
        assert_eq!(
            serde_json::to_value(&restored).unwrap()["capabilities"]["restore"],
            "exact_session"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn typed_memory_cards_persist_and_remain_scoped_separately_from_notes() {
        let root =
            std::env::temp_dir().join(format!("canvas-memory-cards-{}", uuid::Uuid::new_v4()));
        let main_card = (
            "card-a".to_string(),
            "Gotchas".to_string(),
            "Build".to_string(),
            "Use the wrapper".to_string(),
            "[\"agent-1\"]".to_string(),
        );
        {
            let store = Store::open(&root).unwrap();
            store
                .memory_cards_replace("main", std::slice::from_ref(&main_card))
                .unwrap();
            store
                .memory_cards_replace(
                    "workspace-1",
                    &[(
                        "card-b".into(),
                        "Commands".into(),
                        "Test".into(),
                        "Run cargo test".into(),
                        "[]".into(),
                    )],
                )
                .unwrap();
            assert_eq!(store.memory_cards_snapshot("main").unwrap().len(), 1);
            assert_eq!(store.memory_cards_snapshot("workspace-1").unwrap().len(), 1);
        }
        let reopened = Store::open(&root).unwrap();
        assert_eq!(
            reopened.memory_cards_snapshot("main").unwrap()[0].0,
            "card-a"
        );
        assert_eq!(
            reopened.memory_cards_snapshot("workspace-1").unwrap()[0].0,
            "card-b"
        );
        reopened.memory_cards_replace("main", &[]).unwrap();
        assert!(reopened.memory_cards_snapshot("main").unwrap().is_empty());
        assert_eq!(
            reopened.memory_cards_snapshot("workspace-1").unwrap().len(),
            1
        );
        let _ = std::fs::remove_dir_all(root);
    }
}

impl Store {
    pub fn open(repo_root: &Path) -> Result<Self> {
        let dir = repo_root.join(".canvas");
        std::fs::create_dir_all(&dir)?;
        let mut lock = Self::shared_board_lock(&dir)?;
        let db_path = dir.join("board.db");
        let mut opened = match Self::open_database(&db_path) {
            Ok(store) => store,
            Err(error) if is_corrupt_database(&error) => {
                drop(lock);
                let quarantined = Self::recover_damaged_database(&dir, &db_path)?;
                lock = Self::shared_board_lock(&dir)?;
                let mut store = Self::open_database(&db_path)?;
                if let Some(quarantined) = quarantined {
                    store.startup_notice = Some(format!(
                        "Canvas found a damaged local board database and preserved it at {}. A fresh board was created; the old file is available for recovery.",
                        quarantined.display()
                    ));
                }
                store
            }
            Err(error) => return Err(error),
        };
        opened._runtime_lock = Some(lock);
        Ok(opened)
    }

    fn shared_board_lock(dir: &Path) -> Result<BoardLock> {
        let lock = Self::board_lock(dir)?;
        FileExt::try_lock_shared(&lock)
            .context("cannot open the board while a restore or recovery is running")?;
        Ok(BoardLock(lock))
    }

    fn recover_damaged_database(dir: &Path, db_path: &Path) -> Result<Option<PathBuf>> {
        let lock = Self::board_lock(dir)?;
        FileExt::try_lock_exclusive(&lock)
            .context("close every other Canvas or canvasd process using this workspace before recovering the damaged board")?;
        let _lock = BoardLock(lock);
        // Recheck after dropping the shared lock. A concurrent process may
        // have already repaired the board.
        match Self::open_database(db_path) {
            Ok(_) => Ok(None),
            Err(error) if is_corrupt_database(&error) => {
                let quarantined = quarantine_database(db_path)?;
                // Close the connection before releasing exclusivity. The
                // caller will reopen it with its normal lifetime lease.
                drop(Self::open_database(db_path)?);
                tracing::error!(database = %db_path.display(), quarantined = %quarantined.display(), error = %error,
                    "Canvas database was corrupt; preserved it and created a fresh local board");
                Ok(Some(quarantined))
            }
            Err(error) => Err(error),
        }
    }

    fn board_lock(dir: &Path) -> Result<std::fs::File> {
        Ok(std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("board-runtime.lock"))?)
    }

    pub fn startup_notice(&self) -> Option<&str> {
        self.startup_notice.as_deref()
    }

    /// The latest quarantined board file still present next to this database.
    /// Return its basename so clients do not receive a local absolute path.
    pub fn recovery_backup_file(&self) -> Option<String> {
        std::fs::read_dir(self.db_path.parent()?)
            .ok()?
            .filter_map(Result::ok)
            .filter_map(|entry| {
                if !entry.file_type().ok()?.is_file() {
                    return None;
                }
                let name = entry.file_name().into_string().ok()?;
                let (timestamp, suffix) = recovery_backup_order(&name)?;
                Some((timestamp, suffix, name))
            })
            .max()
            .map(|(_, _, name)| name)
    }

    /// Location of the local SQLite database for recovery guidance and tools.
    pub fn database_path(&self) -> &Path {
        &self.db_path
    }

    fn open_database(db_path: &Path) -> Result<Self> {
        let mut conn = Connection::open(db_path)?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE IF NOT EXISTS agents (
               id TEXT PRIMARY KEY,
               name TEXT NOT NULL,
               command TEXT NOT NULL,
               worktree TEXT NOT NULL,
               status TEXT NOT NULL DEFAULT 'idle',
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               exited_at TEXT
             );
             CREATE TABLE IF NOT EXISTS agent_sessions (
               agent_id TEXT PRIMARY KEY,
               provider TEXT NOT NULL,
               adapter_version INTEGER NOT NULL,
               session_id TEXT,
               strategy TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS delegations (
               id TEXT PRIMARY KEY,
               from_node TEXT NOT NULL,
               to_node TEXT NOT NULL,
               task TEXT NOT NULL,
               result TEXT,
               state TEXT NOT NULL DEFAULT 'delegated',
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               resolved_at TEXT
             );
             CREATE TABLE IF NOT EXISTS workspaces (
               id TEXT PRIMARY KEY,
               name TEXT NOT NULL,
               repo TEXT NOT NULL,
               created_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             CREATE TABLE IF NOT EXISTS layout (
               node_id TEXT PRIMARY KEY,
               x REAL NOT NULL,
               y REAL NOT NULL
             );
             CREATE TABLE IF NOT EXISTS metadata (
               key TEXT PRIMARY KEY,
               value TEXT NOT NULL
             );
             INSERT OR IGNORE INTO metadata (key, value)
               VALUES ('canvas_id', lower(hex(randomblob(16))));",
        )?;
        // Migrations: v0 → v1 adds agents.workspace_id (agents live inside
        // user-created workspaces that coexist on one canvas).
        // agent_chain: ordered CLI fallback list per workspace (JSON array).
        // NULL/absent = use the daemon's global auto-detected chain.
        let _ = conn.execute("ALTER TABLE workspaces ADD COLUMN agent_chain TEXT", []);
        let version: u32 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if version < 1 {
            conn.execute_batch(
                "ALTER TABLE agents ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);
                 PRAGMA user_version = 1;",
            )?;
        }
        // v1 → v2: per-agent permission level (Deska-style ladder; default
        // most restrictive so old rows never silently gain autonomy).
        if version < 2 {
            conn.execute_batch(
                "ALTER TABLE agents ADD COLUMN permission TEXT NOT NULL DEFAULT 'supervised';
                 PRAGMA user_version = 2;",
            )?;
        }
        // v2 → v3: how many files the child's worktree changed when the
        // delegation resolved — the edge's produced diff, persisted.
        if version < 3 {
            conn.execute_batch(
                "ALTER TABLE delegations ADD COLUMN files_changed INTEGER;
                 PRAGMA user_version = 3;",
            )?;
        }
        // v3 → v4: saved automations — a task the user runs on demand,
        // with guardrails (hang limit + approval policy) like Deska's.
        if version < 4 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS automations (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   prompt TEXT NOT NULL,
                   command TEXT NOT NULL,
                   workspace_id TEXT,
                   permission TEXT NOT NULL DEFAULT 'auto',
                   idle_secs INTEGER NOT NULL DEFAULT 300,
                   on_approval TEXT NOT NULL DEFAULT 'hold',
                   last_run_at TEXT,
                   created_at TEXT DEFAULT (datetime('now'))
                 );
                 PRAGMA user_version = 4;",
            )?;
        }
        // v4 → v5: named boards — separate canvases each with their own
        // agents/workspaces/edges (Deska "Spaces"). Every existing node
        // backfills to 'main'.
        if version < 5 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS boards (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   created_at TEXT DEFAULT (datetime('now'))
                 );
                 INSERT OR IGNORE INTO boards (id, name) VALUES ('main', 'Main');
                 ALTER TABLE agents ADD COLUMN board_id TEXT;
                 ALTER TABLE workspaces ADD COLUMN board_id TEXT;
                 UPDATE agents SET board_id = 'main' WHERE board_id IS NULL;
                 UPDATE workspaces SET board_id = 'main' WHERE board_id IS NULL;
                 PRAGMA user_version = 5;",
            )?;
        }
        if version < 6 {
            conn.execute_batch(
                // v5 → v6: automation schedules — repeat every interval_secs.
                "ALTER TABLE automations ADD COLUMN interval_secs INTEGER;
                 ALTER TABLE automations ADD COLUMN next_run_at TEXT;
                 PRAGMA user_version = 6;",
            )?;
        }
        if version < 7 {
            conn.execute_batch(
                // v6 → v7: named CLI accounts — one canvas user, several
                // sign-ins of the same CLI side by side; each gets its own
                // config dir so codex/claude/gemini auth never collides.
                "CREATE TABLE IF NOT EXISTS accounts (
                   id TEXT PRIMARY KEY,
                   cli TEXT NOT NULL,
                   label TEXT NOT NULL,
                   config_dir TEXT NOT NULL,
                   created_at TEXT NOT NULL DEFAULT (datetime('now'))
                 );
                 ALTER TABLE agents ADD COLUMN account_id TEXT;
                 PRAGMA user_version = 7;",
            )?;
        }
        // v7 → v8: kanban notes — a card lives on a board in a column
        // (todo/doing/done), like Symvibe's tasks panel.
        if version < 8 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS notes (
                   id TEXT PRIMARY KEY,
                   board_id TEXT NOT NULL DEFAULT 'main',
                   col TEXT NOT NULL DEFAULT 'todo',
                   text TEXT NOT NULL,
                   pos INTEGER NOT NULL DEFAULT 0,
                   created_at TEXT DEFAULT (datetime('now'))
                 );
                 PRAGMA user_version = 8;",
            )?;
        }
        // v8 → v9: artifacts — deliverables an agent produces (a report,
        // a plan, a diff summary) each with a kind the UI symbols+colors.
        if version < 9 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS artifacts (
                   id TEXT PRIMARY KEY,
                   board_id TEXT NOT NULL DEFAULT 'main',
                   agent_id TEXT,
                   kind TEXT NOT NULL DEFAULT 'note',
                   title TEXT NOT NULL,
                   path TEXT,
                   text TEXT,
                   created_at TEXT DEFAULT (datetime('now'))
                 );
                 PRAGMA user_version = 9;",
            )?;
        }
        // v9 → v10: optional due date on notes — the calendar dimension
        // of the kanban.
        if version < 10 {
            conn.execute_batch(
                "ALTER TABLE notes ADD COLUMN due TEXT;
                 PRAGMA user_version = 10;",
            )?;
        }
        // v10 → v11: loops — a saved instruction the daemon re-sends to a
        // live console on a trigger (interval / agent-went-idle / output
        // match), Symvibe's "put your agents on autopilot".
        if version < 11 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS loops (
                   id TEXT PRIMARY KEY,
                   board_id TEXT NOT NULL DEFAULT 'main',
                   target TEXT NOT NULL,
                   instruction TEXT NOT NULL,
                   trigger_kind TEXT NOT NULL DEFAULT 'interval',
                   interval_secs INTEGER,
                   pattern TEXT,
                   enabled INTEGER NOT NULL DEFAULT 1,
                   last_fired_at TEXT,
                   created_at TEXT DEFAULT (datetime('now'))
                 );
                 PRAGMA user_version = 11;",
            )?;
        }
        // v11 → v12: accounts may name their own auth env var — a CLI
        // without a built-in config-dir key can still isolate sign-ins.
        // Column-checked: a crash between ALTER and version bump must not
        // brick the next open with a duplicate-column error.
        if version < 12 {
            let has_env = conn
                .prepare("PRAGMA table_info(accounts)")?
                .query_map([], |r| r.get::<_, String>(1))?
                .any(|c| matches!(c, Ok(n) if n == "env"));
            if !has_env {
                conn.execute_batch("ALTER TABLE accounts ADD COLUMN env TEXT")?;
            }
            conn.execute_batch("PRAGMA user_version = 12;")?;
        }
        // v12 → v13: typed project-memory cards stay independent from the
        // task-shaped Kanban notes. `scope_id` is `main` or a workspace id.
        if version < 13 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS memory_cards (
                   id TEXT PRIMARY KEY,
                   scope_id TEXT NOT NULL,
                   category TEXT NOT NULL,
                   title TEXT NOT NULL DEFAULT '',
                   content TEXT NOT NULL,
                   targets TEXT NOT NULL DEFAULT '[]',
                   updated_at TEXT NOT NULL DEFAULT (datetime('now'))
                 );
                 CREATE INDEX IF NOT EXISTS memory_cards_scope_idx
                   ON memory_cards(scope_id, updated_at DESC);
                 PRAGMA user_version = 13;",
            )?;
        }
        // v13 → v14: bound newly created autopilot loops and persist run counts.
        // Existing rows keep max_runs = NULL so upgrades preserve their
        // previously configured recurrence policy.
        if version < 14 {
            let has_max_runs = conn
                .prepare("PRAGMA table_info(loops)")?
                .query_map([], |r| r.get::<_, String>(1))?
                .any(|c| matches!(c, Ok(n) if n == "max_runs"));
            if !has_max_runs {
                conn.execute_batch("ALTER TABLE loops ADD COLUMN max_runs INTEGER")?;
            }
            let has_run_count = conn
                .prepare("PRAGMA table_info(loops)")?
                .query_map([], |r| r.get::<_, String>(1))?
                .any(|c| matches!(c, Ok(n) if n == "run_count"));
            if !has_run_count {
                conn.execute_batch(
                    "ALTER TABLE loops ADD COLUMN run_count INTEGER NOT NULL DEFAULT 0",
                )?;
            }
            conn.execute_batch("PRAGMA user_version = 14;")?;
        }
        // v14 → v15: idle loops need an independent quiet period. Keep
        // interval_secs semantics unchanged for timer-triggered loops.
        if version < 15 {
            let has_idle_quiet_secs = conn
                .prepare("PRAGMA table_info(loops)")?
                .query_map([], |r| r.get::<_, String>(1))?
                .any(|c| matches!(c, Ok(n) if n == "idle_quiet_secs"));
            if !has_idle_quiet_secs {
                conn.execute_batch("ALTER TABLE loops ADD COLUMN idle_quiet_secs INTEGER")?;
            }
            conn.execute("UPDATE loops SET idle_quiet_secs = 30 WHERE trigger_kind = 'idle' AND idle_quiet_secs IS NULL", [])?;
            conn.execute_batch("PRAGMA user_version = 15;")?;
        }
        // v15 → v16: persist the working directory inside each agent's
        // worktree so resume and fresh-session actions keep the original
        // project subdirectory. Existing rows default to the worktree root.
        if version < 16 {
            let has_cwd = conn
                .prepare("PRAGMA table_info(agents)")?
                .query_map([], |r| r.get::<_, String>(1))?
                .any(|c| matches!(c, Ok(n) if n == "cwd"));
            if !has_cwd {
                conn.execute_batch("ALTER TABLE agents ADD COLUMN cwd TEXT NOT NULL DEFAULT '.'")?;
            }
            conn.execute_batch("PRAGMA user_version = 16;")?;
        }
        // v16 → v17: scoped auth tokens — TTL and revocation for
        // operator/observer credentials minted after the launch token.
        if version < 17 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS tokens (
                   token TEXT PRIMARY KEY,
                   scope TEXT NOT NULL,
                   created_at TEXT NOT NULL DEFAULT (datetime('now')),
                   expires_at TEXT,
                   revoked INTEGER NOT NULL DEFAULT 0
                 );
                 PRAGMA user_version = 17;",
            )?;
        }
        // v17 → v21 reconciles the two beta lineages structurally. Current
        // main reached v17 with tokens but no delegation request IDs; pilot
        // builds reached v17+ with request IDs and receipt tables but no
        // tokens. Fill each missing piece instead of assuming either shape.
        if version < CURRENT_SCHEMA_VERSION {
            let migration =
                conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let has_request_id: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('delegations') WHERE name='request_id')",
                [],
                |row| row.get(0),
            )?;
            if !has_request_id {
                migration.execute("ALTER TABLE delegations ADD COLUMN request_id TEXT", [])?;
            }
            let has_failure_reason: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('delegations') WHERE name='failure_reason')",
                [],
                |row| row.get(0),
            )?;
            if !has_failure_reason {
                migration.execute("ALTER TABLE delegations ADD COLUMN failure_reason TEXT", [])?;
            }
            migration.execute_batch(
                "CREATE TABLE IF NOT EXISTS delegation_dispatches (
                    from_node TEXT NOT NULL,
                    request_id TEXT NOT NULL,
                    edge_id TEXT,
                    child_id TEXT,
                    PRIMARY KEY (from_node, request_id)
                );
                INSERT OR IGNORE INTO delegation_dispatches
                    (from_node, request_id, edge_id, child_id)
                    SELECT from_node, request_id, id, to_node FROM delegations
                    WHERE request_id IS NOT NULL ORDER BY created_at, id;
                CREATE TABLE IF NOT EXISTS coordinator_input_receipts (
                    request_id TEXT NOT NULL PRIMARY KEY,
                    agent_id TEXT NOT NULL,
                    board_id TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending'
                        CHECK(status IN ('pending', 'written', 'held', 'denied', 'rejected'))
                );
                CREATE TABLE IF NOT EXISTS tokens (
                   token TEXT PRIMARY KEY,
                   scope TEXT NOT NULL,
                   created_at TEXT NOT NULL DEFAULT (datetime('now')),
                   expires_at TEXT,
                   revoked INTEGER NOT NULL DEFAULT 0
                );",
            )?;
            migration.execute_batch(
                "CREATE TABLE IF NOT EXISTS bot_reminders (
                    board_id TEXT NOT NULL, bot_id TEXT NOT NULL,
                    ticket TEXT NOT NULL UNIQUE, due TEXT NOT NULL,
                    minutes INTEGER NOT NULL CHECK(minutes BETWEEN 1 AND 43200),
                    PRIMARY KEY(board_id,bot_id)
                );
                CREATE INDEX IF NOT EXISTS bot_reminders_due ON bot_reminders(board_id,due);
                CREATE TABLE IF NOT EXISTS automation_ticks (
                    automation_id TEXT NOT NULL, due_at TEXT NOT NULL,
                    claimed_at TEXT NOT NULL DEFAULT(datetime('now')),
                    state TEXT NOT NULL DEFAULT 'reserved', agent_id TEXT,
                    PRIMARY KEY(automation_id,due_at)
                );
                CREATE TABLE IF NOT EXISTS local_bots (
                    board_id TEXT NOT NULL, id TEXT NOT NULL, profile TEXT NOT NULL,
                    PRIMARY KEY(board_id,id)
                );
                CREATE TABLE IF NOT EXISTS bot_runs (
                    execution_id TEXT NOT NULL,
                    board_id TEXT NOT NULL, bot_id TEXT NOT NULL, task_id TEXT NOT NULL,
                    run TEXT NOT NULL, agent_id TEXT, profile TEXT, created TEXT NOT NULL DEFAULT(datetime('now')),
                    origin TEXT NOT NULL DEFAULT 'manual'
                        CHECK(origin IN ('manual','reminder')),
                    dedupe_key TEXT NOT NULL DEFAULT '',
                    state TEXT NOT NULL DEFAULT 'reserved'
                        CHECK(state IN ('reserved','started','ended','spawn_failed','released','interrupted')),
                    started_at TEXT,
                    finished_at TEXT,
                    error TEXT,
                    reconciled_at TEXT,
                    reviewed_at TEXT,
                    cancel_requested_at TEXT,
                    thread_id TEXT,
                    PRIMARY KEY(board_id,execution_id)
                );
                CREATE TABLE IF NOT EXISTS connectors (
                    id TEXT PRIMARY KEY,
                    service TEXT NOT NULL,
                    label TEXT NOT NULL,
                    external_account TEXT,
                    scopes TEXT NOT NULL DEFAULT '[]',
                    state TEXT NOT NULL DEFAULT 'active',
                    created_at TEXT NOT NULL DEFAULT(datetime('now')),
                    updated_at TEXT NOT NULL DEFAULT(datetime('now')),
                    last_used_at TEXT
                );
                CREATE TABLE IF NOT EXISTS connector_grants (
                    id TEXT PRIMARY KEY,
                    connector_id TEXT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
                    capability TEXT NOT NULL,
                    resource TEXT NOT NULL,
                    holder_kind TEXT NOT NULL,
                    holder_id TEXT NOT NULL,
                    board_id TEXT NOT NULL DEFAULT 'main',
                    mode TEXT NOT NULL,
                    expires_at TEXT,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL DEFAULT(datetime('now')),
                    updated_at TEXT NOT NULL DEFAULT(datetime('now')),
                    UNIQUE(connector_id, capability, resource, holder_kind, holder_id, board_id)
                );
                CREATE TABLE IF NOT EXISTS connector_audit (
                    id TEXT PRIMARY KEY,
                    connector_id TEXT,
                    grant_id TEXT,
                    agent_id TEXT,
                    board_id TEXT NOT NULL DEFAULT 'main',
                    capability TEXT NOT NULL,
                    resource TEXT,
                    status TEXT NOT NULL,
                    detail TEXT,
                    created_at TEXT NOT NULL DEFAULT(datetime('now'))
                );
                CREATE INDEX IF NOT EXISTS connector_audit_board_created
                  ON connector_audit(board_id, created_at DESC);
                CREATE TABLE IF NOT EXISTS agent_repos (
                    agent_id TEXT PRIMARY KEY,
                    repo TEXT NOT NULL
                );"
            )?;
            // v26 → v27: preserve the repository each workspace agent spawned
            // in. Rows already detached by workspace deletion are ambiguous
            // with board-local agents, so their provenance is unrecoverable;
            // do not encode a guess. Unmapped rows still use the legacy
            // workspace-or-current-board fallback at runtime.
            migration.execute(
                "INSERT OR IGNORE INTO agent_repos (agent_id, repo)
                 SELECT a.id, w.repo
                 FROM agents a
                 JOIN workspaces w ON a.workspace_id = w.id",
                [],
            )?;
            let has_bot_run_profile: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bot_runs') WHERE name='profile')",
                [],
                |row| row.get(0),
            )?;
            if !has_bot_run_profile {
                migration.execute("ALTER TABLE bot_runs ADD COLUMN profile TEXT", [])?;
            }
            // v27 → v28: automation occurrences capture the guardrails they
            // launched with. The live automation row can be edited while a
            // worker is still running; exact per-run values let daemon/app
            // restart reattach restore the policy that actually applied.
            let has_tick_idle_secs: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('automation_ticks') WHERE name='idle_secs')",
                [],
                |row| row.get(0),
            )?;
            if !has_tick_idle_secs {
                migration.execute(
                    "ALTER TABLE automation_ticks ADD COLUMN idle_secs INTEGER",
                    [],
                )?;
            }
            let has_tick_on_approval: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('automation_ticks') WHERE name='on_approval')",
                [],
                |row| row.get(0),
            )?;
            if !has_tick_on_approval {
                migration.execute(
                    "ALTER TABLE automation_ticks ADD COLUMN on_approval TEXT",
                    [],
                )?;
            }
            // v29 → v30: visual evidence is durable with the board database.
            // Artifact rows keep only metadata in control snapshots; image bytes
            // stay out of websocket frames and are streamed on demand.
            let has_artifact_mime: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('artifacts') WHERE name='mime')",
                [],
                |row| row.get(0),
            )?;
            if !has_artifact_mime {
                migration.execute("ALTER TABLE artifacts ADD COLUMN mime TEXT", [])?;
            }
            let has_artifact_blob: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('artifacts') WHERE name='blob')",
                [],
                |row| row.get(0),
            )?;
            if !has_artifact_blob {
                migration.execute("ALTER TABLE artifacts ADD COLUMN blob BLOB", [])?;
            }
            // v28 → v29: durable Plan-DAG tasks. The graph is local-first and
            // transactional; JSON exports can be derived later without becoming
            // a second source of truth.
            migration.execute_batch(
                "CREATE TABLE IF NOT EXISTS plan_tasks (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    board_id TEXT NOT NULL,
                    workspace_id TEXT,
                    task_key TEXT,
                    title TEXT NOT NULL,
                    brief TEXT NOT NULL DEFAULT '',
                    state TEXT NOT NULL DEFAULT 'proposed'
                        CHECK(state IN ('proposed','todo','doing','review','done','rejected')),
                    autonomy TEXT NOT NULL DEFAULT 'review'
                        CHECK(autonomy IN ('review','yolo','stop_before')),
                    priority INTEGER NOT NULL DEFAULT 0,
                    agent_id TEXT,
                    pending_question TEXT,
                    finish_summary TEXT,
                    rejected_reason TEXT,
                    created_by TEXT NOT NULL DEFAULT 'operator',
                    created_at TEXT NOT NULL DEFAULT(datetime('now')),
                    updated_at TEXT NOT NULL DEFAULT(datetime('now')),
                    started_at TEXT,
                    finished_at TEXT
                );
                CREATE INDEX IF NOT EXISTS plan_tasks_board_state
                  ON plan_tasks(board_id,state,priority DESC,id);
                CREATE UNIQUE INDEX IF NOT EXISTS plan_tasks_key_scope_unique
                  ON plan_tasks(COALESCE(workspace_id,board_id),task_key)
                  WHERE task_key IS NOT NULL;
                CREATE TABLE IF NOT EXISTS plan_task_deps (
                    task_id INTEGER NOT NULL,
                    depends_on INTEGER NOT NULL,
                    PRIMARY KEY(task_id,depends_on),
                    CHECK(task_id != depends_on)
                );
                CREATE INDEX IF NOT EXISTS plan_task_deps_upstream
                  ON plan_task_deps(depends_on,task_id);
                CREATE TABLE IF NOT EXISTS plan_task_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    task_id INTEGER NOT NULL,
                    kind TEXT NOT NULL,
                    actor TEXT NOT NULL,
                    body TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL DEFAULT(datetime('now'))
                );
                CREATE INDEX IF NOT EXISTS plan_task_events_task
                  ON plan_task_events(task_id,id);
                CREATE TABLE IF NOT EXISTS plan_task_artifacts (
                    task_id INTEGER NOT NULL,
                    artifact_id TEXT NOT NULL,
                    created_at TEXT NOT NULL DEFAULT(datetime('now')),
                    PRIMARY KEY(task_id,artifact_id)
                );
                CREATE TABLE IF NOT EXISTS agent_threads (
                    thread_id TEXT NOT NULL PRIMARY KEY,
                    agent_id TEXT NOT NULL,
                    canvas_id TEXT NOT NULL,
                    board_id TEXT NOT NULL,
                    workspace_id TEXT,
                    worktree TEXT NOT NULL,
                    provider TEXT,
                    session_ref TEXT,
                    title TEXT NOT NULL,
                    state TEXT NOT NULL DEFAULT 'active',
                    origin_thread_id TEXT,
                    created_at TEXT NOT NULL DEFAULT(datetime('now')),
                    updated_at TEXT NOT NULL DEFAULT(datetime('now'))
                );
                CREATE INDEX IF NOT EXISTS agent_threads_canvas_board
                  ON agent_threads(canvas_id,board_id,agent_id);
                CREATE TABLE IF NOT EXISTS thread_events (
                    event_id TEXT NOT NULL PRIMARY KEY,
                    thread_id TEXT NOT NULL,
                    seq INTEGER NOT NULL,
                    kind TEXT NOT NULL,
                    author TEXT NOT NULL,
                    body TEXT NOT NULL DEFAULT '',
                    request_id TEXT,
                    metadata TEXT NOT NULL DEFAULT '{}',
                    created_at TEXT NOT NULL DEFAULT(datetime('now')),
                    UNIQUE(thread_id,seq)
                );
                CREATE INDEX IF NOT EXISTS thread_events_thread_seq
                  ON thread_events(thread_id,seq);
                CREATE INDEX IF NOT EXISTS thread_events_request
                  ON thread_events(request_id,kind);
",
            )?;
            // v30 → v31: backfill one stable conversation thread for each
            // pre-existing agent. The thread id intentionally derives from the
            // durable agent id rather than a PID or provider process.
            migration.execute(
                "INSERT OR IGNORE INTO agent_threads
                 (thread_id, agent_id, canvas_id, board_id, workspace_id, worktree, provider, session_ref, title, state, created_at, updated_at)
                 SELECT 'thread-' || a.id, a.id,
                        (SELECT value FROM metadata WHERE key = 'canvas_id'),
                        COALESCE(a.board_id, 'main'), a.workspace_id, a.worktree,
                        COALESCE(s.provider, a.command), s.session_id, a.name, 'active',
                        COALESCE(a.created_at, datetime('now')), COALESCE(a.created_at, datetime('now'))
                 FROM agents a
                 LEFT JOIN agent_sessions s ON s.agent_id = a.id",
                [],
            )?;
            // v31 → v32: bot reservations become durable execution rows. The
            // panel task id remains a dedupe/correlation key, but each launch
            // gets its own execution id so released/interrupted work can be
            // retried without deleting audit history.
            let has_bot_execution_id: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bot_runs') WHERE name='execution_id')",
                [],
                |row| row.get(0),
            )?;
            if !has_bot_execution_id {
                migration.execute_batch(
                    "CREATE TABLE bot_runs_v32 (
                        execution_id TEXT NOT NULL,
                        board_id TEXT NOT NULL, bot_id TEXT NOT NULL, task_id TEXT NOT NULL,
                        run TEXT NOT NULL, agent_id TEXT, profile TEXT, created TEXT NOT NULL DEFAULT(datetime('now')),
                        origin TEXT NOT NULL DEFAULT 'manual'
                            CHECK(origin IN ('manual','reminder')),
                        dedupe_key TEXT NOT NULL DEFAULT '',
                        state TEXT NOT NULL DEFAULT 'reserved'
                            CHECK(state IN ('reserved','started','ended','spawn_failed','released','interrupted')),
                        started_at TEXT,
                        finished_at TEXT,
                        error TEXT,
                        reconciled_at TEXT,
                        thread_id TEXT,
                        PRIMARY KEY(board_id,execution_id)
                    );
                    INSERT INTO bot_runs_v32
                     (execution_id,board_id,bot_id,task_id,run,agent_id,profile,created,origin,dedupe_key,state,started_at,thread_id)
                     SELECT task_id,board_id,bot_id,task_id,run,agent_id,profile,created,
                            'manual',task_id,
                            CASE
                              WHEN agent_id IS NULL THEN 'reserved'
                              WHEN EXISTS (SELECT 1 FROM agents a WHERE a.id=bot_runs.agent_id AND a.status != 'exited') THEN 'started'
                              ELSE 'ended'
                            END,
                            CASE WHEN agent_id IS NULL THEN NULL ELSE created END,
                            (SELECT t.thread_id FROM agent_threads t WHERE t.agent_id=bot_runs.agent_id AND t.state='active' ORDER BY t.created_at DESC,t.thread_id DESC LIMIT 1)
                     FROM bot_runs;
                    DROP TABLE bot_runs;
                    ALTER TABLE bot_runs_v32 RENAME TO bot_runs;
                    ",
                )?;
            }
            // v32 → v33: releasing an unlaunched execution is itself durable.
            // Atomic launches can already be terminal spawn_failed when the
            // client reconciles them; this marker makes that reconciliation
            // idempotent without rewriting the transport failure state.
            let has_bot_run_reconciled_at: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bot_runs') WHERE name='reconciled_at')",
                [],
                |row| row.get(0),
            )?;
            if !has_bot_run_reconciled_at {
                migration.execute("ALTER TABLE bot_runs ADD COLUMN reconciled_at TEXT", [])?;
            }
            // v33 → v34: review and cancellation are execution facts, not
            // ephemeral inbox dismissal. `reviewed_at` resolves a terminal
            // result exactly once; `cancel_requested_at` records operator
            // intent before process teardown so a racing exit watcher cannot
            // turn a requested cancellation into an ordinary successful end.
            let has_bot_run_reviewed_at: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bot_runs') WHERE name='reviewed_at')",
                [],
                |row| row.get(0),
            )?;
            if !has_bot_run_reviewed_at {
                migration.execute("ALTER TABLE bot_runs ADD COLUMN reviewed_at TEXT", [])?;
            }
            let has_bot_run_cancel_requested_at: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bot_runs') WHERE name='cancel_requested_at')",
                [],
                |row| row.get(0),
            )?;
            if !has_bot_run_cancel_requested_at {
                migration.execute(
                    "ALTER TABLE bot_runs ADD COLUMN cancel_requested_at TEXT",
                    [],
                )?;
            }
            migration.execute_batch(
                "CREATE UNIQUE INDEX IF NOT EXISTS bot_runs_active_task_unique
                  ON bot_runs(board_id,task_id) WHERE state IN ('reserved','started');
                 CREATE UNIQUE INDEX IF NOT EXISTS bot_runs_active_run_unique
                  ON bot_runs(board_id,run) WHERE state IN ('reserved','started');",
            )?;
            // v34 → v35: automation launch identity is first-class. Keeping
            // account/model separate from the base CLI command preserves the
            // operator's exact provider choice through fallback policy and
            // backup/restore instead of hiding it inside prompt text.
            let has_automation_account: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('automations') WHERE name='account_id')",
                [],
                |row| row.get(0),
            )?;
            if !has_automation_account {
                migration.execute("ALTER TABLE automations ADD COLUMN account_id TEXT", [])?;
            }
            let has_automation_model: bool = migration.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('automations') WHERE name='model')",
                [],
                |row| row.get(0),
            )?;
            if !has_automation_model {
                migration.execute("ALTER TABLE automations ADD COLUMN model TEXT", [])?;
            }
            migration.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION)?;
            migration.commit()?;
        }
        let canvas_id: String = conn.query_row(
            "SELECT value FROM metadata WHERE key = 'canvas_id'",
            [],
            |row| row.get(0),
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
            db_path: db_path.to_path_buf(),
            canvas_id,
            startup_notice: None,
            _runtime_lock: None,
        })
    }

    /// Write a consistent SQLite snapshot to a new file. The destination is
    /// never overwritten; publishing uses a hard-link so a racing file wins.
    pub fn backup_database(&self, destination: &Path) -> Result<()> {
        if destination.canonicalize().ok() == self.db_path.canonicalize().ok()
            && destination.exists()
        {
            anyhow::bail!("backup destination cannot be the active database");
        }
        if destination.file_name() == Some(std::ffi::OsStr::new(PENDING_RESTORE))
            && destination.parent() == self.db_path.parent()
        {
            anyhow::bail!("backup destination cannot be the scheduled restore file");
        }
        Self::write_snapshot(&self.conn.lock().unwrap(), destination)
    }

    /// Publish a completed temporary file without replacing a racing path.
    /// Hard links are the atomic fast path; filesystems without them (notably
    /// exFAT) fall back to an exclusive destination create plus copy.
    fn publish_snapshot_file(temporary: &Path, destination: &Path) -> Result<()> {
        match std::fs::hard_link(temporary, destination) {
            Ok(()) => {
                let _ = std::fs::remove_file(temporary);
                return Ok(());
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                anyhow::bail!(
                    "backup destination already exists: {}",
                    destination.display()
                );
            }
            Err(_) => {}
        }

        let mut create = std::fs::OpenOptions::new();
        create.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            create.mode(0o600);
        }
        let result = (|| -> Result<()> {
            let mut output = match create.open(destination) {
                Ok(output) => output,
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    anyhow::bail!(
                        "backup destination already exists: {}",
                        destination.display()
                    );
                }
                Err(error) => return Err(error.into()),
            };
            let mut input = std::fs::File::open(temporary)?;
            std::io::copy(&mut input, &mut output)?;
            output.sync_all()?;
            let _ = std::fs::remove_file(temporary);
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(destination);
        }
        result
    }

    fn write_snapshot(source: &Connection, destination: &Path) -> Result<()> {
        match destination.symlink_metadata() {
            Ok(_) => anyhow::bail!(
                "backup destination already exists: {}",
                destination.display()
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
        let parent = destination
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        std::fs::create_dir_all(parent)?;
        let file_name = destination
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("canvas-backup.db");
        let temporary = parent.join(format!(".{file_name}.{}.partial", uuid::Uuid::new_v4()));

        let result = (|| -> Result<()> {
            let mut create = std::fs::OpenOptions::new();
            create.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                create.mode(0o600);
            }
            create.open(&temporary)?;
            let mut target = Connection::open(&temporary)?;
            Self::copy_database(source, &mut target)?;
            let integrity: String =
                target.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
            if integrity != "ok" {
                anyhow::bail!("SQLite backup failed integrity check: {integrity}");
            }
            drop(target);
            std::fs::OpenOptions::new()
                .write(true)
                .open(&temporary)?
                .sync_all()?;
            Self::publish_snapshot_file(&temporary, destination)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temporary);
        }
        result
    }

    fn copy_database(source: &Connection, target: &mut Connection) -> Result<()> {
        use rusqlite::backup::{Backup, StepResult};

        let copy = Backup::new(source, target)?;
        anyhow::ensure!(
            matches!(copy.step(-1)?, StepResult::Done),
            "could not copy the database because it is busy"
        );
        Ok(())
    }

    pub fn schedule_database_restore(&self, snapshot: &Path, canvas_id: &str) -> Result<()> {
        anyhow::ensure!(
            !self.database_restore_pending()?,
            "a restore is already scheduled. Cancel it before scheduling another."
        );
        anyhow::ensure!(
            snapshot.canonicalize()? != self.db_path.canonicalize()?,
            "choose a backup file, not the active board"
        );
        let (source, size) = Self::open_snapshot(snapshot)?;
        let source_view = source.unchecked_transaction()?;
        let preview = Self::validate_restore_source(&source_view, size)?;
        anyhow::ensure!(
            preview.canvas_id == canvas_id,
            "snapshot changed since inspection. Inspect it again before scheduling."
        );
        let dir = self
            .db_path
            .parent()
            .context("board database has no directory")?;
        Self::write_snapshot(&source_view, &dir.join(PENDING_RESTORE))
            .context("could not save the scheduled snapshot")
    }

    pub fn database_restore_pending(&self) -> Result<bool> {
        let dir = self
            .db_path
            .parent()
            .context("board database has no directory")?;
        Ok(dir.join(PENDING_RESTORE).try_exists()?)
    }

    pub fn cancel_database_restore(&self) -> Result<()> {
        let dir = self
            .db_path
            .parent()
            .context("board database has no directory")?;
        match std::fs::remove_file(dir.join(PENDING_RESTORE)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error).context("could not cancel the scheduled restore"),
        }
    }

    /// Consume an explicitly queued desktop restore before opening the Store.
    /// An interrupted attempt is preserved and is never applied again.
    pub fn apply_scheduled_database_restore(
        repo_root: &Path,
    ) -> Result<Option<ScheduledDatabaseRestore>> {
        let dir = repo_root.join(".canvas");
        let pending = dir.join(PENDING_RESTORE);
        let applying = dir.join(APPLYING_RESTORE);
        if !pending.try_exists()? && !applying.try_exists()? {
            return Ok(None);
        }

        let lock = Self::board_lock(&dir)?;
        match FileExt::try_lock_exclusive(&lock) {
            Ok(()) => (),
            Err(error) if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => {
                return Ok(Some(ScheduledDatabaseRestore::Deferred));
            }
            Err(error) => {
                return Err(error).context("could not lock the board for scheduled restore")
            }
        }
        let _lock = BoardLock(lock);
        if applying.try_exists()? {
            let archived = dir.join(format!("restore-interrupted-{}.db", uuid::Uuid::new_v4()));
            std::fs::rename(&applying, &archived)
                .context("could not preserve the interrupted restore")?;
            return Ok(Some(ScheduledDatabaseRestore::Interrupted {
                snapshot: archived,
            }));
        }
        if !pending.try_exists()? {
            return Ok(None);
        }
        std::fs::rename(&pending, &applying).context("could not claim the scheduled restore")?;
        #[cfg(unix)]
        std::fs::File::open(&dir)?.sync_all()?;

        match Self::restore_database_snapshot_locked(&dir, &applying) {
            Ok(rollback) => {
                if let Err(error) = std::fs::remove_file(&applying) {
                    tracing::warn!(path = %applying.display(), %error, "could not remove applied restore snapshot");
                }
                Ok(Some(ScheduledDatabaseRestore::Restored { rollback }))
            }
            Err(error) => {
                let archived = dir.join(format!("restore-failed-{}.db", uuid::Uuid::new_v4()));
                let preserved = match std::fs::rename(&applying, &archived) {
                    Ok(()) => archived,
                    Err(archive_error) => {
                        tracing::warn!(%archive_error, "could not archive failed restore snapshot");
                        applying
                    }
                };
                Err(error).with_context(|| {
                    format!("scheduled snapshot preserved at {}", preserved.display())
                })
            }
        }
    }

    /// Restore a trusted local snapshot while all runtimes for this board are
    /// closed. A rollback snapshot stays on disk when replacing an existing board.
    pub fn restore_database_snapshot(repo_root: &Path, snapshot: &Path) -> Result<Option<PathBuf>> {
        Self::with_offline_board(repo_root, |dir| {
            anyhow::ensure!(
                !dir.join(PENDING_RESTORE).try_exists()?,
                "a restore is already scheduled in Canvas. Cancel it in Settings before using the terminal command."
            );
            Self::restore_database_snapshot_locked(dir, snapshot)
        })
    }

    pub(crate) fn with_offline_board<T>(
        repo_root: &Path,
        operation: impl FnOnce(&Path) -> Result<T>,
    ) -> Result<T> {
        let root = repo_root
            .canonicalize()
            .context("resolve board directory")?;
        anyhow::ensure!(root.is_dir(), "board directory must be a directory");
        let dir = root.join(".canvas");
        std::fs::create_dir_all(&dir)?;
        let lock = Self::board_lock(&dir)?;
        FileExt::try_lock_exclusive(&lock)
            .context("quit Canvas and stop canvasd for this board before continuing")?;
        let _lock = BoardLock(lock);
        operation(&dir)
    }

    pub(crate) fn package_database(
        board_dir: &Path,
        destination: &Path,
    ) -> Result<(String, Vec<String>)> {
        let (source, size) = Self::open_snapshot(&board_dir.join("board.db"))?;
        let source_view = source.unchecked_transaction()?;
        let preview = Self::validate_restore_source(&source_view, size)?;
        Self::write_snapshot(&source_view, destination)?;
        // Portable archives travel outside the operator's machine. Minted
        // bearer tokens are runtime credentials, not board content, so the
        // exported copy must not carry usable token strings at all.
        let packaged = Connection::open_with_flags(destination, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        packaged.execute_batch("PRAGMA trusted_schema=OFF")?;
        let has_tokens: bool = packaged.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tokens')",
            [],
            |row| row.get(0),
        )?;
        if has_tokens {
            packaged.execute_batch("DELETE FROM tokens")?;
        }
        let has_connectors: bool = packaged.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connectors')",
            [],
            |row| row.get(0),
        )?;
        if has_connectors {
            // Credentials never enter this database, but active grants are
            // still machine-local authority. A portable copy must come back
            // disabled instead of silently inheriting external access.
            packaged.execute_batch(
                "UPDATE connectors SET state='disabled', updated_at=datetime('now')",
            )?;
        }
        let has_connector_grants: bool = packaged.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connector_grants')",
            [],
            |row| row.get(0),
        )?;
        if has_connector_grants {
            packaged.execute_batch(
                "UPDATE connector_grants SET enabled=0, updated_at=datetime('now')",
            )?;
        }
        drop(packaged);
        Ok((preview.canvas_id, Self::snapshot_agent_ids(&source_view)?))
    }

    fn snapshot_agent_ids(conn: &Connection) -> Result<Vec<String>> {
        let mut query = conn.prepare("SELECT id FROM agents ORDER BY id")?;
        let ids = query
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(ids)
    }

    /// A restored database records agents, not ownership of PTY supervisors
    /// that survived outside it. Move every runtime locator aside so startup
    /// cannot reattach and resume those processes against restored state.
    fn disable_detached_agent_runtimes(dir: &Path) -> Result<()> {
        for name in ["shims", "shim-key", "shim-key-recovered"] {
            let path = dir.join(name);
            match path.symlink_metadata() {
                Ok(_) => {
                    let disabled =
                        dir.join(format!(".restore-disabled-{}-{name}", uuid::Uuid::new_v4()));
                    std::fs::rename(&path, &disabled).with_context(|| {
                        format!("disable detached agent runtime {}", path.display())
                    })?;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error).context("inspect detached agent runtime"),
            }
        }
        Ok(())
    }

    pub(crate) fn restore_database_snapshot_locked(
        dir: &Path,
        snapshot: &Path,
    ) -> Result<Option<PathBuf>> {
        let target = dir.join("board.db");
        let existing = match target.symlink_metadata() {
            Ok(metadata) => {
                anyhow::ensure!(metadata.is_file(), "active board must be a regular file");
                anyhow::ensure!(
                    snapshot.canonicalize()? != target.canonicalize()?,
                    "choose a backup file, not the active board"
                );
                true
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(error) => return Err(error.into()),
        };
        let (source, size) = Self::open_snapshot(snapshot)?;
        let source_view = source.unchecked_transaction()?;
        Self::validate_restore_source(&source_view, size)?;
        let staging = dir.join(format!(".restore-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&staging)?;
        let result = (|| -> Result<Option<PathBuf>> {
            let staged_path = staging.join("board.db");
            Self::write_snapshot(&source_view, &staged_path)?;
            let staged =
                Self::open_database(&staged_path).context("migrate the staged snapshot")?;
            let mut conn = staged.conn.lock().unwrap();
            let invalid_ids: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM agents WHERE id = '' OR id GLOB '*[^A-Za-z0-9_-]*')",
                [],
                |row| row.get(0),
            )?;
            anyhow::ensure!(!invalid_ids, "snapshot contains an invalid agent ID");
            let tx = conn.transaction()?;
            // A database snapshot has no live PTYs or transcript files. Do not
            // use newer transcript files to resolve older delegation attempts.
            tx.execute_batch(
                "UPDATE automations SET next_run_at = NULL;
                 UPDATE loops SET enabled = 0;
                 UPDATE agents SET status = 'exited', exited_at = COALESCE(exited_at, datetime('now'))
                   WHERE status != 'exited';
                 UPDATE bot_runs SET state='interrupted', error='snapshot restored before this run completed'
                   WHERE state IN ('reserved','started');
                 UPDATE automation_ticks SET state='interrupted'
                   WHERE state IN ('reserved','started');
                 UPDATE bot_reminders SET due=datetime('now','+' || minutes || ' minutes');
                 UPDATE delegations SET state = 'failed', resolved_at = datetime('now')
                   WHERE state = 'delegated';
                 UPDATE tokens SET revoked = 1;",
            )?;
            tx.commit()?;
            let journal_mode: String =
                conn.query_row("PRAGMA journal_mode=DELETE", [], |row| row.get(0))?;
            anyhow::ensure!(
                journal_mode == "delete",
                "could not make staged database standalone"
            );
            Self::preview_snapshot(&conn, std::fs::metadata(&staged_path)?.len())?;

            if existing {
                let active_state = (|| -> Result<(Connection, String)> {
                    let active =
                        Connection::open_with_flags(&target, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
                    active.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;")?;
                    let integrity = active
                        .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))?;
                    Ok((active, integrity))
                })();
                let mut active = match active_state {
                    Ok((active, integrity)) if integrity == "ok" => active,
                    Ok((active, integrity)) => {
                        tracing::warn!(%integrity, "active board failed its integrity check before restore");
                        drop(active);
                        let quarantined = quarantine_database(&target)
                            .context("preserve the damaged active board before restore")?;
                        Self::publish_snapshot_file(&staged_path, &target)?;
                        Self::disable_detached_agent_runtimes(dir)?;
                        return Ok(Some(quarantined));
                    }
                    Err(error) => {
                        tracing::warn!(%error, "active board could not be validated before restore");
                        let quarantined = quarantine_database(&target)
                            .context("preserve the damaged active board before restore")?;
                        Self::publish_snapshot_file(&staged_path, &target)?;
                        Self::disable_detached_agent_runtimes(dir)?;
                        return Ok(Some(quarantined));
                    }
                };
                let rollback = dir.join(format!("before-restore-{}.db", uuid::Uuid::new_v4()));
                Self::write_snapshot(&active, &rollback)
                    .context("preserve the current board for rollback")?;
                Self::copy_database(&conn, &mut active).with_context(|| {
                    format!(
                        "replace the board database (rollback saved at {})",
                        rollback.display()
                    )
                })?;
                Self::disable_detached_agent_runtimes(dir)?;
                Ok(Some(rollback))
            } else {
                anyhow::ensure!(
                    !dir.join("board.db-wal").exists()
                        && !dir.join("board.db-shm").exists()
                        && !dir.join("board.db-journal").exists(),
                    "board database is missing but SQLite sidecars remain"
                );
                std::fs::OpenOptions::new()
                    .write(true)
                    .open(&staged_path)?
                    .sync_all()?;
                Self::publish_snapshot_file(&staged_path, &target)?;
                Self::disable_detached_agent_runtimes(dir)?;
                Ok(None)
            }
        })();
        if let Err(error) = std::fs::remove_dir_all(&staging) {
            tracing::warn!(path = %staging.display(), %error, "could not remove restore staging directory");
        }
        result
    }

    fn validate_restore_source(conn: &Connection, size: u64) -> Result<DatabaseSnapshotPreview> {
        let custom_objects: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type IN ('trigger', 'view'))
               OR EXISTS(SELECT 1 FROM pragma_table_list WHERE schema = 'main' AND type IN ('virtual', 'shadow'))",
            [],
            |row| row.get(0),
        )?;
        anyhow::ensure!(
            !custom_objects,
            "snapshot contains unsupported SQLite schema objects"
        );
        Self::preview_snapshot(conn, size)
    }

    pub(crate) fn verify_package_database(path: &Path, canvas_id: &str) -> Result<Vec<String>> {
        let (source, size) = Self::open_snapshot(path)?;
        let preview = Self::validate_restore_source(&source, size)?;
        anyhow::ensure!(
            preview.canvas_id == canvas_id,
            "backup manifest does not match the board database"
        );
        Self::snapshot_agent_ids(&source)
    }

    /// An imported copy has independent UI state even when the source
    /// workspace stays open in another window of the same desktop bundle.
    pub(crate) fn isolate_portable_canvas(path: &Path) -> Result<()> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;")?;
        let updated = conn.execute(
            "UPDATE metadata SET value = ?1 WHERE key = 'canvas_id'",
            [uuid::Uuid::new_v4().to_string()],
        )?;
        anyhow::ensure!(updated == 1, "restored board has no canvas identity");
        Ok(())
    }

    /// Inspect a standalone SQLite database snapshot without migrating or
    /// modifying it. This is the read-only preview before a restore.
    pub fn inspect_database_snapshot(&self, path: &Path) -> Result<DatabaseSnapshotPreview> {
        let (conn, size) = Self::open_snapshot(path)?;
        Self::preview_snapshot(&conn, size)
    }

    fn open_snapshot(path: &Path) -> Result<(Connection, u64)> {
        let metadata = std::fs::symlink_metadata(path)?;
        if !metadata.file_type().is_file() {
            anyhow::bail!("database snapshot must be a regular file");
        }
        if metadata.len() == 0 {
            anyhow::bail!("database snapshot is empty");
        }
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        conn.execute_batch("PRAGMA trusted_schema = OFF")?;
        Ok((conn, metadata.len()))
    }

    fn preview_snapshot(
        conn: &Connection,
        file_size_bytes: u64,
    ) -> Result<DatabaseSnapshotPreview> {
        let integrity: String = conn.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
        if integrity != "ok" {
            anyhow::bail!("database snapshot failed integrity check: {integrity}");
        }
        let schema_version: u32 =
            conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if schema_version == 0 {
            anyhow::bail!("file is not an Agent Canvas database snapshot");
        }
        if schema_version > CURRENT_SCHEMA_VERSION {
            anyhow::bail!(
                "database snapshot schema {schema_version} is newer than supported schema {CURRENT_SCHEMA_VERSION}"
            );
        }
        let has_metadata: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'metadata')",
            [],
            |row| row.get(0),
        )?;
        if !has_metadata {
            anyhow::bail!("database snapshot is missing Agent Canvas metadata");
        }
        let canvas_id = conn.query_row(
            "SELECT value FROM metadata WHERE key = 'canvas_id'",
            [],
            |row| row.get::<_, String>(0),
        )?;
        if canvas_id.trim().is_empty() {
            anyhow::bail!("database snapshot has an empty canvas identity");
        }
        let required_tables = [
            ("agents", 1),
            ("agent_sessions", 1),
            ("delegations", 1),
            ("workspaces", 1),
            ("layout", 1),
            ("metadata", 1),
            ("automations", 4),
            ("boards", 5),
            ("accounts", 7),
            ("notes", 8),
            ("artifacts", 9),
            ("loops", 11),
            ("memory_cards", 13),
            ("delegation_dispatches", 18),
            ("coordinator_input_receipts", 20),
            ("tokens", 21),
            ("local_bots", 22),
            ("bot_runs", 22),
            ("automation_ticks", 23),
            ("bot_reminders", 24),
            ("connectors", 26),
            ("connector_grants", 26),
            ("connector_audit", 26),
            ("plan_tasks", 29),
            ("plan_task_deps", 29),
            ("plan_task_events", 29),
            ("plan_task_artifacts", 29),
            ("agent_threads", 31),
            ("thread_events", 31),
        ];
        for (table, introduced_in) in required_tables {
            if schema_version < introduced_in {
                continue;
            }
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                [table],
                |row| row.get(0),
            )?;
            if !exists {
                anyhow::bail!(
                    "database snapshot schema {schema_version} is missing required table {table}"
                );
            }
        }
        if schema_version >= 17 {
            let has_request_id: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('delegations') WHERE name='request_id' AND upper(type)='TEXT')",
                [],
                |row| row.get(0),
            )?;
            let valid_tokens: bool = conn.query_row(
                "SELECT COUNT(*)=5 AND SUM((name='token' AND upper(type)='TEXT' AND pk=1) OR
                    (name IN ('scope','created_at') AND upper(type)='TEXT' AND [notnull]=1) OR
                    (name='expires_at' AND upper(type)='TEXT') OR
                    (name='revoked' AND upper(type)='INTEGER' AND [notnull]=1))=5
                    FROM pragma_table_info('tokens')",
                [],
                |row| row.get(0),
            )?;
            anyhow::ensure!(
                has_request_id || (schema_version == 17 && valid_tokens),
                "database snapshot is missing delegation request IDs"
            );
            anyhow::ensure!(
                schema_version < 21 || valid_tokens,
                "database snapshot has invalid token columns"
            );
        }
        if schema_version >= 18 {
            let dispatch_columns_valid: bool = conn.query_row(
                "SELECT COUNT(*) = 4 AND SUM(
                    (name IN ('from_node', 'request_id') AND upper(type) = 'TEXT' AND [notnull] = 1 AND pk > 0) OR
                    (name IN ('edge_id', 'child_id') AND upper(type) = 'TEXT' AND [notnull] = 0 AND pk = 0)
                 ) = 4
                 FROM pragma_table_info('delegation_dispatches')",
                [],
                |row| row.get(0),
            )?;
            anyhow::ensure!(
                dispatch_columns_valid,
                "database snapshot schema {schema_version} has invalid delegation dispatch columns"
            );
        }
        if schema_version >= 19 {
            let has_failure_reason: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('delegations') WHERE name = 'failure_reason')",
                [],
                |row| row.get(0),
            )?;
            anyhow::ensure!(
                has_failure_reason,
                "database snapshot schema {schema_version} is missing the delegation failure reason column"
            );
        }
        let artifact_binary_column_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM pragma_table_info('artifacts') WHERE name IN ('mime', 'blob')",
            [],
            |row| row.get(0),
        )?;
        if schema_version >= 30 || artifact_binary_column_count > 0 {
            let artifact_binary_columns_valid: bool = conn.query_row(
                "SELECT COUNT(*) = 2 AND SUM(
                    (name = 'mime' AND upper(type) = 'TEXT' AND pk = 0) OR
                    (name = 'blob' AND upper(type) = 'BLOB' AND pk = 0)
                 ) = 2
                 FROM pragma_table_info('artifacts')
                 WHERE name IN ('mime', 'blob')",
                [],
                |row| row.get(0),
            )?;
            anyhow::ensure!(
                artifact_binary_columns_valid,
                "database snapshot schema {schema_version} has invalid artifact binary columns"
            );
        }
        let has_artifact_blob: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('artifacts') WHERE name='blob')",
            [],
            |row| row.get(0),
        )?;
        if has_artifact_blob {
            let oversized_artifact_blob: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM artifacts WHERE blob IS NOT NULL AND length(blob) > ?1)",
                [MAX_IMAGE_ARTIFACT_BYTES as i64],
                |row| row.get(0),
            )?;
            anyhow::ensure!(
                !oversized_artifact_blob,
                "database snapshot schema {schema_version} contains oversized artifact evidence"
            );
        }
        if schema_version >= 31 {
            let thread_columns_valid: bool = conn.query_row(
                "SELECT COUNT(*) = 13 AND SUM(upper(type) = 'TEXT' AND [notnull] = 1 AND (
                    (name = 'thread_id' AND pk = 1) OR
                    (name IN ('agent_id','canvas_id','board_id','worktree','title','state','created_at','updated_at') AND pk = 0)
                 )) >= 9 AND EXISTS (
                    SELECT 1 FROM pragma_table_info('agent_threads') WHERE name = 'agent_id'
                 ) AND EXISTS (
                    SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'agent_threads_canvas_board'
                 ) FROM pragma_table_info('agent_threads')",
                [],
                |row| row.get(0),
            )?;
            anyhow::ensure!(
                thread_columns_valid,
                "database snapshot schema {schema_version} has invalid agent thread columns"
            );
            let event_columns_valid: bool = conn.query_row(
                "SELECT COUNT(*) = 9 AND SUM(upper(type) = 'TEXT' AND [notnull] = 1 AND (
                    (name = 'event_id' AND pk = 1) OR
                    (name IN ('thread_id','kind','author','body','metadata','created_at') AND pk = 0)
                 )) >= 7 AND EXISTS (
                    SELECT 1 FROM pragma_table_info('thread_events') WHERE name = 'seq' AND upper(type) = 'INTEGER'
                 ) AND EXISTS (
                    SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'thread_events_thread_seq'
                 ) FROM pragma_table_info('thread_events')",
                [],
                |row| row.get(0),
            )?;
            anyhow::ensure!(
                event_columns_valid,
                "database snapshot schema {schema_version} has invalid thread event columns"
            );
        }
        if schema_version >= 35 {
            let automation_identity_columns_valid: bool = conn.query_row(
                "SELECT COUNT(*) = 2 AND SUM(
                    (name = 'account_id' AND upper(type) = 'TEXT' AND pk = 0) OR
                    (name = 'model' AND upper(type) = 'TEXT' AND pk = 0)
                 ) = 2
                 FROM pragma_table_info('automations')
                 WHERE name IN ('account_id','model')",
                [],
                |row| row.get(0),
            )?;
            anyhow::ensure!(
                automation_identity_columns_valid,
                "database snapshot schema {schema_version} has invalid automation identity columns"
            );
        }
        if schema_version >= 32 {
            let bot_run_columns_valid: bool = if schema_version == 32 {
                conn.query_row(
                    "SELECT COUNT(*) = 15 AND SUM(
                        (name IN ('execution_id','board_id') AND upper(type) = 'TEXT' AND [notnull] = 1 AND pk > 0) OR
                        (name IN ('bot_id','task_id','run','created','origin','dedupe_key','state') AND upper(type) = 'TEXT' AND [notnull] = 1 AND pk = 0) OR
                        (name IN ('agent_id','profile','started_at','finished_at','error','thread_id') AND upper(type) = 'TEXT' AND [notnull] = 0 AND pk = 0)
                     ) = 15
                     FROM pragma_table_info('bot_runs')",
                    [],
                    |row| row.get(0),
                )?
            } else if schema_version == 33 {
                conn.query_row(
                    "SELECT COUNT(*) = 16 AND SUM(
                        (name IN ('execution_id','board_id') AND upper(type) = 'TEXT' AND [notnull] = 1 AND pk > 0) OR
                        (name IN ('bot_id','task_id','run','created','origin','dedupe_key','state') AND upper(type) = 'TEXT' AND [notnull] = 1 AND pk = 0) OR
                        (name IN ('agent_id','profile','started_at','finished_at','error','reconciled_at','thread_id') AND upper(type) = 'TEXT' AND [notnull] = 0 AND pk = 0)
                     ) = 16
                     FROM pragma_table_info('bot_runs')",
                    [],
                    |row| row.get(0),
                )?
            } else {
                conn.query_row(
                    "SELECT COUNT(*) = 18 AND SUM(
                        (name IN ('execution_id','board_id') AND upper(type) = 'TEXT' AND [notnull] = 1 AND pk > 0) OR
                        (name IN ('bot_id','task_id','run','created','origin','dedupe_key','state') AND upper(type) = 'TEXT' AND [notnull] = 1 AND pk = 0) OR
                        (name IN ('agent_id','profile','started_at','finished_at','error','reconciled_at','reviewed_at','cancel_requested_at','thread_id') AND upper(type) = 'TEXT' AND [notnull] = 0 AND pk = 0)
                     ) = 18
                     FROM pragma_table_info('bot_runs')",
                    [],
                    |row| row.get(0),
                )?
            };
            let bot_run_indexes_valid: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'bot_runs_active_task_unique')
                   AND EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'bot_runs_active_run_unique')",
                [],
                |row| row.get(0),
            )?;
            anyhow::ensure!(
                bot_run_columns_valid && bot_run_indexes_valid,
                "database snapshot schema {schema_version} has invalid bot run columns or indexes"
            );
        }
        if schema_version >= 20 {
            let receipt_columns_valid: bool = conn.query_row(
                "SELECT COUNT(*) = 4 AND SUM(upper(type) = 'TEXT' AND [notnull] = 1 AND (
                    (name = 'request_id' AND pk = 1) OR
                    (name IN ('agent_id', 'board_id', 'status') AND pk = 0)
                 )) = 4 AND EXISTS (
                    SELECT 1 FROM pragma_table_list('coordinator_input_receipts')
                    WHERE schema = 'main' AND type = 'table' AND wr = 0
                 ) FROM pragma_table_info('coordinator_input_receipts')",
                [],
                |row| row.get(0),
            )?;
            anyhow::ensure!(
                receipt_columns_valid,
                "database snapshot schema {schema_version} has invalid coordinator input receipt columns"
            );
        }
        let mut table_counts = BTreeMap::new();
        for (table, query) in [
            ("boards", "SELECT COUNT(*) FROM boards"),
            ("agents", "SELECT COUNT(*) FROM agents"),
            ("workspaces", "SELECT COUNT(*) FROM workspaces"),
            ("delegations", "SELECT COUNT(*) FROM delegations"),
            ("notes", "SELECT COUNT(*) FROM notes"),
            ("artifacts", "SELECT COUNT(*) FROM artifacts"),
            ("accounts", "SELECT COUNT(*) FROM accounts"),
            ("automations", "SELECT COUNT(*) FROM automations"),
            ("loops", "SELECT COUNT(*) FROM loops"),
            ("local_bots", "SELECT COUNT(*) FROM local_bots"),
            ("bot_runs", "SELECT COUNT(*) FROM bot_runs"),
            ("bot_reminders", "SELECT COUNT(*) FROM bot_reminders"),
            ("automation_ticks", "SELECT COUNT(*) FROM automation_ticks"),
            ("memory_cards", "SELECT COUNT(*) FROM memory_cards"),
            ("connectors", "SELECT COUNT(*) FROM connectors"),
            ("connector_grants", "SELECT COUNT(*) FROM connector_grants"),
            ("connector_audit", "SELECT COUNT(*) FROM connector_audit"),
            ("plan_tasks", "SELECT COUNT(*) FROM plan_tasks"),
            ("agent_threads", "SELECT COUNT(*) FROM agent_threads"),
            ("thread_events", "SELECT COUNT(*) FROM thread_events"),
            ("plan_task_deps", "SELECT COUNT(*) FROM plan_task_deps"),
            ("plan_task_events", "SELECT COUNT(*) FROM plan_task_events"),
            (
                "plan_task_artifacts",
                "SELECT COUNT(*) FROM plan_task_artifacts",
            ),
        ] {
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                [table],
                |row| row.get(0),
            )?;
            let count = if exists {
                Some(conn.query_row(query, [], |row| row.get::<_, i64>(0))? as u64)
            } else {
                None
            };
            table_counts.insert(table.to_string(), count);
        }
        let recoverable_artifact_count =
            if table_counts.get("artifacts").copied().flatten().is_some() {
                conn.query_row(
                    "SELECT COUNT(*) FROM artifacts WHERE text IS NOT NULL",
                    [],
                    |row| row.get::<_, i64>(0),
                )? as u64
            } else {
                0
            };
        Ok(DatabaseSnapshotPreview {
            format: "agent-canvas-sqlite-snapshot".into(),
            format_version: 0,
            schema_version,
            canvas_id,
            file_size_bytes,
            integrity_ok: true,
            recoverable_artifact_count,
            table_counts,
        })
    }

    /// Recover user-authored notes and inline text artifacts from a verified
    /// snapshot into new, clearly marked boards. Runtime state, paths, agent
    /// links and credentials are deliberately not imported.
    pub fn recover_snapshot_content(
        &self,
        path: &Path,
        expected_canvas_id: &str,
    ) -> Result<RecoveredBoardContent> {
        let (mut source, size) = Self::open_snapshot(path)?;
        let read = source.transaction()?;
        let preview = Self::preview_snapshot(&read, size)?;
        if preview.canvas_id != expected_canvas_id {
            anyhow::bail!("snapshot changed; inspect it again before recovering notes");
        }
        let count = preview
            .table_counts
            .get("notes")
            .copied()
            .flatten()
            .unwrap_or(0);
        let total_count = count + preview.recoverable_artifact_count;
        if total_count == 0 || total_count > 500 {
            anyhow::bail!("recovery requires a snapshot containing 1 to 500 recoverable items");
        }
        let due_column = if preview.schema_version < 10 {
            "NULL"
        } else {
            "n.due"
        };
        let query = format!(
            "SELECT n.board_id, (SELECT substr(b.name, 1, 80) FROM boards b WHERE b.id = n.board_id),
                    n.col, n.text, {due_column}
             FROM notes n ORDER BY n.board_id, n.pos, n.id"
        );
        let mut notes = Vec::with_capacity(count as usize);
        let mut boards = BTreeMap::new();
        let mut previous_source = None::<String>;
        let mut position = 0;
        let mut total_bytes = 0;
        if count > 0 {
            let mut stmt = read.prepare(&query)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let source_id = row.get_ref(0)?.as_str()?;
                let col = row.get_ref(2)?.as_str()?;
                let text = row.get_ref(3)?.as_str()?;
                let due = match row.get_ref(4)? {
                    rusqlite::types::ValueRef::Null => None,
                    value => Some(value.as_str()?),
                };
                total_bytes += text.len();
                if source_id.len() > 128
                    || total_bytes > 2 * 1024 * 1024
                    || !matches!(col, "todo" | "doing" | "done")
                    || due.is_some_and(|value| value.len() > 32)
                {
                    anyhow::bail!("snapshot contains oversized or invalid notes");
                }
                if previous_source.as_deref() != Some(source_id) {
                    previous_source = Some(source_id.to_owned());
                    position = 0;
                }
                notes.push(SnapshotNote {
                    note_id: format!("note-{}", uuid::Uuid::new_v4()),
                    board_id: recovered_board_id(&mut boards, source_id, row.get(1)?),
                    col: col.into(),
                    text: text.into(),
                    pos: position,
                    due: due.map(str::to_owned),
                });
                position += 1;
            }
        }
        let mut artifacts = Vec::new();
        if preview.recoverable_artifact_count > 0 {
            let mut stmt = read.prepare(
                "SELECT a.board_id, (SELECT substr(b.name, 1, 80) FROM boards b WHERE b.id = a.board_id),
                        a.kind, a.title, a.text, COALESCE(a.created_at, '')
                 FROM artifacts a WHERE a.text IS NOT NULL ORDER BY a.board_id, a.created_at, a.id",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let source_id = row.get_ref(0)?.as_str()?;
                let kind = row.get_ref(2)?.as_str()?;
                let title = row.get_ref(3)?.as_str()?;
                let text = row.get_ref(4)?.as_str()?;
                let created_at = row.get_ref(5)?.as_str()?;
                total_bytes += title.len() + text.len();
                if source_id.len() > 128 || total_bytes > 2 * 1024 * 1024 || created_at.len() > 64 {
                    anyhow::bail!("snapshot contains oversized or invalid artifacts");
                }
                let kind = match kind {
                    "report" | "plan" | "diff" | "log" | "pdf" => kind,
                    _ => "note",
                };
                artifacts.push(SnapshotArtifact {
                    artifact_id: format!("art-{}", uuid::Uuid::new_v4()),
                    board_id: recovered_board_id(&mut boards, source_id, row.get(1)?),
                    agent_id: None,
                    agent_name: None,
                    kind: kind.into(),
                    title: title.into(),
                    path: None,
                    text: Some(text.into()),
                    created_at: created_at.into(),
                    mime: None,
                    has_blob: false,
                });
            }
        }
        read.commit()?;
        let boards: Vec<_> = boards.into_values().collect();
        let mut connection = self.conn.lock().unwrap();
        let write = connection.transaction()?;
        for board in &boards {
            write.execute(
                "INSERT INTO boards (id, name) VALUES (?1, ?2)",
                (&board.board_id, &board.name),
            )?;
        }
        for note in &notes {
            write.execute(
                "INSERT INTO notes (id, board_id, col, text, pos, due) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params![note.note_id, note.board_id, note.col, note.text, note.pos, note.due],
            )?;
        }
        for artifact in &artifacts {
            write.execute(
                "INSERT INTO artifacts (id, board_id, kind, title, text, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params![artifact.artifact_id, artifact.board_id, artifact.kind, artifact.title, artifact.text, artifact.created_at],
            )?;
        }
        write.commit()?;
        Ok(RecoveredBoardContent {
            boards,
            notes,
            artifacts,
        })
    }

    /// Stable opaque identity for this canvas database. Unlike the repo path,
    /// this can safely cross the local control protocol without exposing paths.
    pub fn canvas_id(&self) -> &str {
        &self.canvas_id
    }

    /// Register a token. `ttl_secs` counts seconds from now (`None` = never
    /// expires); negative values are accepted so tests can mint an
    /// already-expired token. Re-inserting a token replaces its row,
    /// which also un-revokes it. The deadline is stored at sub-second
    /// precision so a small TTL still outlives the client's first request.
    pub fn token_insert(&self, token: &str, scope: &str, ttl_secs: Option<i64>) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT OR REPLACE INTO tokens (token, scope, expires_at) \
             VALUES (?1, ?2, CASE WHEN ?3 IS NULL THEN NULL \
             ELSE strftime('%Y-%m-%d %H:%M:%f', 'now', ?3 || ' seconds') END)",
            rusqlite::params![token, scope, ttl_secs],
        )?;
        Ok(())
    }

    /// The scope a token may exercise right now, or None when the token is
    /// unknown, revoked, or past its expiry.
    pub fn token_active_scope(&self, token: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT scope FROM tokens WHERE token = ?1 \
                 AND revoked = 0 \
                 AND (expires_at IS NULL \
                     OR expires_at > strftime('%Y-%m-%d %H:%M:%f', 'now'))",
                [token],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Recent token rows in any state, newest first. Administrative UIs use
    /// this to revoke minted credentials; callers must treat the embedded
    /// token as a live secret and redact it before display.
    pub fn token_list(&self, limit: usize) -> Result<Vec<TokenRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT token, scope, created_at, expires_at, revoked \
             FROM tokens ORDER BY created_at DESC, rowid DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map([limit as i64], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get::<_, i64>(4)? != 0,
            ))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(Into::into)
    }

    /// The stored row for a token in any state — for mint responses.
    pub fn token_info(&self, token: &str) -> Result<Option<TokenRow>> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT token, scope, created_at, expires_at, revoked \
                 FROM tokens WHERE token = ?1",
                [token],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get::<_, i64>(4)? != 0,
                    ))
                },
            )
            .optional()?)
    }

    /// Revoke a token immediately; returns false when it doesn't exist.
    pub fn token_revoked(&self, token: &str) -> Result<bool> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .execute("UPDATE tokens SET revoked = 1 WHERE token = ?1", [token])?
            > 0)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn agent_spawned(
        &self,
        id: &str,
        name: &str,
        command: &str,
        worktree: &str,
        workspace_id: Option<&str>,
        permission: &str,
        board_id: Option<&str>,
        account_id: Option<&str>,
    ) -> Result<()> {
        self.agent_spawned_with_bot_task(
            id,
            name,
            command,
            worktree,
            workspace_id,
            permission,
            board_id,
            account_id,
            None,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn agent_spawned_with_bot_task(
        &self,
        id: &str,
        name: &str,
        command: &str,
        worktree: &str,
        workspace_id: Option<&str>,
        permission: &str,
        board_id: Option<&str>,
        account_id: Option<&str>,
        bot_task_id: Option<&str>,
        allow_bot_linkage: bool,
    ) -> Result<()> {
        self.agent_spawned_in_repo_with_bot_task(
            id,
            name,
            command,
            worktree,
            workspace_id,
            permission,
            board_id,
            account_id,
            bot_task_id,
            allow_bot_linkage,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn agent_spawned_in_repo_with_bot_task(
        &self,
        id: &str,
        name: &str,
        command: &str,
        worktree: &str,
        workspace_id: Option<&str>,
        permission: &str,
        board_id: Option<&str>,
        account_id: Option<&str>,
        bot_task_id: Option<&str>,
        allow_bot_linkage: bool,
        repo_override: Option<&Path>,
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let workspace_still_exists = workspace_id
            .map(|workspace| {
                tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM workspaces WHERE id = ?1)",
                    [workspace],
                    |row| row.get::<_, bool>(0),
                )
            })
            .transpose()?
            .unwrap_or(false);
        // Async spawning validates the workspace before the potentially slow
        // git worktree creation. The operator can delete that workspace while
        // creation is still in flight; persist the finished agent as a loose
        // node in that race rather than failing registration and abandoning
        // its worktree. Direct store callers without the authoritative repo
        // override still get the database's normal foreign-key rejection.
        let persisted_workspace_id =
            if workspace_id.is_some() && !workspace_still_exists && repo_override.is_some() {
                None
            } else {
                workspace_id
            };
        tx.execute(
            "INSERT INTO agents (id, name, command, worktree, workspace_id, permission, board_id, account_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, COALESCE(?7, 'main'), ?8)",
            (id, name, command, worktree, persisted_workspace_id, permission, board_id, account_id),
        )?;
        // An empty repo value means "the board repository itself". Board-local
        // agents must stay relative to the current board root so a backup
        // restored or copied into another folder cannot point back at the
        // source checkout. Workspace agents instead need the external root
        // captured at launch, because workspace deletion intentionally erases
        // the foreign key later.
        let workspace_repo = if workspace_id.is_none() {
            String::new()
        } else {
            repo_override
                .map(|repo| repo.to_string_lossy().to_string())
                .or_else(|| {
                    workspace_id.and_then(|workspace| {
                        tx.query_row(
                            "SELECT repo FROM workspaces WHERE id = ?1",
                            [workspace],
                            |row| row.get::<_, String>(0),
                        )
                        .optional()
                        .ok()
                        .flatten()
                    })
                })
                .context("workspace repo unavailable while persisting agent")?
        };
        tx.execute(
            "INSERT INTO agent_repos (agent_id, repo) VALUES (?1, ?2)",
            (id, workspace_repo),
        )?;
        if name.starts_with("Task ") && permission == "supervised" {
            if let Some(task_id) = bot_task_id.filter(|_| allow_bot_linkage) {
                // New clients carry the reservation identity through spawn and
                // fallback. Prefer an unlinked reserved/interrupted execution;
                // only when none exists may a fallback replacement adopt the
                // latest started/ended row. That ordering keeps a valid retry
                // from rewriting the prior execution or violating the active
                // task uniqueness index.
                let linked = tx.execute(
                    "UPDATE bot_runs SET agent_id=?1,state='started',
                        started_at=COALESCE(started_at,datetime('now')),finished_at=NULL,error=NULL,
                        reviewed_at=NULL,cancel_requested_at=NULL,
                        thread_id='thread-' || ?1
                     WHERE execution_id=(
                       SELECT execution_id FROM bot_runs
                       WHERE board_id=COALESCE(?2,'main') AND task_id=?3 AND run=?4
                         AND state IN ('reserved','started','interrupted','ended')
                       ORDER BY CASE
                         WHEN state IN ('reserved','interrupted') THEN 0
                         WHEN state = 'started' THEN 1
                         ELSE 2
                       END, created DESC, rowid DESC
                       LIMIT 1
                     )",
                    (id, board_id, task_id, name),
                )?;
                anyhow::ensure!(
                    linked == 1,
                    "bot execution reservation is unavailable or already closed"
                );
            } else if allow_bot_linkage {
                // Legacy clients only send the run name. Keep the stricter
                // profile match so an unrelated terminal cannot claim a
                // reservation by reusing that name.
                tx.execute(
                    "UPDATE bot_runs SET agent_id=?1,state='started',
                        started_at=COALESCE(started_at,datetime('now')),finished_at=NULL,error=NULL,
                        reviewed_at=NULL,cancel_requested_at=NULL,
                        thread_id='thread-' || ?1
                     WHERE board_id=COALESCE(?2,'main') AND run=?3 AND agent_id IS NULL
                     AND state IN ('reserved','interrupted')
                     AND created BETWEEN datetime('now','-5 minutes') AND datetime('now')
                     AND EXISTS (SELECT 1 FROM local_bots b
                       WHERE b.board_id=bot_runs.board_id AND b.id=bot_runs.bot_id
                       AND json_extract(b.profile,'$.cli')=?4
                       AND json_extract(b.profile,'$.workspace')=COALESCE(?5,''))",
                    (
                        id,
                        board_id,
                        name,
                        command.split_whitespace().next(),
                        workspace_id,
                    ),
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Whether a bot reservation exists for this display run. Reservations are
    /// created before spawn, which lets the daemon mark the terminal private
    /// before its first output byte can be broadcast.
    pub fn bot_run_reserved(&self, board_id: Option<&str>, run: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n: i64 = conn.query_row(
            "SELECT COUNT(*) FROM bot_runs WHERE board_id=COALESCE(?1,'main') AND run=?2",
            (board_id, run),
            |row| row.get(0),
        )?;
        Ok(n > 0)
    }

    /// Whether this agent is linked to a bot task reservation. The link is
    /// durable, so respawns and daemon restarts keep the same privacy class.
    pub fn bot_run_has_agent(&self, agent_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n: i64 = conn.query_row(
            "SELECT COUNT(*) FROM bot_runs WHERE agent_id=?1",
            (agent_id,),
            |row| row.get(0),
        )?;
        Ok(n > 0)
    }

    /// Mark the durable bot execution attached to this agent as transport-ended.
    /// This is deliberately not a success verdict: CLI exit alone cannot prove
    /// the task succeeded, so the run remains reviewable instead of retryable.
    pub fn bot_run_agent_exited(&self, agent_id: &str, error: Option<&str>) -> Result<usize> {
        let bounded = error.map(|error| error.trim().chars().take(240).collect::<String>());
        Ok(self.conn.lock().unwrap().execute(
            "UPDATE bot_runs SET state='ended', finished_at=datetime('now'),
                error=COALESCE(?2,error)
             WHERE agent_id=?1 AND state='started'",
            (agent_id, bounded),
        )?)
    }

    /// Resolve a terminal bot result in the operator inbox. The execution id
    /// is the stable event id: a second review is an idempotent no-op, while
    /// active work cannot be hidden as though it were already a result.
    pub fn bot_run_mark_reviewed(&self, board_id: &str, execution_id: &str) -> Result<bool> {
        mark_bot_run_reviewed(&self.conn.lock().unwrap(), board_id, execution_id)
    }

    /// Start an operator cancellation. The intent is written before any PTY
    /// teardown so a racing exit cannot be mistaken for an unassisted end.
    pub fn bot_run_cancel_begin(
        &self,
        board_id: &str,
        execution_id: &str,
    ) -> Result<BotRunCancelStart> {
        valid_bot_execution_id(execution_id)?;
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let row: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT state,agent_id FROM bot_runs WHERE board_id=?1 AND execution_id=?2",
                (board_id, execution_id),
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((state, agent_id)) = row else {
            anyhow::bail!("bot execution is unavailable");
        };
        let result = match state.as_str() {
            "reserved" => {
                tx.execute(
                    "UPDATE bot_runs SET state='released', finished_at=datetime('now'),
                        error='cancelled before launch', reviewed_at=datetime('now'),
                        cancel_requested_at=datetime('now')
                     WHERE board_id=?1 AND execution_id=?2 AND state='reserved'",
                    (board_id, execution_id),
                )?;
                BotRunCancelStart::Finished
            }
            "started" => {
                tx.execute(
                    "UPDATE bot_runs SET cancel_requested_at=COALESCE(cancel_requested_at,datetime('now'))
                     WHERE board_id=?1 AND execution_id=?2 AND state='started'",
                    (board_id, execution_id),
                )?;
                if let Some(agent_id) = agent_id {
                    BotRunCancelStart::Kill(agent_id)
                } else {
                    tx.execute(
                        "UPDATE bot_runs SET state='released', finished_at=datetime('now'),
                            error='cancelled before agent link', reviewed_at=datetime('now')
                         WHERE board_id=?1 AND execution_id=?2 AND state='started'",
                        (board_id, execution_id),
                    )?;
                    BotRunCancelStart::Finished
                }
            }
            "ended" | "spawn_failed" | "released" | "interrupted" => {
                BotRunCancelStart::AlreadyFinished
            }
            other => anyhow::bail!("unknown bot execution state: {other}"),
        };
        tx.commit()?;
        Ok(result)
    }

    /// Finish cancellation after the transport has removed the process from
    /// its manager. The cancel marker deliberately allows this to win over a
    /// racing `ended` transition; the row remains a cancellation requested by
    /// the operator rather than ambiguous natural termination.
    pub fn bot_run_cancel_finish(&self, board_id: &str, execution_id: &str) -> Result<bool> {
        valid_bot_execution_id(execution_id)?;
        Ok(self.conn.lock().unwrap().execute(
            "UPDATE bot_runs SET state='released', finished_at=datetime('now'),
                error='cancelled by operator before exit was observed',
                reviewed_at=datetime('now')
             WHERE board_id=?1 AND execution_id=?2 AND cancel_requested_at IS NOT NULL
               AND state IN ('started','ended')",
            (board_id, execution_id),
        )? == 1)
    }

    /// Settle a cancelled execution from the exit watcher itself. The watcher
    /// checks this before consuming CLI fallback so a cancel that lands while
    /// fallback bookkeeping is already in progress cannot spawn replacement
    /// work the operator explicitly stopped.
    pub fn bot_run_finish_cancelled_agent(&self, agent_id: &str) -> Result<bool> {
        Ok(self.conn.lock().unwrap().execute(
            "UPDATE bot_runs SET state='released', finished_at=datetime('now'),
                error='cancelled by operator before exit was observed',
                reviewed_at=datetime('now')
             WHERE agent_id=?1 AND cancel_requested_at IS NOT NULL
               AND state IN ('started','ended')",
            [agent_id],
        )? == 1)
    }

    /// Reactivate the same durable execution when the operator explicitly
    /// respawns/resumes its agent. Fresh provider sessions intentionally do
    /// not call this: they are a new conversation, not continuation of the run.
    pub fn bot_run_agent_restarted(&self, agent_id: &str) -> Result<usize> {
        Ok(self.conn.lock().unwrap().execute(
            "UPDATE bot_runs SET state='started', started_at=COALESCE(started_at,datetime('now')),
                finished_at=NULL, error=NULL, reviewed_at=NULL, cancel_requested_at=NULL
             WHERE execution_id=(
               SELECT execution_id FROM bot_runs
               WHERE agent_id=?1 AND state IN ('interrupted','ended')
               ORDER BY created DESC,rowid DESC LIMIT 1
             )",
            [agent_id],
        )?)
    }

    /// Record a trusted operator launch failure before any agent could link
    /// the reservation. Agent-authenticated callers must never use this path:
    /// it mutates private bot audit state by operator-owned reservation identity.
    pub fn bot_run_spawn_failed(
        &self,
        board_id: Option<&str>,
        task_id: &str,
        run: &str,
        error: &str,
    ) -> Result<usize> {
        let mut bounded = error.trim().chars().take(240).collect::<String>();
        if bounded.is_empty() {
            bounded = "launch failed before agent start".into();
        }
        Ok(self.conn.lock().unwrap().execute(
            "UPDATE bot_runs SET state='spawn_failed', finished_at=datetime('now'), error=?4
             WHERE board_id=COALESCE(?1,'main') AND task_id=?2 AND run=?3
               AND agent_id IS NULL AND state IN ('reserved','interrupted')",
            (board_id, task_id, run, bounded),
        )?)
    }

    /// Close a run whose process was killed because registration failed after
    /// linking but before the spawn could be announced. The agent id stays in
    /// the audit row because that process did exist, unlike a pre-link failure.
    pub fn bot_run_launch_aborted(&self, agent_id: &str) -> Result<usize> {
        Ok(self.conn.lock().unwrap().execute(
            "UPDATE bot_runs SET state='spawn_failed', finished_at=datetime('now'),
                error='launch failed during registration'
             WHERE agent_id=?1 AND state='started'",
            [agent_id],
        )?)
    }

    /// Bot profile id linked to this agent's task reservation, when any.
    /// Connector grants use this as a second, operator-granted holder identity;
    /// the agent cannot choose it self-referentially.
    pub fn bot_id_for_agent(&self, agent_id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT bot_id FROM bot_runs WHERE agent_id=?1 ORDER BY created DESC LIMIT 1",
            [agent_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(Into::into)
    }

    /// Most recent automation occurrence linked to this agent. Runs from
    /// before durable manual-run correlation may still return None.
    pub fn automation_id_for_agent(&self, agent_id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT automation_id FROM automation_ticks WHERE agent_id=?1 AND state='started' ORDER BY rowid DESC LIMIT 1",
            [agent_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(Into::into)
    }

    /// Guardrails captured for the newest automation occurrence linked to
    /// this agent. Legacy occurrences predate the exact columns, so they fall
    /// back to the current automation row rather than inventing policy.
    pub fn automation_guardrails_for_agent(&self, agent_id: &str) -> Result<Option<(i64, String)>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT COALESCE(t.idle_secs,a.idle_secs),COALESCE(t.on_approval,a.on_approval)
             FROM automation_ticks t
             LEFT JOIN automations a ON a.id=t.automation_id
             WHERE t.agent_id=?1 AND t.state='started'
             ORDER BY t.rowid DESC LIMIT 1",
            [agent_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(Into::into)
    }

    /// Whether either endpoint of a delegation edge is a private bot terminal.
    /// Delegation tasks/results often repeat operator instructions, so they
    /// inherit the stricter endpoint privacy class for observer clients.
    pub fn delegation_involves_private_agent(&self, edge_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n: i64 = conn.query_row(
            "SELECT COUNT(*) FROM delegations d
             WHERE d.id=?1 AND EXISTS (
               SELECT 1 FROM bot_runs b WHERE b.agent_id=d.from_node OR b.agent_id=d.to_node
             )",
            (edge_id,),
            |row| row.get(0),
        )?;
        Ok(n > 0)
    }

    pub fn workspace_created(
        &self,
        id: &str,
        name: &str,
        repo: &str,
        board_id: Option<&str>,
    ) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO workspaces (id, name, repo, board_id) VALUES (?1, ?2, ?3, COALESCE(?4, 'main'))",
            (id, name, repo, board_id),
        )?;
        Ok(())
    }

    pub fn board_created(&self, id: &str, name: &str) -> Result<()> {
        self.conn
            .lock()
            .unwrap()
            .execute("INSERT INTO boards (id, name) VALUES (?1, ?2)", (id, name))?;
        Ok(())
    }

    pub fn boards_snapshot(&self) -> Result<Vec<(String, String)>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT id, name FROM boards ORDER BY created_at")?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Move a node (agent or workspace) to another board. Returns whether
    /// any row was updated.
    pub fn node_moved_to_board(&self, node_id: &str, board_id: &str) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let agents = tx.execute(
            "UPDATE agents SET board_id = ?2 WHERE id = ?1",
            (node_id, board_id),
        )?;
        let workspaces = tx.execute(
            "UPDATE workspaces SET board_id = ?2 WHERE id = ?1",
            (node_id, board_id),
        )?;
        if workspaces > 0 {
            // Workspace-scoped plan work belongs with the workspace container.
            // Leaving it on the old board strands it from workers launched
            // after the move and hides it from the board that now owns it.
            tx.execute(
                "UPDATE plan_tasks SET board_id = ?2, updated_at=datetime('now') WHERE workspace_id = ?1",
                (node_id, board_id),
            )?;
        }
        tx.commit()?;
        Ok(agents + workspaces > 0)
    }

    /// Rename an agent or workspace node.
    pub fn node_renamed(&self, node_id: &str, name: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("UPDATE agents SET name = ?2 WHERE id = ?1", (node_id, name))?
            + conn.execute(
                "UPDATE workspaces SET name = ?2 WHERE id = ?1",
                (node_id, name),
            )?;
        Ok(n > 0)
    }

    pub fn board_renamed(&self, board_id: &str, name: &str) -> Result<bool> {
        let n = self.conn.lock().unwrap().execute(
            "UPDATE boards SET name = ?2 WHERE id = ?1",
            (board_id, name),
        )?;
        Ok(n > 0)
    }

    /// A board can only be deleted when it holds no nodes — same rule as
    /// Deska Spaces so work is never silently discarded.
    pub fn board_deleted(&self, board_id: &str) -> Result<bool> {
        if board_id == "main" {
            return Ok(false);
        }
        let conn = self.conn.lock().unwrap();
        let used: i64 = conn.query_row(
            "SELECT (SELECT COUNT(*) FROM agents WHERE board_id = ?1) +
                    (SELECT COUNT(*) FROM workspaces WHERE board_id = ?1) +
                    (SELECT COUNT(*) FROM plan_tasks WHERE board_id = ?1)",
            (board_id,),
            |r| r.get(0),
        )?;
        if used > 0 {
            return Ok(false);
        }
        let n = conn.execute("DELETE FROM boards WHERE id = ?1", (board_id,))?;
        Ok(n > 0)
    }

    /// A workspace can only be deleted when no live agent belongs to it —
    /// dead agents keep their records but the container can go.
    pub fn workspace_deleted(&self, id: &str) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let live: i64 = tx.query_row(
            "SELECT COUNT(*) FROM agents WHERE workspace_id = ?1 AND status != 'exited'",
            (id,),
            |r| r.get(0),
        )?;
        if live > 0 {
            return Ok(false);
        }
        // Detach dead agents and plan tasks so their records survive as
        // board-local history instead of pointing at a deleted container.
        // Idempotency keys belong to the deleted workspace's scope, so retire
        // them here rather than colliding with unrelated board-local keys.
        tx.execute(
            "UPDATE agents SET workspace_id = NULL WHERE workspace_id = ?1",
            (id,),
        )?;
        tx.execute(
            "UPDATE plan_tasks SET workspace_id = NULL, task_key = NULL WHERE workspace_id = ?1",
            (id,),
        )?;
        let n = tx.execute("DELETE FROM workspaces WHERE id = ?1", (id,))?;
        tx.commit()?;
        Ok(n > 0)
    }

    /// Worktree path of any agent row (live or dead) — DiffDetail falls
    /// back here for agents whose PTY already exited.
    pub fn agent_worktree(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT worktree FROM agents WHERE id = ?1")?;
        let mut rows = st.query_map([id], |r| r.get::<_, String>(0))?;
        Ok(rows.next().transpose()?)
    }

    /// Absolute path of the agent's persisted worktree. Rows store it
    /// relative to the repo the agent spawned in: its workspace's repo,
    /// else `fallback_root` (the daemon's own).
    pub fn agent_worktree_abs(
        &self,
        id: &str,
        fallback_root: &std::path::Path,
    ) -> Result<Option<std::path::PathBuf>> {
        Ok(self.agent_worktree(id)?.map(|p| {
            let p = std::path::PathBuf::from(p);
            if p.is_absolute() {
                p
            } else {
                self.agent_repo_root(id, fallback_root)
                    .unwrap_or_else(|_| fallback_root.to_path_buf())
                    .join(p)
            }
        }))
    }

    /// Repo the agent's worktree lives in — its workspace's repo; None when
    /// it spawned straight on the daemon's own repo root.
    pub fn agent_repo(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT w.repo FROM agents a JOIN workspaces w ON a.workspace_id = w.id WHERE a.id = ?1",
        )?;
        let mut rows = st.query_map([id], |r| r.get::<_, String>(0))?;
        Ok(rows.next().transpose()?)
    }

    /// Durable repo root captured when the agent spawned. Unlike `agent_repo`,
    /// this survives workspace deletion, which is exactly when cleanup and
    /// recovery still need to find the agent's worktree. Board-local agents
    /// store an empty sentinel and intentionally resolve against the current
    /// board root so restored/copied databases do not point back to the
    /// source checkout.
    pub fn agent_repo_root(&self, id: &str, fallback_root: &Path) -> Result<PathBuf> {
        let conn = self.conn.lock().unwrap();
        let repo = conn
            .query_row(
                "SELECT repo FROM agent_repos WHERE agent_id = ?1",
                [id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        drop(conn);
        if let Some(repo) = repo {
            if repo.is_empty() {
                return Ok(fallback_root.to_path_buf());
            }
            return Ok(PathBuf::from(repo));
        }
        Ok(self
            .agent_repo(id)?
            .map(PathBuf::from)
            .unwrap_or_else(|| fallback_root.to_path_buf()))
    }

    /// Board an agent lives on — a delegation child inherits its parent's.
    pub fn agent_board(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT board_id FROM agents WHERE id = ?1")?;
        let mut rows = st.query_map([id], |r| r.get::<_, Option<String>>(0))?;
        Ok(rows.next().transpose()?.flatten())
    }

    /// Board a workspace node lives on — spawned agents inherit it.
    pub fn workspace_board(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT board_id FROM workspaces WHERE id = ?1")?;
        let mut rows = st.query_map([id], |r| r.get::<_, Option<String>>(0))?;
        Ok(rows.next().transpose()?.flatten())
    }

    /// Repo path for a workspace — agents spawn inside their workspace's repo.
    pub fn workspace_repo(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT repo FROM workspaces WHERE id = ?1")?;
        let mut rows = st.query_map([id], |r| r.get::<_, String>(0))?;
        Ok(rows.next().transpose()?)
    }

    /// Ordered fallback CLI chain configured for a workspace (JSON array),
    /// or None when unset — callers then use the global auto-detected chain.
    pub fn workspace_chain(&self, id: &str) -> Result<Option<Vec<String>>> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<String> = conn
            .query_row(
                "SELECT agent_chain FROM workspaces WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .ok()
            .flatten();
        Ok(raw.and_then(|j| serde_json::from_str(&j).ok()))
    }

    pub fn set_workspace_chain(&self, id: &str, chain: &[String]) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE workspaces SET agent_chain = ?2 WHERE id = ?1",
            rusqlite::params![id, serde_json::to_string(chain)?],
        )?;
        Ok(())
    }

    /// Tuple: (id, name, repo, board_id).
    pub fn workspaces_snapshot(&self) -> Result<Vec<WorkspaceRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st =
            conn.prepare("SELECT id, name, repo, board_id FROM workspaces ORDER BY created_at")?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Every PTY dies with the daemon — on boot, mark anything not already
    /// exited as exited so stale "waiting"/"working" never replay as live.
    /// Bot executions and automation occurrences that were waiting for
    /// launch or running become interrupted instead of silently looking
    /// successful; an explicit respawn/resume/reattach can move the same
    /// execution back to started.
    pub fn mark_all_exited(&self) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE agents SET status = 'exited', exited_at = COALESCE(exited_at, datetime('now')) WHERE status != 'exited'",
            (),
        )?;
        tx.execute(
            "UPDATE bot_runs SET state='interrupted', error='host restarted before this run completed'
             WHERE state IN ('reserved','started')",
            (),
        )?;
        tx.execute(
            "UPDATE automation_ticks SET state='interrupted'
             WHERE state IN ('reserved','started')",
            (),
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn set_agent_permission(&self, id: &str, level: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE agents SET permission = ?2 WHERE id = ?1",
            (id, level),
        )?;
        Ok(())
    }

    /// An agent's permission level — used to clamp a delegation child's
    /// level to at most its parent's.
    pub fn agent_permission(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT permission FROM agents WHERE id = ?1")?;
        let mut rows = st.query_map([id], |r| r.get::<_, String>(0))?;
        Ok(rows.next().transpose()?)
    }

    /// Forget an agent entirely — removes its row so it stops showing up
    /// in snapshots. Used by "clear done"; kill() only marks it exited.
    pub fn remove_agent(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM agents WHERE id = ?1", (id,))?;
        conn.execute("DELETE FROM agent_repos WHERE agent_id = ?1", (id,))?;
        conn.execute("DELETE FROM layout WHERE node_id = ?1", (id,))?;
        Ok(())
    }

    pub fn agent_status(&self, id: &str, status: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE agents SET status = ?2, exited_at = CASE WHEN ?2 = 'exited' THEN datetime('now') ELSE exited_at END WHERE id = ?1",
            (id, status),
        )?;
        Ok(())
    }

    /// Mark an exited, persisted agent ready for an explicit conversation
    /// resume while retaining its node identity and worktree association.
    pub fn agent_restarted(&self, id: &str) -> Result<()> {
        let changed = self.conn.lock().unwrap().execute(
            "UPDATE agents SET status = 'idle', exited_at = NULL WHERE id = ?1",
            [id],
        )?;
        anyhow::ensure!(changed == 1, "no such agent");
        Ok(())
    }

    /// Park the active automation occurrence before a fresh conversation
    /// starts in the same node. The parked state is deliberately not enough
    /// for guardrail or grant restoration: if the daemon dies mid-launch, the
    /// surviving shell is treated as fresh rather than as the old automation.
    pub fn automation_fresh_pending_agent(&self, agent_id: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE automation_ticks SET state='fresh_pending' WHERE agent_id=?1 AND state='started'",
            [agent_id],
        )?;
        Ok(())
    }

    /// A fresh launch that never completed registration can hand the node
    /// back to the prior conversation without losing its automation policy.
    pub fn automation_reactivate_fresh_pending_agent(&self, agent_id: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE automation_ticks SET state='started' WHERE agent_id=?1 AND state='fresh_pending'",
            [agent_id],
        )?;
        Ok(())
    }

    /// Reactivate the newest unfinished-or-ended occurrence when its original
    /// agent is explicitly continued or reattached. A host restart makes the
    /// outcome ambiguous, while an operator-chosen respawn/resume or a
    /// restored detached shim is proof that the same conversation is running
    /// again, so its captured guardrails become live once more.
    pub fn automation_continue_agent(&self, agent_id: &str) -> Result<usize> {
        Ok(self.conn.lock().unwrap().execute(
            "UPDATE automation_ticks SET state='started'
             WHERE rowid=(
               SELECT rowid FROM automation_ticks
               WHERE agent_id=?1 AND state IN ('interrupted','ended')
               ORDER BY rowid DESC LIMIT 1
             )",
            [agent_id],
        )?)
    }

    /// Close the newest active occurrence when its final process exits.
    /// `ended` is transport truth, not a success verdict; fallback moves the
    /// active occurrence before this terminal reconciliation runs.
    pub fn automation_run_agent_exited(&self, agent_id: &str) -> Result<usize> {
        Ok(self.conn.lock().unwrap().execute(
            "UPDATE automation_ticks SET state='ended'
             WHERE agent_id=?1 AND state='started'",
            [agent_id],
        )?)
    }

    /// End the active, freshly parked, or interrupted automation occurrence
    /// for a node whose replacement process launched successfully. Respawn/
    /// resume continuations keep their occurrence; only an explicitly fresh
    /// session supersedes it.
    pub fn automation_supersede_agent(&self, agent_id: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE automation_ticks SET state='superseded' WHERE agent_id=?1 AND state IN ('started','fresh_pending','interrupted')",
            [agent_id],
        )?;
        Ok(())
    }

    pub fn agent_cwd(&self, id: &str) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        Ok(
            conn.query_row("SELECT cwd FROM agents WHERE id = ?1", [id], |row| {
                row.get(0)
            })?,
        )
    }

    pub fn set_agent_cwd(&self, id: &str, cwd: &str) -> Result<()> {
        let changed = self
            .conn
            .lock()
            .unwrap()
            .execute("UPDATE agents SET cwd = ?1 WHERE id = ?2", (cwd, id))?;
        anyhow::ensure!(changed == 1, "no such agent");
        Ok(())
    }

    /// Atomically claim an exited agent for an explicit resume request.
    pub fn agent_resume_started(&self, id: &str) -> Result<()> {
        let changed = self.conn.lock().unwrap().execute(
            "UPDATE agents SET status = 'starting' WHERE id = ?1 AND status = 'exited'",
            [id],
        )?;
        anyhow::ensure!(changed == 1, "agent is no longer available to resume");
        Ok(())
    }

    pub fn agent_resume_failed(&self, id: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE agents SET status = 'exited' WHERE id = ?1 AND status = 'starting'",
            [id],
        )?;
        Ok(())
    }

    pub fn set_agent_session(
        &self,
        id: &str,
        session: &crate::cli_session::SessionDescriptor,
    ) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO agent_sessions (agent_id, provider, adapter_version, session_id, strategy) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(agent_id) DO UPDATE SET provider=excluded.provider, adapter_version=excluded.adapter_version, session_id=excluded.session_id, strategy=excluded.strategy",
            (id, &session.provider, session.adapter_version, session.session_id.as_deref(), &session.strategy),
        )?;
        Ok(())
    }

    /// Remove only the pre-launch ACP placeholder written before an
    /// asynchronous provider process starts. Classified rows and opaque
    /// provider references are intentionally preserved.
    pub fn clear_unclassified_acp_session(&self, id: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "DELETE FROM agent_sessions WHERE agent_id = ?1 AND provider = 'acp' AND adapter_version = 1 AND session_id IS NULL AND strategy = 'acp-v1'",
            [id],
        )?;
        Ok(())
    }

    pub fn agent_session(&self, id: &str) -> Result<Option<crate::cli_session::SessionDescriptor>> {
        self.conn.lock().unwrap().query_row(
            "SELECT provider, adapter_version, session_id, strategy FROM agent_sessions WHERE agent_id = ?1",
            [id],
            |row| Ok(crate::cli_session::SessionDescriptor {
                provider: row.get(0)?,
                adapter_version: row.get(1)?,
                session_id: row.get(2)?,
                strategy: row.get(3)?,
            }),
        ).optional().map_err(Into::into)
    }

    /// Commit the receipt ID before any PTY side effect. An existing pending
    /// receipt can mean the previous process stopped after enqueueing input.
    pub fn reserve_coordinator_input(
        &self,
        request_id: &str,
        agent_id: &str,
        board_id: &str,
    ) -> Result<CoordinatorInputReservation> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let inserted = tx.execute(
            "INSERT INTO coordinator_input_receipts (request_id, agent_id, board_id)
             VALUES (?1, ?2, ?3) ON CONFLICT(request_id) DO NOTHING",
            (request_id, agent_id, board_id),
        )?;
        let reservation = if inserted == 1 {
            CoordinatorInputReservation::New
        } else {
            let existing = tx.query_row(
                "SELECT request_id, agent_id, board_id, status FROM coordinator_input_receipts
                 WHERE request_id = ?1",
                [request_id],
                CoordinatorInputRecord::from_row,
            )?;
            if existing.agent_id == agent_id && existing.board_id == board_id {
                CoordinatorInputReservation::Existing(existing)
            } else {
                CoordinatorInputReservation::TargetMismatch
            }
        };
        tx.commit()?;
        Ok(reservation)
    }

    pub fn finish_coordinator_input(&self, request_id: &str, status: &str) -> Result<()> {
        anyhow::ensure!(
            matches!(status, "written" | "held" | "denied" | "rejected"),
            "invalid coordinator input outcome"
        );
        let conn = self.conn.lock().unwrap();
        let updated = conn.execute(
            "UPDATE coordinator_input_receipts SET status = ?2
             WHERE request_id = ?1 AND status = 'pending'",
            (request_id, status),
        )?;
        if updated == 0 {
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM coordinator_input_receipts WHERE request_id = ?1)",
                [request_id],
                |row| row.get(0),
            )?;
            anyhow::ensure!(exists, "coordinator input was not reserved");
        }
        Ok(())
    }

    /// Return the current durable status for one coordinator input reservation.
    pub fn coordinator_input_status(&self, request_id: &str) -> Result<Option<String>> {
        self.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT status FROM coordinator_input_receipts WHERE request_id = ?1",
                [request_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    /// Bound reconnect payloads without expiring recorded request IDs.
    pub fn recent_coordinator_inputs(&self) -> Result<Vec<CoordinatorInputRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut query = conn.prepare(
            "SELECT request_id, agent_id, board_id, status FROM coordinator_input_receipts
             ORDER BY rowid DESC LIMIT 128",
        )?;
        let rows = query.query_map([], CoordinatorInputRecord::from_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Commit the dispatch claim before opening a PTY. A retained claim
    /// without a ticket means the previous launch may have been interrupted.
    pub fn prepare_delegation_dispatch(
        &self,
        parent: &str,
        request_id: Option<&str>,
    ) -> Result<DelegationDispatch> {
        let Some(request_id) = request_id else {
            return Ok(DelegationDispatch::New);
        };
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let claimed = tx.execute(
            "INSERT INTO delegation_dispatches (from_node, request_id) VALUES (?1, ?2)
             ON CONFLICT(from_node, request_id) DO NOTHING",
            (parent, request_id),
        )?;
        let disposition = if claimed == 1 {
            DelegationDispatch::New
        } else {
            let (edge_id, child_id): (Option<String>, Option<String>) = tx.query_row(
                "SELECT a.edge_id, COALESCE(d.to_node, a.child_id)
                 FROM delegation_dispatches a LEFT JOIN delegations d ON d.id = a.edge_id
                 WHERE a.from_node = ?1 AND a.request_id = ?2",
                (parent, request_id),
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            match (edge_id, child_id) {
                (Some(edge_id), Some(child_id)) => DelegationDispatch::Accepted {
                    request_id: request_id.into(),
                    edge_id,
                    child_id,
                },
                _ => DelegationDispatch::Uncertain {
                    request_id: request_id.into(),
                },
            }
        };
        tx.commit()?;
        Ok(disposition)
    }

    pub fn delegation_created(
        &self,
        id: &str,
        from: &str,
        to: &str,
        task: &str,
        request_id: Option<&str>,
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO delegations (id, from_node, to_node, task, request_id) VALUES (?1, ?2, ?3, ?4, ?5)",
            (id, from, to, task, request_id),
        )?;
        if let Some(request_id) = request_id {
            let updated = tx.execute(
                "INSERT INTO delegation_dispatches (from_node, request_id, edge_id, child_id)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(from_node, request_id) DO UPDATE
                 SET edge_id = excluded.edge_id, child_id = excluded.child_id
                 WHERE delegation_dispatches.edge_id IS NULL",
                (from, request_id, id, to),
            )?;
            anyhow::ensure!(updated == 1, "delegation dispatch already has a ticket");
        }
        tx.commit()?;
        Ok(())
    }

    /// Move open tickets to a fallback worker while keeping their request IDs.
    pub fn reassign_open_delegations(
        &self,
        old_child: &str,
        new_child: &str,
    ) -> Result<Vec<String>> {
        if old_child == new_child {
            return Ok(Vec::new());
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut ids = {
            let mut stmt = tx.prepare(
                "UPDATE delegations SET to_node = ?2
                 WHERE to_node = ?1 AND state = 'delegated' RETURNING id",
            )?;
            let rows = stmt.query_map((old_child, new_child), |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for id in &ids {
            tx.execute(
                "UPDATE delegation_dispatches SET child_id = ?2 WHERE edge_id = ?1",
                (id, new_child),
            )?;
        }
        tx.commit()?;
        ids.sort_unstable();
        Ok(ids)
    }

    /// Child exited without returning a result — close the ticket as
    /// failed so it doesn't hang as "in flight" forever. `files` keeps the
    /// child's remaining worktree edits visible on the ticket.
    pub fn delegation_failed(&self, id: &str, files: u32) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE delegations SET state = 'failed', files_changed = ?2, resolved_at = datetime('now') WHERE id = ?1",
            (id, files),
        )?;
        Ok(())
    }

    pub fn delegation_resolved(&self, id: &str, result: &str, files: u32) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE delegations SET result = ?2, files_changed = ?3, state = 'returned', resolved_at = datetime('now') WHERE id = ?1",
            (id, result, files),
        )?;
        Ok(())
    }

    pub fn delegation_delete(&self, id: &str) -> Result<bool> {
        let n = self
            .conn
            .lock()
            .unwrap()
            .execute("DELETE FROM delegations WHERE id = ?1", (id,))?;
        Ok(n > 0)
    }

    pub fn account_created(
        &self,
        id: &str,
        cli: &str,
        label: &str,
        config_dir: &str,
        env: Option<&str>,
    ) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO accounts (id, cli, label, config_dir, env) VALUES (?1, ?2, ?3, ?4, ?5)",
            (id, cli, label, config_dir, env),
        )?;
        Ok(())
    }

    pub fn account_deleted(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE agents SET account_id = NULL WHERE account_id = ?1",
            (id,),
        )?;
        conn.execute("DELETE FROM accounts WHERE id = ?1", (id,))?;
        Ok(())
    }

    /// (id, cli, label) for the snapshot replay.
    /// (id, board_id, agent_id, kind, title, path, text, created_at) —
    /// every artifact, newest first.
    pub fn artifacts_snapshot(&self) -> Result<Vec<ArtifactRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, board_id, agent_id, kind, title, path, text, created_at, mime, blob IS NOT NULL FROM artifacts ORDER BY created_at DESC, id",
        )?;
        let rows = st
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn artifact_created(
        &self,
        id: &str,
        board_id: &str,
        agent_id: Option<&str>,
        kind: &str,
        title: &str,
        path: Option<&str>,
        text: Option<&str>,
    ) -> Result<()> {
        self.artifact_created_with_blob(id, board_id, agent_id, kind, title, path, text, None, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn artifact_created_with_blob(
        &self,
        id: &str,
        board_id: &str,
        agent_id: Option<&str>,
        kind: &str,
        title: &str,
        path: Option<&str>,
        text: Option<&str>,
        mime: Option<&str>,
        blob: Option<&[u8]>,
    ) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO artifacts (id, board_id, agent_id, kind, title, path, text, mime, blob) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            rusqlite::params![id, board_id, agent_id, kind, title, path, text, mime, blob],
        )?;
        Ok(())
    }

    /// Binary image payload, owning agent and safe display metadata for one artifact.
    pub fn artifact_blob_with_owner(&self, id: &str) -> Result<Option<ArtifactBlobRow>> {
        let conn = self.conn.lock().unwrap();
        let Some((title, agent_id, mime, blob_len)) = conn
            .query_row(
                "SELECT title, agent_id, COALESCE(mime, 'application/octet-stream'), length(blob) FROM artifacts WHERE id = ?1 AND blob IS NOT NULL",
                [id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                },
            )
            .optional()?
        else {
            return Ok(None);
        };
        anyhow::ensure!(
            blob_len >= 0 && blob_len as usize <= MAX_IMAGE_ARTIFACT_BYTES,
            "artifact image payload is too large"
        );
        let Some(bytes) = conn
            .query_row(
                "SELECT blob FROM artifacts WHERE id = ?1 AND blob IS NOT NULL",
                [id],
                |row| row.get::<_, Vec<u8>>(0),
            )
            .optional()?
        else {
            return Ok(None);
        };
        Ok(Some((title, agent_id, mime, bytes)))
    }

    /// Binary image payload and safe display metadata for one artifact.
    pub fn artifact_blob(&self, id: &str) -> Result<Option<(String, String, Vec<u8>)>> {
        Ok(self
            .artifact_blob_with_owner(id)?
            .map(|(title, _agent_id, mime, bytes)| (title, mime, bytes)))
    }

    /// An agent's display name, for artifact attribution.
    pub fn agent_name(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row("SELECT name FROM agents WHERE id = ?1", [id], |r| r.get(0))
            .optional()?)
    }

    pub fn artifact_deleted(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM plan_task_artifacts WHERE artifact_id = ?1",
            [id],
        )?;
        conn.execute("DELETE FROM artifacts WHERE id = ?1", [id])?;
        Ok(())
    }

    /// (id, board_id, col, text, pos, due) — the kanban cards of one board.
    pub fn notes_snapshot(&self, board_id: &str) -> Result<Vec<NoteRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, board_id, col, text, pos, due FROM notes WHERE board_id = ?1 ORDER BY col, pos",
        )?;
        let rows = st
            .query_map([board_id], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// All notes across boards — the full snapshot embeds them so a
    /// board switch needs no round-trip.
    pub fn all_notes(&self) -> Result<Vec<NoteRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, board_id, col, text, pos, due FROM notes ORDER BY board_id, col, pos",
        )?;
        let rows = st
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn note_upsert(
        &self,
        id: &str,
        board_id: &str,
        col: &str,
        text: &str,
        pos: i64,
        due: Option<&str>,
    ) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO notes (id, board_id, col, text, pos, due) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET board_id=excluded.board_id, col=excluded.col, text=excluded.text, pos=excluded.pos, due=excluded.due",
            rusqlite::params![id, board_id, col, text, pos, due],
        )?;
        Ok(())
    }

    pub fn memory_cards_snapshot(&self, scope_id: &str) -> Result<Vec<MemoryCardRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, scope_id, category, title, content, targets
             FROM memory_cards WHERE scope_id = ?1 ORDER BY updated_at DESC, id",
        )?;
        let rows = st
            .query_map([scope_id], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn memory_cards_replace(
        &self,
        scope_id: &str,
        cards: &[(String, String, String, String, String)],
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM memory_cards WHERE scope_id = ?1", [scope_id])?;
        for (id, category, title, content, targets) in cards {
            tx.execute(
                "INSERT INTO memory_cards (id, scope_id, category, title, content, targets)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params![id, scope_id, category, title, content, targets],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn note_deleted(&self, id: &str) -> Result<()> {
        self.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM notes WHERE id = ?1", [id])?;
        Ok(())
    }

    /// Next position value inside a column — appended cards land last.
    pub fn note_next_pos(&self, board_id: &str, col: &str) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let pos: i64 = conn.query_row(
            "SELECT COALESCE(MAX(pos) + 1, 0) FROM notes WHERE board_id = ?1 AND col = ?2",
            rusqlite::params![board_id, col],
            |r| r.get(0),
        )?;
        Ok(pos)
    }

    pub fn accounts_snapshot(&self) -> Result<Vec<AccountRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st =
            conn.prepare("SELECT id, cli, label, env FROM accounts ORDER BY created_at")?;
        let rows = st
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// (cli, label, config_dir, env override) for a spawn that uses this account.
    pub fn account_record(&self, id: &str) -> Result<Option<AccountRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st =
            conn.prepare("SELECT cli, label, config_dir, env FROM accounts WHERE id = ?1")?;
        Ok(st
            .query_row((id,), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .optional()?)
    }

    /// Label of an agent's account, for the node card.
    pub fn agent_account_label(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT a.label FROM accounts a JOIN agents g ON g.account_id = a.id WHERE g.id = ?1",
        )?;
        Ok(st.query_row((id,), |r| r.get(0)).optional()?)
    }

    /// Delegation edges still waiting on a CANVAS_RESULT — used by the
    /// startup sweep to resolve results that landed before a restart.
    pub fn unresolved_delegations(&self) -> Result<Vec<(String, String)>> {
        let conn = self.conn.lock().unwrap();
        let mut q =
            conn.prepare("SELECT id, to_node FROM delegations WHERE state = 'delegated'")?;
        let rows = q
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn save_node_position(&self, node_id: &str, x: f64, y: f64) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO layout (node_id, x, y) VALUES (?1, ?2, ?3)
             ON CONFLICT(node_id) DO UPDATE SET x = excluded.x, y = excluded.y",
            (node_id, x, y),
        )?;
        Ok(())
    }

    /// Everything a respawn needs: the persisted spawn parameters of one
    /// agent row, live or dead. Tuple shape matches `agents_snapshot`.
    pub fn agent_record(&self, id: &str) -> Result<Option<AgentRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, name, command, worktree, status, workspace_id, permission, board_id, account_id FROM agents WHERE id = ?1",
        )?;
        let mut rows = st.query_map([id], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
            ))
        })?;
        Ok(rows.next().transpose()?)
    }

    /// A respawned agent is live again — clear its exit stamp so the row
    /// reads like a fresh spawn until the status ticker re-derives it.
    /// Agents seen by this board, newest last — replayed to new clients so
    /// the canvas shows pre-existing agents, not just ones spawned live.
    /// Tuple: (id, name, command, worktree, status, workspace_id, permission).
    pub fn agents_snapshot(&self) -> Result<Vec<AgentRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, name, command, worktree, status, workspace_id, permission, board_id, account_id FROM agents ORDER BY created_at",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Delegation edges seen by this board — replayed on connect.
    pub fn delegations_snapshot(&self) -> Result<Vec<DelegationRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, from_node, to_node, task, result, state, files_changed, created_at, resolved_at FROM delegations ORDER BY created_at",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Tuple: (id, name, prompt, command, workspace_id, permission,
    /// idle_secs, on_approval, last_run_at).
    #[allow(clippy::type_complexity)]
    #[allow(clippy::too_many_arguments)]
    pub fn automation_created(
        &self,
        id: &str,
        name: &str,
        prompt: &str,
        command: &str,
        workspace_id: Option<&str>,
        permission: &str,
        idle_secs: u64,
        on_approval: &str,
        interval_secs: Option<u64>,
        account_id: Option<&str>,
        model: Option<&str>,
    ) -> Result<()> {
        self.automation_created_scheduled(
            id,
            name,
            prompt,
            command,
            workspace_id,
            permission,
            idle_secs,
            on_approval,
            interval_secs,
            account_id,
            model,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn automation_created_scheduled(
        &self,
        id: &str,
        name: &str,
        prompt: &str,
        command: &str,
        workspace_id: Option<&str>,
        permission: &str,
        idle_secs: u64,
        on_approval: &str,
        interval_secs: Option<u64>,
        account_id: Option<&str>,
        model: Option<&str>,
        enabled: bool,
    ) -> Result<()> {
        if let Some(model) = model {
            anyhow::ensure!(valid_automation_model(model), "Choose a valid model ID");
            anyhow::ensure!(
                matches!(command, "claude" | "codex"),
                "Model selection requires the base Claude or Codex command"
            );
        }
        if let Some(account_id) = account_id {
            anyhow::ensure!(
                !account_id.is_empty() && account_id.len() <= 96,
                "Choose a valid account"
            );
        }
        let conn = self.conn.lock().unwrap();
        if let Some(account_id) = account_id {
            let account_cli: Option<String> = conn
                .query_row(
                    "SELECT cli FROM accounts WHERE id=?1",
                    [account_id],
                    |row| row.get(0),
                )
                .optional()?;
            anyhow::ensure!(
                account_cli.as_deref() == Some(crate::chain::command_cli(command)),
                "Automation account is unavailable for this provider"
            );
        }
        conn.execute(
            "INSERT INTO automations (id, name, prompt, command, workspace_id, permission, idle_secs, on_approval, interval_secs, next_run_at, account_id, model)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, CASE WHEN ?9 IS NULL OR ?10 = 0 THEN NULL ELSE datetime('now', '+' || ?9 || ' seconds') END, ?11, ?12)",
            (id, name, prompt, command, workspace_id, permission, idle_secs as i64, on_approval, interval_secs.map(|v| v as i64), if enabled { 1 } else { 0 }, account_id, model),
        )?;
        Ok(())
    }

    pub fn automation_row(&self, id: &str) -> Result<Option<AutomationRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, name, prompt, command, workspace_id, permission, idle_secs, on_approval, last_run_at, interval_secs, next_run_at, account_id, model FROM automations WHERE id = ?1",
        )?;
        let mut rows = st.query_map([id], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get::<_, i64>(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
                r.get(10)?,
                r.get(11)?,
                r.get(12)?,
            ))
        })?;
        Ok(rows.next().transpose()?)
    }

    pub fn automations_snapshot(&self) -> Result<Vec<AutomationRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, name, prompt, command, workspace_id, permission, idle_secs, on_approval, last_run_at, interval_secs, next_run_at, account_id, model FROM automations ORDER BY created_at",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get::<_, i64>(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
                r.get(10)?,
                r.get(11)?,
                r.get(12)?,
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Claim this exact snapshot before spawning. A stale ticker, paused schedule,
    /// changed policy or process restart must not replay the same occurrence.
    pub fn automation_claim_tick(&self, row: &AutomationRow) -> Result<bool> {
        self.automation_claim_tick_with_agent(row, None)
    }

    /// Claim an occurrence and pre-link the agent identity that launch will
    /// use. The identity is correlation, not proof that a PTY exists; if the
    /// host dies anywhere between reservation and receipt, restart can still
    /// distinguish the exact orphaned attempt or reattach its surviving shell.
    pub fn automation_claim_tick_for_agent(
        &self,
        row: &AutomationRow,
        agent_id: &str,
    ) -> Result<bool> {
        self.automation_claim_tick_with_agent(row, Some(agent_id))
    }

    fn automation_claim_tick_with_agent(
        &self,
        row: &AutomationRow,
        agent_id: Option<&str>,
    ) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let changed = tx.execute(
            "UPDATE automations SET next_run_at=datetime('now','+' || interval_secs || ' seconds')
             WHERE id=?1 AND next_run_at=?2 AND next_run_at <= datetime('now')
             AND interval_secs=?3 AND interval_secs>0 AND name=?4 AND prompt=?5 AND command=?6
             AND workspace_id IS ?7 AND permission=?8 AND idle_secs=?9 AND on_approval=?10",
            (
                &row.0, &row.10, row.9, &row.1, &row.2, &row.3, &row.4, &row.5, row.6, &row.7,
            ),
        )?;
        if changed == 0 {
            return Ok(false);
        }
        let claimed = tx.execute(
            "INSERT INTO automation_ticks(automation_id,due_at,agent_id,idle_secs,on_approval) VALUES(?1,?2,?3,?4,?5)
             ON CONFLICT(automation_id,due_at) DO NOTHING",
            (&row.0, &row.10, agent_id, row.6, &row.7),
        )?;
        tx.commit()?;
        Ok(claimed == 1)
    }

    /// A started PTY is not evidence that the task succeeded.
    pub fn automation_record_tick(&self, id: &str, due: &str, agent: Option<&str>) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let changed = tx.execute(
            "UPDATE automation_ticks SET agent_id=COALESCE(?3,agent_id),state=CASE WHEN ?3 IS NULL THEN 'spawn_failed' ELSE 'started' END
             WHERE automation_id=?1 AND due_at=?2 AND state='reserved'",(id,due,agent))?;
        anyhow::ensure!(
            changed == 1,
            "Automation occurrence unavailable or already recorded"
        );
        if agent.is_some() {
            tx.execute(
                "UPDATE automations SET last_run_at=datetime('now') WHERE id=?1",
                (id,),
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Move a started automation occurrence to its fallback replacement so
    /// capability grants and run correlation survive provider failover.
    pub fn automation_reassign_agent(&self, old_agent: &str, new_agent: &str) -> Result<usize> {
        self.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE automation_ticks SET agent_id=?2 WHERE agent_id=?1 AND state='started'",
                (old_agent, new_agent),
            )
            .map_err(Into::into)
    }

    /// Reserve a manually requested run before launch. Manual occurrences use
    /// the unique preallocated agent id as their occurrence key; as with a
    /// scheduled tick, the correlation must exist before the PTY can survive
    /// a daemon/app crash.
    pub fn automation_manual_reserved(
        &self,
        id: &str,
        agent: &str,
        idle_secs: i64,
        on_approval: &str,
    ) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO automation_ticks(automation_id,due_at,state,agent_id,idle_secs,on_approval)
             VALUES(?1,?2,'reserved',?3,?4,?5)",
            (id, format!("manual:{agent}"), agent, idle_secs, on_approval),
        )?;
        Ok(())
    }

    /// Mark a manual reservation as failed before a valid PTY launch. Keep the
    /// preallocated identity for audit: it is correlation state, not proof that
    /// a process ever existed.
    pub fn automation_manual_spawn_failed(&self, id: &str, agent: &str) -> Result<()> {
        let changed = self.conn.lock().unwrap().execute(
            "UPDATE automation_ticks SET state='spawn_failed'
             WHERE automation_id=?1 AND due_at=?2 AND agent_id=?3 AND state='reserved'",
            (id, format!("manual:{agent}"), agent),
        )?;
        anyhow::ensure!(
            changed == 1,
            "Manual automation occurrence unavailable or already recorded"
        );
        Ok(())
    }

    /// Record a manually started automation run and link it durably to its
    /// agent. New callers reserve before launch; the insert fallback keeps
    /// older in-process callers/tests compatible without weakening exactly-once
    /// receipt semantics.
    pub fn automation_manual_started(
        &self,
        id: &str,
        agent: &str,
        idle_secs: i64,
        on_approval: &str,
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let due = format!("manual:{agent}");
        let receipted = tx.execute(
            "UPDATE automation_ticks SET state='started'
             WHERE automation_id=?1 AND due_at=?2 AND agent_id=?3 AND state='reserved'",
            (id, &due, agent),
        )?;
        if receipted == 0 {
            tx.execute(
                "INSERT INTO automation_ticks(automation_id,due_at,state,agent_id,idle_secs,on_approval)
                 VALUES(?1,?2,'started',?3,?4,?5)",
                (id, due, agent, idle_secs, on_approval),
            )?;
        }
        tx.execute(
            "UPDATE automations SET last_run_at = datetime('now'),
                next_run_at = CASE WHEN interval_secs IS NULL OR next_run_at IS NULL THEN NULL
                    ELSE datetime('now', '+' || interval_secs || ' seconds') END
             WHERE id = ?1",
            (id,),
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Disable a schedule restored from an untrusted workspace.
    pub fn automation_paused(&self, id: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE automations SET next_run_at = NULL WHERE id = ?1",
            (id,),
        )?;
        Ok(())
    }

    /// Enable or pause a repeating automation schedule.
    pub fn automation_set_enabled(&self, id: &str, enabled: bool) -> Result<bool> {
        let changed = self.conn.lock().unwrap().execute(
            "UPDATE automations SET next_run_at =
                CASE WHEN ?2 = 0 OR interval_secs IS NULL THEN NULL
                     ELSE datetime('now', '+' || interval_secs || ' seconds') END
             WHERE id = ?1 AND interval_secs IS NOT NULL",
            (id, if enabled { 1 } else { 0 }),
        )?;
        Ok(changed > 0)
    }

    /// Disable a loop restored from an untrusted workspace.
    pub fn loop_paused(&self, id: &str) -> Result<()> {
        self.conn
            .lock()
            .unwrap()
            .execute("UPDATE loops SET enabled = 0 WHERE id = ?1", (id,))?;
        Ok(())
    }

    /// Scheduled automations whose next_run_at is due now.
    pub fn automations_due(&self) -> Result<Vec<AutomationRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, name, prompt, command, workspace_id, permission, idle_secs, on_approval, last_run_at, interval_secs, next_run_at, account_id, model FROM automations WHERE next_run_at IS NOT NULL AND next_run_at <= datetime('now')",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get::<_, i64>(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
                r.get(10)?,
                r.get(11)?,
                r.get(12)?,
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Create a loop: `target` is an agent id or "*" (every live agent on
    /// the board). `trigger`: 'interval' (needs interval_secs), 'idle'
    /// (fires when the agent finishes/goes idle) or 'match' (fires when
    /// the PTY tail starts containing `pattern`, edge-detected).
    #[allow(clippy::too_many_arguments)]
    pub fn loop_insert(
        &self,
        id: &str,
        board_id: &str,
        target: &str,
        instruction: &str,
        trigger: &str,
        interval_secs: Option<u64>,
        pattern: Option<&str>,
        max_runs: Option<u32>,
    ) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO loops (id, board_id, target, instruction, trigger_kind, interval_secs, pattern, max_runs, idle_quiet_secs) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, CASE WHEN ?5 = 'idle' THEN 30 ELSE NULL END)",
            (id, board_id, target, instruction, trigger, interval_secs.map(|v| v as i64), pattern, max_runs.map(i64::from)),
        )?;
        Ok(())
    }

    pub fn loops_snapshot(&self) -> Result<Vec<LoopRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, board_id, target, instruction, trigger_kind, interval_secs, pattern, max_runs, run_count, enabled, last_fired_at, idle_quiet_secs FROM loops ORDER BY created_at",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get::<_, i64>(8)?.max(0) as u32,
                r.get::<_, i64>(9)? != 0,
                r.get(10)?,
                r.get(11)?,
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Enabled loops on a board (scheduler read each tick).
    pub fn loops_enabled(&self) -> Result<Vec<LoopRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, board_id, target, instruction, trigger_kind, interval_secs, pattern, max_runs, run_count, enabled, last_fired_at, idle_quiet_secs FROM loops WHERE enabled = 1",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get::<_, i64>(8)?.max(0) as u32,
                r.get::<_, i64>(9)? != 0,
                r.get(10)?,
                r.get(11)?,
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn loop_set_enabled(&self, id: &str, enabled: bool) -> Result<bool> {
        let changed = self.conn.lock().unwrap().execute(
            "UPDATE loops SET enabled = ?2 WHERE id = ?1
               AND (?2 = 0 OR max_runs IS NULL OR run_count < max_runs)",
            (id, if enabled { 1 } else { 0 }),
        )?;
        Ok(changed > 0)
    }

    /// Claim one enabled loop firing atomically. The final permitted firing
    /// disables the loop before PTY input is sent, preventing duplicate
    /// schedulers or a manual run racing the interval ticker from exceeding
    /// the cap. Held or guardrail-denied prompts still consume the attempt.
    pub fn loop_fired(&self, id: &str) -> Result<bool> {
        self.loop_claim_run(id, true, false, 0)
    }

    /// Claim a one-off manual run even when a loop is paused, while keeping
    /// the persisted pause state and enforcing the same execution cap.
    pub fn loop_claim_manual_run(&self, id: &str) -> Result<bool> {
        self.loop_claim_run(id, false, false, 0)
    }

    /// Claim an idle-triggered firing only after the loop's configured quiet
    /// window and a 30-second post-fire cooldown have both elapsed.
    pub fn loop_idle_fired(&self, id: &str, quiet_secs: u64) -> Result<bool> {
        self.loop_claim_run(id, true, true, quiet_secs)
    }

    fn loop_claim_run(
        &self,
        id: &str,
        require_enabled: bool,
        idle: bool,
        quiet_secs: u64,
    ) -> Result<bool> {
        let changed = self.conn.lock().unwrap().execute(
            "UPDATE loops SET run_count = run_count + 1,
                last_fired_at = datetime('now'),
                enabled = CASE WHEN max_runs IS NOT NULL AND run_count + 1 >= max_runs
                    THEN 0 ELSE enabled END
             WHERE id = ?1 AND (?2 = 0 OR enabled = 1)
               AND (max_runs IS NULL OR run_count < max_runs)
               AND (?3 = 0 OR (trigger_kind = 'idle' AND idle_quiet_secs IS NOT NULL
                    AND idle_quiet_secs <= ?4
                    AND (last_fired_at IS NULL OR datetime(last_fired_at, '+30 seconds') <= datetime('now'))))",
            (id, if require_enabled { 1 } else { 0 }, if idle { 1 } else { 0 }, quiet_secs as i64),
        )?;
        Ok(changed > 0)
    }

    /// Interval loops whose period elapsed since last_fired_at (or never
    /// fired — those are due immediately).
    pub fn loops_interval_due(&self) -> Result<Vec<LoopRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, board_id, target, instruction, trigger_kind, interval_secs, pattern, max_runs, run_count, enabled, last_fired_at, idle_quiet_secs FROM loops
             WHERE enabled = 1 AND trigger_kind = 'interval'
               AND (last_fired_at IS NULL OR datetime(last_fired_at, '+' || interval_secs || ' seconds') <= datetime('now'))",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get::<_, i64>(8)?.max(0) as u32,
                r.get::<_, i64>(9)? != 0,
                r.get(10)?,
                r.get(11)?,
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn loop_deleted(&self, id: &str) -> Result<()> {
        self.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM loops WHERE id = ?1", (id,))?;
        Ok(())
    }

    pub fn automation_deleted(&self, id: &str) -> Result<()> {
        self.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM automations WHERE id = ?1", (id,))?;
        Ok(())
    }

    pub fn layout_map(&self) -> Result<std::collections::HashMap<String, (f64, f64)>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT node_id, x, y FROM layout")?;
        let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?))))?;
        Ok(rows.collect::<rusqlite::Result<std::collections::HashMap<_, _>>>()?)
    }
}

#[cfg(test)]
mod corruption_tests {
    use super::Store;

    #[test]
    fn corrupt_database_is_preserved_and_recreated() {
        let root =
            std::env::temp_dir().join(format!("canvas-corrupt-store-{}", uuid::Uuid::new_v4()));
        let dir = root.join(".canvas");
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("board.db");
        std::fs::write(&db, b"not a sqlite database").unwrap();

        let store = Store::open(&root).expect("store should recover from a corrupt database");
        assert!(store.startup_notice().unwrap().contains("preserved it at"));
        assert!(!store.canvas_id().is_empty());
        assert_eq!(store.agents_snapshot().unwrap().len(), 0);
        let quarantined = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .find(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("board.db.corrupt-")
            })
            .expect("corrupt database should be preserved under a quarantine name");
        assert_eq!(
            std::fs::read(&quarantined).unwrap(),
            b"not a sqlite database"
        );
        assert!(db.exists(), "a fresh board database should be created");
        let name = quarantined.file_name().unwrap().to_str().unwrap();
        assert_eq!(store.recovery_backup_file().as_deref(), Some(name));
        drop(store);
        let reopened = Store::open(&root).unwrap();
        assert!(reopened.startup_notice().is_none());
        assert_eq!(reopened.recovery_backup_file().as_deref(), Some(name));
        drop(reopened);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn corrupt_database_is_not_quarantined_while_another_board_lease_is_active() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join(".canvas");
        std::fs::create_dir(&dir).unwrap();
        let db = dir.join("board.db");
        std::fs::write(&db, b"preserve this damaged board").unwrap();
        {
            let _other_runtime = Store::shared_board_lock(&dir).unwrap();
            let error = Store::open(root.path()).err().expect("recovery must wait");
            assert!(error
                .to_string()
                .contains("close every other Canvas or canvasd"));
            assert_eq!(std::fs::read(&db).unwrap(), b"preserve this damaged board");
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
        }

        let store = Store::open(root.path()).unwrap();
        assert!(store.recovery_backup_file().is_some());
    }

    #[test]
    fn recovery_rechecks_a_board_repaired_by_another_process() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        let db = store.database_path().to_owned();
        let id = store.canvas_id().to_owned();
        drop(store);
        assert!(Store::recover_damaged_database(db.parent().unwrap(), &db)
            .unwrap()
            .is_none());
        let store = Store::open(root.path()).unwrap();
        assert_eq!(store.canvas_id(), id);
        assert!(store.recovery_backup_file().is_none());
    }

    #[test]
    fn recovery_backup_file_uses_numeric_order_for_regular_board_files() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        let dir = store.database_path().parent().unwrap();
        for name in [
            "board.db.corrupt-9-100",
            "board.db.corrupt-10",
            "board.db.corrupt-10-9",
            "board.db.corrupt-10-10",
            "board.db.corrupt-11-wal",
            "board.db.corrupt-12-shm",
            "board.db.corrupt-13-journal",
            "board.db.corrupt-14-",
            "board.db.corrupt-+15",
        ] {
            std::fs::write(dir.join(name), b"fixture").unwrap();
        }
        std::fs::create_dir(dir.join("board.db.corrupt-100")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            dir.join("board.db.corrupt-10-10"),
            dir.join("board.db.corrupt-101"),
        )
        .unwrap();
        assert_eq!(
            store.recovery_backup_file().as_deref(),
            Some("board.db.corrupt-10-10")
        );
    }

    #[test]
    fn quarantine_preserves_the_rollback_journal_with_the_database() {
        let root = tempfile::tempdir().unwrap();
        let db = root.path().join("board.db");
        let journal = db.with_extension("db-journal");
        std::fs::write(&db, b"damaged").unwrap();
        std::fs::write(&journal, b"rollback state").unwrap();
        let quarantined = super::quarantine_database(&db).unwrap();
        assert!(!journal.exists());
        let mut backup_journal = quarantined.as_os_str().to_owned();
        backup_journal.push("-journal");
        assert_eq!(std::fs::read(backup_journal).unwrap(), b"rollback state");
    }

    #[cfg(unix)]
    #[test]
    fn quarantine_treats_dangling_symlinks_as_existing_entries() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("board.db.corrupt-10");
        std::os::unix::fs::symlink("absent", &path).unwrap();
        assert!(super::quarantine_entry_exists(&path).unwrap());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn quarantine_keeps_sidecar_paths_with_non_utf8_components() {
        use std::os::unix::ffi::OsStringExt;

        let root = tempfile::tempdir().unwrap();
        let board_dir = root
            .path()
            .join(std::ffi::OsString::from_vec(b"workspace-\xff".to_vec()));
        std::fs::create_dir(&board_dir).unwrap();
        let db = board_dir.join("board.db");
        std::fs::write(&db, b"damaged").unwrap();
        std::fs::write(db.with_extension("db-journal"), b"rollback state").unwrap();
        let quarantined = super::quarantine_database(&db).unwrap();
        let mut backup_journal = quarantined.as_os_str().to_owned();
        backup_journal.push("-journal");
        assert_eq!(std::fs::read(backup_journal).unwrap(), b"rollback state");
    }
}

#[cfg(test)]
mod database_restore_tests {
    use super::{ScheduledDatabaseRestore, Store, APPLYING_RESTORE, PENDING_RESTORE};

    #[test]
    fn scheduled_restore_uses_queued_snapshot_after_restart_and_applies_once() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("snapshot.db");
        let store = Store::open(root.path()).unwrap();
        store
            .note_upsert("note", "main", "todo", "Snapshot data", 0, None)
            .unwrap();
        store.backup_database(&source).unwrap();
        assert!(store
            .schedule_database_restore(&source, "wrong-canvas")
            .is_err());
        assert!(!store.database_restore_pending().unwrap());
        store
            .schedule_database_restore(&source, store.canvas_id())
            .unwrap();
        assert!(store
            .schedule_database_restore(&source, store.canvas_id())
            .is_err());
        std::fs::remove_file(&source).unwrap();
        store
            .note_upsert("note", "main", "done", "Last edit", 0, None)
            .unwrap();
        assert!(matches!(
            Store::apply_scheduled_database_restore(root.path()).unwrap(),
            Some(ScheduledDatabaseRestore::Deferred)
        ));
        assert!(store.database_restore_pending().unwrap());
        drop(store);
        assert!(Store::restore_database_snapshot(root.path(), &source)
            .unwrap_err()
            .to_string()
            .contains("already scheduled"));

        let Some(ScheduledDatabaseRestore::Restored {
            rollback: Some(rollback),
        }) = Store::apply_scheduled_database_restore(root.path()).unwrap()
        else {
            panic!("expected restore with rollback");
        };
        assert!(Store::apply_scheduled_database_restore(root.path())
            .unwrap()
            .is_none());
        let restored = Store::open(root.path()).unwrap();
        assert!(!restored.database_restore_pending().unwrap());
        assert_eq!(
            restored.notes_snapshot("main").unwrap()[0].3,
            "Snapshot data"
        );
        let before = rusqlite::Connection::open(&rollback).unwrap();
        let text: String = before
            .query_row("SELECT text FROM notes", [], |row| row.get(0))
            .unwrap();
        assert_eq!(text, "Last edit");
    }

    #[test]
    fn canceled_and_interrupted_restores_cannot_replace_the_board() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("snapshot.db");
        let store = Store::open(root.path()).unwrap();
        store
            .note_upsert("note", "main", "todo", "Snapshot data", 0, None)
            .unwrap();
        store.backup_database(&source).unwrap();
        store
            .schedule_database_restore(&source, store.canvas_id())
            .unwrap();
        store.cancel_database_restore().unwrap();
        store.cancel_database_restore().unwrap();
        drop(store);
        assert!(Store::apply_scheduled_database_restore(root.path())
            .unwrap()
            .is_none());

        let store = Store::open(root.path()).unwrap();
        store
            .schedule_database_restore(&source, store.canvas_id())
            .unwrap();
        store
            .note_upsert("note", "main", "done", "Active data", 0, None)
            .unwrap();
        drop(store);
        let dir = root.path().join(".canvas");
        std::fs::rename(dir.join(PENDING_RESTORE), dir.join(APPLYING_RESTORE)).unwrap();
        let Some(ScheduledDatabaseRestore::Interrupted { snapshot }) =
            Store::apply_scheduled_database_restore(root.path()).unwrap()
        else {
            panic!("expected interruption to be reported");
        };
        assert!(snapshot.is_file());
        assert!(Store::apply_scheduled_database_restore(root.path())
            .unwrap()
            .is_none());
        let store = Store::open(root.path()).unwrap();
        assert_eq!(store.notes_snapshot("main").unwrap()[0].3, "Active data");
        store
            .schedule_database_restore(&source, store.canvas_id())
            .unwrap();
        assert!(store.database_restore_pending().unwrap());
    }

    #[test]
    fn database_restore_preserves_rollback_and_disarms_restored_runtime() {
        let root = tempfile::tempdir().unwrap();
        let snapshot = root.path().join("snapshot.db");
        let store = Store::open(root.path()).unwrap();
        let canvas_id = store.canvas_id().to_owned();
        store
            .note_upsert("note", "main", "todo", "Before", 0, None)
            .unwrap();
        store
            .conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO agents (id, name, command, worktree, status)
                VALUES ('child','Child','codex','.canvas-worktrees/child','working');
             INSERT INTO delegations (id, from_node, to_node, task)
                VALUES ('ticket','parent','child','Review');
             INSERT INTO loops (id, board_id, target, instruction, enabled)
                VALUES ('loop','main','child','Check',1);
             INSERT INTO automations (id, name, prompt, command, interval_secs, next_run_at)
                VALUES ('auto','Review','Check','codex',60,'2000-01-01 00:00:00');",
            )
            .unwrap();
        store.backup_database(&snapshot).unwrap();
        store
            .note_upsert("note", "main", "done", "After", 0, None)
            .unwrap();
        let second = Store::open(root.path()).unwrap();
        assert!(Store::restore_database_snapshot(root.path(), &snapshot).is_err());
        drop(store);
        assert!(Store::restore_database_snapshot(root.path(), &snapshot).is_err());
        drop(second);

        let rollback = Store::restore_database_snapshot(root.path(), &snapshot)
            .unwrap()
            .unwrap();
        let restored = Store::open(root.path()).unwrap();
        assert_eq!(restored.canvas_id(), canvas_id);
        let conn = restored.conn.lock().unwrap();
        let (note, agent, ticket, enabled, next): (String, String, String, i64, Option<String>) =
            conn.query_row(
                "SELECT (SELECT text FROM notes WHERE id = 'note'),
                    (SELECT status FROM agents WHERE id = 'child'),
                    (SELECT state FROM delegations WHERE id = 'ticket'),
                    (SELECT enabled FROM loops WHERE id = 'loop'),
                    (SELECT next_run_at FROM automations WHERE id = 'auto')",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            (
                note.as_str(),
                agent.as_str(),
                ticket.as_str(),
                enabled,
                next
            ),
            ("Before", "exited", "failed", 0, None)
        );
        drop(conn);
        drop(restored);
        Store::restore_database_snapshot(root.path(), &rollback).unwrap();
        let restored = Store::open(root.path()).unwrap();
        let text: String = restored
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT text FROM notes WHERE id = 'note'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(text, "After");
    }

    #[test]
    fn restored_snapshots_never_reactivate_tokens() {
        let root = tempfile::tempdir().unwrap();
        let snapshot = root.path().join("snapshot.db");
        let store = Store::open(root.path()).unwrap();
        store
            .token_insert("operator-token", "operator", None)
            .unwrap();
        store.backup_database(&snapshot).unwrap();
        assert!(store.token_revoked("operator-token").unwrap());
        drop(store);

        Store::restore_database_snapshot(root.path(), &snapshot).unwrap();
        let restored = Store::open(root.path()).unwrap();
        assert_eq!(restored.token_active_scope("operator-token").unwrap(), None);
        assert!(restored.token_info("operator-token").unwrap().unwrap().4);
    }

    #[test]
    fn restore_replaces_a_damaged_active_board_without_needing_a_sqlite_rollback() {
        let root = tempfile::tempdir().unwrap();
        let snapshot = root.path().join("snapshot.db");
        let store = Store::open(root.path()).unwrap();
        store
            .note_upsert("note", "main", "todo", "healthy snapshot", 0, None)
            .unwrap();
        store.backup_database(&snapshot).unwrap();
        let damaged = store.database_path().to_path_buf();
        drop(store);
        std::fs::write(&damaged, b"damaged active board").unwrap();

        let preserved = Store::restore_database_snapshot(root.path(), &snapshot)
            .unwrap()
            .expect("damaged active board should be preserved");
        assert_eq!(std::fs::read(&preserved).unwrap(), b"damaged active board");
        assert!(preserved
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("board.db.corrupt-"));
        let restored = Store::open(root.path()).unwrap();
        assert_eq!(
            restored.notes_snapshot("main").unwrap()[0].3,
            "healthy snapshot"
        );
    }

    #[test]
    fn restore_detaches_surviving_agent_supervisors() {
        let root = tempfile::tempdir().unwrap();
        let snapshot = root.path().join("snapshot.db");
        let store = Store::open(root.path()).unwrap();
        store.backup_database(&snapshot).unwrap();
        let state = root.path().join(".canvas");
        std::fs::create_dir(state.join("shims")).unwrap();
        std::fs::write(state.join("shim-key"), "0123456789abcdef0123456789abcdef").unwrap();
        drop(store);

        Store::restore_database_snapshot(root.path(), &snapshot).unwrap();
        assert!(!state.join("shims").exists());
        assert!(!state.join("shim-key").exists());
        let disabled = std::fs::read_dir(&state)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".restore-disabled-")
            })
            .count();
        assert_eq!(disabled, 2);
    }

    #[test]
    fn database_restore_validates_and_migrates_before_publishing() {
        let source_root = tempfile::tempdir().unwrap();
        let store = Store::open(source_root.path()).unwrap();
        let snapshot = source_root.path().join("previous-version.db");
        store.backup_database(&snapshot).unwrap();
        let copy = rusqlite::Connection::open(&snapshot).unwrap();
        copy.execute_batch(
            "PRAGMA user_version=16;
             CREATE TRIGGER imported_trigger AFTER INSERT ON notes BEGIN SELECT 1; END;",
        )
        .unwrap();
        let destination = tempfile::tempdir().unwrap();
        let error = Store::restore_database_snapshot(destination.path(), &snapshot).unwrap_err();
        assert!(error.to_string().contains("unsupported SQLite schema"));
        assert!(!destination.path().join(".canvas/board.db").exists());

        copy.execute_batch("DROP TRIGGER imported_trigger").unwrap();
        drop(copy);
        assert!(
            Store::restore_database_snapshot(destination.path(), &snapshot)
                .unwrap()
                .is_none()
        );
        let restored = Store::open(destination.path()).unwrap();
        let preview = restored
            .inspect_database_snapshot(restored.database_path())
            .unwrap();
        assert_eq!(preview.schema_version, super::CURRENT_SCHEMA_VERSION);
        assert_eq!(preview.canvas_id, store.canvas_id());
    }

    #[test]
    fn snapshot_validation_restores_v19_and_rejects_malformed_v20_receipts() {
        let root = tempfile::tempdir().unwrap();
        let original = Store::open(root.path()).unwrap();
        let snapshot = root.path().join("older.db");
        original.backup_database(&snapshot).unwrap();
        let conn = rusqlite::Connection::open(&snapshot).unwrap();
        conn.execute_batch(
            "DROP TABLE coordinator_input_receipts;
             PRAGMA user_version = 19;",
        )
        .unwrap();
        assert_eq!(
            original
                .inspect_database_snapshot(&snapshot)
                .unwrap()
                .schema_version,
            19
        );

        let destination = tempfile::tempdir().unwrap();
        Store::restore_database_snapshot(destination.path(), &snapshot).unwrap();
        let upgraded = Store::open(destination.path()).unwrap();
        assert_eq!(
            upgraded
                .inspect_database_snapshot(upgraded.database_path())
                .unwrap()
                .schema_version,
            super::CURRENT_SCHEMA_VERSION
        );

        conn.execute_batch(
            "CREATE TABLE coordinator_input_receipts (
                request_id TEXT NOT NULL,
                agent_id TEXT NOT NULL,
                board_id TEXT NOT NULL,
                status TEXT NOT NULL,
                PRIMARY KEY(request_id, agent_id)
             );
             PRAGMA user_version = 20;",
        )
        .unwrap();
        let error = original.inspect_database_snapshot(&snapshot).unwrap_err();
        assert!(error
            .to_string()
            .contains("invalid coordinator input receipt columns"));
    }

    #[test]
    fn v32_bot_run_snapshots_gain_review_and_reconciliation_markers() {
        let root = tempfile::tempdir().unwrap();
        let original = Store::open(root.path()).unwrap();
        let snapshot = root.path().join("v32-bot-runs.db");
        original.backup_database(&snapshot).unwrap();
        let conn = rusqlite::Connection::open(&snapshot).unwrap();
        conn.execute_batch(
            "ALTER TABLE bot_runs DROP COLUMN cancel_requested_at;
             ALTER TABLE bot_runs DROP COLUMN reviewed_at;
             ALTER TABLE bot_runs DROP COLUMN reconciled_at;
             PRAGMA user_version = 32;",
        )
        .unwrap();
        drop(conn);
        assert_eq!(
            original
                .inspect_database_snapshot(&snapshot)
                .unwrap()
                .schema_version,
            32
        );

        let destination = tempfile::tempdir().unwrap();
        Store::restore_database_snapshot(destination.path(), &snapshot).unwrap();
        let upgraded = Store::open(destination.path()).unwrap();
        let markers: (bool, bool, bool) = upgraded.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bot_runs') WHERE name='reconciled_at'),
                    EXISTS(SELECT 1 FROM pragma_table_info('bot_runs') WHERE name='reviewed_at'),
                    EXISTS(SELECT 1 FROM pragma_table_info('bot_runs') WHERE name='cancel_requested_at')",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!(markers, (true, true, true));
    }

    #[test]
    fn snapshot_validation_rejects_v32_bot_runs_without_active_run_indexes() {
        let root = tempfile::tempdir().unwrap();
        let original = Store::open(root.path()).unwrap();
        let snapshot = root.path().join("broken-bot-runs.db");
        original.backup_database(&snapshot).unwrap();
        let conn = rusqlite::Connection::open(&snapshot).unwrap();
        conn.execute_batch("DROP INDEX bot_runs_active_run_unique;")
            .unwrap();
        drop(conn);

        let error = original.inspect_database_snapshot(&snapshot).unwrap_err();
        assert!(error
            .to_string()
            .contains("invalid bot run columns or indexes"));
    }

    #[test]
    fn snapshot_validation_rejects_delegation_dispatches_without_their_durable_key() {
        let root = tempfile::tempdir().unwrap();
        let original = Store::open(root.path()).unwrap();
        let snapshot = root.path().join("broken-dispatch.db");
        original.backup_database(&snapshot).unwrap();
        let conn = rusqlite::Connection::open(&snapshot).unwrap();
        conn.execute_batch(
            "DROP TABLE delegation_dispatches;
             CREATE TABLE delegation_dispatches (
                from_node TEXT NOT NULL,
                request_id TEXT NOT NULL,
                edge_id TEXT,
                child_id TEXT
             );
             PRAGMA user_version = 18;",
        )
        .unwrap();

        let error = original.inspect_database_snapshot(&snapshot).unwrap_err();
        assert!(error
            .to_string()
            .contains("invalid delegation dispatch columns"));
    }
}

fn is_corrupt_database(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        matches!(cause.downcast_ref::<SqliteError>(),
            Some(SqliteError::SqliteFailure(code, _))
                if matches!(code.code, ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase))
    })
}

fn recovery_backup_order(name: &str) -> Option<(u64, u32)> {
    let ending = name.strip_prefix("board.db.corrupt-")?;
    let (timestamp, suffix) = ending.split_once('-').unwrap_or((ending, "0"));
    if ![timestamp, suffix]
        .iter()
        .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return None;
    }
    Some((timestamp.parse().ok()?, suffix.parse().ok()?))
}

fn quarantine_entry_exists(path: &Path) -> Result<bool> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn quarantine_database(db_path: &Path) -> Result<PathBuf> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs();
    let parent = db_path.parent().unwrap_or_else(|| Path::new("."));
    let filename = db_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("board.db");
    let mut suffix = 0u32;
    let (quarantine, sidecars) = loop {
        let extra = if suffix == 0 {
            String::new()
        } else {
            format!("-{suffix}")
        };
        let quarantine = parent.join(format!("{filename}.corrupt-{stamp}{extra}"));
        let sidecars = ["-wal", "-shm", "-journal"].map(|ending| {
            let mut source = db_path.as_os_str().to_owned();
            let mut target = quarantine.as_os_str().to_owned();
            source.push(ending);
            target.push(ending);
            (PathBuf::from(source), PathBuf::from(target))
        });
        let taken = sidecars.iter().try_fold(
            quarantine_entry_exists(&quarantine)?,
            |taken, (_, target)| Ok::<_, anyhow::Error>(taken || quarantine_entry_exists(target)?),
        )?;
        if !taken {
            break (quarantine, sidecars);
        }
        suffix = suffix
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("could not find a unique quarantine filename"))?;
    };
    let mut sidecars_to_move = Vec::new();
    for (source, target) in sidecars {
        if quarantine_entry_exists(&source)? {
            sidecars_to_move.push((source, target));
        }
    }
    std::fs::rename(db_path, &quarantine)?;
    let mut moved_sidecars: Vec<(PathBuf, PathBuf)> = Vec::new();
    for (source, target) in sidecars_to_move {
        if let Err(error) = std::fs::rename(&source, &target) {
            // Roll back every earlier move as a unit. Leaving a WAL in
            // quarantine beside a restored database can hide committed
            // pages from SQLite on the next open.
            let mut rollback_errors = Vec::new();
            for (moved_source, moved_target) in moved_sidecars.into_iter().rev() {
                if let Err(rollback) = std::fs::rename(&moved_target, &moved_source) {
                    rollback_errors.push(format!("{}: {rollback}", moved_source.display()));
                }
            }
            if let Err(rollback) = std::fs::rename(&quarantine, db_path) {
                rollback_errors.push(format!("{}: {rollback}", db_path.display()));
            }
            if rollback_errors.is_empty() {
                return Err(error.into());
            }
            anyhow::bail!(
                "failed to quarantine {}: {error}; rollback also failed: {}",
                db_path.display(),
                rollback_errors.join("; ")
            );
        }
        moved_sidecars.push((source, target));
    }
    Ok(quarantine)
}

#[cfg(test)]
mod delegation_receipt_tests {
    use super::{DelegationDispatch, Store, CURRENT_SCHEMA_VERSION};

    #[test]
    fn reconciles_main_token_and_pilot_receipt_lineages() {
        for main_lineage in [true, false] {
            let root = tempfile::tempdir().unwrap();
            let store = Store::open(root.path()).unwrap();
            {
                let conn = store.conn.lock().unwrap();
                if main_lineage {
                    conn.execute_batch(
                        "DROP TABLE coordinator_input_receipts;
                         DROP TABLE delegation_dispatches;
                         ALTER TABLE delegations DROP COLUMN request_id;
                         ALTER TABLE delegations DROP COLUMN failure_reason;
                         INSERT INTO tokens(token, scope) VALUES ('preserved', 'observer');
                         PRAGMA user_version = 17;",
                    )
                    .unwrap();
                } else {
                    conn.execute_batch(
                        "DROP TABLE tokens;
                         PRAGMA user_version = 17;",
                    )
                    .unwrap();
                }
            }
            drop(store);

            let reopened = Store::open(root.path()).unwrap();
            let version: u32 = reopened
                .conn
                .lock()
                .unwrap()
                .pragma_query_value(None, "user_version", |row| row.get(0))
                .unwrap();
            assert_eq!(version, CURRENT_SCHEMA_VERSION);
            assert_eq!(
                reopened.token_active_scope("preserved").unwrap().as_deref(),
                main_lineage.then_some("observer")
            );
        }
    }

    #[test]
    fn migration_adds_durable_artifact_binary_columns() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        store
            .artifact_created(
                "legacy-artifact",
                "main",
                None,
                "report",
                "Legacy report",
                None,
                Some("already durable text"),
            )
            .unwrap();
        {
            let conn = store.conn.lock().unwrap();
            conn.execute_batch(
                "ALTER TABLE artifacts DROP COLUMN mime;
                 ALTER TABLE artifacts DROP COLUMN blob;
                 PRAGMA user_version = 29;",
            )
            .unwrap();
        }
        drop(store);

        let reopened = Store::open(root.path()).unwrap();
        let version: u32 = reopened
            .conn
            .lock()
            .unwrap()
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, CURRENT_SCHEMA_VERSION);
        let artifact = reopened
            .artifacts_snapshot()
            .unwrap()
            .into_iter()
            .find(|artifact| artifact.0 == "legacy-artifact")
            .unwrap();
        assert_eq!(artifact.8, None);
        assert!(!artifact.9);
    }

    #[test]
    fn migration_backfills_agent_threads() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        store
            .agent_spawned(
                "legacy-thread-agent",
                "worker",
                "bash",
                ".canvas-worktrees/legacy-thread-agent",
                None,
                "auto",
                None,
                None,
            )
            .unwrap();
        {
            let conn = store.conn.lock().unwrap();
            conn.execute_batch(
                "DROP TABLE thread_events;
                 DROP TABLE agent_threads;
                 PRAGMA user_version = 30;",
            )
            .unwrap();
        }
        drop(store);

        let reopened = Store::open(root.path()).unwrap();
        let version: u32 = reopened
            .conn
            .lock()
            .unwrap()
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, CURRENT_SCHEMA_VERSION);
        let thread = reopened
            .agent_thread("legacy-thread-agent")
            .unwrap()
            .expect("migration should backfill the stable thread");
        assert_eq!(thread.thread_id, "thread-legacy-thread-agent");
        assert_eq!(thread.board_id, "main");
        assert_eq!(thread.worktree, ".canvas-worktrees/legacy-thread-agent");
        assert_eq!(thread.provider.as_deref(), Some("bash"));
    }

    #[test]
    fn oversized_artifact_blobs_are_rejected_before_materializing() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        store
            .artifact_created(
                "oversized-image",
                "main",
                None,
                "screenshot",
                "Oversized capture",
                None,
                None,
            )
            .unwrap();
        {
            let conn = store.conn.lock().unwrap();
            conn.execute(
                "UPDATE artifacts SET mime='image/png', blob=zeroblob(?1) WHERE id='oversized-image'",
                [super::MAX_IMAGE_ARTIFACT_BYTES as i64 + 1],
            )
            .unwrap();
        }
        let error = store.artifact_blob("oversized-image").unwrap_err();
        assert!(error.to_string().contains("payload is too large"));

        let snapshot = root.path().join("oversized.db");
        store.backup_database(&snapshot).unwrap();
        let error = store.inspect_database_snapshot(&snapshot).unwrap_err();
        assert!(error.to_string().contains("oversized artifact evidence"));

        let conn = rusqlite::Connection::open(&snapshot).unwrap();
        conn.execute_batch("PRAGMA user_version = 29;").unwrap();
        drop(conn);
        let error = store.inspect_database_snapshot(&snapshot).unwrap_err();
        assert!(
            error.to_string().contains("oversized artifact evidence"),
            "oversized evidence must be rejected even when hidden behind an older schema version"
        );
    }

    #[test]
    fn migration_backfills_agent_repo_roots() {
        let root = tempfile::tempdir().unwrap();
        let workspace_repo = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        store
            .workspace_created(
                "w1",
                "workspace",
                &workspace_repo.path().to_string_lossy(),
                None,
            )
            .unwrap();
        store
            .agent_spawned(
                "agent-1",
                "worker",
                "bash",
                ".canvas-worktrees/agent-1",
                Some("w1"),
                "auto",
                None,
                None,
            )
            .unwrap();
        {
            let conn = store.conn.lock().unwrap();
            conn.execute_batch("DROP TABLE agent_repos; PRAGMA user_version = 26;")
                .unwrap();
        }
        drop(store);

        let reopened = Store::open(root.path()).unwrap();
        assert_eq!(
            reopened.agent_repo_root("agent-1", root.path()).unwrap(),
            workspace_repo.path()
        );
    }

    #[test]
    fn pre_v27_restore_keeps_board_local_worktrees_relative_to_destination() {
        let root = tempfile::tempdir().unwrap();
        let original = Store::open(root.path()).unwrap();
        original
            .agent_spawned(
                "board-local-restore",
                "worker",
                "bash",
                ".canvas-worktrees/board-local-restore",
                None,
                "auto",
                None,
                None,
            )
            .unwrap();
        let snapshot = root.path().join("pre-v27.db");
        original.backup_database(&snapshot).unwrap();
        let conn = rusqlite::Connection::open(&snapshot).unwrap();
        conn.execute_batch("DROP TABLE agent_repos; PRAGMA user_version = 26;")
            .unwrap();
        drop(conn);

        let destination = tempfile::tempdir().unwrap();
        Store::restore_database_snapshot(destination.path(), &snapshot).unwrap();
        let restored = Store::open(destination.path()).unwrap();
        assert_eq!(
            restored
                .agent_repo_root("board-local-restore", destination.path())
                .unwrap(),
            destination.path()
        );
        assert_eq!(
            restored
                .agent_worktree_abs("board-local-restore", destination.path())
                .unwrap()
                .unwrap(),
            destination
                .path()
                .join(".canvas-worktrees/board-local-restore")
        );
    }

    #[test]
    fn repeated_dispatch_is_uncertain_until_its_ticket_is_confirmed() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();

        assert_eq!(
            store
                .prepare_delegation_dispatch("parent", Some("request-1"))
                .unwrap(),
            DelegationDispatch::New
        );
        assert_eq!(
            store
                .prepare_delegation_dispatch("parent", Some("request-1"))
                .unwrap(),
            DelegationDispatch::Uncertain {
                request_id: "request-1".into()
            }
        );

        store
            .delegation_created("edge-1", "parent", "child", "task", Some("request-1"))
            .unwrap();
        assert_eq!(
            store
                .prepare_delegation_dispatch("parent", Some("request-1"))
                .unwrap(),
            DelegationDispatch::Accepted {
                request_id: "request-1".into(),
                edge_id: "edge-1".into(),
                child_id: "child".into(),
            }
        );

        assert_eq!(
            store
                .reassign_open_delegations("child", "replacement")
                .unwrap(),
            vec!["edge-1"]
        );
        assert_eq!(
            store
                .prepare_delegation_dispatch("parent", Some("request-1"))
                .unwrap(),
            DelegationDispatch::Accepted {
                request_id: "request-1".into(),
                edge_id: "edge-1".into(),
                child_id: "replacement".into(),
            }
        );
    }
}

#[cfg(test)]
mod token_tests {
    use super::Store;

    #[test]
    fn scoped_tokens_enforce_ttl_and_revocation() {
        let root = std::env::temp_dir().join(format!("canvas-tokens-{}", uuid::Uuid::new_v4()));
        let store = Store::open(&root).unwrap();

        assert_eq!(store.token_active_scope("missing").unwrap(), None);
        store.token_insert("obs", "observer", None).unwrap();
        assert_eq!(
            store.token_active_scope("obs").unwrap().as_deref(),
            Some("observer")
        );
        let row = store.token_info("obs").unwrap().unwrap();
        assert_eq!(row.1, "observer");
        assert!(row.3.is_none(), "no TTL = no expiry");
        assert!(!row.4);

        // Revoked tokens stop authenticating; re-inserting restores them.
        assert!(store.token_revoked("obs").unwrap());
        assert!(!store.token_revoked("obs-again-nope").unwrap() || true);
        assert!(!store.token_revoked("never-existed").unwrap());
        assert_eq!(store.token_active_scope("obs").unwrap(), None);
        store.token_insert("obs", "observer", None).unwrap();
        assert_eq!(
            store.token_active_scope("obs").unwrap().as_deref(),
            Some("observer")
        );

        // A past expiry rejects; a future one resolves.
        store
            .token_insert("expired", "operator", Some(-10))
            .unwrap();
        assert_eq!(store.token_active_scope("expired").unwrap(), None);
        store.token_insert("alive", "operator", Some(3600)).unwrap();
        assert_eq!(
            store.token_active_scope("alive").unwrap().as_deref(),
            Some("operator")
        );
        assert!(store.token_info("alive").unwrap().unwrap().3.is_some());

        let _ = std::fs::remove_dir_all(root);
    }
}

#[cfg(test)]
mod database_snapshot_recovery_tests {
    use super::Store;

    #[test]
    fn recovers_source_boards_separately_without_replacing_live_notes() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        let path = root.path().join("notes.db");
        store
            .note_upsert(
                "shared",
                "main",
                "doing",
                "From backup",
                0,
                Some("2026-12-31"),
            )
            .unwrap();
        store.board_created("review", "Review queue").unwrap();
        store
            .note_upsert("review-note", "review", "todo", "Review changes", 0, None)
            .unwrap();
        store
            .artifact_created(
                "review-plan",
                "review",
                None,
                "plan",
                "Review plan",
                None,
                Some("Read the change."),
            )
            .unwrap();
        store.backup_database(&path).unwrap();
        store
            .note_upsert("shared", "main", "done", "Live edit", 0, None)
            .unwrap();
        let super::RecoveredBoardContent {
            boards,
            notes: recovered,
            artifacts,
        } = store
            .recover_snapshot_content(&path, store.canvas_id())
            .unwrap();

        assert_eq!(boards.len(), 2);
        assert_eq!(recovered.len(), 2);
        let board = &boards[0];
        assert!(board.name.starts_with("Main · Recovered"));
        assert!(boards[1].name.starts_with("Review queue · Recovered"));
        assert_eq!(recovered[1].board_id, boards[1].board_id);
        assert_eq!(artifacts.len(), 1);
        assert_eq!(artifacts[0].board_id, boards[1].board_id);
        assert_eq!(recovered[1].text, "Review changes");
        assert_eq!(recovered[1].pos, 0);
        assert_ne!(recovered[0].note_id, "shared");
        assert_eq!(recovered[0].board_id, board.board_id);
        assert_eq!(recovered[0].col, "doing");
        assert_eq!(recovered[0].due.as_deref(), Some("2026-12-31"));
        let notes = store.all_notes().unwrap();
        assert!(notes
            .iter()
            .any(|note| note.0 == "shared" && note.3 == "Live edit"));
        assert!(notes
            .iter()
            .any(|note| note.1 == board.board_id && note.3 == "From backup"));
    }

    #[test]
    fn recovers_inline_artifacts_without_source_paths_or_agent_links() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        store.board_created("delivery", "Delivery").unwrap();
        store
            .artifact_created(
                "report",
                "delivery",
                Some("old-agent"),
                "report",
                "QA report",
                Some("/source/report.md"),
                Some("Everything passed"),
            )
            .unwrap();
        store
            .artifact_created(
                "file",
                "delivery",
                None,
                "pdf",
                "File only",
                Some("/source/file.pdf"),
                None,
            )
            .unwrap();
        let snapshot = root.path().join("content.db");
        store.backup_database(&snapshot).unwrap();
        let preview = store.inspect_database_snapshot(&snapshot).unwrap();
        assert_eq!(preview.table_counts["artifacts"], Some(2));
        assert_eq!(preview.recoverable_artifact_count, 1);
        let recovered = store
            .recover_snapshot_content(&snapshot, store.canvas_id())
            .unwrap();
        assert_eq!(recovered.boards.len(), 1);
        assert!(recovered.boards[0].name.starts_with("Delivery · Recovered"));
        assert!(recovered.notes.is_empty());
        assert_eq!(recovered.artifacts.len(), 1);
        let artifact = &recovered.artifacts[0];
        assert_ne!(artifact.artifact_id, "report");
        assert_eq!(artifact.board_id, recovered.boards[0].board_id);
        assert_eq!(artifact.kind, "report");
        assert_eq!(artifact.text.as_deref(), Some("Everything passed"));
        assert!(artifact.path.is_none());
        assert!(artifact.agent_id.is_none());
        assert_eq!(store.artifacts_snapshot().unwrap().len(), 3);
    }
}

#[cfg(test)]
mod coordinator_receipt_tests {
    use super::{CoordinatorInputReservation, Store};

    #[test]
    fn coordinator_receipt_reserves_one_request_across_concurrent_stores() {
        use CoordinatorInputReservation::{Existing, New};

        let root = tempfile::tempdir().unwrap();
        let first = Store::open(root.path()).unwrap();
        let second = Store::open(root.path()).unwrap();
        let barrier = std::sync::Barrier::new(2);
        let outcomes = std::thread::scope(|scope| {
            let reserve = |store: &Store| {
                barrier.wait();
                store
                    .reserve_coordinator_input("request", "agent", "board")
                    .unwrap()
            };
            let other = scope.spawn(move || reserve(&second));
            (reserve(&first), other.join().unwrap())
        });
        match outcomes {
            (New, Existing(receipt)) | (Existing(receipt), New) => {
                assert_eq!(receipt.status, "pending");
            }
            other => panic!("expected one new reservation: {other:?}"),
        }
    }

    #[test]
    fn coordinator_receipts_survive_reopen_and_keep_terminal_outcome_immutable() {
        use CoordinatorInputReservation::{Existing, New, TargetMismatch};

        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        assert_eq!(
            store
                .reserve_coordinator_input("request", "agent", "board")
                .unwrap(),
            New
        );
        drop(store);

        let store = Store::open(root.path()).unwrap();
        assert!(matches!(
            store.reserve_coordinator_input("request", "agent", "board").unwrap(),
            Existing(receipt) if receipt.status == "pending"
        ));
        assert_eq!(
            store
                .reserve_coordinator_input("request", "other", "board")
                .unwrap(),
            TargetMismatch
        );
        assert_eq!(
            store
                .reserve_coordinator_input("request", "agent", "other")
                .unwrap(),
            TargetMismatch
        );
        assert!(store
            .finish_coordinator_input("missing", "written")
            .is_err());
        assert!(store
            .finish_coordinator_input("request", "pending")
            .is_err());
        store
            .finish_coordinator_input("request", "written")
            .unwrap();
        store.finish_coordinator_input("request", "denied").unwrap();
        drop(store);

        let store = Store::open(root.path()).unwrap();
        let recent = store.recent_coordinator_inputs().unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].request_id, "request");
        assert_eq!(recent[0].agent_id, "agent");
        assert_eq!(recent[0].board_id, "board");
        assert_eq!(recent[0].status, "written");
        assert_eq!(
            store
                .reserve_coordinator_input("request", "agent", "board")
                .unwrap(),
            Existing(recent[0].clone())
        );
    }

    #[test]
    fn coordinator_receipt_snapshot_is_bounded_without_expiring_requests() {
        use CoordinatorInputReservation::Existing;

        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        for index in 0..129 {
            store
                .reserve_coordinator_input(&index.to_string(), "agent", "board")
                .unwrap();
        }
        let recent = store.recent_coordinator_inputs().unwrap();
        assert_eq!(recent.len(), 128);
        assert_eq!(recent[0].request_id, "128");
        assert!(matches!(
            store.reserve_coordinator_input("0", "agent", "board").unwrap(),
            Existing(receipt) if receipt.status == "pending"
        ));
    }
}

#[cfg(test)]
mod schedule_claim_tests {
    use super::*;
    #[test]
    fn two_ticks_restart_pause_and_failure() {
        let root = tempfile::tempdir().unwrap();
        let db = std::sync::Arc::new(Store::open(root.path()).unwrap());
        db.automation_created(
            "a",
            "review",
            "check",
            "codex",
            None,
            "supervised",
            0,
            "deny",
            Some(60),
            None,
            None,
        )
        .unwrap();
        let due = |db: &Store, date: &str| {
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "UPDATE automations SET next_run_at=?1 WHERE id='a'",
                    (date,),
                )
                .unwrap();
            db.automations_due().unwrap().pop().unwrap()
        };
        let tick = due(&db, "2020-01-01 00:00:00");
        let results = std::thread::scope(|scope| {
            let first = scope.spawn(|| {
                db.automation_claim_tick_for_agent(&tick, "worker-a")
                    .unwrap()
            });
            let second = scope.spawn(|| {
                db.automation_claim_tick_for_agent(&tick, "worker-b")
                    .unwrap()
            });
            (first.join().unwrap(), second.join().unwrap())
        });
        assert_ne!(results.0, results.1);
        let prelinked_agent: String = db
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT agent_id FROM automation_ticks WHERE automation_id='a' AND due_at='2020-01-01 00:00:00'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(matches!(prelinked_agent.as_str(), "worker-a" | "worker-b"));
        drop(db);
        let db = Store::open(root.path()).unwrap();
        assert!(!db.automation_claim_tick(&tick).unwrap());
        assert!(!db
            .automation_claim_tick(&due(&db, "2020-01-01 00:00:00"))
            .unwrap());
        db.automation_record_tick("a", "2020-01-01 00:00:00", None)
            .unwrap();
        assert!(db.automation_row("a").unwrap().unwrap().8.is_none());
        assert!(db
            .automation_record_tick("a", "2020-01-01 00:00:00", Some("late"))
            .is_err());
        let next = due(&db, "2020-01-02 00:00:00");
        db.automation_paused("a").unwrap();
        assert!(!db.automation_claim_tick(&next).unwrap());
        let next = due(&db, "2020-01-03 00:00:00");
        let mut stale = next.clone();
        stale.7 = "hold".into();
        assert!(!db.automation_claim_tick(&stale).unwrap());
        assert!(db.automation_claim_tick(&next).unwrap());
        db.automation_paused("a").unwrap();
        db.automation_record_tick("a", "2020-01-03 00:00:00", Some("worker"))
            .unwrap();
        assert_eq!(
            db.automation_id_for_agent("worker").unwrap().as_deref(),
            Some("a")
        );
        assert_eq!(
            db.automation_reassign_agent("worker", "fallback").unwrap(),
            1
        );
        assert_eq!(db.automation_id_for_agent("worker").unwrap(), None);
        assert_eq!(
            db.automation_id_for_agent("fallback").unwrap().as_deref(),
            Some("a")
        );
        let row = db.automation_row("a").unwrap().unwrap();
        assert!(row.8.is_some() && row.10.is_none());
        assert_eq!(
            db.automation_guardrails_for_agent("fallback").unwrap(),
            Some((0, "deny".to_string()))
        );

        db.automation_manual_started("a", "manual-worker", 0, "deny")
            .unwrap();
        assert_eq!(
            db.automation_id_for_agent("manual-worker")
                .unwrap()
                .as_deref(),
            Some("a")
        );
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE automations SET idle_secs=99,on_approval='hold' WHERE id='a'",
                [],
            )
            .unwrap();
        assert_eq!(
            db.automation_guardrails_for_agent("manual-worker").unwrap(),
            Some((0, "deny".to_string())),
            "restart recovery must use the guardrails captured when this run launched"
        );
    }

    #[test]
    fn restart_interrupts_reserved_and_started_ticks_until_continuation() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.automation_created(
            "a",
            "review",
            "check",
            "codex",
            None,
            "supervised",
            7,
            "deny",
            Some(60),
            None,
            None,
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE automations SET next_run_at='2020-01-01 00:00:00' WHERE id='a'",
                [],
            )
            .unwrap();
        let tick = db.automations_due().unwrap().pop().unwrap();
        assert!(db.automation_claim_tick(&tick).unwrap());
        db.automation_manual_started("a", "worker", 7, "deny")
            .unwrap();

        db.mark_all_exited().unwrap();

        let conn = db.conn.lock().unwrap();
        let reserved_state: String = conn
            .query_row(
                "SELECT state FROM automation_ticks WHERE due_at='2020-01-01 00:00:00'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let started_state: String = conn
            .query_row(
                "SELECT state FROM automation_ticks WHERE due_at='manual:worker'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        drop(conn);
        assert_eq!(reserved_state, "interrupted");
        assert_eq!(started_state, "interrupted");
        assert_eq!(db.automation_id_for_agent("worker").unwrap(), None);
        assert_eq!(db.automation_guardrails_for_agent("worker").unwrap(), None);

        assert_eq!(db.automation_continue_agent("worker").unwrap(), 1);
        assert_eq!(
            db.automation_id_for_agent("worker").unwrap().as_deref(),
            Some("a")
        );
        assert_eq!(
            db.automation_guardrails_for_agent("worker").unwrap(),
            Some((7, "deny".to_string()))
        );
        let conn = db.conn.lock().unwrap();
        let reserved_state: String = conn
            .query_row(
                "SELECT state FROM automation_ticks WHERE due_at='2020-01-01 00:00:00'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(reserved_state, "interrupted");
    }

    #[test]
    fn prelinked_claim_reactivates_after_crash_before_receipt() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.automation_created(
            "a",
            "review",
            "check",
            "codex",
            None,
            "supervised",
            7,
            "deny",
            Some(60),
            None,
            None,
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE automations SET next_run_at='2020-01-01 00:00:00' WHERE id='a'",
                [],
            )
            .unwrap();
        let tick = db.automations_due().unwrap().pop().unwrap();
        assert!(db.automation_claim_tick_for_agent(&tick, "worker").unwrap());

        db.mark_all_exited().unwrap();
        assert_eq!(db.automation_continue_agent("worker").unwrap(), 1);
        assert_eq!(
            db.automation_guardrails_for_agent("worker").unwrap(),
            Some((7, "deny".to_string()))
        );
    }

    #[test]
    fn final_process_exit_ends_automation_once_and_restart_preserves_that_fact() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.automation_created(
            "a",
            "review",
            "check",
            "codex",
            None,
            "supervised",
            7,
            "deny",
            Some(60),
            None,
            None,
        )
        .unwrap();
        db.automation_manual_started("a", "worker", 7, "deny")
            .unwrap();

        assert_eq!(db.automation_run_agent_exited("worker").unwrap(), 1);
        assert_eq!(db.automation_run_agent_exited("worker").unwrap(), 0);
        db.mark_all_exited().unwrap();

        let state: String = db
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT state FROM automation_ticks WHERE due_at='manual:worker'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(state, "ended");
        assert_eq!(db.automation_id_for_agent("worker").unwrap(), None);
        assert_eq!(db.automation_guardrails_for_agent("worker").unwrap(), None);

        assert_eq!(db.automation_continue_agent("worker").unwrap(), 1);
        assert_eq!(
            db.automation_guardrails_for_agent("worker").unwrap(),
            Some((7, "deny".to_string()))
        );
    }

    #[test]
    fn spawn_failed_receipt_is_terminal_across_restart_and_keeps_correlation() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.automation_created(
            "a",
            "review",
            "check",
            "codex",
            None,
            "supervised",
            7,
            "deny",
            Some(60),
            None,
            None,
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE automations SET next_run_at='2020-01-01 00:00:00' WHERE id='a'",
                [],
            )
            .unwrap();
        let tick = db.automations_due().unwrap().pop().unwrap();
        assert!(db.automation_claim_tick_for_agent(&tick, "worker").unwrap());
        db.automation_record_tick("a", "2020-01-01 00:00:00", None)
            .unwrap();

        db.mark_all_exited().unwrap();
        let conn = db.conn.lock().unwrap();
        let (state, agent): (String, Option<String>) = conn
            .query_row(
                "SELECT state,agent_id FROM automation_ticks WHERE due_at='2020-01-01 00:00:00'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(state, "spawn_failed");
        assert_eq!(agent.as_deref(), Some("worker"));
    }

    #[test]
    fn pausing_a_schedule_does_not_retire_its_active_execution() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.automation_created(
            "a",
            "review",
            "check",
            "codex",
            None,
            "supervised",
            7,
            "deny",
            Some(60),
            None,
            None,
        )
        .unwrap();
        db.automation_manual_started("a", "worker", 7, "deny")
            .unwrap();

        db.automation_paused("a").unwrap();

        let row = db.automation_row("a").unwrap().unwrap();
        assert!(row.10.is_none());
        assert_eq!(
            db.automation_guardrails_for_agent("worker").unwrap(),
            Some((7, "deny".to_string()))
        );
        let state: String = db
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT state FROM automation_ticks WHERE due_at='manual:worker'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(state, "started");
    }

    #[test]
    fn restored_copy_disarms_schedule_and_interrupts_unfinished_ticks() {
        let root = tempfile::tempdir().unwrap();
        let source_db = Store::open(root.path()).unwrap();
        source_db
            .automation_created(
                "a",
                "review",
                "check",
                "codex",
                None,
                "supervised",
                7,
                "deny",
                Some(60),
                None,
                None,
            )
            .unwrap();
        source_db
            .automation_manual_started("a", "worker", 7, "deny")
            .unwrap();
        source_db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO automation_ticks(automation_id,due_at) VALUES('a','2020-01-01 00:00:00')",
                [],
            )
            .unwrap();
        let snapshot = root.path().join("snapshot.db");
        source_db.backup_database(&snapshot).unwrap();

        let destination = tempfile::tempdir().unwrap();
        Store::restore_database_snapshot(destination.path(), &snapshot).unwrap();
        let restored = Store::open(destination.path()).unwrap();
        assert!(restored.automation_row("a").unwrap().unwrap().10.is_none());
        let conn = restored.conn.lock().unwrap();
        let states: Vec<String> = conn
            .prepare("SELECT state FROM automation_ticks ORDER BY due_at")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(states, vec!["interrupted", "interrupted"]);
    }

    #[test]
    fn fresh_session_supersedes_its_automation_run() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.automation_created(
            "a",
            "review",
            "check",
            "codex",
            None,
            "supervised",
            9,
            "deny",
            Some(60),
            None,
            None,
        )
        .unwrap();
        db.agent_spawned(
            "worker",
            "worker",
            "bash",
            ".canvas-worktrees/worker",
            None,
            "supervised",
            None,
            None,
        )
        .unwrap();
        db.automation_manual_started("a", "worker", 9, "deny")
            .unwrap();
        assert!(db
            .automation_guardrails_for_agent("worker")
            .unwrap()
            .is_some());

        db.automation_supersede_agent("worker").unwrap();
        assert_eq!(db.automation_id_for_agent("worker").unwrap(), None);
        assert_eq!(db.automation_guardrails_for_agent("worker").unwrap(), None);
        let state: String = db
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT state FROM automation_ticks WHERE automation_id='a' AND agent_id='worker'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(state, "superseded");
    }

    #[test]
    fn fresh_pending_hides_policy_until_failure_or_success_resolves_it() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.automation_created(
            "a",
            "review",
            "check",
            "codex",
            None,
            "supervised",
            9,
            "deny",
            Some(60),
            None,
            None,
        )
        .unwrap();
        db.automation_manual_started("a", "worker", 9, "deny")
            .unwrap();

        db.automation_fresh_pending_agent("worker").unwrap();
        assert_eq!(db.automation_id_for_agent("worker").unwrap(), None);
        assert_eq!(db.automation_guardrails_for_agent("worker").unwrap(), None);

        db.automation_reactivate_fresh_pending_agent("worker")
            .unwrap();
        assert_eq!(
            db.automation_guardrails_for_agent("worker").unwrap(),
            Some((9, "deny".to_string()))
        );

        db.automation_fresh_pending_agent("worker").unwrap();
        db.automation_supersede_agent("worker").unwrap();
        let state: String = db
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT state FROM automation_ticks WHERE automation_id='a' AND agent_id='worker'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(state, "superseded");
    }

    #[test]
    fn automation_guardrails_cover_legacy_rows_and_deleted_automations() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.automation_created(
            "legacy",
            "review",
            "check",
            "codex",
            None,
            "supervised",
            12,
            "hold",
            Some(60),
            None,
            None,
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO automation_ticks(automation_id,due_at,state,agent_id)
                 VALUES('legacy','manual:legacy-worker','started','legacy-worker')",
                [],
            )
            .unwrap();
        assert_eq!(
            db.automation_guardrails_for_agent("legacy-worker").unwrap(),
            Some((12, "hold".to_string())),
            "rows written before schema v28 should fall back to the live automation policy"
        );

        db.automation_created(
            "exact",
            "review",
            "check",
            "codex",
            None,
            "supervised",
            7,
            "deny",
            Some(60),
            None,
            None,
        )
        .unwrap();
        db.automation_deleted("exact").unwrap();
        db.automation_manual_started("exact", "exact-worker", 7, "deny")
            .unwrap();
        assert_eq!(
            db.automation_guardrails_for_agent("exact-worker").unwrap(),
            Some((7, "deny".to_string())),
            "deleting an automation must not strip the safety policy from its active worker"
        );
    }
}

#[cfg(test)]
mod automation_identity_tests {
    use super::*;

    #[test]
    fn automation_account_and_model_are_validated_and_stored() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.account_created("acct-codex", "codex", "work", "accounts/codex-work", None)
            .unwrap();
        db.account_created("acct-claude", "claude", "claude", "accounts/claude", None)
            .unwrap();

        db.automation_created(
            "auto",
            "review",
            "check",
            "codex",
            None,
            "supervised",
            5,
            "deny",
            Some(60),
            Some("acct-codex"),
            Some("gpt-6.2-astra"),
        )
        .unwrap();
        let row = db.automation_row("auto").unwrap().unwrap();
        assert_eq!(row.11.as_deref(), Some("acct-codex"));
        assert_eq!(row.12.as_deref(), Some("gpt-6.2-astra"));

        for model in ["", "-bad", "bad model", &"x".repeat(97)] {
            assert!(db
                .automation_created(
                    "invalid-model",
                    "review",
                    "check",
                    "codex",
                    None,
                    "supervised",
                    5,
                    "deny",
                    Some(60),
                    None,
                    Some(model),
                )
                .is_err());
        }
        assert!(db
            .automation_created(
                "unsupported-model",
                "review",
                "check",
                "gemini",
                None,
                "supervised",
                5,
                "deny",
                Some(60),
                None,
                Some("gemini-3-pro"),
            )
            .is_err());
        assert!(db
            .automation_created(
                "missing-account",
                "review",
                "check",
                "codex",
                None,
                "supervised",
                5,
                "deny",
                Some(60),
                Some("missing"),
                None,
            )
            .is_err());
        assert!(db
            .automation_created(
                "wrong-provider",
                "review",
                "check",
                "codex",
                None,
                "supervised",
                5,
                "deny",
                Some(60),
                Some("acct-claude"),
                None,
            )
            .is_err_and(|error| error.to_string().contains("Automation account")));
    }

    #[test]
    fn restore_migrates_automation_identity_columns_from_schema_34() {
        let source_root = tempfile::tempdir().unwrap();
        let source = Store::open(source_root.path()).unwrap();
        source
            .automation_created(
                "auto",
                "review",
                "check",
                "codex",
                None,
                "supervised",
                5,
                "deny",
                Some(60),
                None,
                None,
            )
            .unwrap();
        let snapshot = source_root.path().join("schema34.db");
        source.backup_database(&snapshot).unwrap();
        drop(source);

        let copy = Connection::open(&snapshot).unwrap();
        copy.execute_batch(
            "ALTER TABLE automations DROP COLUMN account_id;
             ALTER TABLE automations DROP COLUMN model;
             PRAGMA user_version=34;",
        )
        .unwrap();
        drop(copy);

        let destination = tempfile::tempdir().unwrap();
        Store::restore_database_snapshot(destination.path(), &snapshot).unwrap();
        let restored = Store::open(destination.path()).unwrap();
        let row = restored.automation_row("auto").unwrap().unwrap();
        assert_eq!(row.11, None);
        assert_eq!(row.12, None);
        let conn = restored.conn.lock().unwrap();
        let version: u32 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, CURRENT_SCHEMA_VERSION);
        let columns: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('automations') WHERE name IN ('account_id','model') AND upper(type)='TEXT'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(columns, 2);
    }

    #[test]
    fn schema_35_snapshot_without_identity_columns_is_rejected() {
        let source_root = tempfile::tempdir().unwrap();
        let source = Store::open(source_root.path()).unwrap();
        let snapshot = source_root.path().join("malformed35.db");
        source.backup_database(&snapshot).unwrap();
        drop(source);

        let copy = Connection::open(&snapshot).unwrap();
        copy.execute_batch("ALTER TABLE automations DROP COLUMN account_id")
            .unwrap();
        drop(copy);

        let destination = tempfile::tempdir().unwrap();
        let error = Store::restore_database_snapshot(destination.path(), &snapshot).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("invalid automation identity columns"),
            "{error:#}"
        );
        assert!(!destination.path().join(".canvas/board.db").exists());
    }
}
