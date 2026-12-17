//! Shared Plan-DAG task launch preparation.
//!
//! The daemon websocket and the native shell have separate spawn pipelines,
//! but a task launch must mean the same thing in both: validate durable task
//! readiness, pin the spawn to the task scope, derive the agent prompt from
//! SQLite, then claim the task for the spawned identity.

use crate::protocol::ServerMsg;
use crate::store::tasks::{PlanTask, PlanTaskAction};
use crate::store::Store;

pub struct PlanLaunch {
    pub task: PlanTask,
    pub workspace_id: Option<String>,
    pub board_id: String,
    pub initial_input: String,
}

fn text_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn launch_prompt(task: &PlanTask, extra: Option<&str>) -> String {
    let mut prompt = format!(
        "Canvas plan task #{}: {}. This worktree is assigned to that task. First run `canvasctl task show {}` and follow its brief. Use `canvasctl task note/ask/finish` for progress, human decisions and completion; finish only after real validation.",
        task.id,
        text_line(&task.title),
        task.id,
    );
    if let Some(extra) = extra.map(text_line).filter(|extra| !extra.is_empty()) {
        prompt.push_str(" Additional operator instructions: ");
        prompt.push_str(&extra);
    }
    prompt
}

/// Validate a ready task and normalize the spawn scope/prompt around it.
/// `extra` is optional operator instruction text; it is never trusted as the
/// task definition because SQLite remains the source of truth.
pub fn prepare_plan_launch(
    store: &Store,
    task_id: i64,
    requested_workspace_id: Option<&str>,
    requested_board_id: Option<&str>,
    extra: Option<&str>,
) -> Result<PlanLaunch, String> {
    let detail = store
        .plan_task_detail(task_id)
        .map_err(|error| error.to_string())?
        .ok_or_else(|| format!("task {task_id} does not exist"))?;
    let task = detail.task;
    if task.state != "todo" {
        return Err(format!(
            "only todo tasks can launch; task {task_id} is {}",
            task.state
        ));
    }
    if !task.ready {
        return Err(format!(
            "task {task_id} is blocked by unfinished dependencies"
        ));
    }
    let workspace_id = if let Some(task_workspace) = task.workspace_id.clone() {
        if requested_workspace_id.is_some_and(|workspace| workspace != task_workspace.as_str()) {
            return Err("spawn workspace does not match the plan task".to_string());
        }
        Some(task_workspace)
    } else {
        requested_workspace_id.map(str::to_string)
    };
    if requested_board_id.is_some_and(|board| board != task.board_id) {
        return Err("spawn board does not match the plan task".to_string());
    }
    let initial_input = launch_prompt(&task, extra);
    Ok(PlanLaunch {
        board_id: task.board_id.clone(),
        initial_input,
        workspace_id,
        task,
    })
}

pub fn start_plan_launch(store: &Store, task_id: i64, agent_id: &str) -> Result<(), String> {
    store
        .plan_task_action(
            PlanTaskAction::Start {
                task_id,
                agent_id: Some(agent_id.to_string()),
            },
            "operator",
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Build the board refresh for a Plan-DAG mutation. Transports decide whether
/// it is broadcast or requester-scoped; the shape stays identical.
pub fn plan_tasks_changed_event(store: &Store, board_id: &str) -> Option<ServerMsg> {
    let tasks = store
        .plan_task_action(
            PlanTaskAction::List {
                board_id: board_id.to_string(),
                state: None,
                include_events: false,
            },
            "operator",
        )
        .ok()?
        .tasks;
    Some(ServerMsg::PlanTasksChanged {
        board_id: board_id.to_string(),
        tasks,
    })
}
