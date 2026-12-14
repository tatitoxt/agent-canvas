//! Local, operator-only profiles. Reserving a run never starts a process.
use super::Store;
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq)]
pub struct Bot {
    pub id: String,
    pub name: String,
    pub workspace: String,
    pub cli: String,
    pub instructions: String,
    pub memory: String,
    #[serde(default)]
    pub paused: bool,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BotAction {
    List,
    SetPaused {
        id: String,
        paused: bool,
    },
    Save {
        bot: Bot,
    },
    Reserve {
        bot: Bot,
        task_id: String,
        run: String,
    },
}

#[derive(Debug, Serialize, Clone)]
pub struct BotRun {
    pub bot_id: String,
    pub task_id: String,
    pub run: String,
    pub created: String,
    pub agent_id: Option<String>,
    pub status: String,
}

#[derive(Debug, Serialize, Clone)]
pub struct BotData {
    pub bots: Vec<Bot>,
    pub runs: Vec<BotRun>,
}

impl Store {
    pub fn bot_action(&self, board: &str, action: BotAction) -> Result<BotData> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        if let BotAction::SetPaused { id, paused } = &action {
            let raw: String = tx.query_row(
                "SELECT profile FROM local_bots WHERE board_id=?1 AND id=?2",
                (board, id),
                |row| row.get(0),
            )?;
            let mut saved: Bot = serde_json::from_str(&raw)?;
            saved.paused = *paused;
            tx.execute(
                "UPDATE local_bots SET profile=?3 WHERE board_id=?1 AND id=?2",
                (board, id, serde_json::to_string(&saved)?),
            )?;
        }
        if let BotAction::Save { bot } | BotAction::Reserve { bot, .. } = &action {
            ensure!(uuid::Uuid::parse_str(&bot.id).is_ok(), "Invalid bot ID");
            ensure!(
                matches!(bot.cli.as_str(), "claude" | "codex" | "amp" | "gemini"),
                "Unsupported bot provider"
            );
            ensure!(
                !bot.name.trim().is_empty()
                    && bot.name.len() <= 80
                    && !bot.instructions.trim().is_empty()
                    && bot.instructions.len() + bot.memory.len() <= 2400,
                "Check name and instructions (2,400 bytes including memory)"
            );
            if !bot.workspace.is_empty() {
                let valid: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM workspaces WHERE id=?1 AND COALESCE(board_id,'main')=?2)", (&bot.workspace,board), |r| r.get(0))?;
                ensure!(valid, "Workspace is unavailable on this board");
            }
            use rusqlite::OptionalExtension;
            let saved = tx
                .query_row(
                    "SELECT profile FROM local_bots WHERE board_id=?1 AND id=?2",
                    (board, &bot.id),
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .map(|raw| serde_json::from_str::<Bot>(&raw))
                .transpose()?;
            let mut profile = bot.clone();
            profile.paused = saved.as_ref().is_some_and(|b| b.paused);
            match &action {
                BotAction::Save { .. } => {
                    tx.execute(
                        "INSERT INTO local_bots(board_id,id,profile) VALUES(?1,?2,?3)
                        ON CONFLICT(board_id,id) DO UPDATE SET profile=excluded.profile",
                        (board, &bot.id, serde_json::to_string(&profile)?),
                    )?;
                }
                BotAction::Reserve { task_id, run, .. } => {
                    ensure!(
                        task_id.starts_with("panel-task-")
                            && task_id.len() < 100
                            && run.starts_with("Task ")
                            && run.len() <= 48,
                        "Invalid task"
                    );
                    ensure!(
                        !profile.paused,
                        "Bot paused. Resume it in Bots before starting this task."
                    );
                    ensure!(
                        saved.as_ref() == Some(bot),
                        "Bot changed. Create a new task from Bots."
                    );
                    let count = tx.execute(
                        "INSERT OR IGNORE INTO bot_runs(board_id,bot_id,task_id,run)
                        VALUES (?1,?2,?3,?4)",
                        (board, &bot.id, task_id, run),
                    )?;
                    ensure!(count == 1, "Task already reserved or bot changed. Check history before creating a new task.");
                }
                BotAction::List | BotAction::SetPaused { .. } => unreachable!(),
            }
        }
        let bots = tx
            .prepare("SELECT profile FROM local_bots WHERE board_id=?1 ORDER BY rowid")?
            .query_map([board], |row| row.get::<_, String>(0))?
            .map(|raw| Ok(serde_json::from_str(&raw?)?))
            .collect::<Result<Vec<Bot>>>()?;
        let runs = tx.prepare("SELECT b.bot_id,b.task_id,b.run,b.created,b.agent_id,
            COALESCE(a.status,CASE WHEN b.agent_id IS NULL THEN 'unconfirmed' ELSE 'unavailable' END)
            FROM bot_runs b LEFT JOIN agents a ON a.id=b.agent_id AND COALESCE(a.board_id,'main')=b.board_id
            WHERE b.board_id=?1 ORDER BY b.rowid DESC LIMIT 100")?
            .query_map([board], |row| Ok(BotRun {bot_id:row.get(0)?, task_id:row.get(1)?,run:row.get(2)?,created:row.get(3)?, agent_id:row.get(4)?,status:row.get(5)?}))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        tx.commit()?;
        Ok(BotData { bots, runs })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn version_21_boards_gain_empty_bot_tables() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute_batch("DROP TABLE bot_runs; DROP TABLE local_bots; PRAGMA user_version = 21;")
            .unwrap();
        drop(db);
        let db = Store::open(root.path()).unwrap();
        let data = db.bot_action("main", BotAction::List).unwrap();
        assert!(data.bots.is_empty() && data.runs.is_empty());
    }

    #[test]
    fn profiles_survive_reopen_and_run_reservations_are_unique() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        let bot = Bot {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Scout".into(),
            workspace: String::new(),
            cli: "codex".into(),
            instructions: "Review".into(),
            memory: "Use Rust".into(),
            paused: false,
        };
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        let reserve = || BotAction::Reserve {
            bot: bot.clone(),
            task_id: "panel-task-1".into(),
            run: "Task 1".into(),
        };
        assert!(db.bot_action("other", reserve()).is_err());
        let toggle = |paused| BotAction::SetPaused {
            id: bot.id.clone(),
            paused,
        };
        assert!(db.bot_action("other", toggle(true)).is_err());
        db.bot_action("main", toggle(true)).unwrap();
        drop(db);
        let db = Store::open(root.path()).unwrap();
        let stale = db
            .bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        assert!(stale.bots[0].paused);
        assert!(db
            .bot_action("main", reserve())
            .unwrap_err()
            .to_string()
            .contains("paused"));
        assert!(db
            .bot_action("main", toggle(false))
            .unwrap()
            .runs
            .is_empty());
        assert_eq!(
            db.bot_action("main", reserve()).unwrap().runs[0].status,
            "unconfirmed"
        );
        assert!(db.bot_action("main", reserve()).is_err());
        db.agent_spawned(
            "shell",
            "Task 1",
            "bash",
            "wt",
            None,
            "supervised",
            None,
            None,
        )
        .unwrap();
        assert!(db.bot_action("main", BotAction::List).unwrap().runs[0]
            .agent_id
            .is_none());
        db.agent_spawned(
            "child",
            "Task 1",
            "codex",
            "wt",
            None,
            "supervised",
            None,
            None,
        )
        .unwrap();
        drop(db);
        let db = Store::open(root.path()).unwrap();
        let data = db.bot_action("main", BotAction::List).unwrap();
        assert_eq!(data.bots, vec![bot.clone()]);
        assert_eq!(data.runs[0].agent_id.as_deref(), Some("child"));
        assert!(db.bot_action("main", reserve()).is_err());
        assert!(db
            .bot_action("other", BotAction::List)
            .unwrap()
            .bots
            .is_empty());
    }
}
