use crate::*;
use canvasd::connectors::{secrets::ConnectorSecretStore, slack};
use canvasd::store::connectors::{
    validate_connector, ConnectorGrant, ConnectorRecord, NewConnector, NewConnectorAudit,
    NewConnectorGrant,
};

const SLACK_POST: &str = "slack.post";
const SLACK_SECRET_KIND: &str = "bot-token";

fn api_base(state: &Arc<AppState>) -> String {
    state
        .slack_api_base
        .lock()
        .map(|base| base.clone())
        .unwrap_or_else(|_| slack::DEFAULT_API_BASE.to_string())
}

fn secret_connector_key(state: &Arc<AppState>, connector_id: &str) -> String {
    format!("canvas:{}:{connector_id}", state.store.canvas_id())
}

fn secret_store(state: &Arc<AppState>) -> Result<Arc<ConnectorSecretStore>, String> {
    state
        .connector_secrets
        .clone()
        .ok_or_else(|| "connector secret storage is unavailable on this host".to_string())
}

#[allow(clippy::too_many_arguments)]
fn audit(
    state: &Arc<AppState>,
    board_id: &str,
    connector_id: Option<&str>,
    grant_id: Option<&str>,
    agent_id: Option<&str>,
    capability: &str,
    resource: Option<&str>,
    status: &str,
    detail: Option<String>,
) {
    let event = NewConnectorAudit {
        id: format!("audit-{}", uuid_like()),
        connector_id: connector_id.map(str::to_string),
        grant_id: grant_id.map(str::to_string),
        agent_id: agent_id.map(str::to_string),
        board_id: board_id.to_string(),
        capability: capability.to_string(),
        resource: resource.map(str::to_string),
        status: status.to_string(),
        detail,
    };
    if let Err(error) = state.store.connector_audit_append(&event) {
        warn!(%error, "could not append connector audit event");
    }
}

fn connector_error(request_id: String, message: impl Into<String>) -> ServerMsg {
    ServerMsg::SlackConnectResult {
        request_id,
        success: false,
        connector: None,
        error: Some(message.into()),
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

fn post_error(
    request_id: String,
    connector_id: Option<String>,
    channel: String,
    agent_id: Option<String>,
    message: impl Into<String>,
) -> ServerMsg {
    ServerMsg::SlackPostResult {
        request_id,
        success: false,
        connector_id,
        channel,
        ts: None,
        agent_id,
        error: Some(message.into()),
    }
}

fn validate_board(board_id: &str) -> Result<(), String> {
    if board_id.is_empty()
        || board_id.len() > 160
        || !board_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '#'))
    {
        return Err("invalid board id".into());
    }
    Ok(())
}

pub(crate) fn handle_connector_list(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    request_id: String,
    board_id: Option<String>,
) {
    let board_id = board_id.unwrap_or_else(|| "main".to_string());
    let result = validate_board(&board_id).and_then(|_| {
        let connectors = state.store.connector_list().map_err(|e| e.to_string())?;
        let grants = state
            .store
            .connector_grants_for_board(&board_id)
            .map_err(|e| e.to_string())?;
        let audit = state
            .store
            .connector_audit_recent(&board_id, 40)
            .map_err(|e| e.to_string())?;
        Ok((connectors, grants, audit))
    });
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
    let board_id = board_id.unwrap_or_else(|| "main".to_string());
    if let Err(error) = validate_board(&board_id) {
        let _ = state
            .events
            .send(Event::Control(connector_error(request_id, error)));
        return;
    }
    if label.trim().is_empty() {
        let _ = state.events.send(Event::Control(connector_error(
            request_id,
            "name this Slack connection",
        )));
        return;
    }
    if let Err(error) = slack::validate_token(&token) {
        let _ = state.events.send(Event::Control(connector_error(
            request_id,
            error.to_string(),
        )));
        return;
    }
    let secrets = match secret_store(state) {
        Ok(secrets) => secrets,
        Err(error) => {
            let _ = state
                .events
                .send(Event::Control(connector_error(request_id, error)));
            return;
        }
    };
    let worker_state = state.clone();
    let api_base = api_base(state);
    std::thread::spawn(move || {
        let outcome = (|| -> Result<ConnectorRecord, String> {
            let identity = slack::auth_test(&api_base, &token).map_err(|e| e.to_string())?;
            let team_id = identity
                .team_id
                .clone()
                .unwrap_or_else(|| format!("workspace-{}", uuid_like()));
            let connector_id = format!("slack:{team_id}");
            let external_account = match (identity.team.clone(), identity.team_id.clone()) {
                (Some(team), Some(id)) => Some(format!("{team} ({id})")),
                (Some(team), None) => Some(team),
                (None, Some(id)) => Some(id),
                (None, None) => None,
            };
            let connector = NewConnector {
                id: connector_id,
                service: "slack".into(),
                label: label.trim().to_string(),
                external_account,
                scopes: vec!["chat:write".into()],
            };
            validate_connector(&connector).map_err(|e| e.to_string())?;
            let secret_key = secret_connector_key(&worker_state, &connector.id);
            secrets
                .set(&secret_key, SLACK_SECRET_KIND, &token)
                .map_err(|e| e.to_string())?;
            let record = match worker_state.store.connector_save(&connector) {
                Ok(record) => record,
                Err(error) => {
                    let _ = secrets.delete(&secret_key, SLACK_SECRET_KIND);
                    return Err(error.to_string());
                }
            };
            audit(
                &worker_state,
                &board_id,
                Some(&record.id),
                None,
                None,
                "slack.connect",
                None,
                "succeeded",
                Some("Slack workspace connected for post-only access".into()),
            );
            Ok(record)
        })();
        let msg = match outcome {
            Ok(connector) => ServerMsg::SlackConnectResult {
                request_id,
                success: true,
                connector: Some(connector),
                error: None,
            },
            Err(error) => {
                audit(
                    &worker_state,
                    &board_id,
                    None,
                    None,
                    None,
                    "slack.connect",
                    None,
                    "failed",
                    Some(error.clone()),
                );
                connector_error(request_id, error)
            }
        };
        let _ = worker_state.events.send(Event::Control(msg));
    });
}

fn slack_connector(state: &Arc<AppState>, connector_id: &str) -> Result<ConnectorRecord, String> {
    let connector = state
        .store
        .connector(connector_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Slack connection not found".to_string())?;
    if connector.service != "slack" {
        return Err("connection is not a Slack connector".into());
    }
    Ok(connector)
}

pub(crate) fn handle_slack_disconnect(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    request_id: String,
    connector_id: String,
    board_id: Option<String>,
) {
    let outcome = (|| -> Result<ConnectorRecord, String> {
        slack_connector(state, &connector_id)?;
        let board_id = board_id.unwrap_or_else(|| "main".to_string());
        state
            .store
            .connector_set_state(&connector_id, "disabled")
            .map_err(|e| e.to_string())?;
        secret_store(state)?
            .delete(
                &secret_connector_key(state, &connector_id),
                SLACK_SECRET_KIND,
            )
            .map_err(|e| e.to_string())?;
        audit(
            state,
            &board_id,
            Some(&connector_id),
            None,
            None,
            "slack.disconnect",
            None,
            "succeeded",
            Some("Slack connection disabled and bot token removed".into()),
        );
        state
            .store
            .connector(&connector_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Slack connection disappeared".to_string())
    })();
    send_control(match outcome {
        Ok(connector) => ServerMsg::SlackConnectResult {
            request_id,
            success: true,
            connector: Some(connector),
            error: None,
        },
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
    let outcome = (|| -> Result<ConnectorGrant, String> {
        slack_connector(state, &connector_id)?;
        let board_id = board_id.unwrap_or_else(|| "main".to_string());
        validate_board(&board_id)?;
        let resource = if channel.trim() == "*" {
            "*".to_string()
        } else {
            slack::normalize_channel_id(&channel).map_err(|e| e.to_string())?
        };
        if mode != "allow_always" {
            return Err(
                "the post-only connector currently supports explicit always-allow grants only"
                    .into(),
            );
        }
        let grant = NewConnectorGrant {
            id: format!("grant-{}", uuid_like()),
            connector_id: connector_id.clone(),
            capability: SLACK_POST.into(),
            resource: resource.clone(),
            holder_kind,
            holder_id,
            board_id: board_id.clone(),
            mode,
            expires_at: None,
        };
        let grant = state
            .store
            .connector_grant_create(&grant)
            .map_err(|e| e.to_string())?;
        audit(
            state,
            &board_id,
            Some(&connector_id),
            Some(&grant.id),
            None,
            "slack.grant",
            Some(&resource),
            "succeeded",
            Some(format!(
                "{}:{} may post with allow_always",
                grant.holder_kind, grant.holder_id
            )),
        );
        Ok(grant)
    })();
    send_control(match outcome {
        Ok(grant) => ServerMsg::ConnectorGrantResult {
            request_id,
            success: true,
            grant: Some(grant),
            error: None,
        },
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
    let outcome = (|| -> Result<ConnectorGrant, String> {
        state
            .store
            .connector_grant_set_enabled(&grant_id, enabled)
            .map_err(|e| e.to_string())?;
        let grant = state
            .store
            .connector_grant(&grant_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "connector grant not found".to_string())?;
        audit(
            state,
            &grant.board_id,
            Some(&grant.connector_id),
            Some(&grant.id),
            None,
            "slack.grant",
            Some(&grant.resource),
            "succeeded",
            Some(if enabled {
                "grant enabled".into()
            } else {
                "grant disabled".into()
            }),
        );
        Ok(grant)
    })();
    send_control(match outcome {
        Ok(grant) => ServerMsg::ConnectorGrantResult {
            request_id,
            success: true,
            grant: Some(grant),
            error: None,
        },
        Err(error) => grant_error(request_id, error),
    });
}

fn resolve_post_connector(
    state: &Arc<AppState>,
    connector_id: Option<&str>,
) -> Result<ConnectorRecord, String> {
    if let Some(id) = connector_id {
        let connector = slack_connector(state, id)?;
        if connector.state != "active" {
            return Err("Slack connection is disabled".into());
        }
        return Ok(connector);
    }
    let connectors = state
        .store
        .connector_list()
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|connector| connector.service == "slack" && connector.state == "active")
        .collect::<Vec<_>>();
    match connectors.len() {
        0 => Err("connect a Slack workspace first".into()),
        1 => Ok(connectors.into_iter().next().unwrap()),
        _ => Err("choose which Slack connection to use".into()),
    }
}

fn grant_is_current(grant: &ConnectorGrant, now: &str) -> bool {
    if !grant.enabled {
        return false;
    }
    match &grant.expires_at {
        None => true,
        Some(expires) => expires.len() == now.len() && expires.as_str() > now,
    }
}

fn find_post_grant(
    grants: &[ConnectorGrant],
    connector_id: &str,
    channel: &str,
    board_id: &str,
    holders: &[(&str, &str)],
    now: &str,
) -> Option<ConnectorGrant> {
    for resource_match in [channel, "*"] {
        for grant in grants {
            if grant.connector_id != connector_id
                || grant.capability != SLACK_POST
                || grant.resource != resource_match
                || grant.board_id != board_id
                || !grant_is_current(grant, now)
                || grant.mode != "allow_always"
            {
                continue;
            }
            if holders.iter().any(|(kind, id)| {
                grant.holder_kind == *kind && (grant.holder_id == "*" || grant.holder_id == *id)
            }) {
                return Some(grant.clone());
            }
        }
    }
    None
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
    let normalized_channel = match slack::normalize_channel_id(&channel) {
        Ok(channel) => channel,
        Err(error) => {
            send_control(post_error(
                request_id,
                connector_id,
                channel,
                None,
                error.to_string(),
            ));
            return;
        }
    };
    if let Err(error) = slack::validate_post_text(&text) {
        send_control(post_error(
            request_id,
            connector_id,
            normalized_channel,
            None,
            error.to_string(),
        ));
        return;
    }
    let connector = match resolve_post_connector(state, connector_id.as_deref()) {
        Ok(connector) => connector,
        Err(error) => {
            send_control(post_error(
                request_id,
                connector_id,
                normalized_channel,
                None,
                error,
            ));
            return;
        }
    };

    let (board_id, actor_agent, actor_detail, grant) = match principal {
        ClientPrincipal::Operator => (
            board_id.unwrap_or_else(|| "main".to_string()),
            None,
            "operator".to_string(),
            None,
        ),
        ClientPrincipal::Agent(agent_id) => {
            let Some(agent) = state.store.agent_record(agent_id).ok().flatten() else {
                send_control(post_error(
                    request_id,
                    Some(connector.id),
                    normalized_channel,
                    Some(agent_id.clone()),
                    "authenticated agent is no longer registered",
                ));
                return;
            };
            let board = agent.7.clone().unwrap_or_else(|| "main".to_string());
            let mut holders = vec![("agent", agent_id.clone())];
            if let Ok(Some(bot_id)) = state.store.bot_id_for_agent(agent_id) {
                holders.push(("bot", bot_id));
            }
            if let Ok(Some(automation_id)) = state.store.automation_id_for_agent(agent_id) {
                holders.push(("automation", automation_id));
            }
            let now = state
                .store
                .connector_now()
                .unwrap_or_else(|_| "0000-00-00 00:00:00".to_string());
            let grants = state
                .store
                .connector_grants_for_board(&board)
                .unwrap_or_default();
            let holder_refs = holders
                .iter()
                .map(|(kind, id)| (*kind, id.as_str()))
                .collect::<Vec<_>>();
            let Some(grant) = find_post_grant(
                &grants,
                &connector.id,
                &normalized_channel,
                &board,
                &holder_refs,
                &now,
            ) else {
                audit(
                    state,
                    &board,
                    Some(&connector.id),
                    None,
                    Some(agent_id),
                    SLACK_POST,
                    Some(&normalized_channel),
                    "denied",
                    Some("no enabled allow_always grant covers this agent and channel".into()),
                );
                send_control(post_error(
                    request_id,
                    Some(connector.id),
                    normalized_channel,
                    Some(agent_id.clone()),
                    "Slack posting is not granted to this agent for that channel",
                ));
                return;
            };
            (
                board,
                Some(agent_id.clone()),
                format!("agent:{agent_id}"),
                Some(grant),
            )
        }
        ClientPrincipal::Observer => {
            send_control(post_error(
                request_id,
                Some(connector.id),
                normalized_channel,
                None,
                OBSERVER_READ_ONLY,
            ));
            return;
        }
    };

    if let Err(error) = validate_board(&board_id) {
        send_control(post_error(
            request_id,
            Some(connector.id),
            normalized_channel,
            actor_agent,
            error,
        ));
        return;
    }
    let secrets = match secret_store(state) {
        Ok(secrets) => secrets,
        Err(error) => {
            send_control(post_error(
                request_id,
                Some(connector.id),
                normalized_channel,
                actor_agent,
                error,
            ));
            return;
        }
    };

    let worker_state = state.clone();
    let api_base = api_base(state);
    let connector_id = connector.id.clone();
    let grant_id = grant.as_ref().map(|grant| grant.id.clone());
    let worker_agent = actor_agent.clone();
    let result_agent = actor_agent.clone();
    let result_channel = normalized_channel.clone();
    std::thread::spawn(move || {
        audit(
            &worker_state,
            &board_id,
            Some(&connector_id),
            grant_id.as_deref(),
            worker_agent.as_deref(),
            SLACK_POST,
            Some(&normalized_channel),
            "allowed",
            Some(format!("post authorized for {actor_detail}")),
        );
        let outcome = (|| -> Result<slack::SlackPostReceipt, String> {
            let token = secrets
                .get(
                    &secret_connector_key(&worker_state, &connector_id),
                    SLACK_SECRET_KIND,
                )
                .map_err(|e| e.to_string())?
                .ok_or_else(|| "Slack bot token is missing; reconnect the workspace".to_string())?;
            let receipt = slack::post_message(&api_base, &token, &normalized_channel, &text)
                .map_err(|e| e.to_string())?;
            worker_state
                .store
                .connector_mark_used(&connector_id)
                .map_err(|e| e.to_string())?;
            Ok(receipt)
        })();
        let msg = match outcome {
            Ok(receipt) => {
                audit(
                    &worker_state,
                    &board_id,
                    Some(&connector_id),
                    grant_id.as_deref(),
                    worker_agent.as_deref(),
                    SLACK_POST,
                    Some(&receipt.channel),
                    "succeeded",
                    Some(format!("Slack accepted message {}", receipt.ts)),
                );
                ServerMsg::SlackPostResult {
                    request_id,
                    success: true,
                    connector_id: Some(connector_id),
                    channel: receipt.channel,
                    ts: Some(receipt.ts),
                    agent_id: result_agent,
                    error: None,
                }
            }
            Err(error) => {
                audit(
                    &worker_state,
                    &board_id,
                    Some(&connector_id),
                    grant_id.as_deref(),
                    worker_agent.as_deref(),
                    SLACK_POST,
                    Some(&normalized_channel),
                    "failed",
                    Some(error.clone()),
                );
                post_error(
                    request_id,
                    Some(connector_id),
                    result_channel,
                    result_agent,
                    error,
                )
            }
        };
        let _ = worker_state.events.send(Event::Control(msg));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_holder_grant_matches_before_wildcard() {
        let base = ConnectorGrant {
            id: "grant-1".into(),
            connector_id: "slack:t1".into(),
            capability: SLACK_POST.into(),
            resource: "C0123456789".into(),
            holder_kind: "agent".into(),
            holder_id: "agent-1".into(),
            board_id: "main".into(),
            mode: "allow_always".into(),
            expires_at: None,
            enabled: true,
            created_at: String::new(),
            updated_at: String::new(),
        };
        let mut wildcard = base.clone();
        wildcard.id = "grant-2".into();
        wildcard.resource = "*".into();
        let found = find_post_grant(
            &[wildcard, base.clone()],
            "slack:t1",
            "C0123456789",
            "main",
            &[("agent", "agent-1")],
            "2000-01-01 00:00:00",
        )
        .unwrap();
        assert_eq!(found.id, "grant-1");
    }

    #[test]
    fn expired_or_wrong_holder_grants_do_not_match() {
        let mut grant = ConnectorGrant {
            id: "grant-1".into(),
            connector_id: "slack:t1".into(),
            capability: SLACK_POST.into(),
            resource: "C0123456789".into(),
            holder_kind: "agent".into(),
            holder_id: "agent-1".into(),
            board_id: "main".into(),
            mode: "allow_always".into(),
            expires_at: Some("2000-01-01 00:00:00".into()),
            enabled: true,
            created_at: String::new(),
            updated_at: String::new(),
        };
        assert!(find_post_grant(
            std::slice::from_ref(&grant),
            "slack:t1",
            "C0123456789",
            "main",
            &[("agent", "agent-1")],
            "2000-01-01 00:00:01",
        )
        .is_none());
        grant.expires_at = None;
        assert!(find_post_grant(
            &[grant],
            "slack:t1",
            "C0123456789",
            "main",
            &[("agent! ", "other")],
            "2000-01-01 00:00:01",
        )
        .is_none());
    }
}
