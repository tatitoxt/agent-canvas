use crate::*;

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_note_upsert(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    note_id: Option<String>,
    board_id: Option<String>,
    col: String,
    text: String,
    pos: Option<i64>,
    due: Option<String>,
) {
    let id = note_id.unwrap_or_else(|| format!("note-{}", uuid_like()));
    let board = board_id.unwrap_or_else(|| "main".to_string());
    let p = match pos {
        Some(p) => p,
        None => state.store.note_next_pos(&board, &col).unwrap_or(0),
    };
    match state
        .store
        .note_upsert(&id, &board, &col, &text, p, due.as_deref())
    {
        Ok(()) => send_control(ServerMsg::NoteUpserted {
            note: protocol::SnapshotNote {
                note_id: id,
                board_id: board,
                col,
                text,
                pos: p,
                due,
            },
        }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_artifact_create(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    board_id: Option<String>,
    agent_id: Option<String>,
    kind: String,
    title: String,
    path: Option<String>,
    text: Option<String>,
) {
    let id = format!("art-{}", uuid_like());
    let board = board_id
        .or_else(|| {
            agent_id
                .as_deref()
                .and_then(|a| state.store.agent_board(a).ok().flatten())
        })
        .unwrap_or_else(|| "main".to_string());
    let agent_name = agent_id
        .as_deref()
        .and_then(|a| state.store.agent_name(a).ok().flatten());
    match state.store.artifact_created(
        &id,
        &board,
        agent_id.as_deref(),
        &kind,
        &title,
        path.as_deref(),
        text.as_deref(),
    ) {
        Ok(()) => send_control(ServerMsg::ArtifactCreated {
            artifact: protocol::SnapshotArtifact {
                artifact_id: id,
                board_id: board,
                agent_id,
                agent_name,
                kind,
                title,
                path,
                text,
                created_at: String::new(),
                mime: None,
                has_blob: false,
            },
        }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_artifact_delete(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    artifact_id: String,
) {
    match state.store.artifact_deleted(&artifact_id) {
        Ok(()) => send_control(ServerMsg::ArtifactDeleted { artifact_id }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_note_delete(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    note_id: String,
) {
    match state.store.note_deleted(&note_id) {
        Ok(()) => send_control(ServerMsg::NoteDeleted { note_id }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_digest(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    board_id: Option<String>,
    include_private: bool,
) {
    let board_id = board_id.as_deref().unwrap_or("main");
    let rows = state.store.agents_snapshot().unwrap_or_default();
    let mut md = format!("# Session digest — {board_id}\n\n");
    for (id, name, command, _wt, status, _ws, _perm, agent_board, acct) in &rows {
        if agent_board.as_deref().unwrap_or("main") != board_id {
            continue;
        }
        md.push_str(&format!("## {name} (`{command}`) — {status}"));
        if let Some(l) = acct {
            md.push_str(&format!(" · @{l}"));
        }
        md.push('\n');
        if !include_private && crate::agent_is_private(state, id) {
            md.push_str("    Operator-only bot terminal.\n\n");
            continue;
        }
        let tail = state
            .agents
            .scrollback(id)
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .unwrap_or_default();
        let cli = state.agents.cli_kind(id);
        let lines: Vec<String> = tail
            .lines()
            .filter_map(|l| canvasd::agent::last_visible_line_for(cli, l))
            .filter(|l| !l.is_empty())
            .collect();
        for l in lines.iter().rev().take(6).rev() {
            md.push_str(&format!("    {l}\n"));
        }
        md.push('\n');
    }
    send_control(ServerMsg::SessionDigest {
        board_id: board_id.to_string(),
        text: md,
    });
}

pub(crate) fn handle_studio_doc(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    board_id: Option<String>,
    include_private: bool,
) {
    let board = board_id.unwrap_or_else(|| "main".to_string());
    let mut md = String::from(
        "# Studio — repo dossier

",
    );
    // Repo structure (depth 2, skipping dependency dirs).
    let repo = &state.repo_root;
    md.push_str(&format!(
        "## Tree — {}

```
",
        repo.display()
    ));
    fn walk(d: &std::path::Path, depth: usize, prefix: &str, out: &mut String) {
        if depth > 2 {
            return;
        }
        let mut entries: Vec<_> = std::fs::read_dir(d)
            .map(|rd| rd.flatten().collect())
            .unwrap_or_default();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.')
                || matches!(name.as_str(), "node_modules" | "target" | "dist" | "build")
            {
                continue;
            }
            out.push_str(&format!(
                "{prefix}{name}{}
",
                if e.path().is_dir() { "/" } else { "" }
            ));
            if e.path().is_dir() {
                walk(&e.path(), depth + 1, &format!("{prefix}  "), out);
            }
        }
    }
    walk(repo, 0, "", &mut md);
    md.push_str(
        "```

",
    );
    // README first section.
    if let Ok(readme) = std::fs::read_to_string(repo.join("README.md")) {
        let head: String = readme.lines().take(40).collect::<Vec<_>>().join(
            "
",
        );
        md.push_str(&format!(
            "## README (head)

{head}

"
        ));
    }
    // Agents on this board.
    let agents = state.store.agents_snapshot().unwrap_or_default();
    md.push_str(
        "## Agents

",
    );
    for (_id, name, command, _wt, status, _ws, _perm, bd, acct) in &agents {
        if bd.as_deref().unwrap_or("main") != board {
            continue;
        }
        md.push_str(&format!(
            "- **{name}** (`{command}`) — {status}{}
",
            acct.as_ref()
                .map(|l| format!(" · @{l}"))
                .unwrap_or_default()
        ));
    }
    // Notes + artifacts index.
    let notes = state.store.all_notes().unwrap_or_default();
    let board_notes: Vec<_> = notes.iter().filter(|n| n.1 == board).collect();
    if !board_notes.is_empty() {
        md.push_str(
            "
## Notes

",
        );
        for (_id, _b, col, text, _pos, due) in &board_notes {
            md.push_str(&format!(
                "- [{col}] {text}{}
",
                due.as_ref()
                    .map(|d| format!(" (due {d})"))
                    .unwrap_or_default()
            ));
        }
    }
    let arts = state.store.artifacts_snapshot().unwrap_or_default();
    if !arts.is_empty() {
        md.push_str(
            "
## Artifacts

",
        );
        for (id, bd, agent, kind, title, _p, _t, at, _mime, _has_blob) in &arts {
            if bd != &board {
                continue;
            }
            if !include_private
                && agent
                    .as_deref()
                    .map(|agent_id| crate::agent_is_private(state, agent_id))
                    .unwrap_or(false)
            {
                continue;
            }
            md.push_str(&format!(
                "- `{kind}` **{title}** — {} ({at}, `{id}`)
",
                agent.as_deref().unwrap_or("-")
            ));
        }
    }
    send_control(ServerMsg::StudioDocMd { text: md });
}

pub(crate) fn handle_memory_read(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    node_id: String,
) {
    let path = memory_path(state, &node_id);
    let text = std::fs::read_to_string(&path).unwrap_or_default();
    send_control(ServerMsg::Memory { node_id, text });
}

pub(crate) fn handle_memory_write(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    node_id: String,
    text: String,
    request_id: Option<String>,
) {
    let path = memory_path(state, &node_id);
    if let Some(p) = path.parent() {
        let _ = std::fs::create_dir_all(p);
    }
    match std::fs::write(&path, &text) {
        Ok(()) => {
            send_control(ServerMsg::Memory {
                node_id: node_id.clone(),
                text,
            });
            if let Some(request_id) = request_id {
                send_control(ServerMsg::MemoryWriteResult {
                    request_id,
                    node_id,
                    success: true,
                    error: None,
                });
            }
        }
        Err(e) => {
            let message = e.to_string();
            if let Some(request_id) = request_id {
                send_control(ServerMsg::MemoryWriteResult {
                    request_id,
                    node_id,
                    success: false,
                    error: Some(message),
                });
            } else {
                send_control(ServerMsg::Error {
                    agent_id: None,
                    message,
                });
            }
        }
    }
}

pub(crate) fn handle_memory_cards_read(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    scope_id: String,
) {
    let valid_scope = scope_id == "main"
        || scope_id == "all"
        || state
            .store
            .workspace_repo(&scope_id)
            .ok()
            .flatten()
            .is_some();
    if !valid_scope {
        send_control(ServerMsg::Error {
            agent_id: None,
            message: "unknown memory scope".into(),
        });
        return;
    }
    match state.store.memory_cards_snapshot(&scope_id) {
        Ok(rows) => {
            let cards = rows
                .into_iter()
                .map(|(card_id, scope_id, category, title, content, targets)| {
                    Ok(canvasd::protocol::SnapshotMemoryCard {
                        card_id,
                        scope_id,
                        category,
                        title,
                        content,
                        targets: serde_json::from_str(&targets).map_err(|e| e.to_string())?,
                    })
                })
                .collect::<Result<Vec<_>, String>>();
            match cards {
                Ok(cards) => send_control(ServerMsg::MemoryCards { scope_id, cards }),
                Err(message) => send_control(ServerMsg::Error {
                    agent_id: None,
                    message,
                }),
            }
        }
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_memory_cards_write(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    scope_id: String,
    cards: Vec<SnapshotMemoryCard>,
    request_id: Option<String>,
) {
    let result = (|| -> Result<Vec<canvasd::protocol::SnapshotMemoryCard>, String> {
        let valid_scope = scope_id == "main"
            || scope_id == "all"
            || state
                .store
                .workspace_repo(&scope_id)
                .ok()
                .flatten()
                .is_some();
        if !valid_scope {
            return Err("unknown memory scope".into());
        }
        let mut rows = Vec::with_capacity(cards.len());
        for card in cards {
            canvasd::protocol::validate_memory_card(&card, &scope_id)?;
            let targets = serde_json::to_string(&card.targets).map_err(|e| e.to_string())?;
            rows.push((
                card.card_id,
                card.category,
                card.title,
                card.content,
                targets,
            ));
        }
        state
            .store
            .memory_cards_replace(&scope_id, &rows)
            .map_err(|e| e.to_string())?;
        state
            .store
            .memory_cards_snapshot(&scope_id)
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|(card_id, scope_id, category, title, content, targets)| {
                Ok(canvasd::protocol::SnapshotMemoryCard {
                    card_id,
                    scope_id,
                    category,
                    title,
                    content,
                    targets: serde_json::from_str(&targets).map_err(|e| e.to_string())?,
                })
            })
            .collect()
    })();
    match result {
        Ok(cards) => {
            send_control(ServerMsg::MemoryCards {
                scope_id: scope_id.clone(),
                cards,
            });
            if let Some(request_id) = request_id {
                send_control(ServerMsg::MemoryCardsWriteResult {
                    request_id,
                    scope_id,
                    success: true,
                    error: None,
                });
            }
        }
        Err(error) => {
            if let Some(request_id) = request_id {
                send_control(ServerMsg::MemoryCardsWriteResult {
                    request_id,
                    scope_id,
                    success: false,
                    error: Some(error),
                });
            } else {
                send_control(ServerMsg::Error {
                    agent_id: None,
                    message: error,
                });
            }
        }
    }
}
