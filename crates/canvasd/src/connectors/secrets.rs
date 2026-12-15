//! Connector credential storage.
//!
//! Secrets belong to the operator's system credential store when one is
//! available. Headless Linux daemons commonly have no Secret Service, so those
//! hosts fall back to a user-config JSON file created with `0600` permissions.
//! The board database, agent environment, terminal transcripts and websocket
//! protocol never carry these values.

use anyhow::{anyhow, Context, Result};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use crate::paths;

const SERVICE_NAME: &str = "siurana/connectors";
const FILE_NAME: &str = "connector-secrets.json";
const LOCK_FILE_NAME: &str = "connector-secrets.lock";
const FORMAT_VERSION: u32 = 1;
const MAX_COMPONENT_LEN: usize = 160;
const MAX_SECRET_LEN: usize = 16 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SecretBackend {
    /// macOS Keychain, Windows Credential Manager, or Linux Secret Service.
    SystemKeychain,
    /// User-config JSON file with owner-only permissions. Used on headless
    /// hosts without a system Secret Service.
    ConfigFile,
}

#[derive(Debug, Clone)]
pub struct ConnectorSecretStore {
    backend: SecretBackend,
    fallback_file: Option<PathBuf>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct SecretFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    secrets: BTreeMap<String, String>,
}

impl ConnectorSecretStore {
    /// Detect the operator-facing backend. Detection itself writes nothing:
    /// keyring initializes its platform store lazily and the fallback file is
    /// only created by the first write.
    pub fn detect() -> Result<Self> {
        let backend = if keyring::Entry::store_status().is_ok() {
            SecretBackend::SystemKeychain
        } else {
            SecretBackend::ConfigFile
        };
        let fallback_file = paths::canvas_config_dir().map(|dir| dir.join(FILE_NAME));
        if backend == SecretBackend::ConfigFile && fallback_file.is_none() {
            return Err(anyhow!("cannot resolve the user config directory"));
        }
        Ok(Self {
            backend,
            fallback_file,
        })
    }

    /// Force the owner-only config-file backend at an explicit directory.
    /// Production uses `detect`; tests and portable harnesses use this to
    /// keep credentials out of the developer's real keychain/config home.
    pub fn config_file(dir: &Path) -> Self {
        Self {
            backend: SecretBackend::ConfigFile,
            fallback_file: Some(dir.join(FILE_NAME)),
        }
    }

    pub fn backend(&self) -> SecretBackend {
        self.backend
    }

    pub fn fallback_file(&self) -> Option<&Path> {
        self.fallback_file.as_deref()
    }

    pub fn set(&self, connector_id: &str, kind: &str, secret: &str) -> Result<()> {
        validate_components(connector_id, kind)?;
        validate_secret(secret)?;
        match self.backend {
            SecretBackend::SystemKeychain => {
                entry(connector_id, kind)?.set_password(secret)?;
                Ok(())
            }
            SecretBackend::ConfigFile => self.update_file(|file| {
                file.secrets
                    .insert(file_key(connector_id, kind), secret.to_string());
            }),
        }
    }

    pub fn get(&self, connector_id: &str, kind: &str) -> Result<Option<String>> {
        validate_components(connector_id, kind)?;
        match self.backend {
            SecretBackend::SystemKeychain => match entry(connector_id, kind)?.get_password() {
                Ok(secret) => Ok(Some(secret)),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(err) => Err(err.into()),
            },
            SecretBackend::ConfigFile => Ok(self
                .read_file()?
                .secrets
                .get(&file_key(connector_id, kind))
                .cloned()),
        }
    }

    /// Remove a credential. Returns whether a stored value was removed.
    pub fn delete(&self, connector_id: &str, kind: &str) -> Result<bool> {
        validate_components(connector_id, kind)?;
        match self.backend {
            SecretBackend::SystemKeychain => match entry(connector_id, kind)?.delete_credential() {
                Ok(()) => Ok(true),
                Err(keyring::Error::NoEntry) => Ok(false),
                Err(err) => Err(err.into()),
            },
            SecretBackend::ConfigFile => {
                let mut removed = false;
                self.update_file(|file| {
                    removed = file.secrets.remove(&file_key(connector_id, kind)).is_some();
                })?;
                Ok(removed)
            }
        }
    }

    fn read_file(&self) -> Result<SecretFile> {
        let fallback_file = self.required_fallback_file()?;
        if !fallback_file.is_file() {
            return Ok(SecretFile {
                version: FORMAT_VERSION,
                ..SecretFile::default()
            });
        }
        let mut text = String::new();
        fs::File::open(fallback_file)
            .with_context(|| "failed to open connector secret fallback file".to_string())?
            .read_to_string(&mut text)
            .with_context(|| "failed to read connector secret fallback file".to_string())?;
        let mut file: SecretFile = serde_json::from_str(&text)
            .with_context(|| "connector secret fallback file is malformed".to_string())?;
        if file.version != FORMAT_VERSION {
            return Err(anyhow!(
                "connector secret fallback format {} is unsupported",
                file.version
            ));
        }
        file.version = FORMAT_VERSION;
        Ok(file)
    }

    /// Serialize updates through a sibling lock file. The lock is only held
    /// for a small read-modify-write; the secret payload itself is replaced
    /// atomically enough for operator-driven connect/disconnect actions.
    fn update_file(&self, mutate: impl FnOnce(&mut SecretFile)) -> Result<()> {
        let dir = self
            .required_fallback_file()?
            .parent()
            .ok_or_else(|| anyhow!("connector secret fallback path has no parent"))?;
        fs::create_dir_all(dir).context("failed to create connector secret config directory")?;
        let lock_path = dir.join(LOCK_FILE_NAME);
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock_path)
            .context("failed to open connector secret lock")?;
        lock.lock_exclusive()
            .context("failed to lock connector secret store")?;

        let mut file = self.read_file()?;
        mutate(&mut file);
        file.version = FORMAT_VERSION;
        let mut encoded = serde_json::to_vec_pretty(&file)
            .context("failed to encode connector secret fallback file")?;
        encoded.push(b'\n');

        let mut tmp = tempfile::NamedTempFile::new_in(dir)
            .context("failed to create connector secret temporary file")?;
        owner_only_permissions(tmp.path())?;
        tmp.write_all(&encoded)
            .context("failed to write connector secret temporary file")?;
        tmp.as_file()
            .sync_all()
            .context("failed to sync connector secret temporary file")?;
        let fallback_file = self.required_fallback_file()?;
        tmp.persist(fallback_file)
            .map_err(|err| err.error)
            .context("failed to install connector secret fallback file")?;
        owner_only_permissions(fallback_file)?;
        let _ = lock.unlock();
        Ok(())
    }

    fn required_fallback_file(&self) -> Result<&Path> {
        self.fallback_file
            .as_deref()
            .ok_or_else(|| anyhow!("cannot resolve the user config directory"))
    }
}

fn entry(connector_id: &str, kind: &str) -> Result<keyring::Entry> {
    keyring::Entry::new(SERVICE_NAME, &file_key(connector_id, kind)).map_err(Into::into)
}

fn file_key(connector_id: &str, kind: &str) -> String {
    format!("{connector_id}/{kind}")
}

fn validate_components(connector_id: &str, kind: &str) -> Result<()> {
    for (name, value) in [("connector id", connector_id), ("secret kind", kind)] {
        if value.is_empty() || value.len() > MAX_COMPONENT_LEN {
            return Err(anyhow!("{name} must be 1-{MAX_COMPONENT_LEN} characters"));
        }
        if value.contains('/')
            || value.contains('\\')
            || !value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':'))
        {
            return Err(anyhow!(
                "{name} may only contain ASCII letters, digits, '.', '_', '-' and ':'"
            ));
        }
    }
    Ok(())
}

fn validate_secret(secret: &str) -> Result<()> {
    if secret.is_empty() {
        return Err(anyhow!("connector secret cannot be empty"));
    }
    if secret.len() > MAX_SECRET_LEN {
        return Err(anyhow!("connector secret is too large"));
    }
    Ok(())
}

fn owner_only_permissions(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .context("failed to restrict connector secret file permissions")?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file_store(dir: &tempfile::TempDir) -> ConnectorSecretStore {
        ConnectorSecretStore {
            backend: SecretBackend::ConfigFile,
            fallback_file: Some(dir.path().join(FILE_NAME)),
        }
    }

    #[test]
    fn file_backend_roundtrips_without_listing_values() {
        let tmp = tempfile::tempdir().unwrap();
        let store = file_store(&tmp);
        let secret = "xoxb-test-secret";
        store
            .set("slack:workspace-t123", "bot-token", secret)
            .unwrap();
        assert_eq!(
            store
                .get("slack:workspace-t123", "bot-token")
                .unwrap()
                .as_deref(),
            Some(secret)
        );
        assert!(store.delete("slack:workspace-t123", "bot-token").unwrap());
        assert_eq!(
            store.get("slack:workspace-t123", "bot-token").unwrap(),
            None
        );
        assert!(!store.delete("slack:workspace-t123", "bot-token").unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn file_backend_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let store = file_store(&tmp);
        store.set("slack:test", "bot-token", "secret").unwrap();
        let mode = fs::metadata(store.fallback_file().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn malformed_components_and_empty_secrets_are_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let store = file_store(&tmp);
        assert!(store.set("bad/id", "bot-token", "secret").is_err());
        assert!(store.set("slack:test", "bad kind", "secret").is_err());
        assert!(store.set("slack:test", "bot-token", "").is_err());
    }

    #[test]
    fn malformed_file_fails_closed() {
        let tmp = tempfile::tempdir().unwrap();
        let store = file_store(&tmp);
        fs::write(store.fallback_file().unwrap(), "not json").unwrap();
        assert!(store.get("slack:test", "bot-token").is_err());
    }
}
