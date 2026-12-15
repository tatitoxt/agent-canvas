//! Local, operator-only profiles. Reserving a run never starts a process.
use super::Store;
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq)]
pub struct Skin {
    pub shape: String,
    pub colors: [String; 3],
}

impl Skin {
    fn valid(&self) -> bool {
        matches!(self.shape.as_str(), "orbit" | "pixel" | "lynx")
            && self.colors.iter().all(|color| {
                color.len() == 7
                    && color.starts_with('#')
                    && color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
            })
    }
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq)]
pub struct Bot {
    #[serde(default)]
    pub skin: Option<Skin>,
    pub id: String,
    pub name: String,
    pub workspace: String,
    pub cli: String,
    pub instructions: String,
    pub memory: String,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub minutes: u32,
    #[serde(default)]
    pub avatar: String,
    #[serde(default)]
    pub memory_off: bool,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BotAction {
    List,
    Due,
    Skip {
        ticket: String,
    },
    SetPaused {
        id: String,
        paused: bool,
    },
    Save {
        bot: Bot,
    },
    Reserve {
        bot: Bot,
        ticket: Option<String>,
        task_id: String,
        run: String,
    },
    Release {
        bot_id: String,
        ticket: Option<String>,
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
    pub bot: Option<Bot>,
}

#[derive(Debug, Serialize, Clone)]
pub struct Reminder {
    pub ticket: String,
    pub due: String,
    pub bot: Bot,
}

#[derive(Debug, Serialize, Clone)]
pub struct BotData {
    pub reminders: Vec<Reminder>,
    pub bots: Vec<Bot>,
    pub runs: Vec<BotRun>,
    /// True when a Release action removed an unlaunched reservation.
    pub released: bool,
    /// True when the same Release action made its consumed reminder due again.
    pub reminder_restored: bool,
}

impl Bot {
    fn same_settings(&self, other: &Self) -> bool {
        let mut current = self.clone();
        current.avatar.clone_from(&other.avatar);
        current.skin.clone_from(&other.skin);
        current == *other
    }
}

fn valid_avatar(image: &str) -> bool {
    use base64::Engine;
    if image.is_empty() {
        return true;
    }
    let Some(payload) = image.strip_prefix("data:image/jpeg;base64,") else {
        return false;
    };
    payload.len() <= 24576
        && base64::engine::general_purpose::STANDARD
            .decode(payload)
            .is_ok_and(|bytes| bytes.starts_with(&[255, 216, 255]) && bytes.ends_with(&[255, 217]))
}

impl Store {
    pub fn bot_action(&self, board: &str, action: BotAction) -> Result<BotData> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut released = false;
        let mut reminder_restored = false;
        // Resolve one occurrence together with its run reservation. Missed intervals
        // coalesce into one review, never a burst of unattended processes.
        if let BotAction::Skip { ticket }
        | BotAction::Reserve {
            ticket: Some(ticket),
            ..
        } = &action
        {
            let owner = match &action {
                BotAction::Reserve { bot, .. } => Some(&bot.id),
                _ => None,
            };
            let changed=tx.execute("UPDATE bot_reminders SET ticket=?3,due=datetime('now','+' || minutes || ' minutes')
                WHERE board_id=?1 AND ticket=?2 AND due<=datetime('now') AND (?4 IS NULL OR bot_id=?4)
                AND EXISTS (SELECT 1 FROM local_bots b WHERE b.board_id=bot_reminders.board_id
                    AND b.id=bot_reminders.bot_id AND NOT json_extract(b.profile,'$.paused'))",
                (board,ticket,uuid::Uuid::new_v4().to_string(),owner))?;
            ensure!(
                changed == 1,
                "Reminder paused, changed or already handled. Check Inbox."
            );
        }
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
        if let BotAction::Release {
            bot_id,
            ticket,
            task_id,
            run,
        } = &action
        {
            ensure!(
                uuid::Uuid::parse_str(bot_id).is_ok()
                    && task_id.starts_with("panel-task-")
                    && task_id.len() < 100
                    && run.starts_with("Task ")
                    && run.len() <= 48,
                "Invalid task"
            );
            released = tx.execute(
                "DELETE FROM bot_runs
                 WHERE board_id=?1 AND bot_id=?2 AND task_id=?3 AND run=?4 AND agent_id IS NULL",
                (board, bot_id, task_id, run),
            )? == 1;
            // A send that never reached the daemon can safely make its consumed
            // reminder due again. Uncertain launches omit the ticket instead.
            if released {
                if let Some(ticket) = ticket {
                    ensure!(
                        uuid::Uuid::parse_str(ticket).is_ok(),
                        "Invalid reminder ticket"
                    );
                    reminder_restored = tx.execute(
                        "UPDATE bot_reminders SET ticket=?3,due=datetime('now','-1 minute')
                         WHERE board_id=?1 AND bot_id=?2
                         AND EXISTS (SELECT 1 FROM local_bots b WHERE b.board_id=bot_reminders.board_id
                             AND b.id=bot_reminders.bot_id AND NOT json_extract(b.profile,'$.paused'))",
                        (board, bot_id, ticket),
                    )? == 1;
                }
            }
        }
        if let BotAction::Save { bot } | BotAction::Reserve { bot, .. } = &action {
            ensure!(
                bot.skin.as_ref().is_none_or(Skin::valid),
                "Invalid bot skin"
            );
            ensure!(valid_avatar(&bot.avatar), "Choose a smaller JPEG avatar");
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
                    ensure!(profile.minutes <= 43200, "Choose up to 30 days");
                    if saved.as_ref().map(|b| b.minutes) != Some(profile.minutes) {
                        tx.execute(
                            "DELETE FROM bot_reminders WHERE board_id=?1 AND bot_id=?2",
                            (board, &bot.id),
                        )?;
                        if profile.minutes > 0 {
                            tx.execute(
                                "INSERT INTO bot_reminders(board_id,bot_id,ticket,due,minutes)
                                VALUES(?1,?2,?3,datetime('now','+' || ?4 || ' minutes'),?4)",
                                (
                                    board,
                                    &bot.id,
                                    uuid::Uuid::new_v4().to_string(),
                                    profile.minutes,
                                ),
                            )?;
                        }
                    }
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
                        saved.as_ref().is_some_and(|b| b.same_settings(bot)),
                        "Bot changed. Create a new task from Bots."
                    );
                    let count = tx.execute(
                        "INSERT OR IGNORE INTO bot_runs(board_id,bot_id,task_id,run,profile)
                        VALUES (?1,?2,?3,?4,?5)",
                        (board, &bot.id, task_id, run, serde_json::to_string(bot)?),
                    )?;
                    ensure!(count == 1, "Task already reserved or bot changed. Check history before creating a new task.");
                }
                _ => unreachable!(),
            }
        }
        let reminders = tx.prepare("SELECT r.ticket,r.due,b.profile FROM bot_reminders r
                JOIN local_bots b ON b.board_id=r.board_id AND b.id=r.bot_id
                WHERE r.board_id=?1 AND r.due<=datetime('now') AND NOT json_extract(b.profile,'$.paused')
                ORDER BY r.due,r.ticket")?
            .query_map([board],|row|Ok((row.get(0)?,row.get(1)?,row.get::<_,String>(2)?)))?
            .map(|result| {let (ticket,due,raw)=result?; Ok(Reminder{ticket,due,bot:serde_json::from_str(&raw)?})})
            .collect::<Result<Vec<Reminder>>>()?;
        if matches!(action, BotAction::Due | BotAction::Skip { .. }) {
            tx.commit()?;
            return Ok(BotData {
                reminders,
                bots: vec![],
                runs: vec![],
                released,
                reminder_restored,
            });
        }
        let bots = tx
            .prepare("SELECT profile FROM local_bots WHERE board_id=?1 ORDER BY rowid")?
            .query_map([board], |row| row.get::<_, String>(0))?
            .map(|raw| Ok(serde_json::from_str(&raw?)?))
            .collect::<Result<Vec<Bot>>>()?;
        let runs = tx.prepare("SELECT b.bot_id,b.task_id,b.run,b.created,b.agent_id,
            COALESCE(a.status,CASE WHEN b.agent_id IS NULL THEN 'unconfirmed' ELSE 'unavailable' END),b.profile
            FROM bot_runs b LEFT JOIN agents a ON a.id=b.agent_id AND COALESCE(a.board_id,'main')=b.board_id
            WHERE b.board_id=?1 ORDER BY b.rowid DESC LIMIT 100")?
            .query_map([board], |row| {
                let profile: Option<String> = row.get(6)?;
                Ok(BotRun {
                    bot_id: row.get(0)?,
                    task_id: row.get(1)?,
                    run: row.get(2)?,
                    created: row.get(3)?,
                    agent_id: row.get(4)?,
                    status: row.get(5)?,
                    bot: profile.and_then(|raw| serde_json::from_str(&raw).ok()),
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        tx.commit()?;
        Ok(BotData {
            bots,
            runs,
            reminders,
            released,
            reminder_restored,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn skins_only_accept_supported_shapes_and_hex_colors() {
        let mut skin = Skin {
            shape: "lynx".into(),
            colors: ["#aB05f2", "#ffffff", "#F991c2"].map(String::from),
        };
        assert!(skin.valid());
        skin.shape = "other".into();
        assert!(!skin.valid());
        skin.shape = "pixel".into();
        skin.colors[1] = "url(x)".into();
        assert!(!skin.valid());
    }

    #[test]
    fn avatar_rejects_remote_urls_vectors_and_oversized_payloads() {
        assert!(valid_avatar(""));
        assert!(!valid_avatar("https://example.org/avatar.jpg"));
        assert!(!valid_avatar("data:image/svg+xml;base64,AAAA"));
        assert!(!valid_avatar("data:image/jpeg;base64,AAAA"));
        assert!(!valid_avatar(&format!(
            "data:image/jpeg;base64,{}",
            "A".repeat(24577)
        )));
    }

    #[test]
    fn supervised_reminders_survive_restart_and_resolve_once() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        let bot = Bot {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Scout".into(),
            workspace: String::new(),
            cli: "amp".into(),
            instructions: "Review".into(),
            memory: String::new(),
            paused: false,
            minutes: 30,
            skin: None,
            avatar: String::new(),
            memory_off: false,
        };
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        let expire = |db: &Store| {
            db.conn
                .lock()
                .unwrap()
                .execute("UPDATE bot_reminders SET due='2001-01-01 00:00:00'", [])
                .unwrap()
        };
        expire(&db);
        drop(db);
        let db = Store::open(root.path()).unwrap();
        let list = || db.bot_action("main", BotAction::Due).unwrap().reminders;
        let ticket = list()[0].ticket.clone();
        let mut edited = bot.clone();
        edited.instructions.push_str(" all files");
        db.bot_action("main", BotAction::Save { bot: edited })
            .unwrap();
        assert_eq!(ticket, list()[0].ticket);
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        assert_eq!(ticket, list()[0].ticket);
        assert!(db
            .bot_action(
                "other",
                BotAction::Skip {
                    ticket: ticket.clone()
                }
            )
            .is_err());
        let toggle = |paused| {
            db.bot_action(
                "main",
                BotAction::SetPaused {
                    id: bot.id.clone(),
                    paused,
                },
            )
            .unwrap()
        };
        assert!(toggle(true).reminders.is_empty());
        assert_eq!(toggle(false).reminders.len(), 1);
        let reserve = |bot| {
            db.bot_action(
                "main",
                BotAction::Reserve {
                    bot,
                    ticket: Some(ticket.clone()),
                    run: "Task 42".into(),
                    task_id: "panel-task-42".into(),
                },
            )
        };
        let mut changed = bot.clone();
        changed.instructions = "Changed".into();
        assert!(reserve(changed).is_err());
        assert_eq!(list()[0].ticket, ticket);
        assert!(reserve(bot.clone()).is_ok());
        assert!(reserve(bot).is_err());
        assert!(list().is_empty());
        expire(&db);
        let skip = BotAction::Skip {
            ticket: list()[0].ticket.clone(),
        };
        assert_eq!(db.bot_action("main", skip).unwrap().reminders.len(), 0);
        assert_eq!(
            db.bot_action("main", BotAction::List).unwrap().runs.len(),
            1
        );
    }

    #[test]
    fn unlaunched_reservations_can_be_released_once() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        let bot = Bot {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Scout".into(),
            workspace: String::new(),
            cli: "codex".into(),
            instructions: "Review".into(),
            memory: String::new(),
            paused: false,
            minutes: 0,
            skin: None,
            avatar: String::new(),
            memory_off: false,
        };
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        let reserve = || BotAction::Reserve {
            ticket: None,
            bot: bot.clone(),
            task_id: "panel-task-1".into(),
            run: "Task 1".into(),
        };
        db.bot_action("main", reserve()).unwrap();
        let reserved = db.bot_action("main", BotAction::List).unwrap();
        assert_eq!(
            reserved.runs[0]
                .bot
                .as_ref()
                .map(|bot| bot.instructions.as_str()),
            Some("Review")
        );
        let mut edited = bot.clone();
        edited.instructions = "Edited after launch".into();
        db.bot_action("main", BotAction::Save { bot: edited })
            .unwrap();
        let reserved = db.bot_action("main", BotAction::List).unwrap();
        assert_eq!(
            reserved.runs[0]
                .bot
                .as_ref()
                .map(|bot| bot.instructions.as_str()),
            Some("Review")
        );
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        let release = || BotAction::Release {
            bot_id: bot.id.clone(),
            ticket: None,
            task_id: "panel-task-1".into(),
            run: "Task 1".into(),
        };
        assert!(db.bot_action("main", release()).unwrap().released);
        assert!(db
            .bot_action("main", release())
            .is_ok_and(|data| !data.released));
        assert!(db.bot_action("main", reserve()).is_ok());
        db.agent_spawned_with_bot_task(
            "child",
            "Task 1",
            "claude",
            "wt",
            None,
            "supervised",
            None,
            None,
            Some("panel-task-1"),
            true,
        )
        .unwrap();
        let data = db.bot_action("main", BotAction::List).unwrap();
        assert_eq!(data.runs[0].agent_id.as_deref(), Some("child"));
        db.agent_spawned_with_bot_task(
            "replacement",
            "Task 1",
            "claude",
            "wt2",
            None,
            "supervised",
            None,
            None,
            Some("panel-task-1"),
            true,
        )
        .unwrap();
        let data = db.bot_action("main", BotAction::List).unwrap();
        assert_eq!(data.runs[0].agent_id.as_deref(), Some("replacement"));
        assert!(!db.bot_action("main", release()).unwrap().released);
    }

    #[test]
    fn untrusted_spawn_cannot_link_explicit_or_legacy_bot_reservation() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        let bot = Bot {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Scout".into(),
            workspace: String::new(),
            cli: "claude".into(),
            instructions: "Review".into(),
            memory: String::new(),
            paused: false,
            minutes: 0,
            skin: None,
            avatar: String::new(),
            memory_off: false,
        };
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        db.bot_action(
            "main",
            BotAction::Reserve {
                bot,
                ticket: None,
                task_id: "panel-task-untrusted".into(),
                run: "Task untrusted".into(),
            },
        )
        .unwrap();

        for (id, bot_task_id) in [
            ("explicit-untrusted", Some("panel-task-untrusted")),
            ("legacy-untrusted", None),
        ] {
            db.agent_spawned_with_bot_task(
                id,
                "Task untrusted",
                "claude",
                "wt",
                None,
                "supervised",
                None,
                None,
                bot_task_id,
                false,
            )
            .unwrap();
            let data = db.bot_action("main", BotAction::List).unwrap();
            assert_eq!(
                data.runs[0].agent_id, None,
                "untrusted spawn linked the bot reservation"
            );
        }

        db.agent_spawned_with_bot_task(
            "operator-trusted",
            "Task untrusted",
            "claude",
            "wt",
            None,
            "supervised",
            None,
            None,
            Some("panel-task-untrusted"),
            true,
        )
        .unwrap();
        let data = db.bot_action("main", BotAction::List).unwrap();
        assert_eq!(data.runs[0].agent_id.as_deref(), Some("operator-trusted"));
    }

    #[test]
    fn release_can_restore_the_consumed_reminder_once() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        let bot = Bot {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Scout".into(),
            workspace: String::new(),
            cli: "codex".into(),
            instructions: "Review".into(),
            memory: String::new(),
            paused: false,
            minutes: 30,
            skin: None,
            avatar: String::new(),
            memory_off: false,
        };
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE bot_reminders SET due='2001-01-01 00:00:00'", [])
            .unwrap();
        let ticket = db.bot_action("main", BotAction::Due).unwrap().reminders[0]
            .ticket
            .clone();
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE bot_reminders SET due='2001-01-01 00:00:00'", [])
            .unwrap();
        db.bot_action(
            "main",
            BotAction::Reserve {
                bot: bot.clone(),
                ticket: Some(ticket.clone()),
                task_id: "panel-task-1".into(),
                run: "Task 1".into(),
            },
        )
        .unwrap();
        let data = db
            .bot_action(
                "main",
                BotAction::Release {
                    bot_id: bot.id,
                    ticket: Some(ticket),
                    task_id: "panel-task-1".into(),
                    run: "Task 1".into(),
                },
            )
            .unwrap();
        assert!(data.released);
        assert!(data.reminder_restored);
        assert_eq!(
            db.bot_action("main", BotAction::Due)
                .unwrap()
                .reminders
                .len(),
            1
        );
    }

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
    fn version_24_bot_runs_gain_profile_snapshots() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute_batch("DROP TABLE bot_runs;
                CREATE TABLE bot_runs (
                    board_id TEXT NOT NULL, bot_id TEXT NOT NULL, task_id TEXT NOT NULL,
                    run TEXT NOT NULL, agent_id TEXT, created TEXT NOT NULL DEFAULT(datetime('now')),
                    PRIMARY KEY(board_id,task_id), UNIQUE(board_id,run)
                );
                PRAGMA user_version = 24;")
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
            minutes: 0,
            skin: None,
            avatar: String::new(),
            memory_off: false,
        };
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        let reserve = || BotAction::Reserve {
            ticket: None,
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
