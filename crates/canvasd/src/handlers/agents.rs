use crate::*;
use axum::extract::ws::Message;
use tracing::warn;

/// Requester-only control replies that must be deliverable after the spawn
/// worker finishes. Broadcast events are unsafe for spawn failures because the
/// error can disclose filesystem or workspace details to other clients.
#[derive(Clone)]
pub(crate) struct DirectControlTx {
    tx: tokio::sync::mpsc::Sender<Message>,
}

impl DirectControlTx {
    pub(crate) fn new(tx: tokio::sync::mpsc::Sender<Message>) -> Self {
        Self { tx }
    }

    pub(crate) fn send(&self, msg: ServerMsg) {
        if let Ok(json) = serde_json::to_string(&msg) {
            // The socket writer is already backpressured if this fills; a
            // spawn failure must never block the dedicated worker.
            let _ = self.tx.try_send(Message::Text(json.into()));
        }
    }
}

struct SpawnJob {
    state: Arc<AppState>,
    base_ref: Option<String>,
    direct: DirectControlTx,
    name: String,
    command: String,
    cwd: String,
    workspace_id: Option<String>,
    permission: Option<String>,
    board_id: Option<String>,
    account_id: Option<String>,
    initial_input: Option<String>,
    plan_task_id: Option<i64>,
    bot_task_id: Option<String>,
    bot: Option<store::bots::Bot>,
    bot_ticket: Option<String>,
    bot_reservation_trusted: bool,
}

struct DelegateJob {
    state: Arc<AppState>,
    direct: DirectControlTx,
    from: String,
    name: String,
    command: String,
    task: String,
    cwd: String,
    workspace_id: Option<String>,
    permission: Option<String>,
    account_id: Option<String>,
    board_id: Option<String>,
    initial_input: Option<String>,
    request_id: Option<String>,
    bot_reservation_trusted: bool,
}

enum SpawnWork {
    Agent(Box<SpawnJob>),
    Delegate(Box<DelegateJob>),
}

fn spawn_queue() -> &'static std::sync::mpsc::SyncSender<SpawnWork> {
    static QUEUE: std::sync::OnceLock<std::sync::mpsc::SyncSender<SpawnWork>> =
        std::sync::OnceLock::new();
    QUEUE.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::sync_channel::<SpawnWork>(32);
        std::thread::Builder::new()
            .name("canvas-spawn-worker".into())
            .spawn(move || {
                // Agent spawning itself creates tokio output/exit tasks. Keep a
                // small runtime entered in the worker so synchronous git work no
                // longer occupies the websocket runtime that serves control input.
                let runtime = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .expect("spawn worker runtime");
                let _guard = runtime.enter();
                while let Ok(job) = rx.recv() {
                    // A panicking spawn must not silently retire the only
                    // lifecycle worker and turn every later launch into a
                    // queue-full failure.
                    let result =
                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match job {
                            SpawnWork::Agent(job) => run_spawn_job(*job),
                            SpawnWork::Delegate(job) => run_delegate_job(*job),
                        }));
                    if result.is_err() {
                        warn!("spawn worker recovered from a job panic");
                    }
                }
            })
            .expect("spawn worker thread");
        tx
    })
}

fn run_delegate_job(job: DelegateJob) {
    let DelegateJob {
        state,
        direct,
        from,
        name,
        command,
        task,
        cwd,
        workspace_id,
        permission,
        account_id,
        board_id,
        initial_input,
        request_id,
        bot_reservation_trusted,
    } = job;
    let events = state.events.clone();
    let send_control = move |msg| {
        // Dispatch outcomes are correlated RPC replies for the requester.
        // Successful spawns/edges remain board-visible broadcasts.
        if matches!(
            msg,
            ServerMsg::DelegationRejected { .. }
                | ServerMsg::DelegationAlreadyAccepted { .. }
                | ServerMsg::DelegationDispatchUncertain { .. }
                | ServerMsg::Error { .. }
        ) {
            direct.send(msg);
        } else {
            let _ = events.send(Event::Control(msg));
        }
    };
    execute_delegate_job(
        &state,
        &send_control,
        from,
        name,
        command,
        task,
        cwd,
        workspace_id,
        permission,
        account_id,
        board_id,
        initial_input,
        request_id,
        bot_reservation_trusted,
    );
}

fn run_spawn_job(job: SpawnJob) {
    let SpawnJob {
        state,
        base_ref,
        direct,
        name,
        command,
        cwd,
        workspace_id,
        permission,
        board_id,
        account_id,
        initial_input,
        plan_task_id,
        bot_task_id,
        bot,
        bot_ticket,
        bot_reservation_trusted,
    } = job;
    let failure = |msg| direct.send(msg);
    let events = state.events.clone();
    let spawned = move |msg| {
        let _ = events.send(Event::Control(msg));
    };
    execute_spawn_job(
        &state,
        base_ref,
        &failure,
        &spawned,
        name,
        command,
        cwd,
        workspace_id,
        permission,
        board_id,
        account_id,
        initial_input,
        plan_task_id,
        bot_task_id,
        bot,
        bot_ticket,
        bot_reservation_trusted,
    );
}

pub(crate) fn handle_set_permission(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
    permission: String,
) {
    let level = protocol::normalize_permission(Some(&permission));
    state.agents.set_permission(&agent_id, level);
    if let Err(e) = state.store.set_agent_permission(&agent_id, level) {
        warn!(%e, "persist permission");
    }
    send_control(ServerMsg::PermissionChanged {
        agent_id,
        permission: level.to_string(),
    });
}

fn send_spawn_failure(
    state: &Arc<AppState>,
    send_failure: &dyn Fn(ServerMsg),
    board_id: Option<&str>,
    bot_task_id: Option<&str>,
    bot_reservation_trusted: bool,
    name: String,
    message: String,
) {
    if bot_reservation_trusted {
        if let Some(task_id) = bot_task_id {
            if let Err(error) = state
                .store
                .bot_run_spawn_failed(board_id, task_id, &name, &message)
            {
                warn!(%error, "failed to record bot spawn failure");
            }
        }
    }
    send_failure(ServerMsg::SpawnFailed { name, message });
}

#[allow(clippy::too_many_arguments)]
fn execute_spawn_job(
    state: &Arc<AppState>,
    base_ref: Option<String>,
    send_failure: &dyn Fn(ServerMsg),
    send_spawned: &dyn Fn(ServerMsg),
    name: String,
    command: String,
    cwd: String,
    workspace_id: Option<String>,
    permission: Option<String>,
    board_id: Option<String>,
    account_id: Option<String>,
    initial_input: Option<String>,
    plan_task_id: Option<i64>,
    bot_task_id: Option<String>,
    bot: Option<store::bots::Bot>,
    bot_ticket: Option<String>,
    bot_reservation_trusted: bool,
) {
    let level = protocol::normalize_permission(permission.as_deref());
    if bot.is_some() && (!bot_reservation_trusted || bot_task_id.is_none()) {
        send_spawn_failure(
            state,
            send_failure,
            board_id.as_deref(),
            bot_task_id.as_deref(),
            false,
            name,
            "bot launches require operator identity and a bot task".into(),
        );
        return;
    }
    if let Some(bot) = bot {
        let board = board_id.as_deref().unwrap_or("main").to_string();
        let task_id = bot_task_id.clone().expect("validated bot task id");
        if let Err(error) = state.store.bot_action(
            &board,
            store::bots::BotAction::Reserve {
                bot,
                ticket: bot_ticket,
                task_id,
                run: name.clone(),
            },
        ) {
            send_failure(ServerMsg::SpawnFailed {
                name,
                message: error.to_string(),
            });
            return;
        }
    }
    if plan_task_id.is_some() && !bot_reservation_trusted {
        send_spawn_failure(
            state,
            send_failure,
            board_id.as_deref(),
            bot_task_id.as_deref(),
            bot_reservation_trusted,
            name,
            "plan task launches require operator identity".into(),
        );
        return;
    }
    let mut workspace_id = workspace_id;
    let mut board_id = board_id;
    let mut initial_input = initial_input;
    let plan_task = if let Some(task_id) = plan_task_id {
        match canvasd::plan_launch::prepare_plan_launch(
            &state.store,
            task_id,
            workspace_id.as_deref(),
            board_id.as_deref(),
            initial_input.as_deref(),
        ) {
            Ok(launch) => {
                workspace_id = launch.workspace_id.clone();
                board_id = Some(launch.board_id.clone());
                initial_input = Some(launch.initial_input.clone());
                Some(launch.task)
            }
            Err(message) => {
                send_spawn_failure(
                    state,
                    send_failure,
                    board_id.as_deref(),
                    bot_task_id.as_deref(),
                    bot_reservation_trusted,
                    name,
                    message,
                );
                return;
            }
        }
    } else {
        None
    };
    let prepared = match base_ref
        .as_deref()
        .map(|base| {
            canvasd::agent::task_root(&state.store, &state.repo_root, workspace_id.as_deref())
                .and_then(|root| state.agents.prepare_task_base(&root, &name, base))
        })
        .transpose()
    {
        Ok(value) => value,
        Err(err) => {
            send_spawn_failure(
                state,
                send_failure,
                board_id.as_deref(),
                bot_task_id.as_deref(),
                bot_reservation_trusted,
                name,
                err.to_string(),
            );
            return;
        }
    };
    match spawn_agent_inner(
        state,
        None,
        prepared.as_ref().map(|p| p.agent_id.as_str()),
        &name,
        &command,
        &cwd,
        workspace_id.as_deref(),
        level,
        board_id.as_deref(),
        account_id.as_deref(),
        initial_input.as_deref(),
        bot_task_id.as_deref(),
        prepared.as_ref().map(|_| vec![command.clone()]),
        None,
        bot_reservation_trusted,
        plan_task_id.is_some(),
        false,
        None,
    ) {
        Ok((id, board, ready)) => {
            if let Some(task) = &plan_task {
                if let Err(error) =
                    canvasd::plan_launch::start_plan_launch(&state.store, task.id, &id)
                {
                    // A concurrent claim must not leave an unassigned worker
                    // running with a prompt for work it does not own.
                    handle_confirm_destructive(
                        state,
                        &|msg| send_spawned(msg),
                        id.clone(),
                        "forget".into(),
                    );
                    send_spawn_failure(
                        state,
                        send_failure,
                        board_id.as_deref(),
                        bot_task_id.as_deref(),
                        bot_reservation_trusted,
                        name,
                        format!("plan task #{} could not be assigned: {error}", task.id),
                    );
                    return;
                }
            }
            // Quick request: type the task into the fresh PTY once the
            // CLI has had a moment to boot (CLIs redraw their TUI on
            // stdin, so arriving text just queues as the first line).
            // The copy in the fallback state is NOT cleared on write —
            // fallback only fires when the original died within seconds
            // of launch, so its copy of the task never completed and
            // re-running it on the replacement is the correct retry
            // semantics.
            if let Some(text) = initial_input {
                let gate_state = state.clone();
                let target = id.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    if gate_state.agents.is_acp(&target) {
                        let _ = gate_state.agents.write_prompt(&target, &text, None);
                    } else {
                        let mut data = text.into_bytes();
                        data.push(b'\r');
                        let _ = gated_write(&gate_state, &target, &data);
                    }
                });
            }
            // spawn_agent registers nothing beyond what the spawn
            // helper already did — release the exit watcher.
            let _ = ready.send(());
            let wt = state
                .agents
                .worktree(&id)
                .map(|p| p.to_string_lossy().to_string());
            send_spawned(ServerMsg::Spawned {
                private: crate::agent_is_private(state, &id),
                agent_id: id.clone(),
                name,
                command,
                permission: level.to_string(),
                workspace_id: match state.store.agent_record(&id) {
                    Ok(Some(row)) => row.5,
                    _ => workspace_id,
                },
                board_id: board,
                fallback_from: None,
                worktree: wt,
                session: state.store.agent_session(&id).ok().flatten(),
            });
            if let Some(task) = &plan_task {
                if let Some(event) =
                    canvasd::plan_launch::plan_tasks_changed_event(&state.store, &task.board_id)
                {
                    send_spawned(event);
                }
            }
        }
        Err(e) => send_spawn_failure(
            state,
            send_failure,
            board_id.as_deref(),
            bot_task_id.as_deref(),
            bot_reservation_trusted,
            name,
            e.to_string(),
        ),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_spawn_agent(
    state: &Arc<AppState>,
    base_ref: Option<String>,
    send_control: &impl Fn(ServerMsg),
    direct_control: Option<DirectControlTx>,
    name: String,
    command: String,
    cwd: String,
    workspace_id: Option<String>,
    permission: Option<String>,
    board_id: Option<String>,
    account_id: Option<String>,
    initial_input: Option<String>,
    plan_task_id: Option<i64>,
    bot_task_id: Option<String>,
    bot: Option<store::bots::Bot>,
    bot_ticket: Option<String>,
    bot_reservation_trusted: bool,
) {
    if let Some(direct) = direct_control {
        let failure_name = name.clone();
        let job = SpawnJob {
            state: state.clone(),
            base_ref,
            direct: direct.clone(),
            name,
            command,
            cwd,
            workspace_id,
            permission,
            board_id,
            account_id,
            initial_input,
            plan_task_id,
            bot_task_id,
            bot,
            bot_ticket,
            bot_reservation_trusted,
        };
        let failure_context = (
            job.state.clone(),
            job.board_id.clone(),
            job.bot_task_id.clone(),
            job.bot_reservation_trusted,
        );
        if spawn_queue()
            .try_send(SpawnWork::Agent(Box::new(job)))
            .is_err()
        {
            let (state, board_id, bot_task_id, trusted) = failure_context;
            send_spawn_failure(
                &state,
                &|message| direct.send(message),
                board_id.as_deref(),
                bot_task_id.as_deref(),
                trusted,
                failure_name,
                "spawn queue is busy; retry in a moment".into(),
            );
        }
        return;
    }
    // Unit tests drive the synchronous harness without a websocket. Preserve
    // the old inline behavior there; live sockets always provide DirectControlTx.
    execute_spawn_job(
        state,
        base_ref,
        send_control,
        send_control,
        name,
        command,
        cwd,
        workspace_id,
        permission,
        board_id,
        account_id,
        initial_input,
        plan_task_id,
        bot_task_id,
        bot,
        bot_ticket,
        bot_reservation_trusted,
    );
}

pub(crate) fn handle_resume_agent(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
) {
    let row = state
        .store
        .agents_snapshot()
        .ok()
        .and_then(|rows| rows.into_iter().find(|row| row.0 == agent_id));
    let Some(row) = row else {
        send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: "agent session not found".into(),
        });
        return;
    };
    if row.4 != "exited" {
        send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: "only an exited agent can be resumed".into(),
        });
        return;
    }
    let session = state.store.agent_session(&agent_id).ok().flatten();
    let Some(resume_command) =
        canvasd::cli_session::resume_session_command(&row.2, session.as_ref())
    else {
        send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: "conversation resume is not supported for this command".into(),
        });
        return;
    };
    if let Err(error) = state.store.agent_resume_started(&agent_id) {
        send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: error.to_string(),
        });
        return;
    }
    let cwd = state
        .store
        .agent_cwd(&agent_id)
        .unwrap_or_else(|_| ".".to_string());
    match spawn_agent_inner(
        state,
        Some(&row.0),
        None,
        &row.1,
        &resume_command,
        &cwd,
        row.5.as_deref(),
        &row.6,
        row.7.as_deref(),
        row.8.as_deref(),
        None,
        None,
        Some(vec![resume_command.clone()]),
        None,
        false,
        false,
        true,
        None,
    ) {
        Ok((id, board, ready)) => {
            canvasd::control::restore_automation_guardrail(&state.store, &state.agents, &id);
            let _ = state.store.bot_run_agent_restarted(&id);
            let _ = ready.send(());
            let worktree = state
                .agents
                .worktree(&id)
                .map(|p| p.to_string_lossy().to_string());
            send_control(ServerMsg::Spawned {
                private: crate::agent_is_private(state, &id),
                agent_id: id,
                name: row.1,
                command: row.2,
                permission: row.6,
                workspace_id: row.5,
                board_id: board.or(row.7),
                fallback_from: None,
                worktree,
                session,
            });
        }
        Err(error) => send_control(ServerMsg::Error {
            agent_id: Some(agent_id.clone()),
            message: {
                let _ = state.store.agent_resume_failed(&agent_id);
                error.to_string()
            },
        }),
    }
}

pub(crate) fn handle_fresh_agent_session(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
) {
    let row = state
        .store
        .agents_snapshot()
        .ok()
        .and_then(|rows| rows.into_iter().find(|row| row.0 == agent_id));
    let Some(row) = row else {
        send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: "agent session not found".into(),
        });
        return;
    };
    if row.4 != "exited" {
        send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: "only an exited agent can start a fresh session".into(),
        });
        return;
    }
    // Known providers receive a fresh provider session descriptor.
    // Plain shells and custom commands have no conversation adapter,
    // but can still start a new process using their stored command.
    let prepared = canvasd::cli_session::prepare_session(&row.2);
    let launch_command = prepared
        .as_ref()
        .map(|session| session.launch_command.clone())
        .unwrap_or_else(|| row.2.clone());
    if let Err(error) = state.store.agent_resume_started(&agent_id) {
        send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: error.to_string(),
        });
        return;
    }
    if let Err(error) = state.store.automation_fresh_pending_agent(&agent_id) {
        let _ = state.store.agent_resume_failed(&agent_id);
        send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: format!("could not retire the prior automation run safely: {error}"),
        });
        return;
    }
    if let Some(prepared) = prepared
        .as_ref()
        .filter(|prepared| prepared.descriptor.provider == "acp")
    {
        // Clear the superseded opaque reference before the asynchronous ACP
        // runtime can publish its replacement.
        if let Err(error) = state
            .store
            .set_agent_session(&agent_id, &prepared.descriptor)
        {
            let _ = state.store.agent_resume_failed(&agent_id);
            if let Err(reactivate_error) = state
                .store
                .automation_reactivate_fresh_pending_agent(&agent_id)
            {
                warn!(error = %reactivate_error, agent_id = %agent_id, "failed to restore automation run after fresh session persistence failure");
            }
            send_control(ServerMsg::Error {
                agent_id: Some(agent_id),
                message: format!(
                    "failed to replace the prior ACP provider session safely: {error}"
                ),
            });
            return;
        }
    }
    let cwd = state
        .store
        .agent_cwd(&agent_id)
        .unwrap_or_else(|_| ".".to_string());
    match spawn_agent_inner(
        state,
        Some(&row.0),
        None,
        &row.1,
        &launch_command,
        &cwd,
        row.5.as_deref(),
        &row.6,
        row.7.as_deref(),
        row.8.as_deref(),
        None,
        None,
        Some(vec![launch_command.clone()]),
        None,
        false,
        false,
        false,
        None,
    ) {
        Ok((id, board, ready)) => {
            if let Err(error) = state.store.automation_supersede_agent(&agent_id) {
                warn!(%error, agent_id = %agent_id, "failed to supersede automation run for fresh session");
            }
            let session = prepared.map(|prepared| prepared.descriptor);
            if let Some(descriptor) = session
                .as_ref()
                .filter(|descriptor| descriptor.provider != "acp")
            {
                if let Err(error) = state.store.set_agent_session(&id, descriptor) {
                    warn!(%error, "failed to persist fresh provider session descriptor");
                }
            }
            if let Err(error) = state.store.fork_agent_thread(&id) {
                warn!(%error, agent_id = %id, "failed to fork durable conversation thread for fresh session");
            } else if let Err(error) = state.store.ensure_agent_thread(&id) {
                warn!(%error, agent_id = %id, "failed to refresh fresh conversation thread metadata");
            } else {
                send_control(ServerMsg::ThreadChanged {
                    agent_id: id.clone(),
                });
            }
            let _ = ready.send(());
            let worktree = state
                .agents
                .worktree(&id)
                .map(|p| p.to_string_lossy().to_string());
            send_control(ServerMsg::Spawned {
                private: crate::agent_is_private(state, &id),
                agent_id: id,
                name: row.1,
                command: row.2,
                permission: row.6,
                workspace_id: row.5,
                board_id: board.or(row.7),
                fallback_from: None,
                worktree,
                session,
            });
        }
        Err(error) => {
            let _ = state.store.agent_resume_failed(&agent_id);
            if let Err(reactivate_error) = state
                .store
                .automation_reactivate_fresh_pending_agent(&agent_id)
            {
                warn!(error = %reactivate_error, agent_id = %agent_id, "failed to restore automation run after fresh launch failure");
            }
            send_control(ServerMsg::Error {
                agent_id: Some(agent_id),
                message: error.to_string(),
            });
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_delegate(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    from: String,
    name: String,
    command: String,
    task: String,
    cwd: String,
    workspace_id: Option<String>,
    permission: Option<String>,
    account_id: Option<String>,
    board_id: Option<String>,
    initial_input: Option<String>,
    request_id: Option<String>,
    bot_reservation_trusted: bool,
    queue_async: bool,
    direct_control: Option<DirectControlTx>,
) {
    if queue_async {
        let Some(direct_control) = direct_control else {
            execute_delegate_job(
                state,
                send_control,
                from,
                name,
                command,
                task,
                cwd,
                workspace_id,
                permission,
                account_id,
                board_id,
                initial_input,
                request_id,
                bot_reservation_trusted,
            );
            return;
        };
        let job = DelegateJob {
            state: state.clone(),
            direct: direct_control,
            from: from.clone(),
            name: name.clone(),
            command: command.clone(),
            task: task.clone(),
            cwd: cwd.clone(),
            workspace_id: workspace_id.clone(),
            permission: permission.clone(),
            account_id: account_id.clone(),
            board_id: board_id.clone(),
            initial_input: initial_input.clone(),
            request_id: request_id.clone(),
            bot_reservation_trusted,
        };
        if spawn_queue()
            .try_send(SpawnWork::Delegate(Box::new(job)))
            .is_ok()
        {
            return;
        }
        // Correctness beats nonblocking behavior in the rare full-queue case:
        // the launch must not be dropped merely because other worktrees are
        // still being created.
        warn!("spawn queue full; running delegation inline");
    }
    execute_delegate_job(
        state,
        send_control,
        from,
        name,
        command,
        task,
        cwd,
        workspace_id,
        permission,
        account_id,
        board_id,
        initial_input,
        request_id,
        bot_reservation_trusted,
    );
}

#[allow(clippy::too_many_arguments)]
fn execute_delegate_job(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    from: String,
    name: String,
    command: String,
    task: String,
    cwd: String,
    workspace_id: Option<String>,
    permission: Option<String>,
    account_id: Option<String>,
    board_id: Option<String>,
    initial_input: Option<String>,
    request_id: Option<String>,
    bot_reservation_trusted: bool,
) {
    // A delegation IS a spawn + a persisted edge. The edge returns
    // when the child's PTY prints `CANVAS_RESULT: <summary>`.
    match state
        .store
        .prepare_delegation_dispatch(&from, request_id.as_deref())
    {
        Ok(crate::store::DelegationDispatch::New) => {}
        Ok(crate::store::DelegationDispatch::Uncertain { request_id }) => {
            send_control(ServerMsg::DelegationDispatchUncertain {
                request_id,
                from,
                name,
                message: "The previous attempt has no confirmed ticket.".into(),
            });
            return;
        }
        Ok(crate::store::DelegationDispatch::Accepted {
            request_id,
            edge_id,
            child_id,
        }) => {
            send_control(ServerMsg::DelegationAlreadyAccepted {
                request_id,
                edge_id,
                from,
                to: child_id,
            });
            return;
        }
        Err(error) => {
            let message = format!("could not check delegation dispatch: {error:#}");
            if let Some(request_id) = request_id {
                send_control(ServerMsg::DelegationRejected {
                    request_id,
                    from,
                    name,
                    message,
                });
            } else {
                send_control(ServerMsg::Error {
                    agent_id: None,
                    message,
                });
            }
            return;
        }
    }
    let parent_level = state.store.agent_permission(&from).ok().flatten();
    let requested = protocol::normalize_permission(permission.as_deref());
    let level = protocol::clamp_to_parent(requested, parent_level.as_deref());
    // The child lands on the requested board, else its parent's
    // (orchestrator nodes aren't agents — they carry theirs over).
    let parent_board = board_id.or(state.store.agent_board(&from).ok().flatten());
    match spawn_agent(
        state,
        &name,
        &command,
        &cwd,
        workspace_id.as_deref(),
        level,
        parent_board.as_deref(),
        account_id.as_deref(),
        initial_input.as_deref(),
        None,
        None,
        None,
        bot_reservation_trusted,
        false,
    ) {
        Ok((id, board, ready)) => {
            let edge_id = format!("edge-{}", &id[..8.min(id.len())]);
            if let Err(e) =
                state
                    .store
                    .delegation_created(&edge_id, &from, &id, &task, request_id.as_deref())
            {
                cleanup_unregistered_agent(state, &id);
                let message = format!("failed to persist delegation before announcing spawn: {e}");
                if let Some(request_id) = request_id {
                    send_control(ServerMsg::DelegationDispatchUncertain {
                        request_id,
                        from,
                        name,
                        message,
                    });
                } else {
                    send_control(ServerMsg::Error {
                        agent_id: Some(id),
                        message,
                    });
                }
                return;
            }
            state
                .pending_results
                .lock()
                .unwrap()
                .insert(id.clone(), edge_id.clone());
            // The delegation ticket is the registration the exit
            // watcher needs — release it only now that the ticket
            // is in place.
            let _ = ready.send(());
            if let Some(text) = initial_input {
                // Type the brief once the CLI has booted (same delay
                // as spawn_agent). The fallback-state copy is NOT
                // cleared on write — the original dying within
                // seconds of launch means its copy of the brief never
                // completed, so re-running it on the replacement is
                // correct.
                let gate_state = state.clone();
                let target = id.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    if gate_state.agents.is_acp(&target) {
                        let _ = gate_state.agents.write_prompt(&target, &text, None);
                    } else {
                        let mut data = text.into_bytes();
                        data.push(b'\r');
                        let _ = gated_write(&gate_state, &target, &data);
                    }
                });
            }
            let wt = state
                .agents
                .worktree(&id)
                .map(|p| p.to_string_lossy().to_string());
            send_control(ServerMsg::Spawned {
                private: crate::agent_is_private(state, &id),
                agent_id: id.clone(),
                name,
                command,
                permission: level.to_string(),
                workspace_id: match state.store.agent_record(&id) {
                    Ok(Some(row)) => row.5,
                    _ => workspace_id.clone(),
                },
                board_id: board,
                fallback_from: None,
                worktree: wt,
                session: state.store.agent_session(&id).ok().flatten(),
            });
            send_control(ServerMsg::Delegation {
                request_id,
                edge_id,
                from,
                to: id,
                task,
            });
        }
        Err(e) => {
            if let Some(request_id) = request_id {
                send_control(ServerMsg::DelegationRejected {
                    request_id,
                    from,
                    name,
                    message: e.to_string(),
                });
            } else {
                send_control(ServerMsg::Error {
                    agent_id: None,
                    message: e.to_string(),
                });
            }
        }
    }
}

pub(crate) fn handle_pty_input(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
    data: String,
) {
    match base64::engine::general_purpose::STANDARD.decode(&data) {
        Ok(bytes) => {
            gated_write(state, &agent_id, &bytes);
        }
        Err(e) => send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: format!("bad base64: {e}"),
        }),
    }
}

pub(crate) fn handle_approve_input(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
) {
    let result = write_approved_input(&state.pending_inputs, &agent_id, |bytes| {
        state
            .agents
            .write(&agent_id, bytes)
            .map_err(|error| error.to_string())
    });
    match result {
        Ok(()) => {
            if let Err(error) = state.store.append_thread_event(
                &agent_id,
                "approval",
                "operator",
                "",
                None,
                serde_json::json!({ "decision": "approved" }),
            ) {
                warn!(%error, agent_id = %agent_id, "failed to record durable input approval");
            } else {
                send_control(ServerMsg::ThreadChanged {
                    agent_id: agent_id.clone(),
                });
            }
            send_control(ServerMsg::ApprovalResolved {
                agent_id,
                approved: true,
            });
        }
        Err(message) => {
            let pending = message.is_some();
            send_control(ServerMsg::ApprovalFailed {
                agent_id,
                pending,
                message: message
                    .unwrap_or_else(|| "approval expired or already resolved".to_string()),
            });
        }
    }
}

pub(crate) fn handle_deny_input(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
) {
    if state
        .pending_inputs
        .lock()
        .unwrap()
        .remove(&agent_id)
        .is_some()
    {
        if let Err(error) = state.store.append_thread_event(
            &agent_id,
            "approval",
            "operator",
            "",
            None,
            serde_json::json!({ "decision": "denied" }),
        ) {
            warn!(%error, agent_id = %agent_id, "failed to record durable input denial");
        } else {
            send_control(ServerMsg::ThreadChanged {
                agent_id: agent_id.clone(),
            });
        }
        send_control(ServerMsg::ApprovalResolved {
            agent_id,
            approved: false,
        });
    } else {
        send_control(ServerMsg::ApprovalFailed {
            agent_id,
            pending: false,
            message: "approval expired or already resolved".to_string(),
        });
    }
}

pub(crate) fn handle_cancel_acp_permission(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
    permission_id: u64,
) {
    if let Err(error) = state.agents.cancel_acp_permission(&agent_id, permission_id) {
        let pending = state
            .agents
            .acp_permission_pending(&agent_id, permission_id);
        send_control(ServerMsg::AcpPermissionDecisionFailed {
            agent_id,
            permission_id,
            pending,
            message: error.to_string(),
        });
    }
}

pub(crate) fn handle_decide_acp_permission(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
    permission_id: u64,
    option_id: String,
    kind: canvasd::acp_runtime::AcpPermissionKind,
) {
    if let Err(error) =
        state
            .agents
            .decide_acp_permission(&agent_id, permission_id, &option_id, kind)
    {
        let pending = state
            .agents
            .acp_permission_pending(&agent_id, permission_id);
        send_control(ServerMsg::AcpPermissionDecisionFailed {
            agent_id,
            permission_id,
            pending,
            message: error.to_string(),
        });
    }
}

pub(crate) fn handle_pty_resize(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
    cols: u16,
    rows: u16,
    request_id: Option<String>,
) {
    match state.agents.resize(&agent_id, cols, rows) {
        Ok(()) => {
            if let Some(request_id) = request_id {
                send_control(ServerMsg::PtyResized {
                    agent_id,
                    request_id,
                });
            }
        }
        Err(e) => send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_confirm_destructive(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
    action: String,
) {
    // The ONLY path to destructive actions — never prompt text.
    match action.as_str() {
        "kill" => {
            // A deliberate kill is operator intent — never retry.
            // Disarm BEFORE signaling the PTY: the exit watcher fires
            // as soon as the process closes and would claim the retry
            // while the kill was still returning.
            state.pending_fallbacks.lock().unwrap().remove(&agent_id);
            match state.agents.kill(&agent_id) {
                Ok(()) => {
                    // The explicit destructive control path emits its status
                    // before the PTY exit watcher runs. Reconcile a linked bot
                    // execution first so clients can never observe a dead
                    // process while its durable run still claims `started`.
                    let _ = state.store.bot_run_agent_exited(&agent_id, None);
                    let _ = state.store.agent_status(&agent_id, "exited");
                    send_control(ServerMsg::Status {
                        agent_id,
                        status: AgentStatus::Exited,
                        source: canvasd::protocol::StatusSource::Process,
                    });
                }
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: format!("{e:#}"),
                }),
            }
        }
        "forget" => {
            // Remove an (exited) agent from the db so the next
            // snapshot stops resurrecting it — "clear done".
            // Forget is operator intent too — a live agent cleared
            // within seconds of launch must not respawn as a fallback.
            // Disarm BEFORE the kill so the exit watcher can't claim
            // the retry in between.
            let cleanup_private = crate::agent_is_private(state, &agent_id);
            let cleanup_context =
                state
                    .store
                    .agent_record(&agent_id)
                    .ok()
                    .flatten()
                    .and_then(|row| {
                        state
                            .store
                            .agent_repo_root(&agent_id, &state.repo_root)
                            .ok()
                            .map(|repo| (row.1, repo))
                    });
            state.pending_fallbacks.lock().unwrap().remove(&agent_id);
            // no-op if the agent is already gone
            let _ = state.agents.kill(&agent_id);
            match state.store.remove_agent(&agent_id) {
                Ok(()) => {
                    if let Some((name, repo_root)) = cleanup_context {
                        let events = state.events.clone();
                        let cleanup_agent_id = agent_id.clone();
                        std::thread::spawn(move || {
                            let message = canvasd::agent::worktree_cleanup_notice(
                                &repo_root,
                                &cleanup_agent_id,
                                &name,
                            );
                            if !cleanup_private {
                                if let Some(message) = message {
                                    let _ =
                                        events.send(Event::Control(ServerMsg::Notice { message }));
                                }
                            }
                        });
                    }
                    send_control(ServerMsg::Status {
                        agent_id,
                        status: AgentStatus::Exited,
                        source: canvasd::protocol::StatusSource::Process,
                    });
                }
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: e.to_string(),
                }),
            }
        }
        other => send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: format!("unknown destructive action: {other}"),
        }),
    }
}

pub(crate) fn handle_kill_agent(
    _state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
) {
    // Direct kill requests are refused: require ConfirmDestructive.
    send_control(ServerMsg::Error {
        agent_id: Some(agent_id),
        message: "kill requires confirm_destructive".into(),
    });
}

pub(crate) fn handle_move_node(
    state: &Arc<AppState>,
    _send_control: &impl Fn(ServerMsg),
    agent_id: String,
    x: f64,
    y: f64,
) {
    if let Err(e) = state.store.save_node_position(&agent_id, x, y) {
        warn!(error = %e, "failed to save node position");
    }
}

pub(crate) fn handle_create_account(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    cli: String,
    label: String,
    env: Option<String>,
) {
    let account_id = format!("acct-{}", &uuid_like()[..8]);
    let dir = format!(".canvas/accounts/{account_id}");
    if let Err(e) = std::fs::create_dir_all(state.repo_root.join(&dir)) {
        warn!(error = %e, "failed to create account dir");
    }
    match state
        .store
        .account_created(&account_id, &cli, &label, &dir, env.as_deref())
    {
        Ok(()) => send_control(ServerMsg::AccountCreated {
            account_id,
            cli,
            label,
            env,
        }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_delete_account(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    account_id: String,
) {
    match state.store.account_deleted(&account_id) {
        Ok(()) => send_control(ServerMsg::AccountDeleted { account_id }),
        Err(e) => send_control(ServerMsg::Error {
            agent_id: None,
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_pause_agent(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
) {
    match state.agents.suspend_many(std::slice::from_ref(&agent_id)) {
        Ok(affected) => send_control(ServerMsg::AgentControlResult {
            agent_id: Some(agent_id),
            action: "paused".into(),
            affected,
        }),
        Err(message) => send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message,
        }),
    }
}

pub(crate) fn handle_continue_agent(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
) {
    match state.agents.resume_many(std::slice::from_ref(&agent_id)) {
        Ok(affected) => send_control(ServerMsg::AgentControlResult {
            agent_id: Some(agent_id),
            action: "resumed".into(),
            affected,
        }),
        Err(message) => send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message,
        }),
    }
}

pub(crate) fn handle_pause_all(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    board_id: Option<String>,
) {
    let board = board_id.unwrap_or_else(|| "main".to_string());
    match state.agents.suspend_many(&loop_targets(state, &board, "*")) {
        Ok(n) => send_control(ServerMsg::AgentProcessesPaused { count: n }),
        Err(message) => send_control(ServerMsg::Error {
            agent_id: None,
            message,
        }),
    }
}

pub(crate) fn handle_resume_all(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    board_id: Option<String>,
) {
    let board = board_id.unwrap_or_else(|| "main".to_string());
    match state.agents.resume_many(&loop_targets(state, &board, "*")) {
        Ok(n) => send_control(ServerMsg::AgentProcessesResumed { count: n }),
        Err(message) => send_control(ServerMsg::Error {
            agent_id: None,
            message,
        }),
    }
}

pub(crate) fn handle_respawn_agent(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
) {
    match respawn_agent(state, &agent_id) {
        Ok(()) => {}
        Err(e) => send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: e.to_string(),
        }),
    }
}

pub(crate) fn handle_transcript(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
) {
    // Dead agents keep no live PTY — replay their on-disk
    // transcript through the normal output channel.
    match state.agents.scrollback(&agent_id) {
        Some(buf) if !buf.is_empty() => {
            let private = crate::agent_is_private(state, &agent_id);
            let _ = state.events.send(Event::PtyOutput(agent_id, buf, private));
        }
        _ => send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: "no transcript for agent".into(),
        }),
    }
}

fn agent_worktree_dir(state: &Arc<AppState>, agent_id: &str) -> Option<PathBuf> {
    let repo = state.store.agent_repo(agent_id).ok().flatten();
    let worktree = state.store.agent_worktree(agent_id).ok().flatten();
    canvasd::gitship::worktree_for_agent(&state.repo_root, repo, worktree)
}

fn fork_agent_copy(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: &str,
    initial_input: Option<String>,
    origin_thread_id: Option<String>,
    acp_fork_source_session_id: Option<String>,
) -> Result<(String, String), String> {
    let row = match state.store.agent_record(agent_id) {
        Ok(Some(row)) => row,
        Ok(None) => return Err("agent session not found".into()),
        Err(error) => return Err(error.to_string()),
    };
    let (_, source_name, command, _, _, workspace_id, permission, board_id, account_id) = row;
    let source_cwd = state
        .store
        .agent_cwd(agent_id)
        .map_err(|error| error.to_string())?;
    let Some(source_worktree) = agent_worktree_dir(state, agent_id) else {
        return Err("no worktree for agent".into());
    };
    let repo_root = workspace_id
        .as_deref()
        .and_then(|workspace| state.store.workspace_repo(workspace).ok().flatten())
        .map(PathBuf::from)
        .unwrap_or_else(|| state.repo_root.clone());
    let fork_name = format!("{source_name} fork");
    let prepared =
        canvasd::fork::prepare_copy(&state.agents, &repo_root, &source_worktree, &fork_name)
            .map_err(|error| error.to_string())?;
    let target_worktree = prepared.target_worktree.clone();
    match spawn_agent_preallocated(
        state,
        &prepared.agent_id,
        &fork_name,
        &command,
        &source_cwd,
        workspace_id.as_deref(),
        &permission,
        board_id.as_deref(),
        account_id.as_deref(),
        initial_input.as_deref(),
        None,
        acp_fork_source_session_id.as_deref(),
    ) {
        Ok((forked_id, board, ready)) => {
            let _ = ready.send(());
            if let Some(origin_thread_id) = origin_thread_id {
                if let Err(error) = state
                    .store
                    .mark_agent_thread_origin(&forked_id, &origin_thread_id)
                {
                    warn!(%error, agent_id = %forked_id, "failed to record conversation fork provenance");
                }
            }
            if let Some(text) = initial_input {
                // Same boot delay as ordinary quick requests. ACP receives one
                // structured prompt; PTY providers receive the flattened seed as
                // one line plus Enter.
                let gate_state = state.clone();
                let target = forked_id.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    if gate_state.agents.is_acp(&target) {
                        let _ = gate_state.agents.write_prompt(&target, &text, None);
                    } else {
                        let mut data = text.into_bytes();
                        data.push(b'\r');
                        let _ = gated_write(&gate_state, &target, &data);
                    }
                });
            }
            let worktree = state
                .agents
                .worktree(&forked_id)
                .map(|path| path.to_string_lossy().to_string());
            send_control(ServerMsg::Spawned {
                private: crate::agent_is_private(state, &forked_id),
                agent_id: forked_id.clone(),
                name: fork_name,
                command,
                permission,
                workspace_id,
                board_id: board,
                fallback_from: None,
                worktree,
                session: state.store.agent_session(&forked_id).ok().flatten(),
            });
            let path_details = crate::dirty_entries(&target_worktree);
            let paths = path_details
                .iter()
                .map(|entry| entry.path.clone())
                .collect::<Vec<_>>();
            send_control(ServerMsg::Diff {
                agent_id: forked_id.clone(),
                files: paths.len() as u32,
                paths,
                path_details,
                branch: crate::worktree_branch(&target_worktree),
            });
            Ok((forked_id, prepared.outcome.output))
        }
        Err(error) => {
            let _ = state.agents.kill(&prepared.agent_id);
            let _ = canvasd::fork::discard_prepared(&repo_root, &prepared);
            Err(error.to_string())
        }
    }
}

pub(crate) fn handle_fork_output(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
    request_id: Option<String>,
) {
    let finish =
        |success: bool, forked_agent_id: Option<String>, output: String, error: Option<String>| {
            send_control(ServerMsg::ForkOutputResult {
                request_id: request_id.clone(),
                agent_id: agent_id.clone(),
                forked_agent_id,
                success,
                output,
                error,
            });
        };
    match fork_agent_copy(state, send_control, &agent_id, None, None, None) {
        Ok((forked_id, output)) => finish(true, Some(forked_id), output, None),
        Err(error) => finish(false, None, String::new(), Some(error)),
    }
}

pub(crate) struct ForkConversationParams {
    pub agent_id: String,
    pub goal: Option<String>,
    pub include_terminal: Option<bool>,
    pub before_seq: Option<i64>,
    pub checkpoint_event_id: Option<String>,
    pub request_id: Option<String>,
}

pub(crate) fn handle_fork_conversation(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    params: ForkConversationParams,
) {
    let ForkConversationParams {
        agent_id,
        goal,
        include_terminal,
        before_seq,
        checkpoint_event_id,
        request_id,
    } = params;
    let finish = |success: bool,
                  forked_agent_id: Option<String>,
                  output: String,
                  error: Option<String>,
                  fork_mode: Option<String>| {
        send_control(ServerMsg::ForkConversationResult {
            request_id: request_id.clone(),
            agent_id: agent_id.clone(),
            forked_agent_id,
            success,
            output,
            error,
            fork_mode,
        });
    };
    let source_name = match state.store.agent_record(&agent_id) {
        Ok(Some(row)) => row.1,
        Ok(None) => {
            finish(
                false,
                None,
                String::new(),
                Some("agent session not found".into()),
                None,
            );
            return;
        }
        Err(error) => {
            finish(false, None, String::new(), Some(error.to_string()), None);
            return;
        }
    };
    let checkpoint = match canvasd::conversation_fork::resolve_conversation_fork_checkpoint(
        &state.store,
        &agent_id,
        before_seq,
        checkpoint_event_id.as_deref(),
    ) {
        Ok(checkpoint) => checkpoint,
        Err(error) => {
            finish(false, None, String::new(), Some(error.to_string()), None);
            return;
        }
    };
    let terminal_tail = if include_terminal.unwrap_or(false) {
        state.agents.scrollback(&agent_id).map(|bytes| {
            canvasd::agent::strip_ansi(&String::from_utf8_lossy(&bytes)).replace('\r', "")
        })
    } else {
        None
    };
    let seed = match canvasd::conversation_fork::build_conversation_fork_seed(
        &state.store,
        &agent_id,
        &source_name,
        goal.as_deref().unwrap_or(""),
        terminal_tail.as_deref(),
        checkpoint.before_seq,
        checkpoint.thread_id.as_deref(),
    ) {
        Ok(seed) => seed,
        Err(error) => {
            finish(false, None, String::new(), Some(error.to_string()), None);
            return;
        }
    };
    let mut exact_fork_hold = state.agents.acp_try_begin_exact_fork(&agent_id);
    let exact_source_session_id = if exact_fork_hold.is_some() {
        match canvasd::conversation_fork::exact_provider_fork_source_session(
            &state.store,
            &agent_id,
            checkpoint.before_seq,
            checkpoint_event_id.as_deref(),
            state.agents.acp_fork_capable(&agent_id),
            state.agents.acp_provider_session_id(&agent_id).as_deref(),
        ) {
            Ok(session_id) => session_id,
            Err(error) => {
                finish(false, None, String::new(), Some(error.to_string()), None);
                return;
            }
        }
    } else {
        None
    };
    if exact_source_session_id.is_none() {
        drop(exact_fork_hold.take());
    }
    let (prompt, fork_mode) = if exact_source_session_id.is_some() {
        (
            canvasd::conversation_fork::render_exact_conversation_fork_prompt(
                goal.as_deref().unwrap_or(""),
            ),
            "provider_exact",
        )
    } else {
        (seed.prompt, "context_seed")
    };
    let forked = fork_agent_copy(
        state,
        send_control,
        &agent_id,
        Some(prompt),
        seed.origin_thread_id,
        exact_source_session_id,
    );
    match forked {
        Ok((forked_id, output)) => finish(
            true,
            Some(forked_id),
            output,
            None,
            Some(fork_mode.to_string()),
        ),
        Err(error) => finish(false, None, String::new(), Some(error), None),
    }
}

pub(crate) struct GitShipParams {
    pub target: String,
    pub message: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    pub paths: Option<Vec<String>>,
    pub request_id: Option<String>,
}

pub(crate) fn handle_git_ship(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
    params: GitShipParams,
) {
    let GitShipParams {
        target,
        message,
        title,
        body,
        paths,
        request_id,
    } = params;
    let finish = |target_name: &str,
                  success: bool,
                  stage: String,
                  committed: bool,
                  pushed: bool,
                  output: String,
                  commit_sha: Option<String>,
                  pr_url: Option<String>,
                  remaining_paths: Option<Vec<String>>,
                  error: Option<String>| {
        send_control(ServerMsg::GitShipResult {
            request_id: request_id.clone(),
            agent_id: agent_id.clone(),
            target: target_name.to_string(),
            success,
            stage,
            committed,
            pushed,
            output,
            commit_sha,
            pr_url,
            remaining_paths,
            error,
        });
    };
    let target = match canvasd::gitship::ShipTarget::parse(&target) {
        Ok(target) => target,
        Err(error) => {
            finish(
                "unknown",
                false,
                error.stage.to_string(),
                false,
                false,
                String::new(),
                None,
                None,
                None,
                Some(error.message),
            );
            return;
        }
    };
    let Some(dir) = agent_worktree_dir(state, &agent_id) else {
        finish(
            target.as_str(),
            false,
            "worktree".into(),
            false,
            false,
            String::new(),
            None,
            None,
            None,
            Some("no worktree for agent".into()),
        );
        return;
    };
    let request = canvasd::gitship::ShipRequest {
        target,
        message,
        title,
        body,
        paths,
    };
    match canvasd::gitship::ship(&dir, &request) {
        Ok(outcome) => finish(
            target.as_str(),
            true,
            target.as_str().into(),
            outcome.committed,
            outcome.pushed,
            outcome.output,
            outcome.commit_sha,
            outcome.pr_url,
            outcome.remaining_paths,
            None,
        ),
        Err(error) => finish(
            target.as_str(),
            false,
            error.stage.to_string(),
            error.committed,
            error.pushed,
            error.output,
            error.commit_sha,
            None,
            None,
            Some(error.message),
        ),
    }
}

pub(crate) fn handle_git_push(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
) {
    // Resolve under the agent's own workspace repo — an agent in an
    // external workspace pushes its branch there, not under CANVAS_REPO.
    let wt = agent_worktree_dir(state, &agent_id);
    match wt {
        Some(dir) => {
            let out = canvasd::git::command().and_then(|mut command| {
                command
                    .args(["-C"])
                    .arg(&dir)
                    .args(["push", "-u", "origin", "HEAD"])
                    .output()
                    .map_err(anyhow::Error::from)
            });
            match out {
                Ok(o) if o.status.success() => send_control(ServerMsg::GitPushed {
                    agent_id,
                    output: String::from_utf8_lossy(&o.stderr).trim().to_string(),
                }),
                Ok(o) => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: format!("git push: {}", String::from_utf8_lossy(&o.stderr).trim()),
                }),
                Err(e) => send_control(ServerMsg::Error {
                    agent_id: Some(agent_id),
                    message: e.to_string(),
                }),
            }
        }
        None => send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: "no worktree for agent".into(),
        }),
    }
}

pub(crate) fn handle_diff_detail(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    agent_id: String,
) {
    // Live agents come from the manager; exited agents fall back
    // to their persisted worktree path so a done node's diff is
    // still readable.
    let wt = state.agents.worktree(&agent_id).or_else(|| {
        state
            .store
            .agent_worktree_abs(&agent_id, &state.repo_root)
            .ok()
            .flatten()
    });
    match wt {
        Some(wt) => send_control(ServerMsg::DiffDetail {
            agent_id,
            diff: dirty_diff(&wt),
        }),
        None => send_control(ServerMsg::Error {
            agent_id: Some(agent_id),
            message: "no such agent".into(),
        }),
    }
}
