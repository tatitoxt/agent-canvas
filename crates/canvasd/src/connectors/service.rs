//! Transport-independent connector operations.
//!
//! The daemon websocket, native control socket and Tauri commands all use this
//! service so identity checks, grant matching, secret isolation and audit
//! privacy cannot drift between runtimes. Network methods are blocking by
//! design; transports call them from worker/blocking threads.

use super::{secrets::ConnectorSecretStore, slack};
use crate::store::connectors::{
    validate_connector, ConnectorAuditEvent, ConnectorGrant, ConnectorRecord, NewConnector,
    NewConnectorAudit, NewConnectorGrant,
};
use crate::store::Store;
use std::sync::{Arc, Mutex};
use tracing::warn;

pub const SLACK_POST_CAPABILITY: &str = "slack.post";

/// Connector metadata, grants and recent audit rows returned together for the
/// Settings inventory.
pub type ConnectorInventoryRows = (
    Vec<ConnectorRecord>,
    Vec<ConnectorGrant>,
    Vec<ConnectorAuditEvent>,
);

const SLACK_SECRET_KIND: &str = "bot-token";
const OBSERVER_READ_ONLY: &str = "forbidden: observer tokens are read-only";

fn connector_object_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_string()
}

#[derive(Clone)]
pub struct ConnectorService {
    store: Arc<Store>,
    secrets: Option<Arc<ConnectorSecretStore>>,
    slack_api_base: Arc<Mutex<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SlackPostActor {
    Operator,
    Agent(String),
    Observer,
}

#[derive(Debug, Clone)]
pub struct SlackPostCommand {
    pub connector_id: Option<String>,
    pub channel: String,
    pub text: String,
    pub board_id: Option<String>,
    pub actor: SlackPostActor,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlackPostSuccess {
    pub connector_id: String,
    pub channel: String,
    pub ts: String,
    pub agent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlackPostFailure {
    pub connector_id: Option<String>,
    pub channel: String,
    pub agent_id: Option<String>,
    pub message: String,
}

/// Authorization context for a Slack post that passed synchronous validation.
/// The network/secret half is separate so daemon clients can receive grant
/// denials immediately while only Slack I/O moves to a worker thread.
pub struct PreparedSlackPost {
    connector_id: String,
    board_id: String,
    actor_agent: Option<String>,
    actor_detail: String,
    grant_id: Option<String>,
    normalized_channel: String,
    text: String,
}

impl ConnectorService {
    pub fn new(
        store: Arc<Store>,
        secrets: Option<Arc<ConnectorSecretStore>>,
        slack_api_base: Arc<Mutex<String>>,
    ) -> Self {
        Self {
            store,
            secrets,
            slack_api_base,
        }
    }

    pub fn store(&self) -> &Arc<Store> {
        &self.store
    }

    fn api_base(&self) -> String {
        self.slack_api_base
            .lock()
            .map(|base| base.clone())
            .unwrap_or_else(|_| slack::DEFAULT_API_BASE.to_string())
    }

    fn secret_connector_key(&self, connector_id: &str) -> String {
        format!("canvas:{}:{connector_id}", self.store.canvas_id())
    }

    fn secret_store(&self) -> Result<Arc<ConnectorSecretStore>, String> {
        self.secrets
            .clone()
            .ok_or_else(|| "connector secret storage is unavailable on this host".to_string())
    }

    #[allow(clippy::too_many_arguments)]
    fn audit(
        &self,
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
            id: format!("audit-{}", connector_object_id()),
            connector_id: connector_id.map(str::to_string),
            grant_id: grant_id.map(str::to_string),
            agent_id: agent_id.map(str::to_string),
            board_id: board_id.to_string(),
            capability: capability.to_string(),
            resource: resource.map(str::to_string),
            status: status.to_string(),
            detail,
        };
        if let Err(error) = self.store.connector_audit_append(&event) {
            warn!(%error, "could not append connector audit event");
        }
    }

    pub fn inventory(&self, board_id: &str) -> Result<ConnectorInventoryRows, String> {
        validate_board(board_id)?;
        let connectors = self.store.connector_list().map_err(|e| e.to_string())?;
        let grants = self
            .store
            .connector_grants_for_board(board_id)
            .map_err(|e| e.to_string())?;
        let audit = self
            .store
            .connector_audit_recent(board_id, 40)
            .map_err(|e| e.to_string())?;
        Ok((connectors, grants, audit))
    }

    /// Validate and connect a Slack workspace. This performs Slack network I/O
    /// synchronously; callers must not run it on an interactive event-loop thread.
    pub fn connect_slack(
        &self,
        label: &str,
        token: &str,
        board_id: Option<String>,
    ) -> Result<ConnectorRecord, String> {
        let board_id = board_id.unwrap_or_else(|| "main".to_string());
        validate_board(&board_id)?;
        if label.trim().is_empty() {
            return Err("name this Slack connection".into());
        }
        slack::validate_token(token).map_err(|e| e.to_string())?;
        let secrets = self.secret_store()?;
        let api_base = self.api_base();
        let outcome = (|| -> Result<ConnectorRecord, String> {
            let identity = slack::auth_test(&api_base, token).map_err(|e| e.to_string())?;
            let team_id = identity
                .team_id
                .clone()
                .unwrap_or_else(|| format!("workspace-{}", connector_object_id()));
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
            let secret_key = self.secret_connector_key(&connector.id);
            secrets
                .set(&secret_key, SLACK_SECRET_KIND, token)
                .map_err(|e| e.to_string())?;
            let record = match self.store.connector_save(&connector) {
                Ok(record) => record,
                Err(error) => {
                    let _ = secrets.delete(&secret_key, SLACK_SECRET_KIND);
                    return Err(error.to_string());
                }
            };
            self.audit(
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
        if let Err(error) = &outcome {
            self.audit(
                &board_id,
                None,
                None,
                None,
                "slack.connect",
                None,
                "failed",
                Some(error.clone()),
            );
        }
        outcome
    }

    pub fn slack_connector(&self, connector_id: &str) -> Result<ConnectorRecord, String> {
        let connector = self
            .store
            .connector(connector_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Slack connection not found".to_string())?;
        if connector.service != "slack" {
            return Err("connection is not a Slack connector".into());
        }
        Ok(connector)
    }

    pub fn disconnect_slack(
        &self,
        connector_id: &str,
        board_id: Option<String>,
    ) -> Result<ConnectorRecord, String> {
        self.slack_connector(connector_id)?;
        let board_id = board_id.unwrap_or_else(|| "main".to_string());
        validate_board(&board_id)?;
        self.store
            .connector_set_state(connector_id, "disabled")
            .map_err(|e| e.to_string())?;
        self.secret_store()?
            .delete(&self.secret_connector_key(connector_id), SLACK_SECRET_KIND)
            .map_err(|e| e.to_string())?;
        self.audit(
            &board_id,
            Some(connector_id),
            None,
            None,
            "slack.disconnect",
            None,
            "succeeded",
            Some("Slack connection disabled and bot token removed".into()),
        );
        self.store
            .connector(connector_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Slack connection disappeared".to_string())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_slack_grant(
        &self,
        connector_id: &str,
        channel: &str,
        holder_kind: String,
        holder_id: String,
        board_id: Option<String>,
        mode: String,
    ) -> Result<ConnectorGrant, String> {
        self.slack_connector(connector_id)?;
        let board_id = board_id.unwrap_or_else(|| "main".to_string());
        validate_board(&board_id)?;
        let resource = if channel.trim() == "*" {
            "*".to_string()
        } else {
            slack::normalize_channel_id(channel).map_err(|e| e.to_string())?
        };
        if mode != "allow_always" {
            return Err(
                "the post-only connector currently supports explicit always-allow grants only"
                    .into(),
            );
        }
        let grant = NewConnectorGrant {
            id: format!("grant-{}", connector_object_id()),
            connector_id: connector_id.to_string(),
            capability: SLACK_POST_CAPABILITY.into(),
            resource: resource.clone(),
            holder_kind,
            holder_id,
            board_id: board_id.clone(),
            mode,
            expires_at: None,
        };
        let grant = self
            .store
            .connector_grant_create(&grant)
            .map_err(|e| e.to_string())?;
        self.audit(
            &board_id,
            Some(connector_id),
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
    }

    pub fn set_slack_grant_enabled(
        &self,
        grant_id: &str,
        enabled: bool,
    ) -> Result<ConnectorGrant, String> {
        self.store
            .connector_grant_set_enabled(grant_id, enabled)
            .map_err(|e| e.to_string())?;
        let grant = self
            .store
            .connector_grant(grant_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "connector grant not found".to_string())?;
        self.audit(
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
    }

    pub fn delete_slack_grant(&self, grant_id: &str) -> Result<ConnectorGrant, String> {
        let grant = self
            .store
            .connector_grant(grant_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "connector grant not found".to_string())?;
        self.slack_connector(&grant.connector_id)?;
        self.store
            .connector_grant_delete(grant_id)
            .map_err(|e| e.to_string())?;
        self.audit(
            &grant.board_id,
            Some(&grant.connector_id),
            Some(&grant.id),
            None,
            "slack.grant",
            Some(&grant.resource),
            "succeeded",
            Some("grant deleted".into()),
        );
        Ok(grant)
    }

    fn resolve_post_connector(
        &self,
        connector_id: Option<&str>,
    ) -> Result<ConnectorRecord, String> {
        if let Some(id) = connector_id {
            let connector = self.slack_connector(id)?;
            if connector.state != "active" {
                return Err("Slack connection is disabled".into());
            }
            return Ok(connector);
        }
        let connectors = self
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

    /// Validate the message, connector and caller grant without network I/O.
    /// Transports can therefore return authorization denials synchronously.
    pub fn prepare_slack_post(
        &self,
        command: SlackPostCommand,
    ) -> Result<PreparedSlackPost, SlackPostFailure> {
        let mut result_channel = command.channel.clone();
        let normalized_channel = match slack::normalize_channel_id(&command.channel) {
            Ok(channel) => {
                result_channel = channel.clone();
                channel
            }
            Err(error) => {
                return Err(SlackPostFailure {
                    connector_id: command.connector_id,
                    channel: result_channel,
                    agent_id: actor_agent_id(&command.actor),
                    message: error.to_string(),
                });
            }
        };
        if let Err(error) = slack::validate_post_text(&command.text) {
            return Err(SlackPostFailure {
                connector_id: command.connector_id,
                channel: result_channel,
                agent_id: actor_agent_id(&command.actor),
                message: error.to_string(),
            });
        }
        let connector = match self.resolve_post_connector(command.connector_id.as_deref()) {
            Ok(connector) => connector,
            Err(error) => {
                return Err(SlackPostFailure {
                    connector_id: command.connector_id,
                    channel: result_channel,
                    agent_id: actor_agent_id(&command.actor),
                    message: error,
                });
            }
        };

        let (board_id, actor_agent, actor_detail, grant) = match &command.actor {
            SlackPostActor::Operator => (
                command.board_id.unwrap_or_else(|| "main".to_string()),
                None,
                "operator".to_string(),
                None,
            ),
            SlackPostActor::Agent(agent_id) => {
                let Some(agent) = self.store.agent_record(agent_id).ok().flatten() else {
                    return Err(SlackPostFailure {
                        connector_id: Some(connector.id),
                        channel: result_channel,
                        agent_id: Some(agent_id.clone()),
                        message: "authenticated agent is no longer registered".into(),
                    });
                };
                let board = agent.7.clone().unwrap_or_else(|| "main".to_string());
                let mut holders = vec![("agent", agent_id.clone())];
                if let Ok(Some(bot_id)) = self.store.bot_id_for_agent(agent_id) {
                    holders.push(("bot", bot_id));
                }
                if let Ok(Some(automation_id)) = self.store.automation_id_for_agent(agent_id) {
                    holders.push(("automation", automation_id));
                }
                let now = self
                    .store
                    .connector_now()
                    .unwrap_or_else(|_| "0000-00-00 00:00:00".to_string());
                let grants = self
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
                    self.audit(
                        &board,
                        Some(&connector.id),
                        None,
                        Some(agent_id),
                        SLACK_POST_CAPABILITY,
                        Some(&normalized_channel),
                        "denied",
                        Some("no enabled allow_always grant covers this agent and channel".into()),
                    );
                    return Err(SlackPostFailure {
                        connector_id: Some(connector.id),
                        channel: result_channel,
                        agent_id: Some(agent_id.clone()),
                        message: "Slack posting is not granted to this agent for that channel"
                            .into(),
                    });
                };
                (
                    board,
                    Some(agent_id.clone()),
                    format!("agent:{agent_id}"),
                    Some(grant),
                )
            }
            SlackPostActor::Observer => {
                return Err(SlackPostFailure {
                    connector_id: Some(connector.id),
                    channel: result_channel,
                    agent_id: None,
                    message: OBSERVER_READ_ONLY.into(),
                });
            }
        };

        if let Err(error) = validate_board(&board_id) {
            return Err(SlackPostFailure {
                connector_id: Some(connector.id),
                channel: result_channel,
                agent_id: actor_agent,
                message: error,
            });
        }
        if let Err(error) = self.secret_store() {
            return Err(SlackPostFailure {
                connector_id: Some(connector.id),
                channel: result_channel,
                agent_id: actor_agent,
                message: error,
            });
        }

        Ok(PreparedSlackPost {
            connector_id: connector.id,
            board_id,
            actor_agent,
            actor_detail,
            grant_id: grant.as_ref().map(|grant| grant.id.clone()),
            normalized_channel,
            text: command.text,
        })
    }

    /// Perform the secret-store and Slack network half of an already
    /// authorized post. This method blocks; transports must use worker threads.
    pub fn perform_slack_post(
        &self,
        prepared: PreparedSlackPost,
    ) -> Result<SlackPostSuccess, SlackPostFailure> {
        let connector_id = prepared.connector_id;
        let board_id = prepared.board_id;
        let actor_agent = prepared.actor_agent;
        let normalized_channel = prepared.normalized_channel;
        let grant_id = prepared.grant_id;
        self.audit(
            &board_id,
            Some(&connector_id),
            grant_id.as_deref(),
            actor_agent.as_deref(),
            SLACK_POST_CAPABILITY,
            Some(&normalized_channel),
            "allowed",
            Some(format!("post authorized for {}", prepared.actor_detail)),
        );
        let outcome = (|| -> Result<slack::SlackPostReceipt, String> {
            let secrets = self.secret_store()?;
            let token = secrets
                .get(&self.secret_connector_key(&connector_id), SLACK_SECRET_KIND)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| "Slack bot token is missing; reconnect the workspace".to_string())?;
            let receipt = slack::post_message(
                &self.api_base(),
                &token,
                &normalized_channel,
                &prepared.text,
            )
            .map_err(|e| e.to_string())?;
            self.store
                .connector_mark_used(&connector_id)
                .map_err(|e| e.to_string())?;
            Ok(receipt)
        })();
        match outcome {
            Ok(receipt) => {
                self.audit(
                    &board_id,
                    Some(&connector_id),
                    grant_id.as_deref(),
                    actor_agent.as_deref(),
                    SLACK_POST_CAPABILITY,
                    Some(&receipt.channel),
                    "succeeded",
                    Some(format!("Slack accepted message {}", receipt.ts)),
                );
                Ok(SlackPostSuccess {
                    connector_id,
                    channel: receipt.channel,
                    ts: receipt.ts,
                    agent_id: actor_agent,
                })
            }
            Err(error) => {
                self.audit(
                    &board_id,
                    Some(&connector_id),
                    grant_id.as_deref(),
                    actor_agent.as_deref(),
                    SLACK_POST_CAPABILITY,
                    Some(&normalized_channel),
                    "failed",
                    Some(error.clone()),
                );
                Err(SlackPostFailure {
                    connector_id: Some(connector_id),
                    channel: normalized_channel,
                    agent_id: actor_agent,
                    message: error,
                })
            }
        }
    }

    /// Authorize and perform one Slack post. This performs secret-store and
    /// Slack network I/O synchronously; transports must use worker threads.
    pub fn slack_post(
        &self,
        command: SlackPostCommand,
    ) -> Result<SlackPostSuccess, SlackPostFailure> {
        let prepared = self.prepare_slack_post(command)?;
        self.perform_slack_post(prepared)
    }
}

fn actor_agent_id(actor: &SlackPostActor) -> Option<String> {
    match actor {
        SlackPostActor::Agent(agent_id) => Some(agent_id.clone()),
        _ => None,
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
                || grant.capability != SLACK_POST_CAPABILITY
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_holder_grant_matches_before_wildcard() {
        let base = ConnectorGrant {
            id: "grant-1".into(),
            connector_id: "slack:t1".into(),
            capability: SLACK_POST_CAPABILITY.into(),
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
}
