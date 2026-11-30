//! Provider-specific conversation resume commands.
//!
//! These adapters intentionally accept only a small, exact command surface.
//! Agent Canvas also supports arbitrary shell commands, where injecting CLI
//! flags would be ambiguous or unsafe.

/// Return the documented interactive resume command for a known invocation.
pub fn resume_command(command: &str) -> Option<&'static str> {
    match command.trim() {
        // OpenCode documents this as its interactive TUI continuation path.
        "opencode" => Some("opencode mini --continue"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::resume_command;

    #[test]
    fn recognizes_only_exact_supported_opencode_command() {
        assert_eq!(resume_command("opencode"), Some("opencode mini --continue"));
        assert_eq!(
            resume_command(" opencode "),
            Some("opencode mini --continue")
        );
        assert_eq!(resume_command("opencode --model x"), None);
        assert_eq!(resume_command("cd repo && opencode"), None);
        assert_eq!(resume_command("claude"), None);
        assert_eq!(resume_command("bash"), None);
    }
}
