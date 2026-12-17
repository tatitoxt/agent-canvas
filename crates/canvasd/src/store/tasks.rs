//! Durable Plan-DAG tasks. SQLite is the source of truth; any future JSON
//! plan export is derived state, never a parallel database.

use super::{Store, MAX_IMAGE_ARTIFACT_BYTES};
use anyhow::{ensure, Context, Result};
use rusqlite::{OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};

const STATES: [&str; 6] = ["proposed", "todo", "doing", "review", "done", "rejected"];
const AUTONOMIES: [&str; 3] = ["review", "yolo", "stop_before"];
const MAX_DEPENDS: usize = 64;
const MAX_BATCH: usize = 100;
const IMAGE_MIMES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

fn infer_image_mime(path: &str) -> Option<&'static str> {
    match std::path::Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => Some("image/png"),
        Some("jpg") | Some("jpeg") => Some("image/jpeg"),
        Some("webp") => Some("image/webp"),
        Some("gif") => Some("image/gif"),
        _ => None,
    }
}

fn valid_image_payload(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        _ => false,
    }
}

fn visual_attachment_blob(
    path: Option<&str>,
    mime: Option<&str>,
    data_base64: Option<&str>,
) -> Result<(String, Vec<u8>)> {
    ensure!(
        !(path.is_some() && data_base64.is_some()),
        "image attachments cannot combine path and binary data"
    );
    let normalized_mime = if let Some(mime) = mime {
        let normalized = mime.trim().to_ascii_lowercase();
        ensure!(
            IMAGE_MIMES.contains(&normalized.as_str()),
            "image attachments support png, jpeg, webp or gif"
        );
        normalized
    } else if let Some(path) = path {
        infer_image_mime(path).map(str::to_string).ok_or_else(|| {
            anyhow::anyhow!("image attachment path must end in png, jpg, jpeg, webp or gif")
        })?
    } else {
        anyhow::bail!("binary image attachments require a mime type");
    };
    let bytes = if let Some(data) = data_base64 {
        use base64::Engine;
        let max_encoded_len = MAX_IMAGE_ARTIFACT_BYTES.div_ceil(3) * 4;
        ensure!(
            data.len() <= max_encoded_len,
            "image attachments are limited to 5 MiB"
        );
        base64::engine::general_purpose::STANDARD
            .decode(data)
            .context("image attachment data is not valid base64")?
    } else if let Some(path) = path {
        use std::io::Read;
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .with_context(|| format!("cannot read image attachment {path}"))?
            .take((MAX_IMAGE_ARTIFACT_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .with_context(|| format!("cannot read image attachment {path}"))?;
        bytes
    } else {
        anyhow::bail!("image attachments require path or binary data");
    };
    ensure!(
        !bytes.is_empty() && bytes.len() <= MAX_IMAGE_ARTIFACT_BYTES,
        "image attachments are limited to 5 MiB"
    );
    ensure!(
        valid_image_payload(&normalized_mime, &bytes),
        "image attachment bytes do not match their image type"
    );
    Ok((normalized_mime, bytes))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlanTask {
    pub id: i64,
    pub board_id: String,
    pub workspace_id: Option<String>,
    pub task_key: Option<String>,
    pub title: String,
    pub brief: String,
    pub state: String,
    /// Bounded-autonomy policy chosen by an operator. `yolo`/`stop_before`
    /// approve their upstream chain and skip only intermediate deliverable
    /// review gates; they never bypass command approvals or grants.
    pub autonomy: String,
    pub priority: i64,
    pub agent_id: Option<String>,
    pub pending_question: Option<String>,
    pub finish_summary: Option<String>,
    pub rejected_reason: Option<String>,
    pub created_by: String,
    pub created_at: String,
    pub updated_at: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    #[serde(default)]
    pub depends_on: Vec<i64>,
    #[serde(default)]
    pub blocked_by: Vec<i64>,
    #[serde(default)]
    pub ready: bool,
    #[serde(default)]
    pub artifact_ids: Vec<String>,
    /// Audit events are embedded only when explicitly requested by a read
    /// action. They stay out of ordinary snapshots/list replies.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<PlanTaskEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlanTaskEvent {
    pub id: i64,
    pub task_id: i64,
    pub kind: String,
    pub actor: String,
    pub body: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlanTaskDetail {
    pub task: PlanTask,
    pub events: Vec<PlanTaskEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum PlanTaskRef {
    Id(i64),
    Key(String),
}

impl From<&str> for PlanTaskRef {
    fn from(value: &str) -> Self {
        Self::Key(value.to_string())
    }
}

impl From<String> for PlanTaskRef {
    fn from(value: String) -> Self {
        Self::Key(value)
    }
}

impl From<i64> for PlanTaskRef {
    fn from(value: i64) -> Self {
        Self::Id(value)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlanTaskDraft {
    pub title: String,
    #[serde(default)]
    pub brief: String,
    #[serde(default)]
    pub task_key: Option<String>,
    /// Numeric JSON values are permanent ids; strings are caller-owned task keys.
    #[serde(default)]
    pub depends_on: Vec<PlanTaskRef>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub priority: i64,
    #[serde(default = "default_autonomy")]
    pub autonomy: String,
}

fn default_autonomy() -> String {
    "review".to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PlanTaskAction {
    List {
        board_id: String,
        state: Option<String>,
        #[serde(default)]
        include_events: bool,
    },
    Ready {
        board_id: String,
    },
    Show {
        task_id: i64,
    },
    Propose {
        board_id: String,
        title: String,
        #[serde(default)]
        brief: String,
        #[serde(default)]
        task_key: Option<String>,
        #[serde(default)]
        depends_on: Vec<PlanTaskRef>,
        #[serde(default)]
        workspace_id: Option<String>,
        #[serde(default)]
        priority: i64,
        #[serde(default = "default_autonomy")]
        autonomy: String,
    },
    Batch {
        board_id: String,
        tasks: Vec<PlanTaskDraft>,
    },
    Start {
        task_id: i64,
        agent_id: Option<String>,
    },
    SetState {
        task_id: i64,
        state: String,
        reason: Option<String>,
    },
    SetAutonomy {
        task_id: i64,
        autonomy: String,
    },
    SetDependencies {
        task_id: i64,
        depends_on: Vec<PlanTaskRef>,
        #[serde(default)]
        expected_depends_on: Option<Vec<PlanTaskRef>>,
    },
    AddDependencies {
        task_id: i64,
        depends_on: Vec<PlanTaskRef>,
    },
    Note {
        task_id: i64,
        body: String,
    },
    Ask {
        task_id: i64,
        question: String,
    },
    Answer {
        task_id: i64,
        answer: String,
        #[serde(default)]
        expected_question: Option<String>,
    },
    Finish {
        task_id: i64,
        summary: String,
    },
    Attach {
        task_id: i64,
        kind: String,
        title: String,
        path: Option<String>,
        text: Option<String>,
        #[serde(default)]
        mime: Option<String>,
        #[serde(default)]
        data_base64: Option<String>,
    },
}

impl PlanTaskAction {
    pub fn is_mutation(&self) -> bool {
        !matches!(
            self,
            Self::List { .. } | Self::Ready { .. } | Self::Show { .. }
        )
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PlanTaskData {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<crate::protocol::SnapshotArtifact>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tasks: Vec<PlanTask>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<PlanTaskDetail>,
    /// Permanent monotonic ids created by this action. Idempotent retries of
    /// an existing key return an empty list.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub created: Vec<i64>,
}

const TASK_COLUMNS: &str = "id,board_id,workspace_id,task_key,title,brief,state,autonomy,priority,agent_id,pending_question,finish_summary,rejected_reason,created_by,created_at,updated_at,started_at,finished_at";

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 120
        && key
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | ':'))
}

fn validate_common(
    title: &str,
    brief: &str,
    task_key: Option<&str>,
    depends_on: &[PlanTaskRef],
    priority: i64,
    autonomy: &str,
) -> Result<Option<String>> {
    ensure!(
        !title.trim().is_empty() && title.len() <= 240,
        "task title must be 1-240 characters"
    );
    ensure!(
        brief.len() <= 20_000,
        "task brief is limited to 20,000 characters"
    );
    ensure!(
        depends_on.len() <= MAX_DEPENDS,
        "a task can declare at most {MAX_DEPENDS} dependencies"
    );
    ensure!(
        (-999..=999).contains(&priority),
        "task priority must be between -999 and 999"
    );
    ensure!(AUTONOMIES.contains(&autonomy), "unsupported task autonomy");
    let key = task_key.map(str::trim).filter(|key| !key.is_empty());
    if let Some(key) = key {
        ensure!(
            valid_key(key),
            "task keys may use letters, numbers, '-', '_', '.' and ':'"
        );
        return Ok(Some(key.to_string()));
    }
    Ok(None)
}

fn validate_state(state: &str) -> Result<()> {
    ensure!(STATES.contains(&state), "unsupported task state");
    Ok(())
}

fn insert_event(
    tx: &Transaction<'_>,
    task_id: i64,
    kind: &str,
    actor: &str,
    body: &str,
) -> Result<()> {
    tx.execute(
        "INSERT INTO plan_task_events(task_id,kind,actor,body) VALUES(?1,?2,?3,?4)",
        (task_id, kind, actor, body),
    )?;
    Ok(())
}

fn map_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<PlanTask> {
    Ok(PlanTask {
        id: row.get(0)?,
        board_id: row.get(1)?,
        workspace_id: row.get(2)?,
        task_key: row.get(3)?,
        title: row.get(4)?,
        brief: row.get(5)?,
        state: row.get(6)?,
        autonomy: row.get(7)?,
        priority: row.get(8)?,
        agent_id: row.get(9)?,
        pending_question: row.get(10)?,
        finish_summary: row.get(11)?,
        rejected_reason: row.get(12)?,
        created_by: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
        started_at: row.get(16)?,
        finished_at: row.get(17)?,
        depends_on: Vec::new(),
        blocked_by: Vec::new(),
        ready: false,
        artifact_ids: Vec::new(),
        events: Vec::new(),
    })
}

fn decorate_tasks(conn: &rusqlite::Connection, tasks: &mut [PlanTask]) -> Result<()> {
    let states: HashMap<i64, String> = conn
        .prepare("SELECT id,state FROM plan_tasks")?
        .query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<std::result::Result<HashMap<_, _>, _>>()?;
    let mut deps =
        conn.prepare("SELECT task_id,depends_on FROM plan_task_deps ORDER BY task_id,depends_on")?;
    let dep_rows = deps
        .query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut artifacts =
        conn.prepare("SELECT task_id,artifact_id FROM plan_task_artifacts ORDER BY task_id,rowid")?;
    let artifact_rows = artifacts
        .query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut deps_by_task: HashMap<i64, Vec<i64>> = HashMap::new();
    for (task_id, depends_on) in dep_rows {
        deps_by_task.entry(task_id).or_default().push(depends_on);
    }
    let mut artifacts_by_task: HashMap<i64, Vec<String>> = HashMap::new();
    for (task_id, artifact_id) in artifact_rows {
        artifacts_by_task
            .entry(task_id)
            .or_default()
            .push(artifact_id);
    }
    for task in tasks.iter_mut() {
        task.depends_on = deps_by_task.remove(&task.id).unwrap_or_default();
        task.artifact_ids = artifacts_by_task.remove(&task.id).unwrap_or_default();
        task.blocked_by = task
            .depends_on
            .iter()
            .copied()
            .filter(|depends_on| states.get(depends_on).is_some_and(|state| state != "done"))
            .collect();
        task.ready = task.state == "todo" && task.blocked_by.is_empty();
    }
    Ok(())
}

fn load_task(conn: &rusqlite::Connection, task_id: i64) -> Result<Option<PlanTask>> {
    let sql = format!("SELECT {TASK_COLUMNS} FROM plan_tasks WHERE id=?1");
    let mut task = conn.query_row(&sql, [task_id], map_task).optional()?;
    if let Some(task) = task.as_mut() {
        decorate_tasks(conn, std::slice::from_mut(task))?;
    }
    Ok(task)
}

fn map_event(row: &rusqlite::Row<'_>) -> rusqlite::Result<PlanTaskEvent> {
    Ok(PlanTaskEvent {
        id: row.get(0)?,
        task_id: row.get(1)?,
        kind: row.get(2)?,
        actor: row.get(3)?,
        body: row.get(4)?,
        created_at: row.get(5)?,
    })
}

fn detail(conn: &rusqlite::Connection, task_id: i64) -> Result<Option<PlanTaskDetail>> {
    let Some(task) = load_task(conn, task_id)? else {
        return Ok(None);
    };
    let mut events = conn.prepare(
        "SELECT id,task_id,kind,actor,body,created_at FROM plan_task_events WHERE task_id=?1 ORDER BY id",
    )?;
    let events = events
        .query_map([task_id], map_event)?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(Some(PlanTaskDetail { task, events }))
}

fn decorate_events(
    conn: &rusqlite::Connection,
    board_id: &str,
    tasks: &mut [PlanTask],
) -> Result<()> {
    let mut events = conn.prepare(
        "SELECT e.id,e.task_id,e.kind,e.actor,e.body,e.created_at
         FROM plan_task_events e
         JOIN plan_tasks t ON t.id=e.task_id
         WHERE t.board_id=?1
         ORDER BY e.task_id,e.id",
    )?;
    let rows = events
        .query_map([board_id], map_event)?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut events_by_task: HashMap<i64, Vec<PlanTaskEvent>> = HashMap::new();
    for event in rows {
        events_by_task.entry(event.task_id).or_default().push(event);
    }
    for task in tasks {
        task.events = events_by_task.remove(&task.id).unwrap_or_default();
    }
    Ok(())
}

fn tasks_for_board(
    conn: &rusqlite::Connection,
    board_id: &str,
    state: Option<&str>,
) -> Result<Vec<PlanTask>> {
    let board_exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM boards WHERE id=?1)",
        [board_id],
        |row| row.get(0),
    )?;
    ensure!(board_exists, "task board does not exist");
    if let Some(state) = state {
        validate_state(state)?;
    }
    let sql = format!(
        "SELECT {TASK_COLUMNS} FROM plan_tasks WHERE board_id=?1 {} ORDER BY priority DESC,id",
        if state.is_some() { "AND state=?2" } else { "" }
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows: std::result::Result<Vec<_>, _> = if let Some(state) = state {
        stmt.query_map((board_id, state), map_task)?.collect()
    } else {
        stmt.query_map((board_id,), map_task)?.collect()
    };
    let mut tasks = rows?;
    decorate_tasks(conn, &mut tasks)?;
    Ok(tasks)
}

fn dependency_scope<'a>(board_id: &'a str, workspace_id: Option<&'a str>) -> &'a str {
    workspace_id.unwrap_or(board_id)
}

fn resolve_dependency(tx: &Transaction<'_>, scope: &str, reference: &PlanTaskRef) -> Result<i64> {
    if let PlanTaskRef::Id(id) = reference {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM plan_tasks
               WHERE id=?1 AND COALESCE(workspace_id,board_id)=?2
             )",
            (*id, scope),
            |row| row.get(0),
        )?;
        ensure!(exists, "dependency task {id} does not exist in this scope");
        return Ok(*id);
    }
    let PlanTaskRef::Key(key) = reference else {
        unreachable!()
    };
    let key = key.trim();
    ensure!(!key.is_empty(), "dependency references cannot be empty");
    let id = tx
        .query_row(
            "SELECT id FROM plan_tasks
             WHERE task_key=?1 AND COALESCE(workspace_id,board_id)=?2",
            (key, scope),
            |row| row.get::<_, i64>(0),
        )
        .optional()?;
    id.ok_or_else(|| anyhow::anyhow!("dependency task '{key}' does not exist in this scope"))
}

fn insert_dependency(tx: &Transaction<'_>, task_id: i64, depends_on: i64) -> Result<()> {
    ensure!(task_id != depends_on, "a task cannot depend on itself");
    tx.execute(
        "INSERT INTO plan_task_deps(task_id,depends_on) VALUES(?1,?2)",
        (task_id, depends_on),
    )?;
    let cycle: bool = tx.query_row(
        "WITH RECURSIVE chain(id) AS (
           SELECT ?2
           UNION
           SELECT d.depends_on FROM plan_task_deps d JOIN chain ON d.task_id = chain.id
         ) SELECT EXISTS(SELECT 1 FROM chain WHERE id=?1)",
        (task_id, depends_on),
        |row| row.get(0),
    )?;
    ensure!(!cycle, "task dependencies cannot contain cycles");
    Ok(())
}

fn insert_dependencies(
    tx: &Transaction<'_>,
    scope: &str,
    task_id: i64,
    references: &[PlanTaskRef],
) -> Result<()> {
    let mut resolved = BTreeSet::new();
    for reference in references {
        resolved.insert(resolve_dependency(tx, scope, reference)?);
    }
    for depends_on in resolved {
        insert_dependency(tx, task_id, depends_on)?;
    }
    Ok(())
}

fn ensure_existing_dependencies_include(
    tx: &Transaction<'_>,
    task_id: i64,
    scope: &str,
    references: &[PlanTaskRef],
) -> Result<()> {
    let existing: BTreeSet<i64> = tx
        .prepare("SELECT depends_on FROM plan_task_deps WHERE task_id=?1")?
        .query_map([task_id], |row| row.get::<_, i64>(0))?
        .collect::<std::result::Result<BTreeSet<_>, _>>()?;
    for reference in references {
        let depends_on = resolve_dependency(tx, scope, reference)?;
        ensure!(
            existing.contains(&depends_on),
            "existing task is missing a requested dependency edge"
        );
    }
    Ok(())
}

fn edit_dependency_edges(
    tx: &Transaction<'_>,
    task: &PlanTask,
    references: &[PlanTaskRef],
    expected_references: Option<&[PlanTaskRef]>,
    actor: &str,
    additive: bool,
) -> Result<()> {
    ensure!(
        task.state != "done" && task.state != "rejected",
        "terminal task dependencies cannot change"
    );
    let scope = dependency_scope(&task.board_id, task.workspace_id.as_deref());
    let mut resolved = BTreeSet::new();
    for reference in references {
        resolved.insert(resolve_dependency(tx, scope, reference)?);
    }
    let previous: BTreeSet<i64> = task.depends_on.iter().copied().collect();
    if let Some(expected_references) = expected_references {
        let mut expected = BTreeSet::new();
        for reference in expected_references {
            expected.insert(resolve_dependency(tx, scope, reference)?);
        }
        ensure!(
            previous == expected,
            "task dependencies changed while editing; reload before saving"
        );
    }
    let target = if additive {
        let mut target = previous.clone();
        target.extend(resolved);
        target
    } else {
        resolved
    };
    ensure!(
        target.len() <= MAX_DEPENDS,
        "a task can declare at most {MAX_DEPENDS} dependencies"
    );
    ensure!(!target.contains(&task.id), "a task cannot depend on itself");
    if previous == target {
        return Ok(());
    }

    let added: Vec<i64> = target.difference(&previous).copied().collect();

    // Capture active autonomy targets and their upstream membership before
    // mutating edges. Only proposals newly connected by this edit inherit the
    // chain gate; proposals that were already upstream may have been returned
    // to human review deliberately and must not be approved again as a side
    // effect of repairing another edge.
    let mut target_ids = Vec::new();
    if task.autonomy != "review" {
        target_ids.push(task.id);
    }
    let downstream_ids = {
        let mut stmt = tx.prepare(
            "WITH RECURSIVE downstream(id) AS (
               SELECT task_id FROM plan_task_deps WHERE depends_on=?1
               UNION
               SELECT d.task_id FROM plan_task_deps d JOIN downstream ON d.depends_on=downstream.id
             )
             SELECT DISTINCT t.id FROM plan_tasks t
             JOIN downstream ON t.id=downstream.id
             WHERE t.autonomy IN ('yolo','stop_before') AND t.state NOT IN ('done','rejected')
             ORDER BY t.id",
        )?;
        let rows = stmt
            .query_map([task.id], |row| row.get::<_, i64>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        rows
    };
    target_ids.extend(downstream_ids);
    target_ids.sort_unstable();
    target_ids.dedup();
    let mut upstream_before = HashMap::new();
    for target_id in &target_ids {
        let ids = upstream_rows(tx, *target_id)?
            .into_iter()
            .map(|(task_id, _, _)| task_id)
            .collect::<BTreeSet<_>>();
        upstream_before.insert(*target_id, ids);
    }

    tx.execute("DELETE FROM plan_task_deps WHERE task_id=?1", [task.id])?;
    for depends_on in &target {
        insert_dependency(tx, task.id, *depends_on)?;
    }
    let body = if additive {
        format!(
            "depends on {}",
            added
                .iter()
                .map(|id| format!("#{id}"))
                .collect::<Vec<_>>()
                .join(", ")
        )
    } else if target.is_empty() {
        "dependencies cleared".to_string()
    } else {
        format!(
            "depends on {}",
            target
                .iter()
                .map(|id| format!("#{id}"))
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    insert_event(tx, task.id, "dependencies", actor, &body)?;
    tx.execute(
        "UPDATE plan_tasks SET updated_at=datetime('now') WHERE id=?1",
        [task.id],
    )?;

    for target_id in target_ids {
        let target = load_task(tx, target_id)?
            .ok_or_else(|| anyhow::anyhow!("autonomy target is missing"))?;
        let before = upstream_before.get(&target_id).cloned().unwrap_or_default();
        let newly_connected = upstream_rows(tx, target_id)?
            .into_iter()
            .filter(|(task_id, _, _)| !before.contains(task_id))
            .collect::<Vec<_>>();
        approve_autonomy_candidates(tx, &target, newly_connected, actor)?;
    }
    Ok(())
}

fn ensure_board_exists(tx: &Transaction<'_>, board_id: &str) -> Result<()> {
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM boards WHERE id=?1)",
        [board_id],
        |row| row.get(0),
    )?;
    ensure!(exists, "task board does not exist");
    Ok(())
}

fn ensure_workspace_on_board(
    tx: &Transaction<'_>,
    board_id: &str,
    workspace_id: Option<&str>,
) -> Result<()> {
    if let Some(workspace_id) = workspace_id {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM workspaces WHERE id=?1 AND COALESCE(board_id,'main')=?2)",
            (workspace_id, board_id),
            |row| row.get(0),
        )?;
        ensure!(exists, "workspace is unavailable on this board");
    }
    Ok(())
}

fn insert_draft(
    tx: &Transaction<'_>,
    board_id: &str,
    draft: &PlanTaskDraft,
    actor: &str,
) -> Result<(i64, bool)> {
    let task_key = validate_common(
        &draft.title,
        &draft.brief,
        draft.task_key.as_deref(),
        &draft.depends_on,
        draft.priority,
        &draft.autonomy,
    )?;
    ensure_board_exists(tx, board_id)?;
    ensure_workspace_on_board(tx, board_id, draft.workspace_id.as_deref())?;
    let scope = dependency_scope(board_id, draft.workspace_id.as_deref());
    if let Some(key) = &task_key {
        let existing = tx
            .query_row(
                "SELECT id,title,brief,workspace_id,priority FROM plan_tasks
                 WHERE task_key=?1 AND COALESCE(workspace_id,board_id)=?2",
                (key, scope),
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                },
            )
            .optional()?;
        if let Some((id, existing_title, existing_brief, existing_workspace, existing_priority)) =
            existing
        {
            let same_fields = existing_title == draft.title.trim()
                && existing_brief == draft.brief
                && existing_workspace == draft.workspace_id
                && existing_priority == draft.priority;
            ensure!(
                same_fields,
                "task key '{key}' already exists with a different definition"
            );
            return Ok((id, false));
        }
    }
    tx.execute(
        "INSERT INTO plan_tasks(board_id,workspace_id,task_key,title,brief,autonomy,priority,created_by)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        (
            board_id,
            draft.workspace_id.as_deref(),
            task_key.as_deref(),
            draft.title.trim(),
            &draft.brief,
            &draft.autonomy,
            draft.priority,
            actor,
        ),
    )?;
    let id = tx.last_insert_rowid();
    insert_event(tx, id, "created", actor, &draft.title)?;
    Ok((id, true))
}

fn transition_allowed(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        ("proposed", "todo")
            | ("proposed", "rejected")
            | ("todo", "proposed")
            | ("todo", "rejected")
            | ("doing", "todo")
            | ("doing", "rejected")
            | ("review", "doing")
            | ("review", "done")
            | ("review", "rejected")
            | ("rejected", "todo")
    )
}

fn ensure_dependencies_finished(task: &PlanTask) -> Result<()> {
    ensure!(
        task.blocked_by.is_empty(),
        "task is blocked by unfinished dependencies"
    );
    Ok(())
}

fn upstream_rows(conn: &rusqlite::Connection, task_id: i64) -> Result<Vec<(i64, String, String)>> {
    let mut stmt = conn.prepare(
        "WITH RECURSIVE upstream(id) AS (
           SELECT depends_on FROM plan_task_deps WHERE task_id=?1
           UNION
           SELECT d.depends_on FROM plan_task_deps d JOIN upstream ON d.task_id=upstream.id
         )
         SELECT t.id,t.state,t.autonomy FROM plan_tasks t JOIN upstream ON t.id=upstream.id
         ORDER BY t.priority DESC,t.id",
    )?;
    let rows = stmt
        .query_map([task_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Approve the executable portion of a bounded-autonomy chain. A YOLO target
/// is executable itself; a stop-before target is the boundary and remains a
/// proposal until a human explicitly approves it. Stop-before ancestors keep
/// that same boundary even when a farther downstream target is YOLO.
fn approve_autonomy_candidates(
    tx: &Transaction<'_>,
    target: &PlanTask,
    candidates: Vec<(i64, String, String)>,
    actor: &str,
) -> Result<()> {
    for (task_id, state, autonomy) in candidates {
        if state != "proposed" || autonomy == "stop_before" {
            continue;
        }
        tx.execute(
            "UPDATE plan_tasks SET state='todo',updated_at=datetime('now') WHERE id=?1",
            [task_id],
        )?;
        insert_event(
            tx,
            task_id,
            "state",
            actor,
            &format!(
                "proposed → todo — auto-approved by {} chain to #{}",
                target.autonomy, target.id
            ),
        )?;
    }
    Ok(())
}

fn apply_autonomy_chain(tx: &Transaction<'_>, target: &PlanTask, actor: &str) -> Result<()> {
    let mut candidates = upstream_rows(tx, target.id)?;
    if target.autonomy == "yolo" {
        candidates.push((target.id, target.state.clone(), target.autonomy.clone()));
    }
    approve_autonomy_candidates(tx, target, candidates, actor)
}

/// Intermediate work upstream of an active bounded-autonomy target skips only
/// the human deliverable-review gate. A task explicitly marked YOLO or stop-before is
/// itself a checkpoint and still returns to review. Command approvals and
/// connector/delegation guardrails are outside this state machine entirely.
fn has_rejected_upstream(conn: &rusqlite::Connection, target_id: i64) -> Result<bool> {
    let rejected: bool = conn.query_row(
        "WITH RECURSIVE upstream(id) AS (
           SELECT depends_on FROM plan_task_deps WHERE task_id=?1
           UNION
           SELECT d.depends_on FROM plan_task_deps d JOIN upstream ON d.task_id=upstream.id
         )
         SELECT EXISTS(
           SELECT 1 FROM plan_tasks t
           JOIN upstream ON t.id=upstream.id
           WHERE t.state='rejected'
         )",
        [target_id],
        |row| row.get(0),
    )?;
    Ok(rejected)
}

fn skips_review_for_active_chain(conn: &rusqlite::Connection, task: &PlanTask) -> Result<bool> {
    if task.autonomy != "review" {
        return Ok(false);
    }
    let mut stmt = conn.prepare(
        "WITH RECURSIVE downstream(id) AS (
           SELECT task_id FROM plan_task_deps WHERE depends_on=?1
           UNION
           SELECT d.task_id FROM plan_task_deps d JOIN downstream ON d.depends_on=downstream.id
         )
         SELECT DISTINCT t.id FROM plan_tasks t
         JOIN downstream ON t.id=downstream.id
         WHERE t.autonomy IN ('yolo','stop_before') AND t.state NOT IN ('done','rejected')",
    )?;
    let target_ids = stmt
        .query_map([task.id], |row| row.get::<_, i64>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for target_id in target_ids {
        if !has_rejected_upstream(conn, target_id)? {
            return Ok(true);
        }
    }
    Ok(false)
}

impl Store {
    /// Complete task graph across boards. Dependencies, readiness and artifact
    /// links are derived consistently in one place so snapshots and control
    /// replies cannot drift apart.
    pub fn plan_tasks_snapshot(&self) -> Result<Vec<PlanTask>> {
        let conn = self.conn.lock().unwrap();
        let sql =
            format!("SELECT {TASK_COLUMNS} FROM plan_tasks ORDER BY board_id,priority DESC,id");
        let mut tasks = conn
            .prepare(&sql)?
            .query_map([], map_task)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        decorate_tasks(&conn, &mut tasks)?;
        Ok(tasks)
    }

    pub fn plan_task_detail(&self, task_id: i64) -> Result<Option<PlanTaskDetail>> {
        let conn = self.conn.lock().unwrap();
        detail(&conn, task_id)
    }

    fn edit_plan_task_dependencies(
        &self,
        task_id: i64,
        references: &[PlanTaskRef],
        expected_references: Option<&[PlanTaskRef]>,
        actor: &str,
        additive: bool,
    ) -> Result<PlanTaskData> {
        ensure!(
            references.len() <= MAX_DEPENDS,
            "a task can declare at most {MAX_DEPENDS} dependencies"
        );
        if let Some(expected_references) = expected_references {
            ensure!(
                expected_references.len() <= MAX_DEPENDS,
                "a task can declare at most {MAX_DEPENDS} dependencies"
            );
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let task = load_task(&tx, task_id)?
            .ok_or_else(|| anyhow::anyhow!("task {task_id} does not exist"))?;
        edit_dependency_edges(&tx, &task, references, expected_references, actor, additive)?;
        let detail =
            detail(&tx, task_id)?.ok_or_else(|| anyhow::anyhow!("updated task is missing"))?;
        tx.commit()?;
        Ok(PlanTaskData {
            tasks: Vec::new(),
            detail: Some(detail),
            created: Vec::new(),
            artifacts: Vec::new(),
        })
    }

    /// Apply one Plan-DAG command transactionally. Authorization belongs to
    /// the control seam; this module owns validation, dependency integrity,
    /// state transitions, idempotency and the audit event log.
    pub fn plan_task_action(&self, action: PlanTaskAction, actor: &str) -> Result<PlanTaskData> {
        ensure!(
            !actor.trim().is_empty() && actor.len() <= 160,
            "task actor is required"
        );
        match action {
            PlanTaskAction::List {
                board_id,
                state,
                include_events,
            } => {
                let conn = self.conn.lock().unwrap();
                let mut tasks = tasks_for_board(&conn, &board_id, state.as_deref())?;
                if state.is_none() {
                    tasks.retain(|task| task.board_id == board_id);
                }
                if include_events {
                    decorate_events(&conn, &board_id, &mut tasks)?;
                }
                Ok(PlanTaskData {
                    tasks,
                    detail: None,
                    created: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::Ready { board_id } => {
                let conn = self.conn.lock().unwrap();
                let mut tasks = tasks_for_board(&conn, &board_id, Some("todo"))?;
                tasks.retain(|task| task.ready);
                Ok(PlanTaskData {
                    tasks,
                    detail: None,
                    created: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::Show { task_id } => {
                let conn = self.conn.lock().unwrap();
                let detail = detail(&conn, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("task {task_id} does not exist"))?;
                Ok(PlanTaskData {
                    tasks: Vec::new(),
                    detail: Some(detail),
                    created: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::Propose {
                board_id,
                title,
                brief,
                task_key,
                depends_on,
                workspace_id,
                priority,
                autonomy,
            } => {
                let draft = PlanTaskDraft {
                    title,
                    brief,
                    task_key,
                    depends_on,
                    workspace_id,
                    priority,
                    autonomy,
                };
                let mut conn = self.conn.lock().unwrap();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let (task_id, created) = insert_draft(&tx, &board_id, &draft, actor)?;
                if created {
                    let scope = dependency_scope(&board_id, draft.workspace_id.as_deref());
                    insert_dependencies(&tx, scope, task_id, &draft.depends_on)?;
                    if draft.autonomy != "review" {
                        let target = load_task(&tx, task_id)?
                            .ok_or_else(|| anyhow::anyhow!("created task is missing"))?;
                        apply_autonomy_chain(&tx, &target, actor)?;
                    }
                } else {
                    let scope = dependency_scope(&board_id, draft.workspace_id.as_deref());
                    ensure_existing_dependencies_include(&tx, task_id, scope, &draft.depends_on)?;
                }
                let detail = detail(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("created task is missing"))?;
                tx.commit()?;
                Ok(PlanTaskData {
                    tasks: Vec::new(),
                    detail: Some(detail),
                    created: created.then_some(task_id).into_iter().collect(),
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::Batch { board_id, tasks } => {
                ensure!(!tasks.is_empty(), "batch must contain at least one task");
                ensure!(
                    tasks.len() <= MAX_BATCH,
                    "batch is limited to {MAX_BATCH} tasks"
                );
                let mut keys = BTreeSet::new();
                for draft in &tasks {
                    if let Some(key) = draft
                        .task_key
                        .as_deref()
                        .map(str::trim)
                        .filter(|key| !key.is_empty())
                    {
                        let scope = dependency_scope(&board_id, draft.workspace_id.as_deref());
                        ensure!(
                            keys.insert((scope.to_string(), key.to_string())),
                            "duplicate task key '{key}' in batch scope"
                        );
                    }
                }
                let mut conn = self.conn.lock().unwrap();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let mut ids = Vec::with_capacity(tasks.len());
                let mut created = Vec::new();
                for draft in &tasks {
                    let (id, was_created) = insert_draft(&tx, &board_id, draft, actor)?;
                    ids.push(id);
                    if was_created {
                        created.push(id);
                    }
                }
                for (draft, id) in tasks.iter().zip(&ids) {
                    let scope = dependency_scope(&board_id, draft.workspace_id.as_deref());
                    if created.contains(id) {
                        insert_dependencies(&tx, scope, *id, &draft.depends_on)?;
                    } else {
                        ensure_existing_dependencies_include(&tx, *id, scope, &draft.depends_on)?;
                    }
                }
                for (draft, id) in tasks.iter().zip(&ids) {
                    if created.contains(id) && draft.autonomy != "review" {
                        let target = load_task(&tx, *id)?
                            .ok_or_else(|| anyhow::anyhow!("created task is missing"))?;
                        apply_autonomy_chain(&tx, &target, actor)?;
                    }
                }
                let mut out = Vec::with_capacity(ids.len());
                for id in ids {
                    out.push(
                        load_task(&tx, id)?
                            .ok_or_else(|| anyhow::anyhow!("created task is missing"))?,
                    );
                }
                tx.commit()?;
                Ok(PlanTaskData {
                    tasks: out,
                    detail: None,
                    created,
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::Start { task_id, agent_id } => {
                let mut conn = self.conn.lock().unwrap();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let task = load_task(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("task {task_id} does not exist"))?;
                ensure!(task.state == "todo", "only todo tasks can start");
                ensure!(task.ready, "task is blocked by unfinished dependencies");
                if let Some(agent_id) = &agent_id {
                    let agent: Option<(Option<String>, Option<String>)> = tx
                        .query_row(
                            "SELECT workspace_id,board_id FROM agents WHERE id=?1",
                            [agent_id],
                            |row| Ok((row.get(0)?, row.get(1)?)),
                        )
                        .optional()?;
                    ensure!(agent.is_some(), "agent is unavailable on this task board");
                    let (agent_workspace, agent_board) = agent.unwrap();
                    ensure!(
                        agent_board.as_deref().unwrap_or("main") == task.board_id,
                        "agent is unavailable on this task board"
                    );
                    if let Some(task_workspace) = &task.workspace_id {
                        ensure!(
                            agent_workspace.as_ref() == Some(task_workspace),
                            "agent is unavailable on this task workspace"
                        );
                    }
                }
                tx.execute(
                    "UPDATE plan_tasks SET state='doing',agent_id=?2,started_at=datetime('now'),updated_at=datetime('now'),pending_question=NULL,finish_summary=NULL,rejected_reason=NULL,finished_at=NULL WHERE id=?1",
                    (task_id, agent_id.as_deref()),
                )?;
                insert_event(
                    &tx,
                    task_id,
                    "started",
                    actor,
                    agent_id.as_deref().unwrap_or(""),
                )?;
                let detail = detail(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("started task is missing"))?;
                tx.commit()?;
                Ok(PlanTaskData {
                    tasks: Vec::new(),
                    detail: Some(detail),
                    created: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::SetState {
                task_id,
                state,
                reason,
            } => {
                validate_state(&state)?;
                if let Some(reason) = &reason {
                    ensure!(
                        reason.len() <= 2_000,
                        "state reason is limited to 2,000 characters"
                    );
                }
                let mut conn = self.conn.lock().unwrap();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let task = load_task(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("task {task_id} does not exist"))?;
                ensure!(
                    state != "doing" || task.state == "review",
                    "use task start to enter doing"
                );
                ensure!(
                    transition_allowed(&task.state, &state),
                    "cannot move task from {} to {state}",
                    task.state
                );
                if state == "done" {
                    ensure_dependencies_finished(&task)?;
                }
                let rejected_reason =
                    (state == "rejected").then(|| reason.clone().unwrap_or_default());
                if task.state == "rejected" && state == "todo" {
                    tx.execute(
                        "UPDATE plan_tasks SET state=?2,rejected_reason=NULL,agent_id=NULL,pending_question=NULL,started_at=NULL,finish_summary=NULL,finished_at=NULL,updated_at=datetime('now') WHERE id=?1",
                        (task_id, &state),
                    )?;
                } else if task.state == "doing" && state == "todo" {
                    tx.execute(
                        "UPDATE plan_tasks SET state=?2,rejected_reason=NULL,agent_id=NULL,pending_question=NULL,started_at=NULL,updated_at=datetime('now') WHERE id=?1",
                        (task_id, &state),
                    )?;
                } else if task.state == "review" && state == "doing" {
                    tx.execute(
                        "UPDATE plan_tasks SET state=?2,rejected_reason=NULL,finish_summary=NULL,finished_at=NULL,updated_at=datetime('now') WHERE id=?1",
                        (task_id, &state),
                    )?;
                } else if state == "rejected" {
                    tx.execute(
                        "UPDATE plan_tasks SET state=?2,rejected_reason=?3,pending_question=NULL,updated_at=datetime('now') WHERE id=?1",
                        (task_id, &state, rejected_reason.as_deref()),
                    )?;
                } else {
                    tx.execute(
                        "UPDATE plan_tasks SET state=?2,rejected_reason=?3,updated_at=datetime('now') WHERE id=?1",
                        (task_id, &state, rejected_reason.as_deref()),
                    )?;
                }
                insert_event(
                    &tx,
                    task_id,
                    "state",
                    actor,
                    &format!(
                        "{} → {state}{}",
                        task.state,
                        reason
                            .as_deref()
                            .map(|r| format!(" — {r}"))
                            .unwrap_or_default()
                    ),
                )?;
                let detail = detail(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("updated task is missing"))?;
                tx.commit()?;
                Ok(PlanTaskData {
                    tasks: Vec::new(),
                    detail: Some(detail),
                    created: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::SetAutonomy { task_id, autonomy } => {
                ensure!(
                    AUTONOMIES.contains(&autonomy.as_str()),
                    "unsupported task autonomy"
                );
                let mut conn = self.conn.lock().unwrap();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let task = load_task(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("task {task_id} does not exist"))?;
                ensure!(
                    task.state != "done" && task.state != "rejected",
                    "terminal task autonomy cannot change"
                );
                let previous = task.autonomy.clone();
                if previous != autonomy {
                    tx.execute(
                        "UPDATE plan_tasks SET autonomy=?2,updated_at=datetime('now') WHERE id=?1",
                        (task_id, &autonomy),
                    )?;
                    insert_event(
                        &tx,
                        task_id,
                        "autonomy",
                        actor,
                        &format!("{previous} → {autonomy}"),
                    )?;
                    if autonomy == "stop_before" && task.state == "todo" {
                        tx.execute(
                            "UPDATE plan_tasks SET state='proposed',updated_at=datetime('now') WHERE id=?1",
                            [task_id],
                        )?;
                        insert_event(
                            &tx,
                            task_id,
                            "state",
                            actor,
                            "todo → proposed — stop-before boundary restored",
                        )?;
                    }
                }
                if autonomy != "review" {
                    let target = load_task(&tx, task_id)?
                        .ok_or_else(|| anyhow::anyhow!("updated task is missing"))?;
                    apply_autonomy_chain(&tx, &target, actor)?;
                }
                let detail = detail(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("updated task is missing"))?;
                tx.commit()?;
                Ok(PlanTaskData {
                    tasks: Vec::new(),
                    detail: Some(detail),
                    created: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::SetDependencies {
                task_id,
                depends_on,
                expected_depends_on,
            } => self.edit_plan_task_dependencies(
                task_id,
                &depends_on,
                expected_depends_on.as_deref(),
                actor,
                false,
            ),
            PlanTaskAction::AddDependencies {
                task_id,
                depends_on,
            } => self.edit_plan_task_dependencies(task_id, &depends_on, None, actor, true),
            PlanTaskAction::Note { task_id, body } => {
                ensure!(
                    !body.trim().is_empty() && body.len() <= 20_000,
                    "task note must be 1-20,000 characters"
                );
                let mut conn = self.conn.lock().unwrap();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                ensure!(
                    load_task(&tx, task_id)?.is_some(),
                    "task {task_id} does not exist"
                );
                insert_event(&tx, task_id, "note", actor, &body)?;
                tx.execute(
                    "UPDATE plan_tasks SET updated_at=datetime('now') WHERE id=?1",
                    [task_id],
                )?;
                let detail = detail(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("updated task is missing"))?;
                tx.commit()?;
                Ok(PlanTaskData {
                    tasks: Vec::new(),
                    detail: Some(detail),
                    created: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::Ask { task_id, question } => {
                ensure!(
                    !question.trim().is_empty() && question.len() <= 4_000,
                    "task question must be 1-4,000 characters"
                );
                let mut conn = self.conn.lock().unwrap();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let task = load_task(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("task {task_id} does not exist"))?;
                ensure!(task.state == "doing", "only doing tasks can ask for input");
                ensure!(
                    task.pending_question.is_none(),
                    "task already has a pending question"
                );
                tx.execute(
                    "UPDATE plan_tasks SET pending_question=?2,updated_at=datetime('now') WHERE id=?1",
                    (task_id, &question),
                )?;
                insert_event(&tx, task_id, "question", actor, &question)?;
                let detail = detail(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("updated task is missing"))?;
                tx.commit()?;
                Ok(PlanTaskData {
                    tasks: Vec::new(),
                    detail: Some(detail),
                    created: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::Answer {
                task_id,
                answer,
                expected_question,
            } => {
                ensure!(
                    !answer.trim().is_empty() && answer.len() <= 8_000,
                    "task answer must be 1-8,000 characters"
                );
                let mut conn = self.conn.lock().unwrap();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let task = load_task(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("task {task_id} does not exist"))?;
                ensure!(
                    task.pending_question.is_some(),
                    "task has no pending question"
                );
                if let Some(expected_question) = expected_question.as_deref() {
                    ensure!(
                        task.pending_question.as_deref() == Some(expected_question),
                        "task question changed; review the new question before answering"
                    );
                }
                tx.execute(
                    "UPDATE plan_tasks SET pending_question=NULL,updated_at=datetime('now') WHERE id=?1",
                    [task_id],
                )?;
                insert_event(&tx, task_id, "answer", actor, &answer)?;
                let detail = detail(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("updated task is missing"))?;
                tx.commit()?;
                Ok(PlanTaskData {
                    tasks: Vec::new(),
                    detail: Some(detail),
                    created: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::Finish { task_id, summary } => {
                ensure!(
                    !summary.trim().is_empty() && summary.len() <= 20_000,
                    "finish summary must be 1-20,000 characters"
                );
                let mut conn = self.conn.lock().unwrap();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let task = load_task(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("task {task_id} does not exist"))?;
                ensure!(task.state == "doing", "only doing tasks can finish");
                ensure!(
                    task.pending_question.is_none(),
                    "answer the pending question before finishing"
                );
                ensure_dependencies_finished(&task)?;
                let next = if skips_review_for_active_chain(&tx, &task)? {
                    "done"
                } else {
                    "review"
                };
                tx.execute(
                    "UPDATE plan_tasks SET state=?2,finish_summary=?3,finished_at=datetime('now'),updated_at=datetime('now'),pending_question=NULL WHERE id=?1",
                    (task_id, next, &summary),
                )?;
                insert_event(&tx, task_id, "finish", actor, &summary)?;
                let detail = detail(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("finished task is missing"))?;
                tx.commit()?;
                Ok(PlanTaskData {
                    tasks: Vec::new(),
                    detail: Some(detail),
                    created: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            PlanTaskAction::Attach {
                task_id,
                kind,
                title,
                path,
                text,
                mime,
                data_base64,
            } => {
                ensure!(
                    matches!(
                        kind.as_str(),
                        "report" | "plan" | "diff" | "log" | "image" | "screenshot" | "note"
                    ),
                    "unsupported task attachment kind"
                );
                ensure!(
                    !title.trim().is_empty() && title.len() <= 240,
                    "attachment title must be 1-240 characters"
                );
                ensure!(
                    path.as_deref().is_none_or(|p| p.len() <= 4_000),
                    "attachment path is too long"
                );
                ensure!(
                    text.as_deref().is_none_or(|t| t.len() <= 100_000),
                    "attachment text is limited to 100,000 characters"
                );
                let visual = matches!(kind.as_str(), "image" | "screenshot");
                let binary = if visual {
                    Some(visual_attachment_blob(
                        path.as_deref(),
                        mime.as_deref(),
                        data_base64.as_deref(),
                    )?)
                } else {
                    ensure!(
                        mime.is_none() && data_base64.is_none(),
                        "binary attachment data is only supported for image and screenshot artifacts"
                    );
                    None
                };
                let mut conn = self.conn.lock().unwrap();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let task = load_task(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("task {task_id} does not exist"))?;
                let artifact_id = uuid::Uuid::new_v4().simple().to_string();
                let (artifact_mime, blob) = binary.unzip();
                tx.execute(
                    "INSERT INTO artifacts(id,board_id,agent_id,kind,title,path,text,mime,blob) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                    (
                        &artifact_id,
                        &task.board_id,
                        task.agent_id.as_deref(),
                        &kind,
                        title.trim(),
                        path.as_deref(),
                        text.as_deref(),
                        artifact_mime.as_deref(),
                        blob.as_deref(),
                    ),
                )?;
                tx.execute(
                    "INSERT INTO plan_task_artifacts(task_id,artifact_id) VALUES(?1,?2)",
                    (task_id, &artifact_id),
                )?;
                insert_event(
                    &tx,
                    task_id,
                    "attach",
                    actor,
                    &format!("{kind}: {}", title.trim()),
                )?;
                tx.execute(
                    "UPDATE plan_tasks SET updated_at=datetime('now') WHERE id=?1",
                    [task_id],
                )?;
                let detail = detail(&tx, task_id)?
                    .ok_or_else(|| anyhow::anyhow!("updated task is missing"))?;
                let (created_at, agent_name): (String, Option<String>) = tx.query_row(
                    "SELECT artifacts.created_at, agents.name
                     FROM artifacts
                     LEFT JOIN agents ON agents.id = artifacts.agent_id
                     WHERE artifacts.id = ?1",
                    [&artifact_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                let artifact = crate::protocol::SnapshotArtifact {
                    artifact_id: artifact_id.clone(),
                    board_id: task.board_id.clone(),
                    agent_id: task.agent_id.clone(),
                    agent_name,
                    kind: kind.clone(),
                    title: title.trim().to_string(),
                    path: path.clone(),
                    text: text.clone(),
                    created_at,
                    mime: artifact_mime,
                    has_blob: blob.is_some(),
                };
                tx.commit()?;
                Ok(PlanTaskData {
                    tasks: Vec::new(),
                    detail: Some(detail),
                    created: Vec::new(),
                    artifacts: vec![artifact],
                })
            }
        }
    }

    /// Move live task assignments from one agent identity to its replacement.
    /// Chain fallback spawns a fresh PTY id for the same logical worker; doing
    /// tasks already assigned to the dead id must follow that replacement or
    /// the replacement inherits the prompt without owning the durable task.
    pub fn reassign_plan_tasks_agent(
        &self,
        from_agent_id: &str,
        to_agent_id: &str,
        actor: &str,
    ) -> Result<Vec<(i64, String)>> {
        ensure!(
            !actor.trim().is_empty() && actor.len() <= 160,
            "task actor is required"
        );
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let replacement_exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM agents WHERE id=?1)",
            [to_agent_id],
            |row| row.get(0),
        )?;
        ensure!(replacement_exists, "replacement agent is unavailable");
        let assignments = {
            let mut stmt = tx.prepare(
                "SELECT id,board_id FROM plan_tasks WHERE agent_id=?1 AND state='doing' ORDER BY id",
            )?;
            let rows = stmt
                .query_map([from_agent_id], |row| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            rows
        };
        for (task_id, _) in &assignments {
            tx.execute(
                "UPDATE plan_tasks SET agent_id=?2,updated_at=datetime('now') WHERE id=?1",
                (task_id, to_agent_id),
            )?;
            insert_event(
                &tx,
                *task_id,
                "reassigned",
                actor,
                &format!("{from_agent_id} → {to_agent_id}"),
            )?;
        }
        tx.commit()?;
        Ok(assignments)
    }

    /// Return doing tasks to the ready queue when their assigned worker died
    /// before it could start real work. Deliberate kills remove fallback
    /// metadata before the exit watcher runs, so this is only used for
    /// startup failures rather than operator-interrupted work.
    pub fn release_plan_tasks_agent(
        &self,
        agent_id: &str,
        actor: &str,
        reason: &str,
    ) -> Result<Vec<(i64, String)>> {
        ensure!(
            !actor.trim().is_empty() && actor.len() <= 160,
            "task actor is required"
        );
        ensure!(
            !reason.trim().is_empty() && reason.len() <= 240,
            "release reason is required"
        );
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let assignments = {
            let mut stmt = tx.prepare(
                "SELECT id,board_id FROM plan_tasks WHERE agent_id=?1 AND state='doing' ORDER BY id",
            )?;
            let rows = stmt
                .query_map([agent_id], |row| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            rows
        };
        for (task_id, _) in &assignments {
            tx.execute(
                "UPDATE plan_tasks SET state='todo',agent_id=NULL,pending_question=NULL,started_at=NULL,finish_summary=NULL,updated_at=datetime('now') WHERE id=?1",
                [task_id],
            )?;
            insert_event(
                &tx,
                *task_id,
                "state",
                actor,
                &format!("doing → todo — {reason}"),
            )?;
        }
        tx.commit()?;
        Ok(assignments)
    }
}

#[cfg(test)]
mod tests {
    use super::{PlanTaskAction, PlanTaskDraft, PlanTaskRef};
    use crate::store::Store;

    fn store() -> (tempfile::TempDir, Store) {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        (root, store)
    }

    fn propose_with_autonomy(
        store: &Store,
        key: &str,
        title: &str,
        deps: Vec<PlanTaskRef>,
        autonomy: &str,
    ) -> i64 {
        let data = store
            .plan_task_action(
                PlanTaskAction::Propose {
                    board_id: "main".into(),
                    title: title.into(),
                    brief: String::new(),
                    task_key: Some(key.into()),
                    depends_on: deps,
                    workspace_id: None,
                    priority: 0,
                    autonomy: autonomy.into(),
                },
                "operator",
            )
            .unwrap();
        data.detail.unwrap().task.id
    }

    fn propose(store: &Store, key: &str, title: &str, deps: Vec<PlanTaskRef>) -> i64 {
        propose_with_autonomy(store, key, title, deps, "review")
    }

    fn task_state(store: &Store, task_id: i64) -> String {
        store.plan_task_detail(task_id).unwrap().unwrap().task.state
    }

    fn task_ready(store: &Store, task_id: i64) -> bool {
        store.plan_task_detail(task_id).unwrap().unwrap().task.ready
    }

    fn start_task(store: &Store, task_id: i64) {
        store
            .plan_task_action(
                PlanTaskAction::Start {
                    task_id,
                    agent_id: None,
                },
                "operator",
            )
            .unwrap();
    }

    fn finish_task(store: &Store, task_id: i64) {
        store
            .plan_task_action(
                PlanTaskAction::Finish {
                    task_id,
                    summary: "finished".into(),
                },
                "agent:worker",
            )
            .unwrap();
    }

    #[test]
    fn propose_is_idempotent_and_ids_are_monotonic() {
        let (_root, store) = store();
        let action = PlanTaskAction::Propose {
            board_id: "main".into(),
            title: "Write schema".into(),
            brief: "durable".into(),
            task_key: Some("schema".into()),
            depends_on: vec![],
            workspace_id: None,
            priority: 0,
            autonomy: "review".into(),
        };
        let first = store.plan_task_action(action.clone(), "operator").unwrap();
        let second = store.plan_task_action(action, "operator").unwrap();
        assert_eq!(first.created.len(), 1);
        assert!(second.created.is_empty());
        let first_id = first.detail.unwrap().task.id;
        let second_id = second.detail.unwrap().task.id;
        assert_eq!(first_id, second_id);
        let other = propose(&store, "next", "Next", vec![]);
        assert!(other > second_id);
        let conflict = store.plan_task_action(
            PlanTaskAction::Propose {
                board_id: "main".into(),
                title: "Write schema".into(),
                brief: "changed meaning".into(),
                task_key: Some("schema".into()),
                depends_on: vec![],
                workspace_id: None,
                priority: 0,
                autonomy: "review".into(),
            },
            "operator",
        );
        assert!(
            conflict.is_err(),
            "a reused key must not silently change meaning"
        );
        assert!(store
            .plan_task_action(
                PlanTaskAction::Propose {
                    board_id: "missing-board".into(),
                    title: "Phantom".into(),
                    brief: String::new(),
                    task_key: None,
                    depends_on: vec![],
                    workspace_id: None,
                    priority: 0,
                    autonomy: "review".into(),
                },
                "operator",
            )
            .is_err());
    }

    #[test]
    fn ready_requires_dependencies_done_and_rejects_cycles() {
        let (_root, store) = store();
        let first = propose(&store, "a", "A", vec![]);
        let second = propose(&store, "b", "B", vec!["a".into()]);
        for id in [first, second] {
            store
                .plan_task_action(
                    PlanTaskAction::SetState {
                        task_id: id,
                        state: "todo".into(),
                        reason: None,
                    },
                    "operator",
                )
                .unwrap();
        }
        let ready = store
            .plan_task_action(
                PlanTaskAction::Ready {
                    board_id: "main".into(),
                },
                "operator",
            )
            .unwrap();
        assert_eq!(
            ready.tasks.iter().map(|task| task.id).collect::<Vec<_>>(),
            vec![first]
        );
        assert!(
            !store
                .plan_task_action(
                    PlanTaskAction::Start {
                        task_id: second,
                        agent_id: None,
                    },
                    "operator",
                )
                .unwrap_err()
                .to_string()
                .is_empty(),
            "dependent task must not start while its dependency is unfinished"
        );
        assert!(store
            .plan_task_action(
                PlanTaskAction::Propose {
                    board_id: "main".into(),
                    title: "Cycle".into(),
                    brief: String::new(),
                    task_key: Some("cycle".into()),
                    depends_on: vec!["b".into()],
                    workspace_id: None,
                    priority: 0,
                    autonomy: "review".into(),
                },
                "operator",
            )
            .is_ok());
        // Direct construction of a closing edge is covered by batch below.
        let err = store.plan_task_action(
            PlanTaskAction::Batch {
                board_id: "main".into(),
                tasks: vec![
                    PlanTaskDraft {
                        title: "C".into(),
                        brief: String::new(),
                        task_key: Some("c".into()),
                        depends_on: vec!["d".into()],
                        workspace_id: None,
                        priority: 0,
                        autonomy: "review".into(),
                    },
                    PlanTaskDraft {
                        title: "D".into(),
                        brief: String::new(),
                        task_key: Some("d".into()),
                        depends_on: vec!["c".into()],
                        workspace_id: None,
                        priority: 0,
                        autonomy: "review".into(),
                    },
                ],
            },
            "operator",
        );
        assert!(err.is_err());
        let tasks = store.plan_tasks_snapshot().unwrap();
        assert!(
            tasks
                .iter()
                .all(|task| task.task_key.as_deref() != Some("c")
                    && task.task_key.as_deref() != Some("d")),
            "a cyclic batch must roll back atomically"
        );

        let numeric = store
            .plan_task_action(
                PlanTaskAction::Batch {
                    board_id: "main".into(),
                    tasks: vec![PlanTaskDraft {
                        title: "Numeric dependency".into(),
                        brief: String::new(),
                        task_key: Some("numeric".into()),
                        depends_on: vec![PlanTaskRef::Id(first)],
                        workspace_id: None,
                        priority: 0,
                        autonomy: "review".into(),
                    }],
                },
                "operator",
            )
            .unwrap();
        assert_eq!(numeric.tasks[0].depends_on, vec![first]);
    }

    #[test]
    fn start_ask_answer_finish_and_attach_are_durable() {
        let (root, store) = store();
        let id = propose(&store, "work", "Work", vec![]);
        store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: id,
                    state: "todo".into(),
                    reason: None,
                },
                "operator",
            )
            .unwrap();
        store
            .plan_task_action(
                PlanTaskAction::Start {
                    task_id: id,
                    agent_id: None,
                },
                "operator",
            )
            .unwrap();
        store
            .plan_task_action(
                PlanTaskAction::Ask {
                    task_id: id,
                    question: "Which API?".into(),
                },
                "agent:worker",
            )
            .unwrap();
        assert_eq!(
            store
                .plan_task_detail(id)
                .unwrap()
                .unwrap()
                .task
                .pending_question
                .as_deref(),
            Some("Which API?")
        );
        assert!(store
            .plan_task_action(
                PlanTaskAction::Ask {
                    task_id: id,
                    question: "Overwrite?".into(),
                },
                "agent:worker",
            )
            .is_err());
        let premature_finish = store.plan_task_action(
            PlanTaskAction::Finish {
                task_id: id,
                summary: "too early".into(),
            },
            "agent:worker",
        );
        assert!(
            premature_finish.is_err(),
            "pending human input must block finish"
        );
        let stale_answer = store.plan_task_action(
            PlanTaskAction::Answer {
                task_id: id,
                answer: "Wrong question".into(),
                expected_question: Some("A superseded question".into()),
            },
            "operator",
        );
        assert!(
            stale_answer.is_err(),
            "stale answers must not clear a follow-up question"
        );
        assert_eq!(
            store
                .plan_task_detail(id)
                .unwrap()
                .unwrap()
                .task
                .pending_question
                .as_deref(),
            Some("Which API?")
        );
        store
            .plan_task_action(
                PlanTaskAction::Answer {
                    task_id: id,
                    answer: "Control protocol".into(),
                    expected_question: Some("Which API?".into()),
                },
                "operator",
            )
            .unwrap();
        store
            .plan_task_action(
                PlanTaskAction::Attach {
                    task_id: id,
                    kind: "note".into(),
                    title: "Evidence".into(),
                    path: None,
                    text: Some("artifact".into()),
                    mime: None,
                    data_base64: None,
                },
                "agent:worker",
            )
            .unwrap();
        store
            .plan_task_action(
                PlanTaskAction::Finish {
                    task_id: id,
                    summary: "Implemented".into(),
                },
                "agent:worker",
            )
            .unwrap();
        let detail = store.plan_task_detail(id).unwrap().unwrap();
        assert_eq!(detail.task.state, "review");
        assert_eq!(detail.task.finish_summary.as_deref(), Some("Implemented"));
        assert_eq!(detail.task.artifact_ids.len(), 1);
        assert!(detail.events.iter().any(|event| event.kind == "question"));
        assert!(detail.events.iter().any(|event| event.kind == "answer"));
        drop(store);
        let reopened = Store::open(root.path()).unwrap();
        let detail = reopened.plan_task_detail(id).unwrap().unwrap();
        assert_eq!(detail.task.state, "review");
        assert_eq!(detail.task.artifact_ids.len(), 1);
        assert!(detail.events.iter().any(|event| event.kind == "finish"));
    }

    #[test]
    fn schema_v29_migration_recreates_plan_tables_on_reopen() {
        let (root, store) = store();
        {
            let conn = store.conn.lock().unwrap();
            conn.execute_batch(
                "DROP TABLE plan_task_artifacts;
                 DROP TABLE plan_task_events;
                 DROP TABLE plan_task_deps;
                 DROP TABLE plan_tasks;
                 PRAGMA user_version = 28;",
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
        assert_eq!(version, crate::store::CURRENT_SCHEMA_VERSION);
        let data = reopened
            .plan_task_action(
                PlanTaskAction::Propose {
                    board_id: "main".into(),
                    title: "Migrated".into(),
                    brief: String::new(),
                    task_key: Some("migrated".into()),
                    depends_on: vec![],
                    workspace_id: None,
                    priority: 0,
                    autonomy: "review".into(),
                },
                "operator",
            )
            .unwrap();
        assert_eq!(data.created.len(), 1);
    }

    #[test]
    fn batch_resolves_forward_keys_and_retries_idempotently() {
        let (_root, store) = store();
        let batch = || PlanTaskAction::Batch {
            board_id: "main".into(),
            tasks: vec![
                PlanTaskDraft {
                    title: "Foundation".into(),
                    brief: String::new(),
                    task_key: Some("foundation".into()),
                    depends_on: vec![],
                    workspace_id: None,
                    priority: 0,
                    autonomy: "review".into(),
                },
                PlanTaskDraft {
                    title: "Follow-up".into(),
                    brief: String::new(),
                    task_key: Some("followup".into()),
                    depends_on: vec!["foundation".into()],
                    workspace_id: None,
                    priority: 0,
                    autonomy: "review".into(),
                },
            ],
        };
        let first = store.plan_task_action(batch(), "operator").unwrap();
        assert_eq!(first.created.len(), 2);
        let followup = first
            .tasks
            .iter()
            .find(|task| task.task_key.as_deref() == Some("followup"))
            .unwrap();
        let foundation = first
            .tasks
            .iter()
            .find(|task| task.task_key.as_deref() == Some("foundation"))
            .unwrap();
        assert_eq!(followup.depends_on, vec![foundation.id]);

        let retry = store.plan_task_action(batch(), "operator").unwrap();
        assert!(retry.created.is_empty());
        assert_eq!(
            retry.tasks.iter().map(|task| task.id).collect::<Vec<_>>(),
            first.tasks.iter().map(|task| task.id).collect::<Vec<_>>()
        );
    }

    #[test]
    fn retrying_work_clears_stale_completion_and_assignment_state() {
        let (_root, store) = store();
        let id = propose(&store, "retry", "Retry", vec![]);
        store
            .agent_spawned(
                "one",
                "One",
                "bash",
                ".canvas-worktrees/one",
                None,
                "danger-full-access",
                Some("main"),
                None,
            )
            .unwrap();
        for action in [
            PlanTaskAction::SetState {
                task_id: id,
                state: "todo".into(),
                reason: None,
            },
            PlanTaskAction::Start {
                task_id: id,
                agent_id: Some("one".into()),
            },
        ] {
            store.plan_task_action(action, "operator").unwrap();
        }
        store
            .plan_task_action(
                PlanTaskAction::Finish {
                    task_id: id,
                    summary: "first submission".into(),
                },
                "agent:one",
            )
            .unwrap();
        store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: id,
                    state: "doing".into(),
                    reason: None,
                },
                "operator",
            )
            .unwrap();
        let detail = store.plan_task_detail(id).unwrap().unwrap();
        assert_eq!(detail.task.state, "doing");
        assert_eq!(detail.task.agent_id.as_deref(), Some("one"));
        assert!(detail.task.finish_summary.is_none());
        assert!(detail.task.finished_at.is_none());

        store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: id,
                    state: "todo".into(),
                    reason: None,
                },
                "operator",
            )
            .unwrap();
        let detail = store.plan_task_detail(id).unwrap().unwrap();
        assert!(detail.task.agent_id.is_none());
        assert!(detail.task.started_at.is_none());
    }

    #[test]
    fn rejecting_work_clears_a_pending_question() {
        let (_root, store) = store();
        let id = propose(&store, "reject-question", "Reject question", vec![]);
        for action in [
            PlanTaskAction::SetState {
                task_id: id,
                state: "todo".into(),
                reason: None,
            },
            PlanTaskAction::Start {
                task_id: id,
                agent_id: None,
            },
            PlanTaskAction::Ask {
                task_id: id,
                question: "Need input".into(),
            },
        ] {
            store.plan_task_action(action, "operator").unwrap();
        }
        store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: id,
                    state: "rejected".into(),
                    reason: Some("out of scope".into()),
                },
                "operator",
            )
            .unwrap();
        let detail = store.plan_task_detail(id).unwrap().unwrap();
        assert_eq!(detail.task.state, "rejected");
        assert!(detail.task.pending_question.is_none());
    }

    #[test]
    fn moving_a_workspace_moves_its_plan_tasks() {
        let (_root, store) = store();
        store.board_created("other", "Other").unwrap();
        store
            .workspace_created("ws", "Workspace", ".", Some("main"))
            .unwrap();
        let data = store
            .plan_task_action(
                PlanTaskAction::Propose {
                    board_id: "main".into(),
                    title: "Workspace work".into(),
                    brief: String::new(),
                    task_key: Some("workspace-work".into()),
                    depends_on: vec![],
                    workspace_id: Some("ws".into()),
                    priority: 0,
                    autonomy: "review".into(),
                },
                "operator",
            )
            .unwrap();
        let id = data.detail.unwrap().task.id;
        assert!(store.node_moved_to_board("ws", "other").unwrap());
        let detail = store.plan_task_detail(id).unwrap().unwrap();
        assert_eq!(detail.task.board_id, "other");
    }

    #[test]
    fn deleting_a_workspace_retires_scoped_keys_without_losing_history() {
        let (_root, store) = store();
        store
            .workspace_created("ws", "Workspace", ".", Some("main"))
            .unwrap();
        let board_key = store
            .plan_task_action(
                PlanTaskAction::Propose {
                    board_id: "main".into(),
                    title: "Board local".into(),
                    brief: String::new(),
                    task_key: Some("shared".into()),
                    depends_on: vec![],
                    workspace_id: None,
                    priority: 0,
                    autonomy: "review".into(),
                },
                "operator",
            )
            .unwrap()
            .detail
            .unwrap()
            .task
            .id;
        let workspace_key = store
            .plan_task_action(
                PlanTaskAction::Propose {
                    board_id: "main".into(),
                    title: "Workspace local".into(),
                    brief: String::new(),
                    task_key: Some("shared".into()),
                    depends_on: vec![],
                    workspace_id: Some("ws".into()),
                    priority: 0,
                    autonomy: "review".into(),
                },
                "operator",
            )
            .unwrap()
            .detail
            .unwrap()
            .task
            .id;

        assert!(store.workspace_deleted("ws").unwrap());
        let workspace_task = store.plan_task_detail(workspace_key).unwrap().unwrap();
        assert_eq!(workspace_task.task.workspace_id, None);
        assert_eq!(workspace_task.task.task_key, None);
        assert_eq!(workspace_task.task.title, "Workspace local");
        let board_task = store.plan_task_detail(board_key).unwrap().unwrap();
        assert_eq!(board_task.task.task_key.as_deref(), Some("shared"));
    }

    #[test]
    fn moving_a_workspace_preserves_keyed_retries_inside_its_scope() {
        let (_root, store) = store();
        store.board_created("other", "Other").unwrap();
        store
            .workspace_created("ws", "Workspace", ".", Some("main"))
            .unwrap();
        let root_action = |board_id: &str| PlanTaskAction::Propose {
            board_id: board_id.into(),
            title: "Root".into(),
            brief: "root instructions".into(),
            task_key: Some("root".into()),
            depends_on: vec![],
            workspace_id: Some("ws".into()),
            priority: 0,
            autonomy: "review".into(),
        };
        let root = store
            .plan_task_action(root_action("main"), "operator")
            .unwrap()
            .detail
            .unwrap()
            .task
            .id;
        let child_action = |board_id: &str| PlanTaskAction::Propose {
            board_id: board_id.into(),
            title: "Child".into(),
            brief: "same instructions".into(),
            task_key: Some("child".into()),
            depends_on: vec!["root".into()],
            workspace_id: Some("ws".into()),
            priority: 0,
            autonomy: "review".into(),
        };
        let first = store
            .plan_task_action(child_action("main"), "operator")
            .unwrap();
        let child_id = first.detail.unwrap().task.id;

        assert!(
            store
                .plan_task_action(
                    PlanTaskAction::Propose {
                        board_id: "main".into(),
                        title: "Cross scope".into(),
                        brief: String::new(),
                        task_key: None,
                        depends_on: vec!["root".into()],
                        workspace_id: None,
                        priority: 0,
                        autonomy: "review".into(),
                    },
                    "operator",
                )
                .is_err(),
            "board-local work cannot reference a hidden workspace task"
        );
        assert!(store.node_moved_to_board("ws", "other").unwrap());

        let retry = store
            .plan_task_action(child_action("other"), "operator")
            .unwrap();
        assert!(retry.created.is_empty());
        assert_eq!(retry.detail.unwrap().task.id, child_id);
        let detail = store.plan_task_detail(child_id).unwrap().unwrap();
        assert_eq!(detail.task.board_id, "other");
        assert_eq!(detail.task.depends_on, vec![root]);

        let duplicate_key_elsewhere = store.plan_task_action(
            PlanTaskAction::Propose {
                board_id: "main".into(),
                title: "Same key in another scope".into(),
                brief: String::new(),
                task_key: Some("child".into()),
                depends_on: vec![],
                workspace_id: None,
                priority: 0,
                autonomy: "review".into(),
            },
            "operator",
        );
        assert!(
            duplicate_key_elsewhere.is_ok(),
            "task keys are scoped instead of becoming cross-board identifiers"
        );
    }

    #[test]
    fn yolo_creation_approves_chain_and_intermediate_finishes_skip_review() {
        let (_root, store) = store();
        let first = propose(&store, "first", "First", vec![]);
        let second = propose(&store, "second", "Second", vec![PlanTaskRef::Id(first)]);
        let target = propose_with_autonomy(
            &store,
            "target",
            "Target",
            vec![PlanTaskRef::Id(second)],
            "yolo",
        );

        assert_eq!(task_state(&store, first), "todo");
        assert_eq!(task_state(&store, second), "todo");
        assert_eq!(task_state(&store, target), "todo");
        assert!(task_ready(&store, first));
        assert!(!task_ready(&store, second));
        assert!(!task_ready(&store, target));

        start_task(&store, first);
        finish_task(&store, first);
        assert_eq!(task_state(&store, first), "done");
        assert!(task_ready(&store, second));

        start_task(&store, second);
        finish_task(&store, second);
        assert_eq!(task_state(&store, second), "done");
        assert!(task_ready(&store, target));

        start_task(&store, target);
        finish_task(&store, target);
        assert_eq!(
            task_state(&store, target),
            "review",
            "the YOLO target remains the human checkpoint"
        );
    }

    #[test]
    fn batch_yolo_target_approves_upstream_drafts_from_the_same_batch() {
        let (_root, store) = store();
        let data = store
            .plan_task_action(
                PlanTaskAction::Batch {
                    board_id: "main".into(),
                    tasks: vec![
                        PlanTaskDraft {
                            title: "Batch root".into(),
                            brief: String::new(),
                            task_key: Some("batch-root".into()),
                            depends_on: vec![],
                            workspace_id: None,
                            priority: 0,
                            autonomy: "review".into(),
                        },
                        PlanTaskDraft {
                            title: "Batch middle".into(),
                            brief: String::new(),
                            task_key: Some("batch-middle".into()),
                            depends_on: vec!["batch-root".into()],
                            workspace_id: None,
                            priority: 0,
                            autonomy: "review".into(),
                        },
                        PlanTaskDraft {
                            title: "Batch target".into(),
                            brief: String::new(),
                            task_key: Some("batch-target".into()),
                            depends_on: vec!["batch-middle".into()],
                            workspace_id: None,
                            priority: 0,
                            autonomy: "yolo".into(),
                        },
                    ],
                },
                "operator",
            )
            .unwrap();
        assert_eq!(data.created.len(), 3);
        assert!(
            data.tasks.iter().all(|task| task.state == "todo"),
            "every executable task in the batch chain should be approved: {:?}",
            data.tasks
        );
    }

    #[test]
    fn set_autonomy_approves_an_existing_yolo_chain() {
        let (_root, store) = store();
        let first = propose(&store, "first", "First", vec![]);
        let target = propose(&store, "target", "Target", vec![PlanTaskRef::Id(first)]);
        assert_eq!(task_state(&store, first), "proposed");
        assert_eq!(task_state(&store, target), "proposed");

        store
            .plan_task_action(
                PlanTaskAction::SetAutonomy {
                    task_id: target,
                    autonomy: "yolo".into(),
                },
                "operator",
            )
            .unwrap();

        assert_eq!(task_state(&store, first), "todo");
        assert_eq!(task_state(&store, target), "todo");
        let detail = store.plan_task_detail(target).unwrap().unwrap();
        assert!(detail
            .events
            .iter()
            .any(|event| event.kind == "autonomy" && event.body == "review → yolo"));

        store
            .plan_task_action(
                PlanTaskAction::SetAutonomy {
                    task_id: target,
                    autonomy: "stop_before".into(),
                },
                "operator",
            )
            .unwrap();
        assert_eq!(
            task_state(&store, target),
            "proposed",
            "tightening an unstarted target back to stop-before must close the gate again"
        );
    }

    #[test]
    fn stop_before_completes_upstream_but_keeps_the_gate_closed() {
        let (_root, store) = store();
        let upstream = propose(&store, "upstream", "Upstream", vec![]);
        let gate = propose_with_autonomy(
            &store,
            "gate",
            "Gate",
            vec![PlanTaskRef::Id(upstream)],
            "stop_before",
        );
        let target = propose_with_autonomy(
            &store,
            "target",
            "Target",
            vec![PlanTaskRef::Id(gate)],
            "yolo",
        );

        assert_eq!(task_state(&store, upstream), "todo");
        assert_eq!(
            task_state(&store, gate),
            "proposed",
            "the stop-before node must not be auto-approved"
        );
        assert_eq!(task_state(&store, target), "todo");
        assert!(!task_ready(&store, target));

        start_task(&store, upstream);
        finish_task(&store, upstream);
        assert_eq!(task_state(&store, upstream), "done");
        assert_eq!(task_state(&store, gate), "proposed");
        assert!(!task_ready(&store, target));

        store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: gate,
                    state: "todo".into(),
                    reason: Some("human opened the gate".into()),
                },
                "operator",
            )
            .unwrap();
        start_task(&store, gate);
        finish_task(&store, gate);
        assert_eq!(
            task_state(&store, gate),
            "review",
            "the stop-before node remains a human checkpoint when it eventually runs"
        );
    }

    #[test]
    fn explicit_yolo_checkpoint_still_reviews_before_the_next_chain_segment() {
        let (_root, store) = store();
        let first = propose(&store, "first", "First", vec![]);
        let checkpoint = propose_with_autonomy(
            &store,
            "checkpoint",
            "Checkpoint",
            vec![PlanTaskRef::Id(first)],
            "yolo",
        );
        let target = propose_with_autonomy(
            &store,
            "target",
            "Target",
            vec![PlanTaskRef::Id(checkpoint)],
            "yolo",
        );

        start_task(&store, first);
        finish_task(&store, first);
        assert_eq!(task_state(&store, first), "done");
        start_task(&store, checkpoint);
        finish_task(&store, checkpoint);
        assert_eq!(task_state(&store, checkpoint), "review");
        assert!(!task_ready(&store, target));
    }

    #[test]
    fn rejected_prerequisite_pauses_the_intermediate_review_bypass() {
        let (_root, store) = store();
        let rejected = propose(&store, "rejected", "Rejected prerequisite", vec![]);
        let work = propose(&store, "work", "Parallel work", vec![]);
        let target = propose_with_autonomy(
            &store,
            "target",
            "Target",
            vec![PlanTaskRef::Id(rejected), PlanTaskRef::Id(work)],
            "yolo",
        );
        assert_eq!(task_state(&store, target), "todo");
        store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: rejected,
                    state: "rejected".into(),
                    reason: Some("not viable".into()),
                },
                "operator",
            )
            .unwrap();

        start_task(&store, work);
        finish_task(&store, work);
        assert_eq!(
            task_state(&store, work),
            "review",
            "a target blocked by a rejected prerequisite must not keep auto-accepting upstream work"
        );
    }

    #[test]
    fn dependency_actions_require_an_explicit_edge_list() {
        assert!(
            serde_json::from_value::<super::PlanTaskAction>(serde_json::json!({
                "op": "set_dependencies",
                "task_id": 1
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<super::PlanTaskAction>(serde_json::json!({
                "op": "add_dependencies",
                "task_id": 1
            }))
            .is_err()
        );
    }

    #[test]
    fn keyed_retry_preserves_operator_dependency_edits() {
        let (_root, store) = store();
        let original_upstream = propose(
            &store,
            "retry-original-upstream",
            "Retry original upstream",
            vec![],
        );
        let extra_upstream = propose(
            &store,
            "retry-extra-upstream",
            "Retry extra upstream",
            vec![],
        );
        let action = || PlanTaskAction::Propose {
            board_id: "main".into(),
            title: "Keyed dependent".into(),
            brief: "same instructions".into(),
            task_key: Some("keyed-dependent".into()),
            depends_on: vec![PlanTaskRef::Id(original_upstream)],
            workspace_id: None,
            priority: 0,
            autonomy: "review".into(),
        };
        let first = store.plan_task_action(action(), "operator").unwrap();
        let task_id = first.detail.unwrap().task.id;
        store
            .plan_task_action(
                PlanTaskAction::AddDependencies {
                    task_id,
                    depends_on: vec![PlanTaskRef::Id(extra_upstream)],
                },
                "operator",
            )
            .unwrap();

        let retry = store.plan_task_action(action(), "operator").unwrap();
        assert!(retry.created.is_empty());
        let detail = retry.detail.unwrap();
        assert_eq!(detail.task.id, task_id);
        assert_eq!(
            detail.task.depends_on,
            vec![original_upstream, extra_upstream],
            "a keyed retry must not fight the operator's later additive dependency edit"
        );
    }

    #[test]
    fn cyclic_batch_with_existing_key_rolls_back() {
        let (_root, store) = store();
        let existing = propose(&store, "existing-dependent", "Existing dependent", vec![]);
        let batch = PlanTaskAction::Batch {
            board_id: "main".into(),
            tasks: vec![
                PlanTaskDraft {
                    title: "Existing dependent".into(),
                    brief: String::new(),
                    task_key: Some("existing-dependent".into()),
                    depends_on: vec!["later-foundation".into()],
                    workspace_id: None,
                    priority: 0,
                    autonomy: "review".into(),
                },
                PlanTaskDraft {
                    title: "Later foundation".into(),
                    brief: String::new(),
                    task_key: Some("later-foundation".into()),
                    depends_on: vec!["existing-dependent".into()],
                    workspace_id: None,
                    priority: 0,
                    autonomy: "review".into(),
                },
            ],
        };

        let error = store.plan_task_action(batch, "operator").unwrap_err();
        assert!(error
            .to_string()
            .contains("missing a requested dependency edge"));
        assert!(store
            .plan_tasks_snapshot()
            .unwrap()
            .iter()
            .all(|task| task.task_key.as_deref() != Some("later-foundation")));
        assert!(store
            .plan_task_detail(existing)
            .unwrap()
            .unwrap()
            .task
            .depends_on
            .is_empty());
    }

    #[test]
    fn keyed_retry_preserves_the_operator_autonomy_decision() {
        let (_root, store) = store();
        let action = || PlanTaskAction::Propose {
            board_id: "main".into(),
            title: "Keyed target".into(),
            brief: "same instructions".into(),
            task_key: Some("keyed-target".into()),
            depends_on: vec![],
            workspace_id: None,
            priority: 0,
            autonomy: "review".into(),
        };
        let first = store.plan_task_action(action(), "operator").unwrap();
        let task_id = first.detail.unwrap().task.id;
        store
            .plan_task_action(
                PlanTaskAction::SetAutonomy {
                    task_id,
                    autonomy: "yolo".into(),
                },
                "operator",
            )
            .unwrap();

        let retry = store.plan_task_action(action(), "operator").unwrap();
        assert!(retry.created.is_empty());
        let detail = retry.detail.unwrap();
        assert_eq!(detail.task.id, task_id);
        assert_eq!(
            detail.task.autonomy, "yolo",
            "a keyed retry must not fight the operator's later autonomy decision"
        );
    }

    #[test]
    fn terminal_task_autonomy_cannot_change() {
        let (_root, store) = store();
        let id = propose(&store, "plain", "Plain", vec![]);
        store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: id,
                    state: "rejected".into(),
                    reason: Some("not needed".into()),
                },
                "operator",
            )
            .unwrap();
        assert!(store
            .plan_task_action(
                PlanTaskAction::SetAutonomy {
                    task_id: id,
                    autonomy: "yolo".into(),
                },
                "operator",
            )
            .is_err());
    }
    #[test]
    fn set_dependencies_replaces_edges_atomically_and_records_audit() {
        let (_root, store) = store();
        let first = propose(&store, "dep-first", "First", vec![]);
        let second = propose(&store, "dep-second", "Second", vec![]);
        let dependent = propose(&store, "dependent", "Dependent", vec![]);

        let updated = store
            .plan_task_action(
                PlanTaskAction::SetDependencies {
                    task_id: dependent,
                    depends_on: vec![
                        PlanTaskRef::Id(second),
                        "dep-first".into(),
                        "dep-first".into(),
                    ],
                    expected_depends_on: None,
                },
                "operator",
            )
            .unwrap();
        let detail = updated.detail.unwrap();
        assert_eq!(detail.task.depends_on, vec![first, second]);
        assert_eq!(detail.task.blocked_by, vec![first, second]);
        assert!(!detail.task.ready);
        assert!(detail.events.iter().any(|event| {
            event.kind == "dependencies" && event.body == format!("depends on #{first}, #{second}")
        }));

        let cleared = store
            .plan_task_action(
                PlanTaskAction::SetDependencies {
                    task_id: dependent,
                    depends_on: vec![],
                    expected_depends_on: None,
                },
                "operator",
            )
            .unwrap();
        let detail = cleared.detail.unwrap();
        assert!(detail.task.depends_on.is_empty());
        assert!(detail
            .events
            .iter()
            .any(|event| { event.kind == "dependencies" && event.body == "dependencies cleared" }));
    }

    #[test]
    fn set_dependencies_expected_edges_reject_stale_graph_editor_saves() {
        let (_root, store) = store();
        let first = propose(&store, "cas-first", "First", vec![]);
        let second = propose(&store, "cas-second", "Second", vec![]);
        let dependent = propose(&store, "cas-dependent", "Dependent", vec![]);
        store
            .plan_task_action(
                PlanTaskAction::SetDependencies {
                    task_id: dependent,
                    depends_on: vec![PlanTaskRef::Id(first)],
                    expected_depends_on: None,
                },
                "operator",
            )
            .unwrap();

        let stale = store
            .plan_task_action(
                PlanTaskAction::SetDependencies {
                    task_id: dependent,
                    depends_on: vec![PlanTaskRef::Id(second)],
                    expected_depends_on: Some(vec![]),
                },
                "operator",
            )
            .unwrap_err();
        assert!(stale
            .to_string()
            .contains("dependencies changed while editing"));
        assert_eq!(
            store
                .plan_task_detail(dependent)
                .unwrap()
                .unwrap()
                .task
                .depends_on,
            vec![first],
            "a stale replacement must not clobber the current graph"
        );

        let fresh = store
            .plan_task_action(
                PlanTaskAction::SetDependencies {
                    task_id: dependent,
                    depends_on: vec![PlanTaskRef::Id(second)],
                    expected_depends_on: Some(vec![PlanTaskRef::Id(first)]),
                },
                "operator",
            )
            .unwrap();
        assert_eq!(fresh.detail.unwrap().task.depends_on, vec![second]);
    }

    #[test]
    fn add_dependencies_unions_edges_without_replacing_concurrent_ordering() {
        let (_root, store) = store();
        let first = propose(&store, "add-first", "First", vec![]);
        let second = propose(&store, "add-second", "Second", vec![]);
        let dependent = propose(&store, "add-dependent", "Dependent", vec![]);
        store
            .plan_task_action(
                PlanTaskAction::SetDependencies {
                    task_id: dependent,
                    depends_on: vec![PlanTaskRef::Id(first)],
                    expected_depends_on: None,
                },
                "operator",
            )
            .unwrap();

        let updated = store
            .plan_task_action(
                PlanTaskAction::AddDependencies {
                    task_id: dependent,
                    depends_on: vec![PlanTaskRef::Id(second), PlanTaskRef::Id(second)],
                },
                "operator",
            )
            .unwrap();
        assert_eq!(updated.detail.unwrap().task.depends_on, vec![first, second]);

        let unchanged = store
            .plan_task_action(
                PlanTaskAction::AddDependencies {
                    task_id: dependent,
                    depends_on: vec![PlanTaskRef::Id(second)],
                },
                "operator",
            )
            .unwrap();
        let detail = unchanged.detail.unwrap();
        assert_eq!(detail.task.depends_on, vec![first, second]);
        assert_eq!(
            detail
                .events
                .iter()
                .filter(|event| event.kind == "dependencies")
                .count(),
            2,
            "adding an existing edge must be an idempotent no-op"
        );
    }

    #[test]
    fn set_dependencies_rejects_cycles_without_losing_existing_edges() {
        let (_root, store) = store();
        let first = propose(&store, "cycle-first", "First", vec![]);
        let second = propose(&store, "cycle-second", "Second", vec![]);
        store
            .plan_task_action(
                PlanTaskAction::SetDependencies {
                    task_id: second,
                    depends_on: vec![PlanTaskRef::Id(first)],
                    expected_depends_on: None,
                },
                "operator",
            )
            .unwrap();

        let error = store.plan_task_action(
            PlanTaskAction::SetDependencies {
                task_id: first,
                depends_on: vec![PlanTaskRef::Id(second)],
                expected_depends_on: None,
            },
            "operator",
        );
        assert!(error.is_err(), "the closing edge must be rejected");
        assert!(store
            .plan_task_detail(first)
            .unwrap()
            .unwrap()
            .task
            .depends_on
            .is_empty());
        assert_eq!(
            store
                .plan_task_detail(second)
                .unwrap()
                .unwrap()
                .task
                .depends_on,
            vec![first],
            "a failed replacement must roll back atomically"
        );
    }

    #[test]
    fn set_dependencies_stays_inside_the_task_scope() {
        let (_root, store) = store();
        store
            .workspace_created("ws-scope", "Scoped", "/tmp/repo", Some("main"))
            .unwrap();
        let board_task = propose(&store, "board-task", "Board task", vec![]);
        let workspace_task = store
            .plan_task_action(
                PlanTaskAction::Propose {
                    board_id: "main".into(),
                    title: "Workspace task".into(),
                    brief: String::new(),
                    task_key: Some("workspace-task".into()),
                    depends_on: vec![],
                    workspace_id: Some("ws-scope".into()),
                    priority: 0,
                    autonomy: "review".into(),
                },
                "operator",
            )
            .unwrap()
            .detail
            .unwrap()
            .task
            .id;

        let error = store.plan_task_action(
            PlanTaskAction::SetDependencies {
                task_id: workspace_task,
                depends_on: vec![PlanTaskRef::Id(board_task)],
                expected_depends_on: None,
            },
            "operator",
        );
        assert!(
            error.is_err(),
            "board-local tasks are outside a workspace task scope"
        );
        assert!(store
            .plan_task_detail(workspace_task)
            .unwrap()
            .unwrap()
            .task
            .depends_on
            .is_empty());
    }

    #[test]
    fn dependency_edits_reevaluate_active_autonomy_chains() {
        let (_root, store) = store();
        let added_upstream = propose(&store, "added-upstream", "Added upstream", vec![]);
        let target = propose_with_autonomy(&store, "chain-target", "Chain target", vec![], "yolo");
        assert_eq!(task_state(&store, target), "todo");
        assert_eq!(task_state(&store, added_upstream), "proposed");

        store
            .plan_task_action(
                PlanTaskAction::SetDependencies {
                    task_id: target,
                    depends_on: vec![PlanTaskRef::Id(added_upstream)],
                    expected_depends_on: None,
                },
                "operator",
            )
            .unwrap();

        assert_eq!(
            task_state(&store, added_upstream),
            "todo",
            "new upstream work must inherit the already approved YOLO chain gate"
        );
        assert!(!task_ready(&store, target));
    }

    #[test]
    fn dependency_edits_do_not_reapprove_existing_chain_proposals() {
        let (_root, store) = store();
        let existing_upstream =
            propose(&store, "existing-chain-work", "Existing chain work", vec![]);
        let target = propose_with_autonomy(
            &store,
            "chain-target-preserving-decisions",
            "Chain target",
            vec![PlanTaskRef::Id(existing_upstream)],
            "yolo",
        );
        assert_eq!(task_state(&store, existing_upstream), "todo");
        store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: existing_upstream,
                    state: "proposed".into(),
                    reason: Some("operator wants a manual gate".into()),
                },
                "operator",
            )
            .unwrap();
        let newly_connected = propose(&store, "new-chain-work", "New chain work", vec![]);
        assert_eq!(task_state(&store, newly_connected), "proposed");

        store
            .plan_task_action(
                PlanTaskAction::AddDependencies {
                    task_id: target,
                    depends_on: vec![PlanTaskRef::Id(newly_connected)],
                },
                "operator",
            )
            .unwrap();

        assert_eq!(
            task_state(&store, existing_upstream),
            "proposed",
            "editing another edge must not undo the operator's manual gate"
        );
        assert_eq!(
            task_state(&store, newly_connected),
            "todo",
            "only upstream work newly connected by this edit inherits the chain gate"
        );
    }

    #[test]
    fn late_dependencies_block_finish_and_completion() {
        let (_root, store) = store();
        let upstream = propose(&store, "late-upstream", "Late upstream", vec![]);
        let downstream = propose(&store, "late-downstream", "Late downstream", vec![]);
        for task_id in [upstream, downstream] {
            store
                .plan_task_action(
                    PlanTaskAction::SetState {
                        task_id,
                        state: "todo".into(),
                        reason: None,
                    },
                    "operator",
                )
                .unwrap();
            start_task(&store, task_id);
        }
        store
            .plan_task_action(
                PlanTaskAction::AddDependencies {
                    task_id: downstream,
                    depends_on: vec![PlanTaskRef::Id(upstream)],
                },
                "operator",
            )
            .unwrap();

        let finish_error = store
            .plan_task_action(
                PlanTaskAction::Finish {
                    task_id: downstream,
                    summary: "too early".into(),
                },
                "agent:worker",
            )
            .unwrap_err();
        assert!(finish_error
            .to_string()
            .contains("blocked by unfinished dependencies"));
        assert_eq!(task_state(&store, downstream), "doing");

        store
            .plan_task_action(
                PlanTaskAction::SetDependencies {
                    task_id: downstream,
                    depends_on: vec![],
                    expected_depends_on: None,
                },
                "operator",
            )
            .unwrap();
        finish_task(&store, downstream);
        assert_eq!(task_state(&store, downstream), "review");
        store
            .plan_task_action(
                PlanTaskAction::AddDependencies {
                    task_id: downstream,
                    depends_on: vec![PlanTaskRef::Id(upstream)],
                },
                "operator",
            )
            .unwrap();
        let accept_error = store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: downstream,
                    state: "done".into(),
                    reason: None,
                },
                "operator",
            )
            .unwrap_err();
        assert!(accept_error
            .to_string()
            .contains("blocked by unfinished dependencies"));
        assert_eq!(task_state(&store, downstream), "review");

        finish_task(&store, upstream);
        store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: upstream,
                    state: "done".into(),
                    reason: None,
                },
                "operator",
            )
            .unwrap();
        store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: downstream,
                    state: "done".into(),
                    reason: None,
                },
                "operator",
            )
            .unwrap();
        assert_eq!(task_state(&store, downstream), "done");
    }

    #[test]
    fn image_attachments_copy_bytes_into_the_board_database() {
        let (root, store) = store();
        let task_id = propose(&store, "visual-evidence", "Visual evidence", vec![]);
        let capture = root.path().join("capture.png");
        let png = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3];
        std::fs::write(&capture, png).unwrap();

        let data = store
            .plan_task_action(
                PlanTaskAction::Attach {
                    task_id,
                    kind: "screenshot".into(),
                    title: "capture".into(),
                    path: Some(capture.to_string_lossy().to_string()),
                    text: None,
                    mime: None,
                    data_base64: None,
                },
                "agent:worker",
            )
            .unwrap();
        assert_eq!(data.artifacts.len(), 1);
        let artifact = &data.artifacts[0];
        assert!(artifact.has_blob);
        assert_eq!(artifact.mime.as_deref(), Some("image/png"));
        assert_eq!(
            data.detail.as_ref().unwrap().task.artifact_ids,
            vec![artifact.artifact_id.clone()]
        );

        std::fs::remove_file(&capture).unwrap();
        let (title, mime, bytes) = store
            .artifact_blob(&artifact.artifact_id)
            .unwrap()
            .expect("image bytes survive source cleanup");
        assert_eq!(title, "capture");
        assert_eq!(mime, "image/png");
        assert_eq!(bytes, png.as_slice());
    }

    #[test]
    fn binary_image_attachments_validate_type_and_payload() {
        let (_root, store) = store();
        let task_id = propose(&store, "visual-validation", "Visual validation", vec![]);
        let attach = |kind: &str, mime: Option<String>, data_base64: Option<String>| {
            store.plan_task_action(
                PlanTaskAction::Attach {
                    task_id,
                    kind: kind.into(),
                    title: "evidence".into(),
                    path: None,
                    text: None,
                    mime,
                    data_base64,
                },
                "agent:worker",
            )
        };
        use base64::Engine;
        let png = base64::engine::general_purpose::STANDARD
            .encode([0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
        assert!(attach("note", Some("image/png".into()), Some(png.clone())).is_err());
        assert!(attach(
            "screenshot",
            Some("image/svg+xml".into()),
            Some(png.clone())
        )
        .is_err());
        assert!(attach("screenshot", Some("image/png".into()), Some("!!!".into())).is_err());
        assert!(attach("screenshot", Some("image/png".into()), Some(png)).is_ok());
    }

    #[test]
    fn terminal_task_dependencies_cannot_change() {
        let (_root, store) = store();
        let upstream = propose(&store, "terminal-upstream", "Upstream", vec![]);
        let terminal = propose(&store, "terminal-task", "Terminal", vec![]);
        store
            .plan_task_action(
                PlanTaskAction::SetState {
                    task_id: terminal,
                    state: "rejected".into(),
                    reason: Some("not needed".into()),
                },
                "operator",
            )
            .unwrap();
        assert!(store
            .plan_task_action(
                PlanTaskAction::SetDependencies {
                    task_id: terminal,
                    depends_on: vec![PlanTaskRef::Id(upstream)],
                    expected_depends_on: None,
                },
                "operator",
            )
            .is_err());
    }

    #[test]
    fn startup_release_returns_only_doing_assignments_to_todo() {
        let (_root, store) = store();
        let doing = propose(&store, "release-doing", "Release doing", vec![]);
        let waiting = propose(&store, "release-waiting", "Release waiting", vec![]);
        store
            .agent_spawned(
                "dead-worker",
                "dead-worker",
                "bash",
                ".canvas-worktrees/agent",
                None,
                "supervised",
                Some("main"),
                None,
            )
            .unwrap();
        for task_id in [doing, waiting] {
            store
                .plan_task_action(
                    PlanTaskAction::SetState {
                        task_id,
                        state: "todo".into(),
                        reason: None,
                    },
                    "tester",
                )
                .unwrap();
        }
        store
            .plan_task_action(
                PlanTaskAction::Start {
                    task_id: doing,
                    agent_id: Some("dead-worker".into()),
                },
                "tester",
            )
            .unwrap();

        let moved = store
            .release_plan_tasks_agent("dead-worker", "system", "worker exited during startup")
            .unwrap();
        assert_eq!(moved, vec![(doing, "main".to_string())]);
        let doing_detail = store.plan_task_detail(doing).unwrap().unwrap();
        assert_eq!(doing_detail.task.state, "todo");
        assert!(doing_detail.task.agent_id.is_none());
        assert!(doing_detail.events.iter().any(|event| {
            event.kind == "state" && event.body.contains("worker exited during startup")
        }));
        let waiting_detail = store.plan_task_detail(waiting).unwrap().unwrap();
        assert_eq!(waiting_detail.task.state, "todo");
        assert!(waiting_detail.task.agent_id.is_none());
    }

    #[test]
    fn reassignment_moves_doing_tasks_to_the_replacement_agent() {
        let (_root, store) = store();
        let doing = propose(&store, "doing", "Doing work", vec![]);
        let waiting = propose(&store, "waiting", "Waiting work", vec![]);
        for id in ["old", "new"] {
            store
                .agent_spawned(
                    id,
                    id,
                    "bash",
                    ".canvas-worktrees/agent",
                    None,
                    "supervised",
                    Some("main"),
                    None,
                )
                .unwrap();
        }
        for task_id in [doing, waiting] {
            store
                .plan_task_action(
                    PlanTaskAction::SetState {
                        task_id,
                        state: "todo".into(),
                        reason: None,
                    },
                    "operator",
                )
                .unwrap();
        }
        store
            .plan_task_action(
                PlanTaskAction::Start {
                    task_id: doing,
                    agent_id: Some("old".into()),
                },
                "operator",
            )
            .unwrap();

        let moved = store
            .reassign_plan_tasks_agent("old", "new", "system")
            .unwrap();
        assert_eq!(moved, vec![(doing, "main".to_string())]);
        let doing_detail = store.plan_task_detail(doing).unwrap().unwrap();
        assert_eq!(doing_detail.task.agent_id.as_deref(), Some("new"));
        assert!(doing_detail
            .events
            .iter()
            .any(|event| event.kind == "reassigned" && event.body == "old → new"));
        let waiting_detail = store.plan_task_detail(waiting).unwrap().unwrap();
        assert_eq!(waiting_detail.task.agent_id, None);
    }
}
