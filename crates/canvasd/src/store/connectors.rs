//! Connector metadata, grants and audit rows.
//!
//! These tables deliberately contain no credential values. A connector id only
//! names the keychain/fallback entry owned by `connectors::secrets`; portable
//! backups disable imported connection state so a copied board cannot inherit
//! live external privileges.

use super::Store;
use anyhow::{anyhow, ensure, Result};
use rusqlite::OptionalExtension;
use serde::Serialize;

const MAX_ID_LEN: usize = 160;
const MAX_LABEL_LEN: usize = 160;
const MAX_RESOURCE_LEN: usize = 320;
const MAX_DETAIL_LEN: usize = 2_000;

#[derive(Debug, Clone)]
pub struct NewConnector {
    pub id: String,
    pub service: String,
    pub label: String,
    pub external_account: Option<String>,
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ConnectorRecord {
    pub id: String,
    pub service: String,
    pub label: String,
    pub external_account: Option<String>,
    pub scopes: Vec<String>,
    pub state: String,
    pub created_at: String,
    pub updated_at: String,
    pub last_used_at: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NewConnectorGrant {
    pub id: String,
    pub connector_id: String,
    pub capability: String,
    pub resource: String,
    pub holder_kind: String,
    pub holder_id: String,
    pub board_id: String,
    pub mode: String,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ConnectorGrant {
    pub id: String,
    pub connector_id: String,
    pub capability: String,
    pub resource: String,
    pub holder_kind: String,
    pub holder_id: String,
    pub board_id: String,
    pub mode: String,
    pub expires_at: Option<String>,
    pub enabled: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone)]
pub struct NewConnectorAudit {
    pub id: String,
    pub connector_id: Option<String>,
    pub grant_id: Option<String>,
    pub agent_id: Option<String>,
    pub board_id: String,
    pub capability: String,
    pub resource: Option<String>,
    pub status: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ConnectorAuditEvent {
    pub id: String,
    pub connector_id: Option<String>,
    pub grant_id: Option<String>,
    pub agent_id: Option<String>,
    pub board_id: String,
    pub capability: String,
    pub resource: Option<String>,
    pub status: String,
    pub detail: Option<String>,
    pub created_at: String,
}

impl Store {
    /// Create or refresh connector metadata. Re-saving a connector represents
    /// an operator reconnecting it, so it returns to `active`; removing or
    /// rotating its secret is a separate operation in `connectors::secrets`.
    pub fn connector_save(&self, connector: &NewConnector) -> Result<ConnectorRecord> {
        validate_connector(connector)?;
        let scopes = serde_json::to_string(&connector.scopes)?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO connectors (id, service, label, external_account, scopes, state)
             VALUES (?1, ?2, ?3, ?4, ?5, 'active')
             ON CONFLICT(id) DO UPDATE SET
               service=excluded.service,
               label=excluded.label,
               external_account=excluded.external_account,
               scopes=excluded.scopes,
               state='active',
               updated_at=datetime('now')",
            (
                &connector.id,
                &connector.service,
                &connector.label,
                &connector.external_account,
                scopes,
            ),
        )?;
        drop(conn);
        self.connector(&connector.id)?
            .ok_or_else(|| anyhow!("saved connector is missing"))
    }

    pub fn connector(&self, id: &str) -> Result<Option<ConnectorRecord>> {
        validate_identifier("connector id", id)?;
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, service, label, external_account, scopes, state, created_at, updated_at, last_used_at
             FROM connectors WHERE id=?1",
            [id],
            connector_record,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn connector_list(&self) -> Result<Vec<ConnectorRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut query = conn.prepare(
            "SELECT id, service, label, external_account, scopes, state, created_at, updated_at, last_used_at
             FROM connectors ORDER BY service, label, id",
        )?;
        let rows = query
            .query_map([], connector_record)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn connector_set_state(&self, id: &str, state: &str) -> Result<()> {
        validate_identifier("connector id", id)?;
        ensure!(
            matches!(state, "active" | "disabled" | "error"),
            "invalid connector state"
        );
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE connectors SET state=?2, updated_at=datetime('now') WHERE id=?1",
            (id, state),
        )?;
        ensure!(changed == 1, "connector not found");
        Ok(())
    }

    pub fn connector_grant_create(&self, grant: &NewConnectorGrant) -> Result<ConnectorGrant> {
        validate_grant(grant)?;
        let conn = self.conn.lock().unwrap();
        let connector_exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM connectors WHERE id=?1)",
            [&grant.connector_id],
            |row| row.get(0),
        )?;
        ensure!(
            connector_exists,
            "connector grant references a missing connector"
        );
        conn.execute(
            "INSERT INTO connector_grants
             (id, connector_id, capability, resource, holder_kind, holder_id, board_id, mode, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            (
                &grant.id,
                &grant.connector_id,
                &grant.capability,
                &grant.resource,
                &grant.holder_kind,
                &grant.holder_id,
                &grant.board_id,
                &grant.mode,
                &grant.expires_at,
            ),
        )?;
        drop(conn);
        self.connector_grant(&grant.id)?
            .ok_or_else(|| anyhow!("saved connector grant is missing"))
    }

    pub fn connector_grant(&self, id: &str) -> Result<Option<ConnectorGrant>> {
        validate_identifier("grant id", id)?;
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, connector_id, capability, resource, holder_kind, holder_id, board_id,
                    mode, expires_at, enabled, created_at, updated_at
             FROM connector_grants WHERE id=?1",
            [id],
            grant_record,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn connector_grants_for_holder(
        &self,
        holder_kind: &str,
        holder_id: &str,
    ) -> Result<Vec<ConnectorGrant>> {
        validate_holder(holder_kind, holder_id)?;
        let conn = self.conn.lock().unwrap();
        let mut query = conn.prepare(
            "SELECT id, connector_id, capability, resource, holder_kind, holder_id, board_id,
                    mode, expires_at, enabled, created_at, updated_at
             FROM connector_grants
             WHERE holder_kind=?1 AND holder_id=?2
             ORDER BY connector_id, capability, resource",
        )?;
        let rows = query
            .query_map((holder_kind, holder_id), grant_record)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn connector_grants_for_board(&self, board_id: &str) -> Result<Vec<ConnectorGrant>> {
        validate_identifier("board id", board_id)?;
        let conn = self.conn.lock().unwrap();
        let mut query = conn.prepare(
            "SELECT id, connector_id, capability, resource, holder_kind, holder_id, board_id,
                    mode, expires_at, enabled, created_at, updated_at
             FROM connector_grants
             WHERE board_id=?1
             ORDER BY connector_id, capability, resource, holder_kind, holder_id",
        )?;
        let rows = query
            .query_map([board_id], grant_record)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// SQLite UTC timestamp in the same format used by connector expiry rows.
    pub fn connector_now(&self) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT datetime('now')", [], |row| row.get(0))
            .map_err(Into::into)
    }

    /// Operator-facing usage stamp. It records that the connection was used,
    /// never which secret or message contents were involved.
    pub fn connector_mark_used(&self, id: &str) -> Result<()> {
        validate_identifier("connector id", id)?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE connectors SET last_used_at=datetime('now') WHERE id=?1",
            [id],
        )?;
        Ok(())
    }

    pub fn connector_grant_set_enabled(&self, id: &str, enabled: bool) -> Result<()> {
        validate_identifier("grant id", id)?;
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE connector_grants SET enabled=?2, updated_at=datetime('now') WHERE id=?1",
            (id, i64::from(enabled)),
        )?;
        ensure!(changed == 1, "connector grant not found");
        Ok(())
    }

    pub fn connector_grant_delete(&self, id: &str) -> Result<()> {
        validate_identifier("grant id", id)?;
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute("DELETE FROM connector_grants WHERE id=?1", [id])?;
        ensure!(changed == 1, "connector grant not found");
        Ok(())
    }

    /// Append an operator-visible audit event. `detail` is metadata or a short
    /// preview chosen by the connector implementation, never a credential.
    pub fn connector_audit_append(&self, event: &NewConnectorAudit) -> Result<()> {
        validate_audit(event)?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO connector_audit
             (id, connector_id, grant_id, agent_id, board_id, capability, resource, status, detail)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            (
                &event.id,
                &event.connector_id,
                &event.grant_id,
                &event.agent_id,
                &event.board_id,
                &event.capability,
                &event.resource,
                &event.status,
                &event.detail,
            ),
        )?;
        Ok(())
    }

    pub fn connector_audit_recent(
        &self,
        board_id: &str,
        limit: u32,
    ) -> Result<Vec<ConnectorAuditEvent>> {
        validate_identifier("board id", board_id)?;
        let limit = limit.clamp(1, 200);
        let conn = self.conn.lock().unwrap();
        let mut query = conn.prepare(
            "SELECT id, connector_id, grant_id, agent_id, board_id, capability, resource, status, detail, created_at
             FROM connector_audit
             WHERE board_id=?1
             ORDER BY rowid DESC
             LIMIT ?2",
        )?;
        let rows = query
            .query_map((board_id, limit), |row| {
                Ok(ConnectorAuditEvent {
                    id: row.get(0)?,
                    connector_id: row.get(1)?,
                    grant_id: row.get(2)?,
                    agent_id: row.get(3)?,
                    board_id: row.get(4)?,
                    capability: row.get(5)?,
                    resource: row.get(6)?,
                    status: row.get(7)?,
                    detail: row.get(8)?,
                    created_at: row.get(9)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }
}

fn connector_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<ConnectorRecord> {
    let scopes_raw: String = row.get(4)?;
    Ok(ConnectorRecord {
        id: row.get(0)?,
        service: row.get(1)?,
        label: row.get(2)?,
        external_account: row.get(3)?,
        scopes: serde_json::from_str(&scopes_raw).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                4,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?,
        state: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
        last_used_at: row.get(8)?,
    })
}

fn grant_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<ConnectorGrant> {
    Ok(ConnectorGrant {
        id: row.get(0)?,
        connector_id: row.get(1)?,
        capability: row.get(2)?,
        resource: row.get(3)?,
        holder_kind: row.get(4)?,
        holder_id: row.get(5)?,
        board_id: row.get(6)?,
        mode: row.get(7)?,
        expires_at: row.get(8)?,
        enabled: row.get::<_, i64>(9)? != 0,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

#[doc(hidden)]
pub fn validate_connector(connector: &NewConnector) -> Result<()> {
    validate_identifier("connector id", &connector.id)?;
    validate_tokenish("service", &connector.service, 32)?;
    validate_text("label", &connector.label, MAX_LABEL_LEN)?;
    if let Some(account) = &connector.external_account {
        validate_text("external account", account, MAX_LABEL_LEN)?;
    }
    ensure!(connector.scopes.len() <= 32, "too many connector scopes");
    for scope in &connector.scopes {
        validate_tokenish("scope", scope, 80)?;
    }
    Ok(())
}

fn validate_grant(grant: &NewConnectorGrant) -> Result<()> {
    validate_identifier("grant id", &grant.id)?;
    validate_identifier("connector id", &grant.connector_id)?;
    validate_capability(&grant.capability)?;
    validate_text("resource", &grant.resource, MAX_RESOURCE_LEN)?;
    validate_holder(&grant.holder_kind, &grant.holder_id)?;
    validate_identifier("board id", &grant.board_id)?;
    ensure!(
        matches!(grant.mode.as_str(), "ask" | "allow_run" | "allow_always"),
        "invalid connector grant mode"
    );
    if let Some(expires) = &grant.expires_at {
        validate_text("grant expiry", expires, 64)?;
    }
    Ok(())
}

fn validate_audit(event: &NewConnectorAudit) -> Result<()> {
    validate_identifier("audit id", &event.id)?;
    if let Some(id) = &event.connector_id {
        validate_identifier("connector id", id)?;
    }
    if let Some(id) = &event.grant_id {
        validate_identifier("grant id", id)?;
    }
    if let Some(id) = &event.agent_id {
        validate_identifier("agent id", id)?;
    }
    validate_identifier("board id", &event.board_id)?;
    validate_capability(&event.capability)?;
    if let Some(resource) = &event.resource {
        validate_text("resource", resource, MAX_RESOURCE_LEN)?;
    }
    ensure!(
        matches!(
            event.status.as_str(),
            "allowed" | "denied" | "approved" | "rejected" | "failed" | "succeeded"
        ),
        "invalid connector audit status"
    );
    if let Some(detail) = &event.detail {
        validate_text("audit detail", detail, MAX_DETAIL_LEN)?;
    }
    Ok(())
}

fn validate_holder(kind: &str, id: &str) -> Result<()> {
    ensure!(
        matches!(kind, "bot" | "automation" | "agent"),
        "invalid connector grant holder"
    );
    if id == "*" {
        return Ok(());
    }
    validate_identifier("holder id", id)
}

fn validate_capability(capability: &str) -> Result<()> {
    validate_tokenish("capability", capability, 80)?;
    ensure!(
        capability.split('.').all(|part| !part.is_empty()) && capability.contains('.'),
        "capability must use service.action form"
    );
    Ok(())
}

fn validate_identifier(name: &str, value: &str) -> Result<()> {
    validate_tokenish(name, value, MAX_ID_LEN)
}

fn validate_tokenish(name: &str, value: &str, max: usize) -> Result<()> {
    ensure!(
        !value.is_empty() && value.len() <= max,
        "{name} must be 1-{max} characters"
    );
    ensure!(
        value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '#')),
        "{name} contains unsupported characters"
    );
    Ok(())
}

fn validate_text(name: &str, value: &str, max: usize) -> Result<()> {
    ensure!(
        !value.is_empty() && value.len() <= max,
        "{name} must be 1-{max} characters"
    );
    ensure!(
        value
            .chars()
            .all(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t')),
        "{name} contains control characters"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connector(id: &str) -> NewConnector {
        NewConnector {
            id: id.into(),
            service: "slack".into(),
            label: "Slack workspace".into(),
            external_account: Some("T123".into()),
            scopes: vec!["chat:write".into()],
        }
    }

    #[test]
    fn connector_metadata_grants_and_audit_roundtrip() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        let saved = store.connector_save(&connector("slack:t123")).unwrap();
        assert_eq!(saved.state, "active");
        assert_eq!(saved.scopes, vec!["chat:write"]);
        assert_eq!(store.connector_list().unwrap().len(), 1);

        store
            .connector_grant_create(&NewConnectorGrant {
                id: "grant-1".into(),
                connector_id: "slack:t123".into(),
                capability: "slack.post".into(),
                resource: "#dev".into(),
                holder_kind: "bot".into(),
                holder_id: "bot-1".into(),
                board_id: "main".into(),
                mode: "ask".into(),
                expires_at: None,
            })
            .unwrap();
        let grants = store.connector_grants_for_holder("bot", "bot-1").unwrap();
        assert_eq!(grants.len(), 1);
        assert!(grants[0].enabled);
        store.connector_grant_set_enabled("grant-1", false).unwrap();
        assert!(!store.connector_grant("grant-1").unwrap().unwrap().enabled);
        store.connector_grant_delete("grant-1").unwrap();
        assert!(store.connector_grant("grant-1").unwrap().is_none());
        assert!(store
            .connector_grants_for_holder("bot", "bot-1")
            .unwrap()
            .is_empty());

        store
            .connector_audit_append(&NewConnectorAudit {
                id: "audit-1".into(),
                connector_id: Some("slack:t123".into()),
                grant_id: Some("grant-1".into()),
                agent_id: Some("agent-1".into()),
                board_id: "main".into(),
                capability: "slack.post".into(),
                resource: Some("#dev".into()),
                status: "denied".into(),
                detail: Some("grant disabled".into()),
            })
            .unwrap();
        let audit = store.connector_audit_recent("main", 10).unwrap();
        assert_eq!(audit.len(), 1);
        assert_eq!(audit[0].status, "denied");
    }

    #[test]
    fn v25_databases_migrate_connector_tables() {
        let root = tempfile::tempdir().unwrap();
        {
            let store = Store::open(root.path()).unwrap();
            let conn = store.conn.lock().unwrap();
            conn.execute_batch(
                "DROP TABLE connectors;
                 DROP TABLE connector_grants;
                 DROP TABLE connector_audit;
                 PRAGMA user_version=25",
            )
            .unwrap();
        }
        let store = Store::open(root.path()).unwrap();
        assert!(store.connector_list().unwrap().is_empty());
        store.connector_save(&connector("slack:t123")).unwrap();
        assert_eq!(store.connector_list().unwrap().len(), 1);
    }

    #[test]
    fn connector_validation_rejects_invalid_fields() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        let mut bad = connector("bad connector");
        assert!(store.connector_save(&bad).is_err());
        bad.id = "slack:t123".into();
        bad.service = String::new();
        assert!(store.connector_save(&bad).is_err());
        store.connector_save(&connector("slack:t123")).unwrap();
        assert!(store
            .connector_grant_create(&NewConnectorGrant {
                id: "grant-missing".into(),
                connector_id: "slack:missing".into(),
                capability: "slack.post".into(),
                resource: "#dev".into(),
                holder_kind: "bot".into(),
                holder_id: "bot-1".into(),
                board_id: "main".into(),
                mode: "ask".into(),
                expires_at: None,
            })
            .is_err());
        assert!(store
            .connector_grant_create(&NewConnectorGrant {
                id: "grant-1".into(),
                connector_id: "slack:t123".into(),
                capability: "slackpost".into(),
                resource: "#dev".into(),
                holder_kind: "bot".into(),
                holder_id: "bot-1".into(),
                board_id: "main".into(),
                mode: "ask".into(),
                expires_at: None,
            })
            .is_err());
    }
}
