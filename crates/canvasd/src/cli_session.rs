//! Provider-specific conversation resume commands.
//!
//! These adapters intentionally accept only a small, exact command surface.
//! Agent Canvas also supports arbitrary shell commands, where injecting CLI
//! flags would be ambiguous or unsafe.

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputCapability {
    /// User input is injected into the provider's interactive terminal.
    TerminalPty,
    /// User input is natural-language prompt text on a structured Agent
    /// Client Protocol session, never terminal keystrokes.
    AcpPrompt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RestoreConfidence {
    /// The adapter generated and resumes an exact provider session id.
    ExactSession,
    /// The provider resumes its latest conversation scoped to this worktree.
    /// This is useful, but must not be presented as exact-session restoration.
    LatestInWorktree,
    /// The provider offers a continuation command, but Canvas cannot prove
    /// which conversation it selects.
    ProviderContinuation,
    /// No safe provider-conversation restoration is declared.
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutputCapability {
    /// Output remains terminal scrollback. It must not be represented as a
    /// structured model reply.
    TerminalScrollback,
    /// Output is projected from structured ACP session updates into durable
    /// thread events; terminal scrollback is not the reply channel.
    StructuredAcp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AdapterCapabilities {
    pub input: InputCapability,
    pub restore: RestoreConfidence,
    pub output: OutputCapability,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct SessionDescriptor {
    pub provider: String,
    pub adapter_version: u32,
    pub session_id: Option<String>,
    pub strategy: String,
}

impl SessionDescriptor {
    /// The first adapter contract is deliberately conservative: even providers
    /// with resumable conversations still use terminal input/output until they
    /// expose a stable structured event protocol.
    pub fn capabilities(&self) -> AdapterCapabilities {
        let restore = if self.adapter_version != 1 {
            RestoreConfidence::None
        } else {
            match (self.provider.as_str(), self.strategy.as_str()) {
                ("claude-code", "explicit-id")
                    if self
                        .session_id
                        .as_deref()
                        .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok()) =>
                {
                    RestoreConfidence::ExactSession
                }
                ("codex", "continue-last-in-cwd") if self.session_id.is_none() => {
                    RestoreConfidence::LatestInWorktree
                }
                ("gemini-cli", "continue-latest-in-cwd") if self.session_id.is_none() => {
                    RestoreConfidence::LatestInWorktree
                }
                ("opencode", "continue-latest") => RestoreConfidence::ProviderContinuation,
                _ => RestoreConfidence::None,
            }
        };
        if matches!(
            self.strategy.as_str(),
            "acp-v1" | "acp-v1-restore" | "acp-v1-no-restore"
        ) {
            return AdapterCapabilities {
                input: InputCapability::AcpPrompt,
                restore: if self.strategy == "acp-v1-restore" && self.session_id.is_some() {
                    RestoreConfidence::ExactSession
                } else {
                    RestoreConfidence::None
                },
                output: OutputCapability::StructuredAcp,
            };
        }
        AdapterCapabilities {
            input: InputCapability::TerminalPty,
            restore,
            output: OutputCapability::TerminalScrollback,
        }
    }
}

impl serde::Serialize for SessionDescriptor {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;
        let mut state = serializer.serialize_struct("SessionDescriptor", 5)?;
        state.serialize_field("provider", &self.provider)?;
        state.serialize_field("adapter_version", &self.adapter_version)?;
        state.serialize_field("session_id", &self.session_id)?;
        state.serialize_field("strategy", &self.strategy)?;
        state.serialize_field("capabilities", &self.capabilities())?;
        state.end()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedSession {
    pub launch_command: String,
    pub display_command: String,
    pub descriptor: SessionDescriptor,
}

/// A conservative explicit-model invocation: `<cli> --model <id>` or
/// `<cli> --model=<id>`, with no other arguments. The allowed id shape mirrors
/// the task composer's validation, so arbitrary shell text never becomes a
/// provider invocation just because it contains the words `--model`.
pub fn explicit_model(command: &str) -> Option<&str> {
    let parts: Vec<&str> = command.split_whitespace().collect();
    let model = match parts.as_slice() {
        [_, "--model", model] => *model,
        [_, flag] => flag.strip_prefix("--model=")?,
        _ => return None,
    };
    let valid = !model.is_empty()
        && model.len() <= 96
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        && model
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_alphanumeric());
    valid.then_some(model)
}

fn model_args(command: &str) -> String {
    explicit_model(command)
        .map(|model| format!(" --model {model}"))
        .unwrap_or_default()
}

fn provider_invocation<'a>(command: &'a str, cli: &str) -> Option<&'a str> {
    let trimmed = command.trim();
    if trimmed == cli
        || (explicit_model(trimmed).is_some() && crate::chain::command_cli(trimmed) == cli)
    {
        Some(trimmed)
    } else {
        None
    }
}

/// Bind exact provider invocations to a host-generated ID or a documented
/// provider continuation strategy.
pub fn prepare_session(command: &str) -> Option<PreparedSession> {
    let trimmed = command.trim();
    if trimmed
        .strip_prefix("acp:")
        .is_some_and(|rest| !rest.trim().is_empty())
    {
        return Some(PreparedSession {
            launch_command: trimmed.to_string(),
            display_command: trimmed.to_string(),
            descriptor: SessionDescriptor {
                provider: "acp".to_string(),
                adapter_version: 1,
                // The provider only returns its opaque session id after
                // initialize/session/new. Persisting the unclassified adapter
                // row now prevents a failed fresh launch from resurrecting the
                // superseded provider reference.
                session_id: None,
                strategy: "acp-v1".to_string(),
            },
        });
    }
    if let Some(invocation) = provider_invocation(trimmed, "claude") {
        let id = uuid::Uuid::new_v4().to_string();
        return Some(PreparedSession {
            launch_command: format!("claude{} --session-id {id}", model_args(invocation)),
            display_command: invocation.to_string(),
            descriptor: SessionDescriptor {
                provider: "claude-code".to_string(),
                adapter_version: 1,
                session_id: Some(id),
                strategy: "explicit-id".to_string(),
            },
        });
    }
    // Codex writes session history under CODEX_HOME and filters --last
    // by the current working directory. Each Canvas agent has a stable,
    // dedicated worktree, so this resumes its latest conversation without
    // allowing one board node to select another node's session.
    if let Some(invocation) = provider_invocation(trimmed, "codex") {
        return Some(PreparedSession {
            launch_command: invocation.to_string(),
            display_command: invocation.to_string(),
            descriptor: SessionDescriptor {
                provider: "codex".to_string(),
                adapter_version: 1,
                session_id: None,
                strategy: "continue-last-in-cwd".to_string(),
            },
        });
    }
    // OpenCode only exposes provider-level continuation. Record that
    // explicitly so clients never describe it as exact restoration.
    if let Some(invocation) = provider_invocation(trimmed, "opencode") {
        return Some(PreparedSession {
            launch_command: invocation.to_string(),
            display_command: invocation.to_string(),
            descriptor: SessionDescriptor {
                provider: "opencode".to_string(),
                adapter_version: 1,
                session_id: None,
                strategy: "continue-latest".to_string(),
            },
        });
    }
    // Gemini CLI scopes automatic sessions to the current project. Each
    // Canvas agent has a stable worktree, isolating `latest` per node.
    if let Some(invocation) = provider_invocation(trimmed, "gemini") {
        return Some(PreparedSession {
            launch_command: invocation.to_string(),
            display_command: invocation.to_string(),
            descriptor: SessionDescriptor {
                provider: "gemini-cli".to_string(),
                adapter_version: 1,
                session_id: None,
                strategy: "continue-latest-in-cwd".to_string(),
            },
        });
    }
    None
}

/// Opaque provider session reference eligible for an ACP auto-restore attempt.
/// Even `acp-v1-no-restore` is only a cached confidence classification, not a
/// permanent capability verdict: the runtime re-inspects capabilities on every
/// startup, so an upgraded provider can begin exact restoration later.
pub fn acp_restore_session_id(session: Option<&SessionDescriptor>) -> Option<String> {
    let session = session?;
    if session.provider != "acp"
        || session.adapter_version != 1
        || !matches!(
            session.strategy.as_str(),
            "acp-v1" | "acp-v1-restore" | "acp-v1-no-restore"
        )
    {
        return None;
    }
    session
        .session_id
        .as_deref()
        .filter(|id| !id.is_empty() && id.len() <= 512)
        .map(str::to_string)
}

/// Return the documented interactive resume command for a known invocation.
pub fn resume_command(command: &str) -> Option<&'static str> {
    match command.trim() {
        // OpenCode documents this as its interactive TUI continuation path.
        "opencode" => Some("opencode --mini --continue"),
        "codex" => Some("codex resume --last"),
        "gemini" => Some("gemini --resume latest"),
        _ => None,
    }
}

pub fn resume_session_command(
    command: &str,
    session: Option<&SessionDescriptor>,
) -> Option<String> {
    if let Some(session) = session {
        if session.adapter_version != 1 {
            return None;
        }
        if command.trim_start().starts_with("acp:")
            && session.strategy != "acp-v1-no-restore"
            && acp_restore_session_id(Some(session)).is_some()
        {
            return Some(command.trim().to_string());
        }
        return match (session.provider.as_str(), session.strategy.as_str()) {
            ("claude-code", "explicit-id") => {
                provider_invocation(command, "claude")?;
                session
                    .session_id
                    .as_deref()
                    .filter(|id| uuid::Uuid::parse_str(id).is_ok())
                    .map(|id| format!("claude{} --resume {id}", model_args(command)))
            }
            ("opencode", "continue-latest") => provider_invocation(command, "opencode")
                .map(|_| format!("opencode{} --mini --continue", model_args(command))),
            ("codex", "continue-last-in-cwd") if session.session_id.is_none() => {
                provider_invocation(command, "codex")
                    .map(|_| format!("codex{} resume --last", model_args(command)))
            }
            ("gemini-cli", "continue-latest-in-cwd") if session.session_id.is_none() => {
                provider_invocation(command, "gemini")
                    .map(|_| format!("gemini{} --resume latest", model_args(command)))
            }
            _ => None,
        };
    }
    resume_command(command).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::{
        acp_restore_session_id, prepare_session, resume_command, resume_session_command,
        RestoreConfidence, SessionDescriptor,
    };

    #[test]
    fn recognizes_only_exact_supported_commands() {
        assert_eq!(
            resume_command("opencode"),
            Some("opencode --mini --continue")
        );
        assert_eq!(
            resume_command(" opencode "),
            Some("opencode --mini --continue")
        );
        assert_eq!(resume_command("opencode --model x"), None);
        assert_eq!(resume_command("cd repo && opencode"), None);
        assert_eq!(resume_command("codex"), Some("codex resume --last"));
        assert_eq!(resume_command(" codex "), Some("codex resume --last"));
        assert_eq!(resume_command("codex --model x"), None);
        assert_eq!(resume_command("cd repo && codex"), None);
        assert_eq!(resume_command("gemini"), Some("gemini --resume latest"));
        assert_eq!(resume_command(" gemini "), Some("gemini --resume latest"));
        assert_eq!(resume_command("gemini --model x"), None);
        assert_eq!(resume_command("cd repo && gemini"), None);
        assert_eq!(resume_command("claude"), None);
        assert_eq!(resume_command("bash"), None);
    }

    #[test]
    fn binds_exact_codex_command_to_latest_session_in_its_worktree() {
        assert!(prepare_session("codex --model gpt-6.2 --verbose").is_none());
        assert!(prepare_session("codex --model bad model").is_none());
        let prepared = prepare_session("codex").unwrap();
        assert_eq!(prepared.launch_command, "codex");
        assert_eq!(prepared.display_command, "codex");
        assert_eq!(prepared.descriptor.provider, "codex");
        assert_eq!(prepared.descriptor.adapter_version, 1);
        assert_eq!(prepared.descriptor.session_id, None);
        assert_eq!(prepared.descriptor.strategy, "continue-last-in-cwd");
        assert_eq!(
            resume_session_command("codex", Some(&prepared.descriptor)),
            Some("codex resume --last".to_string())
        );
        assert!(resume_session_command(
            "codex",
            Some(&SessionDescriptor {
                session_id: Some("unexpected-id".into()),
                ..prepared.descriptor.clone()
            })
        )
        .is_none());
        assert_eq!(
            resume_session_command("codex --model gpt-6.2", Some(&prepared.descriptor)),
            Some("codex --model gpt-6.2 resume --last".to_string())
        );
        let modeled = prepare_session("codex --model gpt-6.2").unwrap();
        assert_eq!(modeled.launch_command, "codex --model gpt-6.2");
        assert_eq!(modeled.descriptor.provider, "codex");
        assert_eq!(modeled.descriptor.strategy, "continue-last-in-cwd");
        let inline = prepare_session("codex --model=gpt-6.2").unwrap();
        assert_eq!(inline.launch_command, "codex --model=gpt-6.2");
        assert_eq!(
            resume_session_command("codex --model=gpt-6.2", Some(&inline.descriptor)),
            Some("codex --model gpt-6.2 resume --last".to_string())
        );
    }

    #[test]
    fn binds_exact_gemini_command_to_latest_session_in_its_worktree() {
        assert!(prepare_session("gemini --model gemini-2.5-pro --verbose").is_none());
        let prepared = prepare_session("gemini").unwrap();
        assert_eq!(prepared.launch_command, "gemini");
        assert_eq!(prepared.display_command, "gemini");
        assert_eq!(prepared.descriptor.provider, "gemini-cli");
        assert_eq!(prepared.descriptor.adapter_version, 1);
        assert_eq!(prepared.descriptor.session_id, None);
        assert_eq!(prepared.descriptor.strategy, "continue-latest-in-cwd");
        assert_eq!(
            resume_session_command("gemini", Some(&prepared.descriptor)),
            Some("gemini --resume latest".to_string())
        );
        assert!(resume_session_command(
            "gemini",
            Some(&SessionDescriptor {
                session_id: Some("unexpected-id".into()),
                ..prepared.descriptor.clone()
            })
        )
        .is_none());
        assert_eq!(
            resume_session_command("gemini --model gemini-2.5-pro", Some(&prepared.descriptor)),
            Some("gemini --model gemini-2.5-pro --resume latest".to_string())
        );
        let modeled = prepare_session("gemini --model gemini-2.5-pro").unwrap();
        assert_eq!(modeled.launch_command, "gemini --model gemini-2.5-pro");
        assert_eq!(modeled.descriptor.provider, "gemini-cli");
    }

    #[test]
    fn binds_exact_claude_command_to_explicit_uuid_and_resumes_it() {
        assert!(prepare_session("claude --resume old").is_none());
        let prepared = prepare_session("claude").unwrap();
        let id = prepared.descriptor.session_id.as_deref().unwrap();
        assert!(uuid::Uuid::parse_str(id).is_ok());
        assert_eq!(prepared.launch_command, format!("claude --session-id {id}"));
        assert_eq!(
            resume_session_command("claude", Some(&prepared.descriptor)),
            Some(format!("claude --resume {id}"))
        );
        let modeled = prepare_session("claude --model sonnet").unwrap();
        let modeled_id = modeled.descriptor.session_id.as_deref().unwrap();
        assert_eq!(
            modeled.launch_command,
            format!("claude --model sonnet --session-id {modeled_id}")
        );
        assert_eq!(
            resume_session_command("claude --model sonnet", Some(&modeled.descriptor)),
            Some(format!("claude --model sonnet --resume {modeled_id}"))
        );
        assert!(resume_session_command(
            "claude",
            Some(&SessionDescriptor {
                session_id: Some("bad-id".into()),
                ..prepared.descriptor.clone()
            })
        )
        .is_none());
    }

    #[test]
    fn prepares_unclassified_acp_adapter_without_inventing_a_provider_session() {
        assert!(prepare_session("acp:").is_none());
        let prepared = prepare_session("acp:codex-acp").unwrap();
        assert_eq!(prepared.launch_command, "acp:codex-acp");
        assert_eq!(prepared.display_command, "acp:codex-acp");
        assert_eq!(prepared.descriptor.provider, "acp");
        assert_eq!(prepared.descriptor.adapter_version, 1);
        assert_eq!(prepared.descriptor.session_id, None);
        assert_eq!(prepared.descriptor.strategy, "acp-v1");
        assert_eq!(
            prepared.descriptor.capabilities().restore,
            RestoreConfidence::None
        );
    }

    #[test]
    fn acp_restore_capability_is_exact_only_after_provider_capability_classification() {
        let mut descriptor = SessionDescriptor {
            provider: "acp".into(),
            adapter_version: 1,
            session_id: Some("opaque-provider-session".into()),
            strategy: "acp-v1".into(),
        };
        assert_eq!(
            acp_restore_session_id(Some(&descriptor)).as_deref(),
            Some("opaque-provider-session")
        );
        assert_eq!(descriptor.capabilities().restore, RestoreConfidence::None);

        descriptor.strategy = "acp-v1-restore".into();
        assert_eq!(
            descriptor.capabilities().restore,
            RestoreConfidence::ExactSession
        );
        assert_eq!(
            resume_session_command("acp:codex-acp", Some(&descriptor)),
            Some("acp:codex-acp".to_string())
        );

        descriptor.strategy = "acp-v1-no-restore".into();
        assert_eq!(
            acp_restore_session_id(Some(&descriptor)).as_deref(),
            Some("opaque-provider-session")
        );
        assert_eq!(descriptor.capabilities().restore, RestoreConfidence::None);
        assert!(resume_session_command("acp:codex-acp", Some(&descriptor)).is_none());

        descriptor.strategy = "acp-v1-restore".into();
        descriptor.provider = "codex".into();
        assert_eq!(acp_restore_session_id(Some(&descriptor)), None);
        assert!(resume_session_command("acp:codex-acp", Some(&descriptor)).is_none());
    }

    #[test]
    fn serialized_descriptor_declares_terminal_io_and_restore_confidence() {
        let claude = prepare_session("claude").unwrap().descriptor;
        let value = serde_json::to_value(&claude).unwrap();
        assert_eq!(value["capabilities"]["input"], "terminal_pty");
        assert_eq!(value["capabilities"]["output"], "terminal_scrollback");
        assert_eq!(value["capabilities"]["restore"], "exact_session");

        let codex = prepare_session("codex").unwrap().descriptor;
        assert_eq!(
            serde_json::to_value(&codex).unwrap()["capabilities"]["restore"],
            "latest_in_worktree"
        );
        let gemini = prepare_session("gemini").unwrap().descriptor;
        assert_eq!(
            serde_json::to_value(&gemini).unwrap()["capabilities"]["restore"],
            "latest_in_worktree"
        );
    }

    #[test]
    fn capabilities_do_not_upgrade_unknown_or_future_adapters() {
        let mut descriptor = prepare_session("claude").unwrap().descriptor;
        descriptor.adapter_version += 1;
        assert_eq!(descriptor.capabilities().restore, RestoreConfidence::None);
        descriptor.adapter_version = 1;
        descriptor.strategy = "unexpected".into();
        assert_eq!(descriptor.capabilities().restore, RestoreConfidence::None);
    }

    #[test]
    fn binds_exact_opencode_command_to_provider_continuation() {
        assert!(prepare_session("opencode --model x --verbose").is_none());
        let prepared = prepare_session("opencode").unwrap();
        assert_eq!(prepared.launch_command, "opencode");
        assert_eq!(prepared.descriptor.provider, "opencode");
        assert_eq!(prepared.descriptor.strategy, "continue-latest");
        assert_eq!(
            prepared.descriptor.capabilities().restore,
            RestoreConfidence::ProviderContinuation
        );
        assert_eq!(
            serde_json::to_value(&prepared.descriptor).unwrap()["capabilities"]["restore"],
            "provider_continuation"
        );
        assert_eq!(
            resume_session_command("opencode", Some(&prepared.descriptor)),
            Some("opencode --mini --continue".to_string())
        );
        let modeled = prepare_session("opencode --model x").unwrap();
        assert_eq!(modeled.launch_command, "opencode --model x");
        assert_eq!(
            resume_session_command("opencode --model x", Some(&modeled.descriptor)),
            Some("opencode --model x --mini --continue".to_string())
        );
    }

    #[test]
    fn rejects_unknown_session_adapter_version() {
        let prepared = prepare_session("claude").unwrap();
        let mut descriptor = prepared.descriptor;
        descriptor.adapter_version += 1;
        assert!(resume_session_command("claude", Some(&descriptor)).is_none());
    }
}
