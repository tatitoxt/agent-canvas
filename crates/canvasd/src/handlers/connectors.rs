use crate::*;
use canvasd::connectors::service::{ConnectorService, SlackPostActor, SlackPostCommand};
use canvasd::store::connectors::{ConnectorGrant, ConnectorRecord};

fn connector_service(state: &Arc<AppState>) -> ConnectorService {
    ConnectorService::new(
        state.store.clone(),
        state.connector_secrets.clone(),
        state.slack_api_base.clone(),
    )
}

fn connector_error(request_id: String, message: impl Into<String>) -> ServerMsg {
    ServerMsg::SlackConnectResult {
        request_id,
        success: false,
        connector: None,
        error: Some(message.into()),
    }
}

fn connector_ok(request_id: String, connector: ConnectorRecord) -> ServerMsg {
    ServerMsg::SlackConnectResult {
        request_id,
        success: true,
        connector: Some(connector),
        error: None,
    }
}

fn grant_error(request_id: String, message: impl Into<String>) -> ServerMsg {
    ServerMsg::ConnectorGrantResult {
        request_id,
        success: false,
        grant: None,
        error: Some(message.into()),
    }
}

fn grant_ok(request_id: String, grant: ConnectorGrant) -> ServerMsg {
    ServerMsg::ConnectorGrantResult {
        request_id,
        success: true,
        grant: Some(grant),
        error: None,
    }
}

pub(crate) fn handle_connector_list(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    request_id: String,
    board_id: Option<String>,
) {
    let board_id = board_id.unwrap_or_else(|| "main".to_string());
    let result = connector_service(state).inventory(&board_id);
    let (connectors, grants, audit_rows, error) = match result {
        Ok((connectors, grants, audit_rows)) => (connectors, grants, audit_rows, None),
        Err(error) => (vec![], vec![], vec![], Some(error)),
    };
    send_control(ServerMsg::ConnectorListResult {
        request_id,
        board_id,
        connectors,
        grants,
        audit: audit_rows,
        error,
    });
}

pub(crate) fn handle_slack_connect(
    state: &Arc<AppState>,
    request_id: String,
    label: String,
    token: String,
    board_id: Option<String>,
) {
    let worker_state = state.clone();
    std::thread::spawn(move || {
        let service = connector_service(&worker_state);
        let msg = match service.connect_slack(&label, &token, board_id) {
            Ok(connector) => connector_ok(request_id, connector),
            Err(error) => connector_error(request_id, error),
        };
        let _ = worker_state.events.send(Event::Control(msg));
    });
}

pub(crate) fn handle_slack_disconnect(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    request_id: String,
    connector_id: String,
    board_id: Option<String>,
) {
    let outcome = connector_service(state).disconnect_slack(&connector_id, board_id);
    send_control(match outcome {
        Ok(connector) => connector_ok(request_id, connector),
        Err(error) => connector_error(request_id, error),
    });
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_slack_grant_create(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    request_id: String,
    connector_id: String,
    channel: String,
    holder_kind: String,
    holder_id: String,
    board_id: Option<String>,
    mode: String,
) {
    let outcome = connector_service(state).create_slack_grant(
        &connector_id,
        &channel,
        holder_kind,
        holder_id,
        board_id,
        mode,
    );
    send_control(match outcome {
        Ok(grant) => grant_ok(request_id, grant),
        Err(error) => grant_error(request_id, error),
    });
}

pub(crate) fn handle_slack_grant_enabled(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    request_id: String,
    grant_id: String,
    enabled: bool,
) {
    let outcome = connector_service(state).set_slack_grant_enabled(&grant_id, enabled);
    send_control(match outcome {
        Ok(grant) => grant_ok(request_id, grant),
        Err(error) => grant_error(request_id, error),
    });
}

pub(crate) fn handle_slack_grant_delete(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    request_id: String,
    grant_id: String,
) {
    let outcome = connector_service(state).delete_slack_grant(&grant_id);
    send_control(match outcome {
        Ok(grant) => grant_ok(request_id, grant),
        Err(error) => grant_error(request_id, error),
    });
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_slack_post(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    principal: &ClientPrincipal,
    request_id: String,
    connector_id: Option<String>,
    channel: String,
    text: String,
    board_id: Option<String>,
) {
    let actor = match principal {
        ClientPrincipal::Operator => SlackPostActor::Operator,
        ClientPrincipal::Agent(agent_id) => SlackPostActor::Agent(agent_id.clone()),
        ClientPrincipal::Observer => SlackPostActor::Observer,
    };
    let service = connector_service(state);
    let prepared = match service.prepare_slack_post(SlackPostCommand {
        connector_id,
        channel,
        text,
        board_id,
        actor,
    }) {
        Ok(prepared) => prepared,
        Err(failure) => {
            send_control(ServerMsg::SlackPostResult {
                request_id,
                success: false,
                connector_id: failure.connector_id,
                channel: failure.channel,
                ts: None,
                agent_id: failure.agent_id,
                error: Some(failure.message),
            });
            return;
        }
    };
    let worker_state = state.clone();
    std::thread::spawn(move || {
        let outcome = service.perform_slack_post(prepared);
        let msg = match outcome {
            Ok(success) => ServerMsg::SlackPostResult {
                request_id,
                success: true,
                connector_id: Some(success.connector_id),
                channel: success.channel,
                ts: Some(success.ts),
                agent_id: success.agent_id,
                error: None,
            },
            Err(failure) => ServerMsg::SlackPostResult {
                request_id,
                success: false,
                connector_id: failure.connector_id,
                channel: failure.channel,
                ts: None,
                agent_id: failure.agent_id,
                error: Some(failure.message),
            },
        };
        let _ = worker_state.events.send(Event::Control(msg));
    });
}
