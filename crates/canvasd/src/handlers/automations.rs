use crate::*;

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_create_automation(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    name: String,
    prompt: String,
    command: String,
    workspace_id: Option<String>,
    permission: Option<String>,
    idle_secs: Option<u64>,
    on_approval: Option<String>,
    interval_secs: Option<u64>,
    account_id: Option<String>,
    model: Option<String>,
) {
    let level = protocol::normalize_permission(permission.as_deref());
    let policy = match on_approval.as_deref() {
        Some("deny") => "deny",
        _ => "hold",
    };
    let idle = idle_secs.unwrap_or(300).clamp(10, 86_400);
    // 60s floor on schedules — anything faster is a spawn loop.
    let interval = interval_secs.map(|v| v.clamp(60, 86_400));
    let id = uuid_like();
    match state.store.automation_created(
        &id,
        &name,
        &prompt,
        &command,
        workspace_id.as_deref(),
        level,
        idle,
        policy,
        interval,
        account_id.as_deref(),
        model.as_deref(),
    ) {
        Ok(()) => send_control(ServerMsg::AutomationSaved {
            automation: protocol::SnapshotAutomation {
                id,
                name,
                prompt,
                command,
                workspace_id,
                permission: level.to_string(),
                idle_secs: idle,
                on_approval: policy.to_string(),
                last_run_at: None,
                interval_secs: interval,
                next_run_at: None,
                account_id,
                model,
            },
        }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_run_automation(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    automation_id: String,
) {
    match state.store.automation_row(&automation_id) {
        Ok(Some(row)) => run_automation_row(state, row, false, None),
        Ok(None) => send_control(ServerMsg::Error {
            agent_id: None,
            message: "no such automation".into(),
        }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_delete_automation(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    automation_id: String,
) {
    match state.store.automation_deleted(&automation_id) {
        Ok(()) => send_control(ServerMsg::AutomationDeleted { automation_id }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_set_automation_enabled(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    automation_id: String,
    enabled: bool,
) {
    match state.store.automation_set_enabled(&automation_id, enabled) {
        Ok(true) => {
            if let Ok(Some(row)) = state.store.automation_row(&automation_id) {
                send_control(ServerMsg::AutomationSaved {
                    automation: automation_to_snapshot(row),
                });
            }
        }
        Ok(false) => send_control(ServerMsg::Error {
            agent_id: None,
            message: "automation missing or has no repeating schedule".into(),
        }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_create_loop(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    board_id: String,
    target: String,
    instruction: String,
    trigger: String,
    interval_secs: Option<u64>,
    pattern: Option<String>,
    max_runs: Option<u32>,
) {
    let trigger = match trigger.as_str() {
        "idle" | "match" => trigger.as_str(),
        _ => "interval",
    };
    let interval = interval_secs.map(|v| v.clamp(30, 86_400));
    let max_runs = max_runs.map(|v| v.clamp(1, 1_000));
    let loop_id = format!("loop-{}", uuid_like());
    match state.store.loop_insert(
        &loop_id,
        &board_id,
        &target,
        &instruction,
        trigger,
        interval,
        pattern.as_deref(),
        max_runs,
    ) {
        Ok(()) => send_control(ServerMsg::LoopSaved {
            l: protocol::SnapshotLoop {
                loop_id,
                board_id,
                target,
                instruction,
                trigger: trigger.to_string(),
                interval_secs: interval,
                pattern,
                max_runs,
                run_count: 0,
                enabled: true,
                last_fired_at: None,
            },
        }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_run_loop(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    loop_id: String,
) {
    let row = state
        .store
        .loops_snapshot()
        .unwrap_or_default()
        .into_iter()
        .find(|r| r.0 == loop_id);
    match row {
        Some(row) => {
            fire_loop(state, &row, true);
            if let Some(l) = state
                .store
                .loops_snapshot()
                .unwrap_or_default()
                .into_iter()
                .find(|r| r.0 == loop_id)
                .map(loop_to_snapshot)
            {
                send_control(ServerMsg::LoopSaved { l });
            }
        }
        None => send_control(ServerMsg::Error {
            agent_id: None,
            message: format!("loop not found: {loop_id}"),
        }),
    }
}

pub(crate) fn handle_delete_loop(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    loop_id: String,
) {
    match state.store.loop_deleted(&loop_id) {
        Ok(()) => send_control(ServerMsg::LoopDeleted { loop_id }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_set_loop_enabled(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    loop_id: String,
    enabled: bool,
) {
    match state.store.loop_set_enabled(&loop_id, enabled) {
        Ok(true) => {
            let row = state
                .store
                .loops_snapshot()
                .unwrap_or_default()
                .into_iter()
                .find(|r| r.0 == loop_id);
            if let Some(l) = row.map(loop_to_snapshot) {
                send_control(ServerMsg::LoopSaved { l });
            }
        }
        Ok(false) => send_control(ServerMsg::Error {
            agent_id: None,
            message: "loop missing or prompt-attempt limit reached".into(),
        }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}
