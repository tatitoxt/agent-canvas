//! Projection of structured ACP session updates into durable thread events.
//!
//! The runtime emits transport updates; this module owns the conversation
//! interpretation behind a small interface (`apply` + `finish`). It aggregates
//! streamed text into complete messages, keeps one current state per tool call,
//! bounds malformed or hostile flood volume, and never treats user echoes or
//! process output as model output.

use crate::store::threads::ThreadEventDraft;
use agent_client_protocol::v1::schema::{
    ContentBlock, ContentChunk, SessionUpdate, ToolCall, ToolCallContent, ToolCallUpdate,
};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::borrow::Cow;

const MAX_STREAM_TEXT_BYTES: usize = 16 * 1024;
const MAX_STREAMS_PER_KIND: usize = 32;
const MAX_TOOL_CALLS_PER_TURN: usize = 64;
const MAX_TOOL_PREVIEW_BYTES: usize = 2 * 1024;
const MAX_TOOL_LOCATIONS: usize = 8;
const MAX_LABEL_BYTES: usize = 512;
const MAX_PATH_BYTES: usize = 1024;
const MAX_STATUS_TEXT_BYTES: usize = 1024;
const MAX_CONTENT_LABEL_BYTES: usize = 256;

/// One durable event ready to append to the SQLite thread spine. Correlation
/// to a coordinator request is deliberately left to the control-plane caller.
#[derive(Debug, Clone, PartialEq)]
pub struct AcpDurableEventDraft {
    pub kind: &'static str,
    pub author: &'static str,
    pub body: String,
    pub metadata: Value,
}

impl AcpDurableEventDraft {
    /// Convert into the store draft while making request correlation an
    /// explicit control-plane decision. Passing None is valid for provider
    /// activity that cannot be correlated, but it is never implicit.
    pub fn into_thread_draft(self, request_id: Option<&str>) -> ThreadEventDraft {
        ThreadEventDraft {
            kind: self.kind.to_string(),
            author: self.author.to_string(),
            body: self.body,
            request_id: request_id.map(str::to_string),
            metadata: self.metadata,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TurnItem {
    Message(usize),
    Thought(usize),
    Tool(usize),
}

#[derive(Debug, Clone)]
struct StreamedText {
    message_id: Option<String>,
    text: String,
    truncated: bool,
}

#[derive(Debug, Clone)]
struct ToolCallProjection {
    id: String,
    title: String,
    name: Option<String>,
    kind: String,
    status: String,
    preview: String,
    preview_truncated: bool,
    locations: Vec<Value>,
    omitted_locations: usize,
    synthetic_from_update: bool,
    labels_truncated: bool,
    location_labels_truncated: bool,
}

/// Current-turn projection. A new projection is created for each operator
/// prompt; replayed `session/load` history belongs in `replay_only`, whose
/// finish deliberately produces no durable drafts.
#[derive(Debug, Default)]
pub struct AcpTurnProjection {
    order: Vec<TurnItem>,
    messages: Vec<StreamedText>,
    thoughts: Vec<StreamedText>,
    tools: Vec<ToolCallProjection>,
    dropped_message_streams: usize,
    dropped_thought_streams: usize,
    dropped_tool_calls: usize,
    replay_only: bool,
}

impl AcpTurnProjection {
    pub fn new() -> Self {
        Self::default()
    }

    /// Projection for `session/load` replay. It accepts the same updates so a
    /// caller can validate/tolerate replay shape, but finishing it never
    /// produces durable drafts: Canvas already owns restored thread history.
    pub fn replay_only() -> Self {
        Self {
            replay_only: true,
            ..Self::default()
        }
    }

    pub fn apply(&mut self, update: &SessionUpdate) {
        match update {
            SessionUpdate::UserMessageChunk(_) => {
                // Operator input is already durable through the control-plane
                // receipt path. ACP's echo must not become a second user row.
            }
            SessionUpdate::AgentMessageChunk(chunk) => {
                match append_stream(&mut self.messages, chunk, MAX_STREAMS_PER_KIND) {
                    StreamAppend::Inserted(index) => self.order.push(TurnItem::Message(index)),
                    StreamAppend::Existing => {}
                    StreamAppend::Dropped => self.dropped_message_streams += 1,
                }
            }
            SessionUpdate::AgentThoughtChunk(chunk) => {
                match append_stream(&mut self.thoughts, chunk, MAX_STREAMS_PER_KIND) {
                    StreamAppend::Inserted(index) => self.order.push(TurnItem::Thought(index)),
                    StreamAppend::Existing => {}
                    StreamAppend::Dropped => self.dropped_thought_streams += 1,
                }
            }
            SessionUpdate::ToolCall(call) => {
                self.dropped_tool_calls += usize::from(self.apply_full_tool_call(call));
            }
            SessionUpdate::ToolCallUpdate(update) => {
                self.dropped_tool_calls += usize::from(self.apply_tool_call_update(update));
            }
            _ => {}
        }
    }

    /// Finish the turn and return complete durable events in approximate
    /// first-visible order. Normal end-of-turn metadata is omitted when it
    /// would only duplicate a complete model reply.
    pub fn finish(
        self,
        stop_reason: Option<&str>,
        error: Option<&str>,
    ) -> Vec<AcpDurableEventDraft> {
        if self.replay_only {
            return Vec::new();
        }
        let mut events = Vec::new();
        let mut visible_messages = 0usize;
        for item in &self.order {
            match *item {
                TurnItem::Message(index) => {
                    let Some(stream) = self.messages.get(index) else {
                        continue;
                    };
                    if stream.text.trim().is_empty() {
                        continue;
                    }
                    visible_messages += 1;
                    events.push(AcpDurableEventDraft {
                        kind: "model_message",
                        author: "agent",
                        body: stream.text.clone(),
                        metadata: stream_metadata(stream),
                    });
                }
                TurnItem::Thought(index) => {
                    let Some(stream) = self.thoughts.get(index) else {
                        continue;
                    };
                    if stream.text.trim().is_empty() {
                        continue;
                    }
                    let mut metadata = stream_metadata(stream);
                    metadata["visibility"] = json!("collapsed");
                    events.push(AcpDurableEventDraft {
                        kind: "model_thought",
                        author: "agent",
                        body: stream.text.clone(),
                        metadata,
                    });
                }
                TurnItem::Tool(index) => {
                    let Some(tool) = self.tools.get(index) else {
                        continue;
                    };
                    events.push(tool_event(tool));
                }
            }
        }

        let (stop_reason, stop_reason_truncated) = match stop_reason {
            Some(reason) => {
                let (reason, truncated) = bounded_label(reason, MAX_STATUS_TEXT_BYTES);
                (Some(reason), truncated)
            }
            None => (None, false),
        };
        let (error, error_truncated) = match error {
            Some(message) => {
                let (message, truncated) = bounded_label(message, MAX_STATUS_TEXT_BYTES);
                (Some(message), truncated)
            }
            None => (None, false),
        };
        let abnormal = error.is_some()
            || stop_reason.as_deref() != Some("end_turn")
            || self.dropped_message_streams > 0
            || self.dropped_thought_streams > 0
            || self.dropped_tool_calls > 0;
        if abnormal || visible_messages == 0 {
            let body = if let Some(error) = error.as_deref() {
                format!("ACP turn failed: {error}")
            } else {
                match stop_reason.as_deref() {
                    Some("end_turn") => "Agent finished without a text reply.".to_string(),
                    Some(reason) => format!("ACP turn finished: {reason}"),
                    None => "ACP turn finished without a provider stop reason.".to_string(),
                }
            };
            events.push(AcpDurableEventDraft {
                kind: "turn_status",
                author: "canvas",
                body,
                metadata: json!({
                    "transport": "acp",
                    "stop_reason": stop_reason,
                    "stop_reason_truncated": stop_reason_truncated,
                    "error": error,
                    "error_truncated": error_truncated,
                    "dropped_message_streams": self.dropped_message_streams,
                    "dropped_thought_streams": self.dropped_thought_streams,
                    "dropped_tool_calls": self.dropped_tool_calls,
                }),
            });
        }
        events
    }

    fn apply_full_tool_call(&mut self, call: &ToolCall) -> bool {
        let id = call.tool_call_id.0.as_ref();
        let Some(index) = self.ensure_tool_call(id, &call.title, false) else {
            return true;
        };
        let tool = &mut self.tools[index];
        tool.set_title(&call.title);
        tool.synthetic_from_update = false;
        tool.name = None;
        tool.set_name(call.name.as_deref());
        tool.kind = schema_label(&call.kind);
        tool.status = schema_label(&call.status);
        tool.set_content(&call.content);
        tool.set_locations(&call.locations);
        false
    }

    fn apply_tool_call_update(&mut self, update: &ToolCallUpdate) -> bool {
        let id = update.tool_call_id.0.as_ref();
        let title = update.fields.title.as_deref().unwrap_or("Tool call");
        let Some(index) = self.ensure_tool_call(id, title, true) else {
            return true;
        };
        let tool = &mut self.tools[index];
        if let Some(title) = &update.fields.title {
            tool.set_title(title);
        }
        if let Some(name) = &update.fields.name {
            tool.set_name(Some(name));
        }
        if let Some(kind) = &update.fields.kind {
            tool.kind = schema_label(kind);
        }
        if let Some(status) = &update.fields.status {
            tool.status = schema_label(status);
        }
        if let Some(content) = &update.fields.content {
            tool.set_content(content);
        }
        if let Some(locations) = &update.fields.locations {
            tool.set_locations(locations);
        }
        false
    }

    fn ensure_tool_call(
        &mut self,
        raw_id: &str,
        raw_title: &str,
        synthetic: bool,
    ) -> Option<usize> {
        let (id, id_truncated) = bounded_identifier(raw_id);
        if let Some(index) = self.tools.iter().position(|tool| tool.id == id) {
            return Some(index);
        }
        if self.tools.len() >= MAX_TOOL_CALLS_PER_TURN {
            return None;
        }
        let (title, title_truncated) = bounded_label(raw_title, MAX_LABEL_BYTES);
        self.tools.push(ToolCallProjection {
            id,
            title,
            name: None,
            kind: "other".to_string(),
            status: "pending".to_string(),
            preview: String::new(),
            preview_truncated: false,
            locations: Vec::new(),
            omitted_locations: 0,
            synthetic_from_update: synthetic,
            labels_truncated: id_truncated || title_truncated,
            location_labels_truncated: false,
        });
        let index = self.tools.len() - 1;
        self.order.push(TurnItem::Tool(index));
        Some(index)
    }
}

impl ToolCallProjection {
    fn set_title(&mut self, title: &str) {
        let (title, truncated) = bounded_label(title, MAX_LABEL_BYTES);
        self.title = title;
        self.labels_truncated |= truncated;
    }

    fn set_name(&mut self, name: Option<&str>) {
        if let Some(name) = name {
            let (name, truncated) = bounded_label(name, MAX_LABEL_BYTES);
            self.name = Some(name);
            self.labels_truncated |= truncated;
        }
    }

    fn set_content(&mut self, content: &[ToolCallContent]) {
        self.preview.clear();
        self.preview_truncated = false;
        for item in content {
            let part = match item {
                ToolCallContent::Content(content) => content_block_text(&content.content),
                ToolCallContent::Diff(diff) => {
                    Cow::Owned(format!("[diff] {}", diff.path.display()))
                }
                ToolCallContent::Terminal(terminal) => {
                    Cow::Owned(format!("[terminal] {}", terminal.terminal_id.0.as_ref()))
                }
                ToolCallContent::Session(session) => {
                    Cow::Owned(format!("[session] {}", session.session_id.0.as_ref()))
                }
                _ => Cow::Borrowed("[tool content]"),
            };
            if !self.preview.is_empty() && !part.is_empty() {
                append_capped(
                    &mut self.preview,
                    &mut self.preview_truncated,
                    "\n",
                    MAX_TOOL_PREVIEW_BYTES,
                );
            }
            append_capped(
                &mut self.preview,
                &mut self.preview_truncated,
                part.as_ref(),
                MAX_TOOL_PREVIEW_BYTES,
            );
        }
    }

    fn set_locations(&mut self, locations: &[agent_client_protocol::v1::schema::ToolCallLocation]) {
        let mut labels_truncated = false;
        self.locations = locations
            .iter()
            .take(MAX_TOOL_LOCATIONS)
            .map(|location| {
                let (path, truncated) =
                    bounded_label(&location.path.display().to_string(), MAX_PATH_BYTES);
                labels_truncated |= truncated;
                json!({
                    "path": path,
                    "line": location.line,
                })
            })
            .collect();
        self.location_labels_truncated = labels_truncated;
        self.omitted_locations = locations.len().saturating_sub(MAX_TOOL_LOCATIONS);
    }
}

enum StreamAppend {
    Existing,
    Inserted(usize),
    Dropped,
}

fn append_stream(
    streams: &mut Vec<StreamedText>,
    chunk: &ContentChunk,
    max_streams: usize,
) -> StreamAppend {
    let message_id = chunk
        .message_id
        .as_ref()
        .map(|id| bounded_identifier(id.0.as_ref()).0);
    let text = content_block_text(&chunk.content);
    if let Some(index) = streams
        .iter()
        .position(|stream| stream.message_id == message_id)
    {
        let stream = &mut streams[index];
        append_capped(
            &mut stream.text,
            &mut stream.truncated,
            &text,
            MAX_STREAM_TEXT_BYTES,
        );
        return StreamAppend::Existing;
    }
    if streams.len() >= max_streams {
        return StreamAppend::Dropped;
    }
    let mut stream = StreamedText {
        message_id,
        text: String::new(),
        truncated: false,
    };
    append_capped(
        &mut stream.text,
        &mut stream.truncated,
        &text,
        MAX_STREAM_TEXT_BYTES,
    );
    streams.push(stream);
    StreamAppend::Inserted(streams.len() - 1)
}

fn content_block_text(content: &ContentBlock) -> Cow<'_, str> {
    match content {
        ContentBlock::Text(text) => Cow::Borrowed(text.text.as_str()),
        ContentBlock::Image(image) => bracketed_content(
            "image",
            image.uri.as_deref().unwrap_or(image.mime_type.as_str()),
        ),
        ContentBlock::Audio(audio) => bracketed_content("audio", audio.mime_type.as_str()),
        ContentBlock::ResourceLink(link) => bracketed_content(
            "resource",
            if link.name.is_empty() {
                link.uri.as_str()
            } else {
                link.name.as_str()
            },
        ),
        ContentBlock::Resource(_) => Cow::Borrowed("[resource] embedded"),
        _ => Cow::Borrowed("[content]"),
    }
}

fn bracketed_content(kind: &str, label: &str) -> Cow<'static, str> {
    let (label, truncated) = bounded_label(label.trim(), MAX_CONTENT_LABEL_BYTES);
    if label.is_empty() {
        return Cow::Owned(format!("[{kind}]"));
    }
    Cow::Owned(format!(
        "[{kind}] {label}{}",
        if truncated { "…" } else { "" }
    ))
}

fn bounded_label(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

fn bounded_identifier(text: &str) -> (String, bool) {
    if text.len() <= MAX_LABEL_BYTES {
        return (text.to_string(), false);
    }
    let mut end = 128.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let digest = format!("{:x}", Sha256::digest(text.as_bytes()));
    (format!("{}#sha256:{digest}", &text[..end]), true)
}

fn append_capped(target: &mut String, truncated: &mut bool, chunk: &str, max_bytes: usize) {
    if *truncated || chunk.is_empty() {
        return;
    }
    let remaining = max_bytes.saturating_sub(target.len());
    if chunk.len() <= remaining {
        target.push_str(chunk);
        return;
    }
    let mut end = remaining;
    while end > 0 && !chunk.is_char_boundary(end) {
        end -= 1;
    }
    target.push_str(&chunk[..end]);
    *truncated = true;
}

fn schema_label<T: Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_else(|| "unknown".to_string())
}

fn stream_metadata(stream: &StreamedText) -> Value {
    json!({
        "transport": "acp",
        "message_id": stream.message_id,
        "truncated": stream.truncated,
    })
}

fn tool_event(tool: &ToolCallProjection) -> AcpDurableEventDraft {
    let title = if tool.title.trim().is_empty() {
        tool.name.as_deref().unwrap_or("Tool call").to_string()
    } else {
        tool.title.clone()
    };
    let body = if tool.preview.trim().is_empty() {
        title.clone()
    } else {
        format!("{title}\n{}", tool.preview)
    };
    AcpDurableEventDraft {
        kind: "tool_call",
        author: "agent",
        body,
        metadata: json!({
            "transport": "acp",
            "tool_call_id": tool.id,
            "title": title,
            "name": tool.name,
            "kind": tool.kind,
            "status": tool.status,
            "locations": tool.locations,
            "omitted_locations": tool.omitted_locations,
            "preview_truncated": tool.preview_truncated,
            "synthetic_from_update": tool.synthetic_from_update,
            "labels_truncated": tool.labels_truncated,
            "location_labels_truncated": tool.location_labels_truncated,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::{
        ImageContent, MessageId, ToolCallLocation, ToolCallStatus, ToolCallUpdateFields, ToolKind,
    };

    fn chunk(text: &str, message_id: Option<&str>) -> ContentChunk {
        let mut chunk = ContentChunk::new(text.into());
        chunk.message_id = message_id.map(|id| MessageId::new(id));
        chunk
    }

    #[test]
    fn projection_groups_streamed_messages_by_message_id() {
        let mut turn = AcpTurnProjection::new();
        turn.apply(&SessionUpdate::AgentMessageChunk(chunk(
            "hello ",
            Some("m1"),
        )));
        turn.apply(&SessionUpdate::AgentMessageChunk(chunk(
            "other",
            Some("m2"),
        )));
        turn.apply(&SessionUpdate::AgentMessageChunk(chunk(
            "world",
            Some("m1"),
        )));
        turn.apply(&SessionUpdate::UserMessageChunk(chunk(
            "operator echo",
            None,
        )));

        let events = turn.finish(Some("end_turn"), None);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].kind, "model_message");
        assert_eq!(events[0].body, "hello world");
        assert_eq!(events[0].metadata["message_id"], json!("m1"));
        assert_eq!(events[1].body, "other");
        let store_draft = events[0].clone().into_thread_draft(Some("req-turn"));
        assert_eq!(store_draft.kind, "model_message");
        assert_eq!(store_draft.author, "agent");
        assert_eq!(store_draft.body, "hello world");
        assert_eq!(store_draft.request_id.as_deref(), Some("req-turn"));
    }

    #[test]
    fn projection_merges_tool_call_updates_without_raw_input() {
        let mut call = ToolCall::new("tool-1", "Read README");
        call.name = Some("read".to_string());
        call.kind = ToolKind::Read;
        call.status = ToolCallStatus::InProgress;
        call.locations = vec![ToolCallLocation::new("/repo/README.md").line(Some(3))];
        call.raw_input = Some(json!({"secret": "do-not-store"}));

        let mut turn = AcpTurnProjection::new();
        turn.apply(&SessionUpdate::ToolCall(call));
        turn.apply(&SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "tool-1",
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .content(vec!["first 2k of output".into()]),
        )));

        let events = turn.finish(Some("end_turn"), None);
        assert_eq!(events.len(), 2); // tool + empty-turn status
        let tool = &events[0];
        assert_eq!(tool.kind, "tool_call");
        assert_eq!(tool.metadata["status"], json!("completed"));
        assert_eq!(tool.metadata["kind"], json!("read"));
        assert_eq!(
            tool.metadata["locations"][0]["path"],
            json!("/repo/README.md")
        );
        assert!(tool.body.contains("first 2k of output"));
        assert!(!tool.body.contains("do-not-store"));
        assert!(!tool.metadata.to_string().contains("do-not-store"));
    }

    #[test]
    fn projection_records_cancellation_and_missing_text_reply() {
        let mut turn = AcpTurnProjection::new();
        turn.apply(&SessionUpdate::AgentThoughtChunk(chunk(
            "inspect first",
            None,
        )));
        let events = turn.finish(Some("cancelled"), None);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].kind, "model_thought");
        assert_eq!(events[1].kind, "turn_status");
        assert_eq!(events[1].body, "ACP turn finished: cancelled");
    }

    #[test]
    fn projection_bounds_stream_and_tool_floods() {
        let mut turn = AcpTurnProjection::new();
        for index in 0..(MAX_STREAMS_PER_KIND + 4) {
            let id = format!("m{index}");
            turn.apply(&SessionUpdate::AgentMessageChunk(chunk("x", Some(&id))));
        }
        for index in 0..(MAX_TOOL_CALLS_PER_TURN + 4) {
            let id = format!("tool-{index}");
            turn.apply(&SessionUpdate::ToolCall(ToolCall::new(id, "flood")));
        }
        let events = turn.finish(Some("end_turn"), None);
        let status = events.last().unwrap();
        assert_eq!(status.kind, "turn_status");
        assert_eq!(status.metadata["dropped_message_streams"], json!(4));
        assert_eq!(status.metadata["dropped_tool_calls"], json!(4));
    }

    #[test]
    fn projection_caps_stream_text_at_thread_event_size() {
        let mut turn = AcpTurnProjection::new();
        let huge = "x".repeat(MAX_STREAM_TEXT_BYTES + 100);
        turn.apply(&SessionUpdate::AgentMessageChunk(chunk(&huge, None)));
        let events = turn.finish(Some("end_turn"), None);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].body.len(), MAX_STREAM_TEXT_BYTES);
        assert_eq!(events[0].metadata["truncated"], json!(true));
    }

    #[test]
    fn replay_projection_never_duplicates_restored_history() {
        let mut replay = AcpTurnProjection::replay_only();
        replay.apply(&SessionUpdate::AgentMessageChunk(chunk("restored", None)));
        assert!(replay.finish(Some("end_turn"), None).is_empty());
    }

    #[test]
    fn projection_bounds_status_errors_and_non_text_media() {
        let huge_error = "e".repeat(MAX_STATUS_TEXT_BYTES + 100);
        let error_turn = AcpTurnProjection::new();
        let events = error_turn.finish(Some("end_turn"), Some(&huge_error));
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].metadata["error"].as_str().unwrap().len(),
            MAX_STATUS_TEXT_BYTES
        );
        assert_eq!(events[0].metadata["error_truncated"], json!(true));

        let mut media_turn = AcpTurnProjection::new();
        let image = ContentBlock::Image(ImageContent::new("x".repeat(100_000), "image/png"));
        media_turn.apply(&SessionUpdate::AgentMessageChunk(ContentChunk::new(image)));
        let events = media_turn.finish(Some("end_turn"), None);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].body, "[image] image/png");
        assert!(events[0].body.len() < 100);
    }
}
