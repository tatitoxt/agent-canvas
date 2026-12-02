//! Local-first persistence: one SQLite file per board under
//! `<repo>/.canvas/board.db`. Boards also export to JSON for diffing/git.

use anyhow::Result;
use rusqlite::{Connection, Error as SqliteError, ErrorCode, OptionalExtension};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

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
/// permission, idle_secs, on_approval, last_run_at, interval_secs, next_run_at).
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
);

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
/// Row of the artifacts table: (id, board_id, agent_id, kind, title, path,
/// text, created_at).
pub type ArtifactRow = (
    String,
    String,
    Option<String>,
    String,
    String,
    Option<String>,
    Option<String>,
    String,
);
/// Row of the notes table: (id, board_id, col, text, pos, due).
pub type NoteRow = (String, String, String, String, i64, Option<String>);
/// Row of the tokens table: (token, scope, created_at, expires_at, revoked).
pub type TokenRow = (String, String, String, Option<String>, bool);
/// Row of the typed project-memory card table.
pub type MemoryCardRow = (String, String, String, String, String, String);

pub struct Store {
    conn: Mutex<Connection>,
    canvas_id: String,
}

#[cfg(test)]
mod session_tests {
    use super::Store;
    use crate::cli_session::prepare_session;
    use std::path::PathBuf;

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
        assert_eq!(reopened.agent_session("agent-1").unwrap(), Some(descriptor));
        let _ = std::fs::remove_dir_all(PathBuf::from(root));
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
        let db_path = dir.join("board.db");
        let opened = match Self::open_database(&db_path) {
            Ok(store) => return Ok(store),
            Err(error) if is_corrupt_database(&error) => {
                let quarantined = quarantine_database(&db_path)?;
                tracing::error!(database = %db_path.display(), quarantined = %quarantined.display(), error = %error,
                    "Canvas database was corrupt; preserved it and created a fresh local board");
                Self::open_database(&db_path)?
            }
            Err(error) => return Err(error),
        };
        Ok(opened)
    }

    fn open_database(db_path: &Path) -> Result<Self> {
        let conn = Connection::open(db_path)?;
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
        let canvas_id: String = conn.query_row(
            "SELECT value FROM metadata WHERE key = 'canvas_id'",
            [],
            |row| row.get(0),
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
            canvas_id,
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
        self.conn.lock().unwrap().execute(
            "INSERT INTO agents (id, name, command, worktree, workspace_id, permission, board_id, account_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, COALESCE(?7, 'main'), ?8)",
            (id, name, command, worktree, workspace_id, permission, board_id, account_id),
        )?;
        Ok(())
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
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE agents SET board_id = ?2 WHERE id = ?1",
            (node_id, board_id),
        )? + conn.execute(
            "UPDATE workspaces SET board_id = ?2 WHERE id = ?1",
            (node_id, board_id),
        )?;
        Ok(n > 0)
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
                    (SELECT COUNT(*) FROM workspaces WHERE board_id = ?1)",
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
        let conn = self.conn.lock().unwrap();
        let live: i64 = conn.query_row(
            "SELECT COUNT(*) FROM agents WHERE workspace_id = ?1 AND status != 'exited'",
            (id,),
            |r| r.get(0),
        )?;
        if live > 0 {
            return Ok(false);
        }
        // Detach dead agents so they stay on the canvas as loose nodes.
        conn.execute(
            "UPDATE agents SET workspace_id = NULL WHERE workspace_id = ?1",
            (id,),
        )?;
        let n = conn.execute("DELETE FROM workspaces WHERE id = ?1", (id,))?;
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
                self.agent_repo(id)
                    .ok()
                    .flatten()
                    .map(std::path::PathBuf::from)
                    .unwrap_or_else(|| fallback_root.to_path_buf())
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
    pub fn mark_all_exited(&self) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE agents SET status = 'exited', exited_at = COALESCE(exited_at, datetime('now')) WHERE status != 'exited'",
            (),
        )?;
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

    #[allow(dead_code)]
    pub fn delegation_created(&self, id: &str, from: &str, to: &str, task: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO delegations (id, from_node, to_node, task) VALUES (?1, ?2, ?3, ?4)",
            (id, from, to, task),
        )?;
        Ok(())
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
            "SELECT id, board_id, agent_id, kind, title, path, text, created_at FROM artifacts ORDER BY created_at DESC, id",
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
        self.conn.lock().unwrap().execute(
            "INSERT INTO artifacts (id, board_id, agent_id, kind, title, path, text) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![id, board_id, agent_id, kind, title, path, text],
        )?;
        Ok(())
    }

    /// An agent's display name, for artifact attribution.
    pub fn agent_name(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row("SELECT name FROM agents WHERE id = ?1", [id], |r| r.get(0))
            .optional()?)
    }

    pub fn artifact_deleted(&self, id: &str) -> Result<()> {
        self.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM artifacts WHERE id = ?1", [id])?;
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
    ) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO automations (id, name, prompt, command, workspace_id, permission, idle_secs, on_approval, interval_secs, next_run_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, CASE WHEN ?9 IS NULL THEN NULL ELSE datetime('now', '+' || ?9 || ' seconds') END)",
            (id, name, prompt, command, workspace_id, permission, idle_secs as i64, on_approval, interval_secs.map(|v| v as i64)),
        )?;
        Ok(())
    }

    pub fn automation_row(&self, id: &str) -> Result<Option<AutomationRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, name, prompt, command, workspace_id, permission, idle_secs, on_approval, last_run_at, interval_secs, next_run_at FROM automations WHERE id = ?1",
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
            ))
        })?;
        Ok(rows.next().transpose()?)
    }

    pub fn automations_snapshot(&self) -> Result<Vec<AutomationRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, name, prompt, command, workspace_id, permission, idle_secs, on_approval, last_run_at, interval_secs, next_run_at FROM automations ORDER BY created_at",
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
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Record a run: stamp last_run_at and advance the schedule so a
    /// repeating automation fires again interval_secs from now.
    pub fn automation_ran(&self, id: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE automations SET last_run_at = datetime('now'),
                next_run_at = CASE WHEN interval_secs IS NULL THEN NULL
                    ELSE datetime('now', '+' || interval_secs || ' seconds') END
             WHERE id = ?1",
            (id,),
        )?;
        Ok(())
    }

    /// Scheduled automations whose next_run_at is due now.
    pub fn automations_due(&self) -> Result<Vec<AutomationRow>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare(
            "SELECT id, name, prompt, command, workspace_id, permission, idle_secs, on_approval, last_run_at, interval_secs, next_run_at FROM automations WHERE next_run_at IS NOT NULL AND next_run_at <= datetime('now')",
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
            std::fs::read(quarantined).unwrap(),
            b"not a sqlite database"
        );
        assert!(db.exists(), "a fresh board database should be created");
        drop(store);
        let _ = std::fs::remove_dir_all(root);
    }
}

fn is_corrupt_database(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        matches!(cause.downcast_ref::<SqliteError>(),
            Some(SqliteError::SqliteFailure(code, _))
                if matches!(code.code, ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase))
    })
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
        let sidecars = [
            (
                db_path.with_extension("db-wal"),
                PathBuf::from(format!("{}-wal", quarantine.display())),
            ),
            (
                db_path.with_extension("db-shm"),
                PathBuf::from(format!("{}-shm", quarantine.display())),
            ),
        ];
        if !quarantine.exists() && sidecars.iter().all(|(_, target)| !target.exists()) {
            break (quarantine, sidecars);
        }
        suffix = suffix
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("could not find a unique quarantine filename"))?;
    };
    std::fs::rename(db_path, &quarantine)?;
    let mut moved_sidecars: Vec<(PathBuf, PathBuf)> = Vec::new();
    for (source, target) in sidecars {
        if source.exists() {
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
    }
    Ok(quarantine)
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
