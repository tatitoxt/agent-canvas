//! Provider-specific conversation resume commands.
//!
//! These adapters intentionally accept only a small, exact command surface.
//! Agent Canvas also supports arbitrary shell commands, where injecting CLI
//! flags would be ambiguous or unsafe.

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SessionDescriptor {
    pub provider: String,
    pub adapter_version: u32,
    pub session_id: Option<String>,
    pub strategy: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedSession {
    pub launch_command: String,
    pub display_command: String,
    pub descriptor: SessionDescriptor,
}

/// Bind exact provider invocations to a host-generated ID or a documented
/// provider continuation strategy.
pub fn prepare_session(command: &str) -> Option<PreparedSession> {
    match command.trim() {
        "claude" => {
            let id = uuid::Uuid::new_v4().to_string();
            Some(PreparedSession {
                launch_command: format!("claude --session-id {id}"),
                display_command: "claude".to_string(),
                descriptor: SessionDescriptor {
                    provider: "claude-code".to_string(),
                    adapter_version: 1,
                    session_id: Some(id),
                    strategy: "explicit-id".to_string(),
                },
            })
        }
        // Codex writes session history under CODEX_HOME and filters --last
        // by the current working directory. Each Canvas agent has a stable,
        // dedicated worktree, so this resumes its latest conversation without
        // allowing one board node to select another node's session.
        "codex" => Some(PreparedSession {
            launch_command: "codex".to_string(),
            display_command: "codex".to_string(),
            descriptor: SessionDescriptor {
                provider: "codex".to_string(),
                adapter_version: 1,
                session_id: None,
                strategy: "continue-last-in-cwd".to_string(),
            },
        }),
        // Gemini CLI scopes automatic sessions to the current project. Each
        // Canvas agent has a stable worktree, isolating `latest` per node.
        "gemini" => Some(PreparedSession {
            launch_command: "gemini".to_string(),
            display_command: "gemini".to_string(),
            descriptor: SessionDescriptor {
                provider: "gemini-cli".to_string(),
                adapter_version: 1,
                session_id: None,
                strategy: "continue-latest-in-cwd".to_string(),
            },
        }),
        _ => None,
    }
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
        return match (session.provider.as_str(), session.strategy.as_str()) {
            ("claude-code", "explicit-id") => session
                .session_id
                .as_deref()
                .filter(|id| uuid::Uuid::parse_str(id).is_ok())
                .map(|id| format!("claude --resume {id}")),
            ("opencode", "continue-latest") if command.trim() == "opencode" => {
                Some("opencode --mini --continue".to_string())
            }
            ("codex", "continue-last-in-cwd")
                if command.trim() == "codex" && session.session_id.is_none() =>
            {
                Some("codex resume --last".to_string())
            }
            ("gemini-cli", "continue-latest-in-cwd")
                if command.trim() == "gemini" && session.session_id.is_none() =>
            {
                Some("gemini --resume latest".to_string())
            }
            _ => None,
        };
    }
    resume_command(command).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::{prepare_session, resume_command, resume_session_command, SessionDescriptor};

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
        assert!(prepare_session("codex --model gpt-6.2").is_none());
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
        assert!(
            resume_session_command("codex --model gpt-6.2", Some(&prepared.descriptor)).is_none()
        );
    }

    #[test]
    fn binds_exact_gemini_command_to_latest_session_in_its_worktree() {
        assert!(prepare_session("gemini --model gemini-2.5-pro").is_none());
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
        assert!(resume_session_command(
            "gemini --model gemini-2.5-pro",
            Some(&prepared.descriptor)
        )
        .is_none());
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
    fn rejects_unknown_session_adapter_version() {
        let prepared = prepare_session("claude").unwrap();
        let mut descriptor = prepared.descriptor;
        descriptor.adapter_version += 1;
        assert!(resume_session_command("claude", Some(&descriptor)).is_none());
    }
}
