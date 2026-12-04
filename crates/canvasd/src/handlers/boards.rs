use crate::*;

pub(crate) fn handle_create_board(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    name: String,
) {
    let id = uuid_like();
    match state.store.board_created(&id, &name) {
        Ok(()) => send_control(ServerMsg::BoardCreated { board_id: id, name }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_move_to_board(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    node_id: String,
    board_id: String,
) {
    match state.store.node_moved_to_board(&node_id, &board_id) {
        Ok(true) => send_control(ServerMsg::BoardMoved { node_id, board_id }),
        Ok(false) => send_control(ServerMsg::Error {
            agent_id: None,
            message: "no such node".to_string(),
        }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_rename_node(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    node_id: String,
    name: String,
) {
    match state.store.node_renamed(&node_id, &name) {
        Ok(true) => send_control(ServerMsg::NodeRenamed { node_id, name }),
        _ => send_control(ServerMsg::Error {
            agent_id: None,
            message: "no such node".to_string(),
        }),
    }
}

pub(crate) fn handle_rename_board(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    board_id: String,
    name: String,
) {
    match state.store.board_renamed(&board_id, &name) {
        Ok(true) => send_control(ServerMsg::BoardRenamed { board_id, name }),
        _ => send_control(ServerMsg::Error {
            agent_id: None,
            message: "no such board".to_string(),
        }),
    }
}

pub(crate) fn handle_delete_board(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    board_id: String,
) {
    match state.store.board_deleted(&board_id) {
        Ok(true) => send_control(ServerMsg::BoardDeleted { board_id }),
        _ => send_control(ServerMsg::Error {
            agent_id: None,
            message: "board not empty or is main".to_string(),
        }),
    }
}

pub(crate) fn handle_delete_delegation(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    edge_id: String,
) {
    match state.store.delegation_delete(&edge_id) {
        Ok(true) => send_control(ServerMsg::DelegationRemoved { edge_id }),
        _ => send_control(ServerMsg::Error {
            agent_id: None,
            message: "no such delegation".to_string(),
        }),
    }
}

pub(crate) fn handle_create_workspace(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    name: String,
    repo: String,
    board_id: Option<String>,
) {
    // Registering a workspace is an explicit operator gesture —
    // its repo joins the sandbox so the explorer and vault ops
    // can browse it.
    if let Some(canon) = canvasd::sandbox::canon_through_missing(std::path::Path::new(&repo)) {
        if !root_allowed(state, &canon) {
            persist_allowed_root(state, &canon);
        }
    }
    // Path validated on spawn side; a workspace is just a named
    // container + its repo.
    let id = uuid::Uuid::new_v4().simple().to_string()[..12].to_string();
    match state
        .store
        .workspace_created(&id, &name, &repo, board_id.as_deref())
    {
        Ok(()) => send_control(ServerMsg::WorkspaceCreated {
            workspace_id: id,
            name,
            repo,
            board_id,
        }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_set_agent_chain(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    workspace_id: String,
    chain: Vec<String>,
) {
    if let Err(e) = state.store.set_workspace_chain(&workspace_id, &chain) {
        send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        });
    }
}

pub(crate) fn handle_delete_workspace(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    workspace_id: String,
) {
    match state.store.workspace_deleted(&workspace_id) {
        Ok(true) => send_control(ServerMsg::WorkspaceDeleted { workspace_id }),
        Ok(false) => send_control(ServerMsg::Error {
            agent_id: None,
            message: "workspace has live agents".into(),
        }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}
