//! Local, operator-only profiles. Reserving a run never starts a process.
use super::{mark_bot_run_reviewed, Store};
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
    /// Optional named CLI account frozen into the bot profile. The id is
    /// validated at save/reserve time so a deleted account fails closed.
    #[serde(default)]
    pub account_id: Option<String>,
    /// Optional provider model frozen into the bot profile. Canvas composes
    /// the conservative `<cli> --model <id>` launch command from this field.
    #[serde(default)]
    pub model: Option<String>,
}

fn valid_model_id(model: &str) -> bool {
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

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BotAction {
    List,
    /// Operator inbox/bell projection across every board in one round trip.
    /// Board-scoped List remains the compatibility path for older clients.
    ListRuns,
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
    MarkReviewed {
        execution_id: String,
    },
    /// Transport-owned cancellation. `Store::bot_action` intentionally
    /// refuses this variant because starting cancellation without tearing
    /// down the process would misrepresent live work as finished.
    Cancel {
        execution_id: String,
    },
}

#[derive(Debug, Serialize, Clone)]
pub struct BotRun {
    pub execution_id: String,
    pub board_id: String,
    pub bot_id: String,
    pub task_id: String,
    pub run: String,
    pub created: String,
    pub agent_id: Option<String>,
    /// Durable transport lifecycle for the execution. `ended` intentionally
    /// does not mean successful; it means the owning process ended and the
    /// result needs review before retrying.
    pub state: String,
    pub origin: String,
    pub dedupe_key: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub error: Option<String>,
    /// Operator review timestamp for terminal executions. Null means the
    /// durable result still belongs in Inbox; it is not process state.
    pub reviewed_at: Option<String>,
    pub thread_id: Option<String>,
    /// Derived live agent status retained for backwards compatibility with
    /// existing clients. New UI should prefer `state` except while started.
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
    /// True when a Release action closed an unlaunched reservation.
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
                "UPDATE bot_runs SET state=CASE
                        WHEN state IN ('reserved','interrupted') THEN 'spawn_failed'
                        ELSE state
                     END,
                     finished_at=COALESCE(finished_at,datetime('now')),
                     error=COALESCE(error,'launch failed before agent start'),
                     reconciled_at=datetime('now')
                 WHERE board_id=?1 AND bot_id=?2 AND task_id=?3 AND run=?4 AND agent_id IS NULL
                   AND state IN ('reserved','interrupted','spawn_failed')
                   AND reconciled_at IS NULL",
                (board, bot_id, task_id, run),
            )? == 1;
            // A send that never reached the daemon — or an atomic launch the
            // daemon already proved never started — can safely make its
            // consumed reminder due again. The durable reconciled_at marker
            // keeps that restoration idempotent without erasing spawn_failed.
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
        if let BotAction::MarkReviewed { execution_id } = &action {
            mark_bot_run_reviewed(&tx, board, execution_id)?;
        }
        if matches!(action, BotAction::Cancel { .. }) {
            anyhow::bail!("bot cancellation requires transport process control");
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
            if let Some(model) = bot.model.as_deref() {
                ensure!(valid_model_id(model), "Choose a valid model ID");
                ensure!(
                    matches!(bot.cli.as_str(), "claude" | "codex"),
                    "This bot provider does not have validated model selection"
                );
            }
            if let Some(account_id) = bot.account_id.as_deref() {
                ensure!(
                    !account_id.is_empty() && account_id.len() <= 96,
                    "Choose a valid account"
                );
                let account_cli: Option<String> = tx
                    .query_row(
                        "SELECT cli FROM accounts WHERE id=?1",
                        [account_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                ensure!(
                    account_cli.as_deref() == Some(bot.cli.as_str()),
                    "Bot account is unavailable for this provider"
                );
            }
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
                BotAction::Reserve {
                    task_id,
                    run,
                    ticket,
                    ..
                } => {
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
                        "INSERT OR IGNORE INTO bot_runs(
                            execution_id,board_id,bot_id,task_id,run,profile,origin,dedupe_key,state
                        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'reserved')",
                        (
                            uuid::Uuid::new_v4().to_string(),
                            board,
                            &bot.id,
                            task_id,
                            run,
                            serde_json::to_string(bot)?,
                            if ticket.is_some() {
                                "reminder"
                            } else {
                                "manual"
                            },
                            ticket.clone().unwrap_or_else(|| task_id.clone()),
                        ),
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
        let all_board_runs = matches!(action, BotAction::ListRuns);
        let bots = if all_board_runs {
            vec![]
        } else {
            tx.prepare("SELECT profile FROM local_bots WHERE board_id=?1 ORDER BY rowid")?
                .query_map([board], |row| row.get::<_, String>(0))?
                .map(|raw| Ok(serde_json::from_str(&raw?)?))
                .collect::<Result<Vec<Bot>>>()?
        };
        // Batch mode preserves the board-scoped projection instead of letting
        // one noisy board consume a global cap: each board contributes at most
        // its 100 newest rows in the same round trip. SQLite treats LIMIT -1
        // as unlimited, relying on that per-board rank bound.
        let run_limit = if all_board_runs { -1_i64 } else { 100_i64 };
        let query_board = if all_board_runs { "" } else { board };
        let runs = tx.prepare("SELECT b.execution_id,b.bot_id,b.task_id,b.run,b.created,b.agent_id,
            b.state,b.origin,b.dedupe_key,b.started_at,b.finished_at,b.error,b.thread_id,
            COALESCE(a.status,CASE WHEN b.agent_id IS NULL THEN 'unconfirmed' ELSE 'unavailable' END),b.profile,b.reviewed_at,b.board_id
            FROM (
                SELECT rowid AS bot_rowid,execution_id,board_id,bot_id,task_id,run,created,agent_id,
                    state,origin,dedupe_key,started_at,finished_at,error,thread_id,profile,reviewed_at,
                    ROW_NUMBER() OVER (PARTITION BY board_id ORDER BY rowid DESC) AS board_rank
                FROM bot_runs
                WHERE (?1<>'' OR EXISTS(
                    SELECT 1 FROM boards live_boards WHERE live_boards.id=bot_runs.board_id
                ))
            ) b LEFT JOIN agents a ON a.id=b.agent_id AND COALESCE(a.board_id,'main')=b.board_id
            WHERE (?1='' AND b.board_rank<=100) OR b.board_id=?1
            ORDER BY b.bot_rowid DESC LIMIT ?2")?
            .query_map((query_board, run_limit), |row| {
                let profile: Option<String> = row.get(14)?;
                Ok(BotRun {
                    execution_id: row.get(0)?,
                    board_id: row.get(16)?,
                    bot_id: row.get(1)?,
                    task_id: row.get(2)?,
                    run: row.get(3)?,
                    created: row.get(4)?,
                    agent_id: row.get(5)?,
                    state: row.get(6)?,
                    origin: row.get(7)?,
                    dedupe_key: row.get(8)?,
                    started_at: row.get(9)?,
                    finished_at: row.get(10)?,
                    error: row.get(11)?,
                    thread_id: row.get(12)?,
                    status: row.get(13)?,
                    bot: profile.and_then(|raw| serde_json::from_str(&raw).ok()),
                    reviewed_at: row.get(15)?,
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
    fn list_runs_reads_all_boards_with_their_durable_scope() {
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
            minutes: 0,
            skin: None,
            avatar: String::new(),
            memory_off: false,
            account_id: None,
            model: None,
        };
        db.board_created("other", "Other").unwrap();
        for board in ["main", "other"] {
            db.bot_action(board, BotAction::Save { bot: bot.clone() })
                .unwrap();
        }
        for (board, task_id, run) in [
            ("main", "panel-task-one", "Task one"),
            ("other", "panel-task-two", "Task two"),
        ] {
            db.bot_action(
                board,
                BotAction::Reserve {
                    bot: bot.clone(),
                    ticket: None,
                    task_id: task_id.into(),
                    run: run.into(),
                },
            )
            .unwrap();
        }
        db.board_created("deleted", "Deleted").unwrap();
        db.bot_action("deleted", BotAction::Save { bot: bot.clone() })
            .unwrap();
        db.bot_action(
            "deleted",
            BotAction::Reserve {
                bot: bot.clone(),
                ticket: None,
                task_id: "panel-task-deleted".into(),
                run: "Task deleted".into(),
            },
        )
        .unwrap();
        assert!(db.board_deleted("deleted").unwrap());

        let scoped = db.bot_action("main", BotAction::List).unwrap();
        assert_eq!(scoped.runs.len(), 1);
        assert_eq!(scoped.runs[0].board_id, "main");

        let all = db.bot_action("", BotAction::ListRuns).unwrap();
        assert!(all.bots.is_empty());
        assert_eq!(all.runs.len(), 2);
        let mut boards = all
            .runs
            .iter()
            .map(|run| run.board_id.as_str())
            .collect::<Vec<_>>();
        boards.sort_unstable();
        assert_eq!(boards, ["main", "other"]);
    }

    #[test]
    fn list_runs_keeps_the_hundred_newest_rows_per_board() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        let bot = inbox_test_bot();
        db.board_created("other", "Other").unwrap();
        for board in ["main", "other"] {
            db.bot_action(board, BotAction::Save { bot: bot.clone() })
                .unwrap();
            for index in 0..105 {
                db.bot_action(
                    board,
                    BotAction::Reserve {
                        bot: bot.clone(),
                        ticket: None,
                        task_id: format!("panel-task-cap-{board}-{index}"),
                        run: format!("Task cap-{board}-{index}"),
                    },
                )
                .unwrap();
            }
        }

        let all = db.bot_action("", BotAction::ListRuns).unwrap();
        assert_eq!(all.runs.len(), 200);
        for board in ["main", "other"] {
            let rows = all
                .runs
                .iter()
                .filter(|run| run.board_id == board)
                .collect::<Vec<_>>();
            assert_eq!(rows.len(), 100);
            assert!(rows
                .iter()
                .any(|run| run.task_id == format!("panel-task-cap-{board}-104")));
            assert!(!rows
                .iter()
                .any(|run| run.task_id == format!("panel-task-cap-{board}-0")));
        }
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
            account_id: None,
            model: None,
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
            account_id: None,
            model: None,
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
    fn durable_run_lifecycle_survives_release_fallback_exit_and_restart() {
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
            account_id: None,
            model: None,
        };
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        let reserve = || BotAction::Reserve {
            ticket: None,
            bot: bot.clone(),
            task_id: "panel-task-life".into(),
            run: "Task life".into(),
        };
        db.bot_action("main", reserve()).unwrap();
        let first = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .remove(0);
        assert_ne!(first.execution_id, first.task_id);
        assert_eq!(first.state, "reserved");
        assert_eq!(first.origin, "manual");
        assert_eq!(first.dedupe_key, "panel-task-life");
        assert!(first.started_at.is_none());

        let release = || BotAction::Release {
            bot_id: bot.id.clone(),
            ticket: None,
            task_id: "panel-task-life".into(),
            run: "Task life".into(),
        };
        assert!(db.bot_action("main", release()).unwrap().released);
        assert!(db.bot_action("main", reserve()).is_ok());
        let runs = db.bot_action("main", BotAction::List).unwrap().runs;
        assert_eq!(runs.len(), 2);
        assert!(runs.iter().any(|run| run.state == "spawn_failed"
            && run.finished_at.is_some()
            && run.error.as_deref() == Some("launch failed before agent start")));

        db.agent_spawned_with_bot_task(
            "child-life",
            "Task life",
            "codex",
            "wt",
            None,
            "supervised",
            None,
            None,
            Some("panel-task-life"),
            true,
        )
        .unwrap();
        let started = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .into_iter()
            .find(|run| run.state == "started")
            .unwrap();
        assert_eq!(started.agent_id.as_deref(), Some("child-life"));
        assert_eq!(started.thread_id.as_deref(), Some("thread-child-life"));
        assert!(started.started_at.is_some());

        assert_eq!(db.bot_run_agent_exited("child-life", None).unwrap(), 1);
        let ended = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .into_iter()
            .find(|run| run.execution_id == started.execution_id)
            .unwrap();
        assert_eq!(ended.state, "ended");
        assert!(ended.finished_at.is_some());

        // Fallback relinks the same execution. A delayed exit from the old
        // process must not close the run after the replacement owns it.
        db.agent_spawned_with_bot_task(
            "replacement-life",
            "Task life",
            "codex",
            "wt2",
            None,
            "supervised",
            None,
            None,
            Some("panel-task-life"),
            true,
        )
        .unwrap();
        assert_eq!(db.bot_run_agent_exited("child-life", None).unwrap(), 0);
        let fallback = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .into_iter()
            .find(|run| run.execution_id == started.execution_id)
            .unwrap();
        assert_eq!(fallback.state, "started");
        assert_eq!(fallback.agent_id.as_deref(), Some("replacement-life"));
        assert_eq!(
            fallback.thread_id.as_deref(),
            Some("thread-replacement-life")
        );

        db.mark_all_exited().unwrap();
        let interrupted = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .into_iter()
            .find(|run| run.execution_id == started.execution_id)
            .unwrap();
        assert_eq!(interrupted.state, "interrupted");
        assert_eq!(
            interrupted.error.as_deref(),
            Some("host restarted before this run completed")
        );

        assert_eq!(db.bot_run_agent_restarted("replacement-life").unwrap(), 1);
        let resumed = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .into_iter()
            .find(|run| run.execution_id == started.execution_id)
            .unwrap();
        assert_eq!(resumed.state, "started");
        assert!(resumed.error.is_none());
        assert!(resumed.finished_at.is_none());
    }

    #[test]
    fn trusted_spawn_fails_closed_when_its_execution_reservation_is_missing() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        let error = db
            .agent_spawned_with_bot_task(
                "child-unreserved",
                "Task unreserved",
                "codex",
                "wt",
                None,
                "supervised",
                None,
                None,
                Some("panel-task-unreserved"),
                true,
            )
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("bot execution reservation is unavailable"));
        assert!(db.agent_record("child-unreserved").unwrap().is_none());
    }

    #[test]
    fn valid_retry_does_not_rewrite_the_prior_execution() {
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
            account_id: None,
            model: None,
        };
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        let reserve = || BotAction::Reserve {
            ticket: None,
            bot: bot.clone(),
            task_id: "panel-task-retry".into(),
            run: "Task retry".into(),
        };
        db.bot_action("main", reserve()).unwrap();
        db.agent_spawned_with_bot_task(
            "child-retry-first",
            "Task retry",
            "codex",
            "wt",
            None,
            "supervised",
            None,
            None,
            Some("panel-task-retry"),
            true,
        )
        .unwrap();
        assert_eq!(
            db.bot_run_agent_exited("child-retry-first", None).unwrap(),
            1
        );

        db.bot_action("main", reserve()).unwrap();
        db.agent_spawned_with_bot_task(
            "child-retry-second",
            "Task retry",
            "codex",
            "wt2",
            None,
            "supervised",
            None,
            None,
            Some("panel-task-retry"),
            true,
        )
        .unwrap();
        let runs = db.bot_action("main", BotAction::List).unwrap().runs;
        let first = runs
            .iter()
            .find(|run| run.agent_id.as_deref() == Some("child-retry-first"))
            .unwrap();
        let second = runs
            .iter()
            .find(|run| run.agent_id.as_deref() == Some("child-retry-second"))
            .unwrap();
        assert_eq!(first.state, "ended");
        assert_eq!(second.state, "started");
        assert_ne!(first.execution_id, second.execution_id);
    }

    #[test]
    fn durable_runs_survive_backup_and_restore() {
        let root = tempfile::tempdir().unwrap();
        let snapshot = root.path().join("bot-runs-backup.db");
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
            account_id: None,
            model: None,
        };
        let db = Store::open(root.path()).unwrap();
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE bot_reminders SET due='2001-01-01 00:00:00'", [])
            .unwrap();
        db.bot_action(
            "main",
            BotAction::Reserve {
                bot: bot.clone(),
                ticket: None,
                task_id: "panel-task-backup".into(),
                run: "Task backup".into(),
            },
        )
        .unwrap();
        db.backup_database(&snapshot).unwrap();
        db.bot_action(
            "main",
            BotAction::Release {
                bot_id: bot.id.clone(),
                ticket: None,
                task_id: "panel-task-backup".into(),
                run: "Task backup".into(),
            },
        )
        .unwrap();
        drop(db);

        Store::restore_database_snapshot(root.path(), &snapshot).unwrap();
        let restored = Store::open(root.path()).unwrap();
        let run = restored
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .remove(0);
        assert_eq!(run.task_id, "panel-task-backup");
        assert_eq!(run.state, "interrupted");
        assert_eq!(
            run.error.as_deref(),
            Some("snapshot restored before this run completed")
        );
        let due: String = restored
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT due FROM bot_reminders", [], |row| row.get(0))
            .unwrap();
        assert!(due.as_str() > "2001-01-01 00:00:00");
    }

    #[test]
    fn reminder_runs_keep_origin_and_dedupe_key() {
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
            account_id: None,
            model: None,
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
        db.bot_action(
            "main",
            BotAction::Reserve {
                bot,
                ticket: Some(ticket.clone()),
                task_id: "panel-task-reminder".into(),
                run: "Task reminder".into(),
            },
        )
        .unwrap();
        let run = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .remove(0);
        assert_eq!(run.origin, "reminder");
        assert_eq!(run.dedupe_key, ticket);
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
            account_id: None,
            model: None,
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
            account_id: None,
            model: None,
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
    fn terminal_prelaunch_failure_reconciles_once_without_erasing_state() {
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
            account_id: None,
            model: None,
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
                task_id: "panel-task-atomic-failure".into(),
                run: "Task atomic failure".into(),
            },
        )
        .unwrap();
        assert_eq!(
            db.bot_run_spawn_failed(
                Some("main"),
                "panel-task-atomic-failure",
                "Task atomic failure",
                "workspace is unavailable",
            )
            .unwrap(),
            1
        );
        let release = || BotAction::Release {
            bot_id: bot.id.clone(),
            ticket: Some(ticket.clone()),
            task_id: "panel-task-atomic-failure".into(),
            run: "Task atomic failure".into(),
        };
        let first = db.bot_action("main", release()).unwrap();
        assert!(first.released);
        assert!(first.reminder_restored);
        let second = db.bot_action("main", release()).unwrap();
        assert!(!second.released);
        assert!(!second.reminder_restored);
        let run = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .remove(0);
        assert_eq!(run.state, "spawn_failed");
        assert_eq!(run.error.as_deref(), Some("workspace is unavailable"));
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
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO bot_runs(board_id,bot_id,task_id,run,agent_id)
             VALUES ('main','bot-old','panel-old-ended','Task old ended','missing-agent');
             INSERT INTO bot_runs(board_id,bot_id,task_id,run)
             VALUES ('main','bot-old','panel-old-reserved','Task old reserved');",
            )
            .unwrap();
        drop(db);
        let db = Store::open(root.path()).unwrap();
        let data = db.bot_action("main", BotAction::List).unwrap();
        assert!(data.bots.is_empty());
        assert_eq!(data.runs.len(), 2);
        let ended = data
            .runs
            .iter()
            .find(|run| run.task_id == "panel-old-ended")
            .unwrap();
        assert_eq!(ended.execution_id, "panel-old-ended");
        assert_eq!(ended.state, "ended");
        assert_eq!(ended.origin, "manual");
        assert_eq!(ended.dedupe_key, "panel-old-ended");
        let reserved = data
            .runs
            .iter()
            .find(|run| run.task_id == "panel-old-reserved")
            .unwrap();
        assert_eq!(reserved.state, "reserved");
        assert!(reserved.started_at.is_none());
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
            account_id: None,
            model: None,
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

    fn inbox_test_bot() -> Bot {
        Bot {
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
            account_id: None,
            model: None,
        }
    }

    #[test]
    fn bot_account_and_model_are_validated_and_frozen() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        db.account_created(
            "acct-codex",
            "codex",
            "work",
            ".canvas/accounts/acct-codex",
            None,
        )
        .unwrap();
        db.account_created(
            "acct-claude",
            "claude",
            "ops",
            ".canvas/accounts/acct-claude",
            None,
        )
        .unwrap();

        let mut bot = inbox_test_bot();
        bot.account_id = Some("acct-codex".into());
        bot.model = Some("gpt-6.2-astra".into());
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        let saved = db.bot_action("main", BotAction::List).unwrap().bots[0].clone();
        assert_eq!(saved.account_id.as_deref(), Some("acct-codex"));
        assert_eq!(saved.model.as_deref(), Some("gpt-6.2-astra"));

        for model in ["bad model", "--help", "x".repeat(97).as_str()] {
            let mut invalid = bot.clone();
            invalid.model = Some(model.into());
            assert!(db
                .bot_action("main", BotAction::Save { bot: invalid })
                .is_err());
        }
        let mut unsupported = bot.clone();
        unsupported.cli = "amp".into();
        assert!(db
            .bot_action("main", BotAction::Save { bot: unsupported })
            .is_err());
        let mut mismatched = bot.clone();
        mismatched.cli = "claude".into();
        assert!(db
            .bot_action("main", BotAction::Save { bot: mismatched })
            .is_err());

        db.bot_action(
            "main",
            BotAction::Reserve {
                ticket: None,
                bot: bot.clone(),
                task_id: "panel-task-account".into(),
                run: "Task account".into(),
            },
        )
        .unwrap();
        let frozen = db.bot_action("main", BotAction::List).unwrap().runs[0]
            .bot
            .clone()
            .unwrap();
        assert_eq!(frozen.account_id.as_deref(), Some("acct-codex"));
        assert_eq!(frozen.model.as_deref(), Some("gpt-6.2-astra"));

        db.account_deleted("acct-codex").unwrap();
        assert!(db
            .bot_action(
                "main",
                BotAction::Reserve {
                    ticket: None,
                    bot: bot.clone(),
                    task_id: "panel-task-account-2".into(),
                    run: "Task account 2".into(),
                },
            )
            .is_err());
        assert!(db
            .bot_action("main", BotAction::Save { bot })
            .is_err_and(|error| error.to_string().contains("Bot account")));
    }

    #[test]
    fn terminal_bot_results_resolve_once_by_stable_execution_id() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        let bot = inbox_test_bot();
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        db.bot_action(
            "main",
            BotAction::Reserve {
                ticket: None,
                bot: bot.clone(),
                task_id: "panel-task-review".into(),
                run: "Task review".into(),
            },
        )
        .unwrap();
        let execution_id = db.bot_action("main", BotAction::List).unwrap().runs[0]
            .execution_id
            .clone();
        assert!(db
            .bot_action(
                "main",
                BotAction::MarkReviewed {
                    execution_id: execution_id.clone(),
                },
            )
            .is_err());
        db.agent_spawned_with_bot_task(
            "child",
            "Task review",
            "codex",
            "wt",
            None,
            "supervised",
            None,
            None,
            Some("panel-task-review"),
            true,
        )
        .unwrap();
        assert_eq!(db.bot_run_agent_exited("child", None).unwrap(), 1);
        let before = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .remove(0);
        assert_eq!(before.state, "ended");
        assert!(before.reviewed_at.is_none());
        let reviewed = db
            .bot_action(
                "main",
                BotAction::MarkReviewed {
                    execution_id: execution_id.clone(),
                },
            )
            .unwrap();
        assert!(reviewed.runs[0].reviewed_at.is_some());
        assert!(!db.bot_run_mark_reviewed("main", &execution_id).unwrap());

        // A fallback/respawn continuation reactivates this same execution. The
        // previous review resolution must not hide the new active work or its
        // eventual terminal result.
        db.agent_spawned_with_bot_task(
            "child-retry",
            "Task review",
            "codex",
            "wt-retry",
            None,
            "supervised",
            None,
            None,
            Some("panel-task-review"),
            true,
        )
        .unwrap();
        let continued = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .remove(0);
        assert_eq!(continued.execution_id, execution_id);
        assert_eq!(continued.agent_id.as_deref(), Some("child-retry"));
        assert_eq!(continued.state, "started");
        assert!(continued.reviewed_at.is_none());
    }

    #[test]
    fn cancellation_survives_the_exit_watcher_race_and_releases_retry_capacity() {
        use crate::store::BotRunCancelStart;
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        let bot = inbox_test_bot();
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        let reserve = || BotAction::Reserve {
            ticket: None,
            bot: bot.clone(),
            task_id: "panel-task-cancel".into(),
            run: "Task cancel".into(),
        };
        db.bot_action("main", reserve()).unwrap();
        let execution_id = db.bot_action("main", BotAction::List).unwrap().runs[0]
            .execution_id
            .clone();
        assert!(db
            .bot_action(
                "main",
                BotAction::Cancel {
                    execution_id: execution_id.clone(),
                },
            )
            .unwrap_err()
            .to_string()
            .contains("transport process control"));
        db.agent_spawned_with_bot_task(
            "child",
            "Task cancel",
            "codex",
            "wt",
            None,
            "supervised",
            None,
            None,
            Some("panel-task-cancel"),
            true,
        )
        .unwrap();
        assert_eq!(
            db.bot_run_cancel_begin("main", &execution_id).unwrap(),
            BotRunCancelStart::Kill("child".into())
        );
        // The exit watcher can win after operator intent is durable. Finish
        // still reconciles the row as a cancellation, never as a natural end.
        assert_eq!(db.bot_run_agent_exited("child", None).unwrap(), 1);
        assert!(db.bot_run_cancel_finish("main", &execution_id).unwrap());
        let run = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .remove(0);
        assert_eq!(run.state, "released");
        assert!(run.reviewed_at.is_some());
        assert_eq!(
            run.error.as_deref(),
            Some("cancelled by operator before exit was observed")
        );
        assert_eq!(db.bot_run_agent_exited("child", None).unwrap(), 0);
        assert_eq!(
            db.bot_run_cancel_begin("main", &execution_id).unwrap(),
            BotRunCancelStart::AlreadyFinished
        );
        assert!(db.bot_action("main", reserve()).is_ok());

        db.bot_action(
            "main",
            BotAction::Reserve {
                ticket: None,
                bot: bot.clone(),
                task_id: "panel-task-cancel-watcher".into(),
                run: "Task cancel watcher".into(),
            },
        )
        .unwrap();
        let watcher_execution = db.bot_action("main", BotAction::List).unwrap().runs[0]
            .execution_id
            .clone();
        db.agent_spawned_with_bot_task(
            "child-watcher",
            "Task cancel watcher",
            "codex",
            "wt",
            None,
            "supervised",
            None,
            None,
            Some("panel-task-cancel-watcher"),
            true,
        )
        .unwrap();
        assert_eq!(
            db.bot_run_cancel_begin("main", &watcher_execution).unwrap(),
            BotRunCancelStart::Kill("child-watcher".into())
        );
        assert_eq!(db.bot_run_agent_exited("child-watcher", None).unwrap(), 1);
        assert!(db.bot_run_finish_cancelled_agent("child-watcher").unwrap());
        assert!(!db
            .bot_run_cancel_finish("main", &watcher_execution)
            .unwrap());
        assert_eq!(
            db.bot_action("main", BotAction::List).unwrap().runs[0].state,
            "released"
        );
    }

    #[test]
    fn reserved_bot_cancellation_finishes_without_a_process() {
        use crate::store::BotRunCancelStart;
        let root = tempfile::tempdir().unwrap();
        let db = Store::open(root.path()).unwrap();
        let bot = inbox_test_bot();
        db.bot_action("main", BotAction::Save { bot: bot.clone() })
            .unwrap();
        db.bot_action(
            "main",
            BotAction::Reserve {
                ticket: None,
                bot,
                task_id: "panel-task-reserved".into(),
                run: "Task reserved".into(),
            },
        )
        .unwrap();
        let execution_id = db.bot_action("main", BotAction::List).unwrap().runs[0]
            .execution_id
            .clone();
        assert_eq!(
            db.bot_run_cancel_begin("main", &execution_id).unwrap(),
            BotRunCancelStart::Finished
        );
        let run = db
            .bot_action("main", BotAction::List)
            .unwrap()
            .runs
            .remove(0);
        assert_eq!(run.state, "released");
        assert_eq!(run.error.as_deref(), Some("cancelled before launch"));
        assert!(run.reviewed_at.is_some());
    }
}
