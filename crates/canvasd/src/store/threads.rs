//! Durable agent conversation threads.
//!
//! PTY processes and provider session ids are execution details. A thread is
//! keyed to the stable canvas agent identity, so restarting or respawning a
//! process appends to the same conversation instead of minting a new one.

use super::Store;
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;

/// Per-event payload cap. The thread is an audit/conversation spine, not a
/// second terminal scrollback database.
pub const MAX_THREAD_EVENT_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentThread {
    pub thread_id: String,
    pub agent_id: String,
    pub canvas_id: String,
    pub board_id: String,
    pub workspace_id: Option<String>,
    pub worktree: String,
    pub provider: Option<String>,
    pub session_ref: Option<String>,
    pub title: String,
    pub state: String,
    pub origin_thread_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ThreadEvent {
    pub event_id: String,
    pub thread_id: String,
    pub seq: i64,
    pub kind: String,
    pub author: String,
    pub body: String,
    pub request_id: Option<String>,
    pub metadata: Value,
    pub created_at: String,
}

/// Transport-neutral durable event input. Batching drafts through one store
/// call keeps one model turn atomic instead of exposing a half-written turn
/// after a crash.
#[derive(Debug, Clone, PartialEq)]
pub struct ThreadEventDraft {
    pub kind: String,
    pub author: String,
    pub body: String,
    pub request_id: Option<String>,
    pub metadata: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ThreadEventsData {
    pub thread: Option<AgentThread>,
    pub events: Vec<ThreadEvent>,
}

pub fn thread_id_for_agent(agent_id: &str) -> String {
    format!("thread-{agent_id}")
}

fn capped_text(text: impl Into<String>) -> (String, bool) {
    let mut text = text.into();
    while text.ends_with('\r') || text.ends_with('\n') {
        text.pop();
    }
    if text.len() <= MAX_THREAD_EVENT_BYTES {
        return (text, false);
    }
    let mut end = MAX_THREAD_EVENT_BYTES;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    (text, true)
}

pub fn terminal_input_text(bytes: &[u8]) -> (String, bool) {
    let lossless = std::str::from_utf8(bytes).is_ok();
    let (text, truncated) = capped_text(String::from_utf8_lossy(bytes).into_owned());
    (text, truncated || !lossless)
}

fn metadata_value(text: String) -> Value {
    serde_json::from_str(&text).unwrap_or_else(|_| json!({}))
}

fn thread_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AgentThread> {
    Ok(AgentThread {
        thread_id: row.get(0)?,
        agent_id: row.get(1)?,
        canvas_id: row.get(2)?,
        board_id: row.get(3)?,
        workspace_id: row.get(4)?,
        worktree: row.get(5)?,
        provider: row.get(6)?,
        session_ref: row.get(7)?,
        title: row.get(8)?,
        state: row.get(9)?,
        origin_thread_id: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
    })
}

fn event_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ThreadEvent> {
    let metadata: String = row.get(7)?;
    Ok(ThreadEvent {
        event_id: row.get(0)?,
        thread_id: row.get(1)?,
        seq: row.get(2)?,
        kind: row.get(3)?,
        author: row.get(4)?,
        body: row.get(5)?,
        request_id: row.get(6)?,
        metadata: metadata_value(metadata),
        created_at: row.get(8)?,
    })
}

const THREAD_COLUMNS: &str =
    "thread_id, agent_id, canvas_id, board_id, workspace_id, worktree, provider, session_ref, title, state, origin_thread_id, created_at, updated_at";
const EVENT_COLUMNS: &str =
    "event_id, thread_id, seq, kind, author, body, request_id, metadata, created_at";

fn ensure_thread_conn(
    conn: &Connection,
    canvas_id: &str,
    agent_id: &str,
) -> Result<Option<String>> {
    let agent = conn
        .query_row(
            "SELECT a.name, a.command, a.worktree, a.workspace_id, COALESCE(a.board_id, 'main'),
                    s.provider, s.session_id
             FROM agents a
             LEFT JOIN agent_sessions s ON s.agent_id = a.id
             WHERE a.id = ?1",
            [agent_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                ))
            },
        )
        .optional()?;
    let Some((name, command, worktree, workspace_id, board_id, provider, session_ref)) = agent
    else {
        return Ok(None);
    };
    let existing_active: Option<String> = conn
        .query_row(
            "SELECT thread_id FROM agent_threads WHERE agent_id = ?1 AND state = 'active' ORDER BY created_at DESC, thread_id DESC LIMIT 1",
            [agent_id],
            |row| row.get(0),
        )
        .optional()?;
    let thread_id = existing_active.unwrap_or_else(|| thread_id_for_agent(agent_id));
    conn.execute(
        "INSERT OR IGNORE INTO agent_threads
         (thread_id, agent_id, canvas_id, board_id, workspace_id, worktree, provider, session_ref, title, state)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'active')",
        params![
            thread_id,
            agent_id,
            canvas_id,
            board_id,
            workspace_id,
            worktree,
            provider.as_deref().or(Some(command.as_str())),
            session_ref,
            name,
        ],
    )?;
    // Moving an agent must not fork its conversation. Keep location/provider
    // metadata current while leaving title, creation time and origin intact.
    conn.execute(
        "UPDATE agent_threads SET board_id=?2, workspace_id=?3, worktree=?4,
           provider=COALESCE(?5, provider), session_ref=COALESCE(?6, session_ref),
           updated_at=datetime('now')
         WHERE thread_id=?1 AND (
           board_id IS NOT ?2 OR workspace_id IS NOT ?3 OR worktree IS NOT ?4 OR
           (?5 IS NOT NULL AND provider IS NOT ?5) OR (?6 IS NOT NULL AND session_ref IS NOT ?6)
         )",
        params![
            thread_id,
            board_id,
            workspace_id,
            worktree,
            provider,
            session_ref
        ],
    )?;
    Ok(Some(thread_id))
}

fn append_event_tx(
    tx: &Transaction<'_>,
    thread_id: &str,
    kind: &str,
    author: &str,
    body: String,
    request_id: Option<&str>,
    metadata: Value,
) -> Result<ThreadEvent> {
    let (body, truncated) = capped_text(body);
    let mut metadata = metadata;
    if truncated {
        metadata["truncated"] = json!(true);
    }
    let event_id = format!("event-{}", uuid::Uuid::new_v4().simple());
    tx.execute(
        "INSERT INTO thread_events
         (event_id, thread_id, seq, kind, author, body, request_id, metadata)
         VALUES (?1, ?2, COALESCE((SELECT MAX(seq) + 1 FROM thread_events WHERE thread_id = ?2), 1), ?3, ?4, ?5, ?6, ?7)",
        params![
            event_id,
            thread_id,
            kind,
            author,
            body,
            request_id,
            serde_json::to_string(&metadata)?
        ],
    )?;
    let event = tx.query_row(
        &format!("SELECT {EVENT_COLUMNS} FROM thread_events WHERE event_id = ?1"),
        [&event_id],
        event_from_row,
    )?;
    Ok(event)
}

impl Store {
    /// Ensure the stable thread row for an existing agent. Missing rows are
    /// backfilled lazily for databases migrated from before schema v31.
    pub fn ensure_agent_thread(&self, agent_id: &str) -> Result<Option<AgentThread>> {
        let conn = self.conn.lock().unwrap();
        let Some(thread_id) = ensure_thread_conn(&conn, &self.canvas_id, agent_id)? else {
            return Ok(None);
        };
        conn.query_row(
            &format!("SELECT {THREAD_COLUMNS} FROM agent_threads WHERE thread_id = ?1"),
            [&thread_id],
            thread_from_row,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn agent_thread(&self, agent_id: &str) -> Result<Option<AgentThread>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            &format!(
                "SELECT {THREAD_COLUMNS} FROM agent_threads WHERE agent_id = ?1 AND state = 'active' ORDER BY created_at DESC, thread_id DESC LIMIT 1"
            ),
            [agent_id],
            thread_from_row,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn threads_snapshot(&self) -> Result<Vec<AgentThread>> {
        let conn = self.conn.lock().unwrap();
        let mut query = conn.prepare(&format!(
            "SELECT {THREAD_COLUMNS} FROM agent_threads ORDER BY created_at, thread_id"
        ))?;
        let rows = query.query_map([], thread_from_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Close ACP permission requests that were still operator-pending when the
    /// previous daemon process disappeared. Thread events are append-only, so
    /// reconciliation writes an explicit interrupted resolution instead of
    /// rewriting or deleting the original request. Returns the affected agent
    /// ids; callers before client startup can use it only for diagnostics.
    pub fn reconcile_interrupted_acp_permissions(&self) -> Result<Vec<String>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let rows: Vec<(String, String, i64, String, String)> = {
            let mut query = tx.prepare(
                "SELECT e.thread_id, t.agent_id, e.seq, e.body, e.metadata
                 FROM thread_events e
                 JOIN agent_threads t ON t.thread_id = e.thread_id
                 WHERE e.kind = 'approval'
                   AND json_extract(e.metadata, '$.transport') = 'acp'
                 ORDER BY e.thread_id, e.seq",
            )?;
            let rows = query
                .query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };

        // Pair requests with resolutions in thread order. Permission ids are
        // runtime-local and can repeat after a respawn, so a broad EXISTS
        // lookup by id alone could incorrectly close a newer request with an
        // older resolution. Session/tool identity is part of the key whenever
        // the durable row carries it.
        type ApprovalKey = (String, u64, Option<String>, Option<String>);
        let mut pending: HashMap<ApprovalKey, (String, i64, String, Value)> = HashMap::new();
        for (thread_id, agent_id, seq, body, metadata_text) in rows {
            let metadata = metadata_value(metadata_text);
            let Some(permission_id) = metadata.get("permission_id").and_then(Value::as_u64) else {
                continue;
            };
            let session_id = metadata
                .get("session_id")
                .and_then(Value::as_str)
                .map(str::to_string);
            let tool_call_id = metadata
                .get("tool_call_id")
                .and_then(Value::as_str)
                .map(str::to_string);
            let key = (thread_id.clone(), permission_id, session_id, tool_call_id);
            match metadata.get("state").and_then(Value::as_str) {
                Some("requested") => {
                    pending.insert(key, (agent_id, seq, body, metadata));
                }
                Some("resolved") => {
                    pending.remove(&key);
                }
                _ => {}
            }
        }

        let mut unresolved = pending.into_iter().collect::<Vec<_>>();
        unresolved.sort_by_key(|(_, (_, seq, _, _))| *seq);
        let mut affected = Vec::new();
        for ((thread_id, _, _, _), (agent_id, _, body, request_metadata)) in unresolved {
            let permission_id = request_metadata["permission_id"]
                .as_u64()
                .expect("pending reconciliation rows carry numeric permission ids");
            let mut resolution = serde_json::json!({
                "transport": "acp",
                "state": "resolved",
                "permission_id": permission_id,
                "decision": "interrupted",
                "interrupted_by": "daemon_restart",
            });
            if let Some(object) = resolution.as_object_mut() {
                if let Some(session_id) = request_metadata.get("session_id").and_then(Value::as_str)
                {
                    object.insert(
                        "session_id".to_string(),
                        Value::String(session_id.to_string()),
                    );
                }
                if let Some(tool_call_id) =
                    request_metadata.get("tool_call_id").and_then(Value::as_str)
                {
                    object.insert(
                        "tool_call_id".to_string(),
                        Value::String(tool_call_id.to_string()),
                    );
                }
            }
            append_event_tx(
                &tx, &thread_id, "approval", "system", body, None, resolution,
            )?;
            if !affected.contains(&agent_id) {
                affected.push(agent_id);
            }
        }
        tx.commit()?;
        Ok(affected)
    }

    /// Append durable events atomically. Returns None when the agent identity
    /// no longer exists; threads never invent rows for arbitrary ids.
    pub fn append_thread_events(
        &self,
        agent_id: &str,
        drafts: &[ThreadEventDraft],
    ) -> Result<Option<Vec<ThreadEvent>>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let Some(thread_id) = ensure_thread_conn(&tx, &self.canvas_id, agent_id)? else {
            return Ok(None);
        };
        let mut events = Vec::with_capacity(drafts.len());
        for draft in drafts {
            events.push(append_event_tx(
                &tx,
                &thread_id,
                &draft.kind,
                &draft.author,
                draft.body.clone(),
                draft.request_id.as_deref(),
                draft.metadata.clone(),
            )?);
        }
        tx.commit()?;
        Ok(Some(events))
    }

    /// Append one durable event. Returns None when the agent identity no
    /// longer exists; threads never invent rows for arbitrary ids.
    pub fn append_thread_event(
        &self,
        agent_id: &str,
        kind: &str,
        author: &str,
        body: impl Into<String>,
        request_id: Option<&str>,
        metadata: Value,
    ) -> Result<Option<ThreadEvent>> {
        let draft = ThreadEventDraft {
            kind: kind.to_string(),
            author: author.to_string(),
            body: body.into(),
            request_id: request_id.map(str::to_string),
            metadata,
        };
        Ok(self
            .append_thread_events(agent_id, std::slice::from_ref(&draft))?
            .and_then(|events| events.into_iter().next()))
    }

    /// Finalize the coordinator receipt and record the corresponding thread
    /// events in one SQLite transaction. A crash cannot persist a delivery
    /// receipt while losing the operator-input half of the conversation spine.
    pub fn finish_coordinator_input_with_thread(
        &self,
        agent_id: &str,
        request_id: &str,
        input_bytes: &[u8],
        status: &str,
        message: Option<&str>,
        input_mode: &str,
    ) -> Result<Vec<ThreadEvent>> {
        anyhow::ensure!(
            matches!(status, "written" | "held" | "denied" | "rejected"),
            "invalid coordinator input outcome"
        );
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let updated = tx.execute(
            "UPDATE coordinator_input_receipts SET status = ?2
             WHERE request_id = ?1 AND status = 'pending'",
            (request_id, status),
        )?;
        if updated == 0 {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM coordinator_input_receipts WHERE request_id = ?1)",
                [request_id],
                |row| row.get(0),
            )?;
            anyhow::ensure!(exists, "coordinator input was not reserved");
            tx.commit()?;
            return Ok(Vec::new());
        }
        let Some(thread_id) = ensure_thread_conn(&tx, &self.canvas_id, agent_id)? else {
            anyhow::bail!("conversation agent no longer exists");
        };
        let (text, lossy) = terminal_input_text(input_bytes);
        let mut events = Vec::new();
        if !text.is_empty() {
            events.push(append_event_tx(
                &tx,
                &thread_id,
                "operator_input",
                "operator",
                text,
                Some(request_id),
                json!({ "transport": "coordinator", "input_mode": input_mode, "lossy": lossy }),
            )?);
        }
        events.push(append_event_tx(
            &tx,
            &thread_id,
            "delivery_receipt",
            "canvas",
            message.unwrap_or_default().to_string(),
            Some(request_id),
            json!({ "status": status, "input_mode": input_mode }),
        )?);
        tx.commit()?;
        Ok(events)
    }

    /// Start an intentional conversation bifurcation for the same durable
    /// canvas agent. Respawn/resume must continue the active thread; only an
    /// explicit fresh provider session calls this fork operation.
    pub fn fork_agent_thread(&self, agent_id: &str) -> Result<Option<AgentThread>> {
        let Some(origin) = self.ensure_agent_thread(agent_id)? else {
            return Ok(None);
        };
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE agent_threads SET state='archived', updated_at=datetime('now') WHERE thread_id=?1",
            [&origin.thread_id],
        )?;
        let thread_id = format!("thread-{}", uuid::Uuid::new_v4().simple());
        tx.execute(
            "INSERT INTO agent_threads
             (thread_id, agent_id, canvas_id, board_id, workspace_id, worktree, provider, session_ref, title, state, origin_thread_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8, 'active', ?9)",
            params![
                thread_id,
                origin.agent_id,
                origin.canvas_id,
                origin.board_id,
                origin.workspace_id,
                origin.worktree,
                origin.provider,
                origin.title,
                origin.thread_id,
            ],
        )?;
        let thread = tx.query_row(
            &format!("SELECT {THREAD_COLUMNS} FROM agent_threads WHERE thread_id = ?1"),
            [&thread_id],
            thread_from_row,
        )?;
        tx.commit()?;
        Ok(Some(thread))
    }

    /// Record the source thread for a fork created as a separate durable
    /// agent. Unlike `fork_agent_thread`, this does not archive or replace the
    /// target thread; it only fills provenance once.
    pub fn mark_agent_thread_origin(
        &self,
        agent_id: &str,
        origin_thread_id: &str,
    ) -> Result<Option<AgentThread>> {
        anyhow::ensure!(
            !origin_thread_id.is_empty() && origin_thread_id.len() <= 160,
            "invalid origin thread id"
        );
        let Some(thread) = self.ensure_agent_thread(agent_id)? else {
            return Ok(None);
        };
        let conn = self.conn.lock().unwrap();
        let origin_exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_threads WHERE thread_id = ?1)",
            [origin_thread_id],
            |row| row.get(0),
        )?;
        anyhow::ensure!(origin_exists, "origin conversation thread does not exist");
        conn.execute(
            "UPDATE agent_threads SET origin_thread_id=?2, updated_at=datetime('now')
             WHERE thread_id=?1 AND origin_thread_id IS NULL",
            params![thread.thread_id.clone(), origin_thread_id],
        )?;
        conn.query_row(
            &format!("SELECT {THREAD_COLUMNS} FROM agent_threads WHERE thread_id = ?1"),
            [&thread.thread_id],
            thread_from_row,
        )
        .optional()
        .map_err(Into::into)
    }

    /// Explicitly clear every conversation event belonging to this durable
    /// agent, including archived fresh-session bifurcations. Thread identity
    /// and metadata survive; retention is otherwise unlimited and automatic
    /// deletion is deliberately absent.
    pub fn clear_thread_events(&self, agent_id: &str) -> Result<Option<u64>> {
        let conn = self.conn.lock().unwrap();
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_threads WHERE agent_id = ?1)",
            [agent_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Ok(None);
        }
        let deleted = conn.execute(
            "DELETE FROM thread_events WHERE thread_id IN (SELECT thread_id FROM agent_threads WHERE agent_id = ?1)",
            [agent_id],
        )? as u64;
        conn.execute(
            "UPDATE agent_threads SET updated_at=datetime('now') WHERE agent_id=?1",
            [agent_id],
        )?;
        Ok(Some(deleted))
    }

    pub fn thread_events(
        &self,
        agent_id: &str,
        after_seq: Option<i64>,
        limit: usize,
    ) -> Result<ThreadEventsData> {
        let thread = match self.agent_thread(agent_id)? {
            Some(thread) => Some(thread),
            None => self.ensure_agent_thread(agent_id)?,
        };
        let Some(thread) = thread else {
            return Ok(ThreadEventsData {
                thread: None,
                events: Vec::new(),
            });
        };
        self.thread_events_for_thread(&thread.thread_id, after_seq, limit)
    }

    /// Resolve the active thread or validate that an explicit archived thread
    /// belongs to the requested agent before paging it.
    pub fn thread_events_scoped(
        &self,
        agent_id: &str,
        thread_id: Option<&str>,
        after_seq: Option<i64>,
        limit: usize,
    ) -> Result<ThreadEventsData> {
        if let Some(thread_id) = thread_id {
            let data = self.thread_events_for_thread(thread_id, after_seq, limit)?;
            if data
                .thread
                .as_ref()
                .is_some_and(|thread| thread.agent_id != agent_id)
            {
                anyhow::bail!("conversation thread does not belong to this agent");
            }
            return Ok(data);
        }
        self.thread_events(agent_id, after_seq, limit)
    }

    /// Resolve the active thread or validate an explicit bifurcation, then
    /// return the newest events in ascending display order. Live views need the
    /// tail, not the first page of a long conversation.
    pub fn thread_events_tail_scoped(
        &self,
        agent_id: &str,
        thread_id: Option<&str>,
        limit: usize,
    ) -> Result<ThreadEventsData> {
        self.thread_events_tail_before_scoped(agent_id, thread_id, None, limit)
    }

    /// Tail read bounded by an immutable durable sequence cutoff. Fork seeds use
    /// this so an operator-selected checkpoint cannot silently absorb messages
    /// appended after the dialog was opened.
    pub fn thread_events_tail_before_scoped(
        &self,
        agent_id: &str,
        thread_id: Option<&str>,
        before_seq: Option<i64>,
        limit: usize,
    ) -> Result<ThreadEventsData> {
        if let Some(thread_id) = thread_id {
            let data = self.thread_events_for_thread_tail_before(thread_id, before_seq, limit)?;
            if data
                .thread
                .as_ref()
                .is_some_and(|thread| thread.agent_id != agent_id)
            {
                anyhow::bail!("conversation thread does not belong to this agent");
            }
            return Ok(data);
        }
        let thread = match self.agent_thread(agent_id)? {
            Some(thread) => Some(thread),
            None => self.ensure_agent_thread(agent_id)?,
        };
        let Some(thread) = thread else {
            return Ok(ThreadEventsData {
                thread: None,
                events: Vec::new(),
            });
        };
        self.thread_events_for_thread_tail_before(&thread.thread_id, before_seq, limit)
    }

    /// Whether the active thread contains a completed model turn. Exact
    /// provider operations need an existence proof, not a bounded display tail
    /// where later noise could push the turn boundary out of view.
    pub fn thread_has_model_message_scoped(&self, agent_id: &str) -> Result<bool> {
        let Some(thread) = self.agent_thread(agent_id)? else {
            return Ok(false);
        };
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM thread_events WHERE thread_id = ?1 AND kind = 'model_message')",
            [&thread.thread_id],
            |row| row.get(0),
        )
        .map_err(Into::into)
    }

    /// Whether durable operator/model conversation exists at or after a
    /// sequence boundary. This is an existence check over the whole active
    /// thread; using a small display tail here can miss older conversation
    /// after many receipt/tool/status rows.
    pub fn thread_has_conversation_event_at_or_after_scoped(
        &self,
        agent_id: &str,
        seq: i64,
    ) -> Result<bool> {
        let Some(thread) = self.agent_thread(agent_id)? else {
            return Ok(false);
        };
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM thread_events WHERE thread_id = ?1 AND seq >= ?2 AND kind IN ('operator_input', 'model_message'))",
            params![thread.thread_id, seq],
            |row| row.get(0),
        )
        .map_err(Into::into)
    }

    /// Resolve a durable operator/model event in the agent's active thread.
    /// Fork checkpoints use the event identity rather than a bare sequence so
    /// a fresh replacement thread cannot coincidentally satisfy an old cutoff.
    pub fn thread_conversation_event_scoped(
        &self,
        agent_id: &str,
        event_id: &str,
    ) -> Result<Option<ThreadEvent>> {
        let Some(thread) = self.agent_thread(agent_id)? else {
            return Ok(None);
        };
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            &format!(
                "SELECT {EVENT_COLUMNS} FROM thread_events WHERE thread_id = ?1 AND event_id = ?2 AND kind IN ('operator_input', 'model_message')"
            ),
            params![thread.thread_id, event_id],
            event_from_row,
        )
        .optional()
        .map_err(Into::into)
    }

    /// Page one explicit thread, including archived bifurcation origins.
    pub fn thread_events_for_thread(
        &self,
        thread_id: &str,
        after_seq: Option<i64>,
        limit: usize,
    ) -> Result<ThreadEventsData> {
        self.thread_events_for_thread_impl(thread_id, after_seq, None, limit, false)
    }

    /// Newest page of one explicit thread in ascending display order.
    pub fn thread_events_for_thread_tail(
        &self,
        thread_id: &str,
        limit: usize,
    ) -> Result<ThreadEventsData> {
        self.thread_events_for_thread_tail_before(thread_id, None, limit)
    }

    /// Newest page before an immutable durable sequence cutoff.
    pub fn thread_events_for_thread_tail_before(
        &self,
        thread_id: &str,
        before_seq: Option<i64>,
        limit: usize,
    ) -> Result<ThreadEventsData> {
        self.thread_events_for_thread_impl(thread_id, None, before_seq, limit, true)
    }

    fn thread_events_for_thread_impl(
        &self,
        thread_id: &str,
        after_seq: Option<i64>,
        before_seq: Option<i64>,
        limit: usize,
        tail: bool,
    ) -> Result<ThreadEventsData> {
        let conn = self.conn.lock().unwrap();
        let thread = conn
            .query_row(
                &format!("SELECT {THREAD_COLUMNS} FROM agent_threads WHERE thread_id = ?1"),
                [thread_id],
                thread_from_row,
            )
            .optional()?;
        let Some(thread) = thread else {
            return Ok(ThreadEventsData {
                thread: None,
                events: Vec::new(),
            });
        };
        let events = if tail {
            let mut query = conn.prepare(&format!(
                "SELECT {EVENT_COLUMNS} FROM thread_events
                 WHERE thread_id = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3"
            ))?;
            let rows = query.query_map(
                params![
                    thread.thread_id.clone(),
                    before_seq.unwrap_or(i64::MAX),
                    limit.clamp(1, 500) as i64
                ],
                event_from_row,
            )?;
            let mut events = rows.collect::<rusqlite::Result<Vec<_>>>()?;
            events.reverse();
            events
        } else {
            let mut query = conn.prepare(&format!(
                "SELECT {EVENT_COLUMNS} FROM thread_events
                 WHERE thread_id = ?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3"
            ))?;
            let rows = query.query_map(
                params![
                    thread.thread_id.clone(),
                    after_seq.unwrap_or(0),
                    limit.clamp(1, 500) as i64
                ],
                event_from_row,
            )?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        Ok(ThreadEventsData {
            thread: Some(thread),
            events,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;

    fn store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".canvas")).unwrap();
        let store = Store::open(&dir.path().join(".canvas")).unwrap();
        (dir, store)
    }

    #[test]
    fn thread_events_survive_reopen_without_pid() {
        let (dir, store) = store();
        store
            .agent_spawned(
                "agent-1",
                "Agent",
                "bash",
                ".canvas-worktrees/agent-1",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        store
            .reserve_coordinator_input("req-1", "agent-1", "main")
            .unwrap();
        store
            .finish_coordinator_input_with_thread(
                "agent-1",
                "req-1",
                b"hello durable thread\r",
                "written",
                None,
                "terminal_pty",
            )
            .unwrap();
        drop(store);
        let reopened = Store::open(&dir.path().join(".canvas")).unwrap();
        let data = reopened.thread_events("agent-1", None, 100).unwrap();
        let thread = data.thread.unwrap();
        assert_eq!(thread.thread_id, "thread-agent-1");
        assert_eq!(thread.provider.as_deref(), Some("bash"));
        assert_eq!(data.events.len(), 2);
        assert_eq!(data.events[0].kind, "operator_input");
        assert_eq!(data.events[0].body, "hello durable thread");
        assert_eq!(data.events[0].seq, 1);
        assert_eq!(data.events[1].kind, "delivery_receipt");
        assert_eq!(data.events[1].request_id.as_deref(), Some("req-1"));
        assert_eq!(data.events[1].seq, 2);

        assert_eq!(reopened.clear_thread_events("agent-1").unwrap(), Some(2));
        let cleared = reopened.thread_events("agent-1", None, 100).unwrap();
        assert!(
            cleared.thread.is_some(),
            "clearing events must preserve thread identity"
        );
        assert!(cleared.events.is_empty());
    }

    #[test]
    fn batched_thread_events_preserve_order_in_one_store_call() {
        let (_dir, store) = store();
        store
            .agent_spawned(
                "agent-batch",
                "Agent",
                "bash",
                ".canvas-worktrees/agent-batch",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        let drafts = vec![
            ThreadEventDraft {
                kind: "model_message".to_string(),
                author: "agent".to_string(),
                body: "complete answer".to_string(),
                request_id: Some("req-turn".to_string()),
                metadata: json!({"transport":"acp"}),
            },
            ThreadEventDraft {
                kind: "tool_call".to_string(),
                author: "agent".to_string(),
                body: "Read file".to_string(),
                request_id: Some("req-turn".to_string()),
                metadata: json!({"transport":"acp","tool_call_id":"tool-1"}),
            },
        ];
        let events = store
            .append_thread_events("agent-batch", &drafts)
            .unwrap()
            .unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].seq, 1);
        assert_eq!(events[1].seq, 2);
        assert_eq!(events[0].kind, "model_message");
        assert_eq!(events[1].request_id.as_deref(), Some("req-turn"));
        let stored = store.thread_events("agent-batch", None, 10).unwrap().events;
        assert_eq!(stored.len(), 2);
        assert_eq!(stored[0].body, "complete answer");
        assert_eq!(stored[1].metadata["tool_call_id"], json!("tool-1"));
        assert!(store
            .append_thread_events("missing-agent", &drafts)
            .unwrap()
            .is_none());
    }

    #[test]
    fn reconciliation_closes_only_unresolved_acp_permission_requests() {
        let (_dir, store) = store();
        for agent in ["agent-acp-a", "agent-acp-b", "agent-terminal"] {
            store
                .agent_spawned(
                    agent,
                    agent,
                    "bash",
                    ".canvas-worktrees/x",
                    None,
                    "supervised",
                    None,
                    None,
                )
                .unwrap();
        }
        store
            .append_thread_event(
                "agent-acp-a",
                "approval",
                "agent",
                "Already resolved",
                None,
                json!({
                    "transport":"acp",
                    "state":"requested",
                    "permission_id":1,
                    "session_id":"session-old",
                    "tool_call_id":"tool-old"
                }),
            )
            .unwrap();
        store
            .append_thread_event(
                "agent-acp-a",
                "approval",
                "operator",
                "Already resolved",
                None,
                json!({
                    "transport":"acp",
                    "state":"resolved",
                    "permission_id":1,
                    "session_id":"session-old",
                    "tool_call_id":"tool-old",
                    "decision":"selected:allow_once:allow"
                }),
            )
            .unwrap();
        // Permission ids are runtime-local and may repeat after a respawn. An
        // earlier resolution must not close this newer same-id request.
        store
            .append_thread_event(
                "agent-acp-a",
                "approval",
                "agent",
                "Run cleanup",
                None,
                json!({
                    "transport":"acp",
                    "state":"requested",
                    "permission_id":1,
                    "session_id":"session-a",
                    "tool_call_id":"tool-a",
                    "options":[{"option_id":"allow","name":"Allow once","kind":"allow_once"}]
                }),
            )
            .unwrap();
        store
            .append_thread_event(
                "agent-terminal",
                "approval",
                "agent",
                "terminal input",
                None,
                json!({"transport":"terminal","state":"requested","permission_id":9}),
            )
            .unwrap();

        let affected = store.reconcile_interrupted_acp_permissions().unwrap();
        assert_eq!(affected, vec!["agent-acp-a".to_string()]);
        let events = store.thread_events("agent-acp-a", None, 20).unwrap().events;
        let interrupted = events
            .iter()
            .find(|event| {
                event.metadata["state"] == json!("resolved")
                    && event.metadata["decision"] == json!("interrupted")
            })
            .expect("interrupted ACP approval resolution");
        assert_eq!(interrupted.body, "Run cleanup");
        assert_eq!(interrupted.author, "system");
        assert_eq!(interrupted.metadata["permission_id"], json!(1));
        assert_eq!(interrupted.metadata["session_id"], json!("session-a"));
        assert_eq!(interrupted.metadata["tool_call_id"], json!("tool-a"));
        assert_eq!(
            interrupted.metadata["interrupted_by"],
            json!("daemon_restart")
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| event.metadata["decision"] == json!("interrupted"))
                .count(),
            1,
            "an already-resolved permission must not gain a second resolution"
        );
        assert!(store
            .reconcile_interrupted_acp_permissions()
            .unwrap()
            .is_empty());
        let terminal_events = store
            .thread_events("agent-terminal", None, 20)
            .unwrap()
            .events;
        assert_eq!(terminal_events.len(), 1);
    }

    #[test]
    fn fresh_conversations_fork_without_losing_origin() {
        let (_dir, store) = store();
        store
            .agent_spawned(
                "agent-fork",
                "Agent",
                "claude",
                ".canvas-worktrees/agent-fork",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        let original = store.ensure_agent_thread("agent-fork").unwrap().unwrap();
        store
            .append_thread_event(
                "agent-fork",
                "operator_input",
                "operator",
                "before fork",
                None,
                json!({}),
            )
            .unwrap();
        let forked = store.fork_agent_thread("agent-fork").unwrap().unwrap();
        assert_ne!(forked.thread_id, original.thread_id);
        assert_eq!(
            forked.origin_thread_id.as_deref(),
            Some(original.thread_id.as_str())
        );
        assert_eq!(
            store.agent_thread("agent-fork").unwrap().unwrap().thread_id,
            forked.thread_id
        );
        store
            .append_thread_event(
                "agent-fork",
                "operator_input",
                "operator",
                "after fork",
                None,
                json!({}),
            )
            .unwrap();
        let events = store.thread_events("agent-fork", None, 20).unwrap().events;
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].body, "after fork");
        let archived = store
            .thread_events_scoped("agent-fork", Some(&original.thread_id), None, 20)
            .unwrap();
        assert_eq!(archived.events.len(), 1);
        assert_eq!(archived.events[0].body, "before fork");
        assert!(store
            .thread_events_scoped("other-agent", Some(&original.thread_id), None, 20)
            .is_err());
        assert_eq!(store.clear_thread_events("agent-fork").unwrap(), Some(2));
        assert!(store
            .thread_events_scoped("agent-fork", Some(&original.thread_id), None, 20)
            .unwrap()
            .events
            .is_empty());
        assert!(store
            .thread_events("agent-fork", None, 20)
            .unwrap()
            .events
            .is_empty());
    }

    #[test]
    fn events_are_isolated_between_agents_and_page_by_sequence() {
        let (_dir, store) = store();
        for agent in ["agent-a", "agent-b"] {
            store
                .agent_spawned(
                    agent,
                    agent,
                    "bash",
                    ".canvas-worktrees/x",
                    None,
                    "supervised",
                    None,
                    None,
                )
                .unwrap();
            store
                .append_thread_event(
                    agent,
                    "operator_input",
                    "operator",
                    format!("hello {agent}"),
                    None,
                    json!({}),
                )
                .unwrap();
        }
        let a = store.thread_events("agent-a", None, 20).unwrap();
        let b = store.thread_events("agent-b", None, 20).unwrap();
        assert_eq!(a.events.len(), 1);
        assert_eq!(b.events.len(), 1);
        assert_eq!(a.events[0].body, "hello agent-a");
        assert_eq!(b.events[0].body, "hello agent-b");
        assert!(store
            .thread_events("agent-a", Some(1), 20)
            .unwrap()
            .events
            .is_empty());
    }

    #[test]
    fn tail_reads_return_the_newest_page_in_display_order() {
        let (_dir, store) = store();
        store
            .agent_spawned(
                "agent-tail",
                "Agent",
                "bash",
                ".canvas-worktrees/agent-tail",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        for index in 1..=5 {
            store
                .append_thread_event(
                    "agent-tail",
                    "operator_input",
                    "operator",
                    format!("message {index}"),
                    None,
                    json!({}),
                )
                .unwrap();
        }
        let forward = store.thread_events("agent-tail", None, 2).unwrap();
        assert_eq!(forward.events[0].body, "message 1");
        let tail = store
            .thread_events_tail_scoped("agent-tail", None, 2)
            .unwrap();
        assert_eq!(tail.events.len(), 2);
        assert_eq!(tail.events[0].body, "message 4");
        assert_eq!(tail.events[1].body, "message 5");
        assert!(tail.events[0].seq < tail.events[1].seq);
        let cutoff = tail.events[0].seq;
        let before = store
            .thread_events_tail_before_scoped("agent-tail", None, Some(cutoff), 2)
            .unwrap();
        assert_eq!(before.events.len(), 2);
        assert_eq!(before.events[0].body, "message 2");
        assert_eq!(before.events[1].body, "message 3");
        assert!(before.events.iter().all(|event| event.seq < cutoff));
    }

    #[test]
    fn conversation_existence_checks_are_not_bounded_by_tail_noise() {
        let (_dir, store) = store();
        store
            .agent_spawned(
                "agent-exact",
                "Agent",
                "bash",
                ".canvas-worktrees/agent-exact",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        store
            .append_thread_event(
                "agent-exact",
                "operator_input",
                "operator",
                "question",
                None,
                json!({}),
            )
            .unwrap();
        store
            .append_thread_event(
                "agent-exact",
                "model_message",
                "agent",
                "answer",
                None,
                json!({}),
            )
            .unwrap();
        for index in 0..150 {
            store
                .append_thread_event(
                    "agent-exact",
                    "turn_status",
                    "system",
                    format!("noise {index}"),
                    None,
                    json!({}),
                )
                .unwrap();
        }

        assert!(store
            .thread_has_model_message_scoped("agent-exact")
            .unwrap());
        assert!(store
            .thread_has_conversation_event_at_or_after_scoped("agent-exact", 2)
            .unwrap());
        assert!(!store
            .thread_has_conversation_event_at_or_after_scoped("agent-exact", 3)
            .unwrap());
    }

    #[test]
    fn empty_or_missing_agents_do_not_invent_threads() {
        let (_dir, store) = store();
        assert!(store.ensure_agent_thread("missing").unwrap().is_none());
        assert!(store
            .thread_events("missing", None, 10)
            .unwrap()
            .events
            .is_empty());
    }

    #[test]
    fn terminal_input_caps_large_payloads() {
        let input = vec![b'x'; MAX_THREAD_EVENT_BYTES + 10];
        let (text, truncated) = terminal_input_text(&input);
        assert!(truncated);
        assert_eq!(text.len(), MAX_THREAD_EVENT_BYTES);
    }
}
