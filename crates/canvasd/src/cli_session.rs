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

/// Bind exact Claude invocations to a host-generated session ID.
pub fn prepare_session(command: &str) -> Option<PreparedSession> {
    if command.trim() != "claude" {
        return None;
    }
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

/// Return the documented interactive resume command for a known invocation.
pub fn resume_command(command: &str) -> Option<&'static str> {
    match command.trim() {
        // OpenCode documents this as its interactive TUI continuation path.
        "opencode" => Some("opencode --mini --continue"),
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
            _ => None,
        };
    }
    resume_command(command).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::{prepare_session, resume_command, resume_session_command, SessionDescriptor};

    #[test]
    fn recognizes_only_exact_supported_opencode_command() {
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
        assert_eq!(resume_command("claude"), None);
        assert_eq!(resume_command("bash"), None);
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
