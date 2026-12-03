//! CLI fallback chains: which agent CLIs this machine has and in what
//! order to try them when one dies at launch.
//!
//! Shared by the canvasd daemon and the Tauri shell — both spawn agents
//! through the same `AgentManager`, and a workspace chain configured in
//! one frontend must mean the same thing in the other.

/// CLIs the board knows how to fall back between, in preference order.
pub const KNOWN_CLIS: &[&str] = &[
    "claude",
    "codex",
    "gemini",
    "aider",
    "goose",
    "amp",
    "opencode",
    "cursor-agent",
];

/// First token of a spawn command — the CLI being launched.
pub fn command_cli(command: &str) -> &str {
    command.split_whitespace().next().unwrap_or("")
}

/// Session-descriptor args: flags binding a command to its provider's own
/// conversation store (`claude --resume <id>`, `codex resume --last`,
/// `opencode --continue`, `gemini --resume latest`).
/// Value flags drop the flag and its value token.
const SESSION_VALUE_FLAGS: &[&str] = &[
    "--resume",
    "--session",
    "--session-id",
    "--continue-session",
    "-c",
];
/// Flag-form descriptors dropped wherever they appear (`--continue`,
/// `codex resume --last`, `claude --fork-session`).
const SESSION_BARE_ARGS: &[&str] = &["--continue", "--fork-session", "--last"];
/// Positional subcommand descriptors, stripped only as the first arg token
/// (`codex resume`, `opencode continue`). Anywhere later they could be a
/// flag's value (`--model latest` keeps `latest`), so they are left alone.
const SESSION_SUBCOMMANDS: &[&str] = &["resume", "continue"];

/// Whitespace tokenizer that keeps quoted runs (`"a b"`, `'a b'`) as single
/// tokens, quotes included — a naive `split_whitespace` would both corrupt
/// quoted args and strip descriptor-looking words out of literal text.
fn split_args(rest: &str) -> Vec<&str> {
    let bytes = rest.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i == bytes.len() {
            break;
        }
        let start = i;
        let mut quote = 0u8;
        while i < bytes.len() && (quote != 0 || !bytes[i].is_ascii_whitespace()) {
            if quote == 0 && (bytes[i] == b'"' || bytes[i] == b'\'') {
                quote = bytes[i];
            } else if quote != 0 && bytes[i] == quote {
                quote = 0;
            }
            i += 1;
        }
        out.push(&rest[start..i]);
    }
    out
}

/// A token usable as a flag's value — anything that is not itself a flag,
/// quoted or not.
fn is_value_token(tok: &str) -> bool {
    !tok.starts_with('-')
}

/// Swap the leading CLI token of a command for a chain fallback. Portable
/// arguments are kept; session-descriptor args are dropped — carried over
/// to a different provider they resume nothing (`codex --resume <claude-id>`)
/// and would leave the launched command advertising a descriptor its
/// provider cannot honor.
pub fn substitute_cli(command: &str, cli: &str) -> String {
    let rest = command
        .trim_start_matches(command_cli(command))
        .trim_start();
    let tokens = split_args(rest);
    let mut kept: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let tok = tokens[i];
        // Quoted tokens are opaque literal args, never descriptors.
        if tok.starts_with('"') || tok.starts_with('\'') {
            kept.push(tok);
            i += 1;
            continue;
        }
        // `--flag=value` and bare `--flag` resolve to the same flag name;
        // only the bare form may consume a following token as its value.
        let (flag, has_inline_value) = match tok.split_once('=') {
            Some((f, _)) => (f, true),
            None => (tok, false),
        };
        if SESSION_VALUE_FLAGS.contains(&flag) {
            // `-c` is ambiguous: Claude's --continue (bare) and Codex's
            // --config (valued, `key=value`). It consumes a following token
            // only in `k=v` form, so a bare `-c` keeps a quoted prompt.
            let takes_value =
                |next: &&str| is_value_token(next) && (flag != "-c" || next.contains('='));
            if !has_inline_value && tokens.get(i + 1).is_some_and(takes_value) {
                i += 1;
            }
            i += 1;
            continue;
        }
        if SESSION_BARE_ARGS.contains(&flag) {
            i += 1;
            continue;
        }
        // Leading subcommand descriptors (`codex resume`, `opencode
        // continue`) drop the word and a following session id, so
        // `codex resume <id>` cannot leak a foreign id to the replacement.
        if kept.is_empty() && SESSION_SUBCOMMANDS.contains(&tok) {
            if tokens.get(i + 1).is_some_and(|next| is_value_token(next)) {
                i += 1;
            }
            i += 1;
            continue;
        }
        kept.push(tok);
        i += 1;
    }
    if kept.is_empty() {
        cli.to_string()
    } else {
        format!("{cli} {}", kept.join(" "))
    }
}

/// Known executable CLIs in the same host search paths supplied to agent
/// terminals, in provider preference order.
pub fn detected_chain() -> Vec<String> {
    let paths = crate::paths::agent_cli_paths();
    detected_chain_in(&paths)
}

fn detected_chain_in(paths: &[std::path::PathBuf]) -> Vec<String> {
    KNOWN_CLIS
        .iter()
        .filter(|c| crate::paths::binary_in_paths(c, paths))
        .map(|c| c.to_string())
        .collect()
}

/// Fallback chain for a spawn. `configured` is the workspace's saved chain
/// straight from the store — empty means "back to auto", so both None and
/// Some([]) resolve to the machine-wide auto-detected chain. The CLI being
/// spawned leads the chain even when the configuration omits it.
///
/// Not an agent CLI (bash, sh, editors…) — nothing to fall back to, the
/// chain is just the command itself.
pub fn chain_for_spawn(configured: Option<Vec<String>>, cli: &str) -> Vec<String> {
    if !KNOWN_CLIS.contains(&cli) {
        return if cli.is_empty() {
            Vec::new()
        } else {
            vec![cli.to_string()]
        };
    }
    let configured = configured
        .filter(|c| !c.is_empty())
        .unwrap_or_else(detected_chain);
    let mut chain: Vec<String> = Vec::new();
    if !cli.is_empty() {
        chain.push(cli.to_string());
    }
    for c in configured {
        if c != cli && !chain.contains(&c) {
            chain.push(c);
        }
    }
    chain
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn substitute_cli_keeps_arguments() {
        assert_eq!(
            substitute_cli("claude --model opus", "codex"),
            "codex --model opus"
        );
        assert_eq!(substitute_cli("claude", "gemini"), "gemini");
    }

    #[test]
    fn substitute_cli_drops_session_descriptor_args() {
        // A fallback to another provider must not carry the original's
        // session descriptor — `codex --resume <claude-id>` resumes nothing
        // and advertises a command the launched provider cannot honor.
        assert_eq!(substitute_cli("claude --resume abc-123", "codex"), "codex");
        assert_eq!(substitute_cli("claude --resume=abc-123", "codex"), "codex");
        assert_eq!(
            substitute_cli("claude --session-id abc", "gemini"),
            "gemini"
        );
        assert_eq!(substitute_cli("claude --continue", "codex"), "codex");
        assert_eq!(substitute_cli("claude -c", "codex"), "codex");
        assert_eq!(substitute_cli("claude --fork-session", "codex"), "codex");
        assert_eq!(substitute_cli("codex resume --last", "claude"), "claude");
        assert_eq!(substitute_cli("codex resume abc-123", "claude"), "claude");
        assert_eq!(substitute_cli("gemini --resume latest", "claude"), "claude");
        assert_eq!(
            substitute_cli("opencode --mini --continue", "codex"),
            "codex --mini"
        );
        // Portable args survive; only the descriptor goes.
        assert_eq!(
            substitute_cli("claude --model opus --resume abc", "codex"),
            "codex --model opus"
        );
        // A descriptor flag at the end, without a value, drops cleanly.
        assert_eq!(
            substitute_cli("claude --model opus --resume", "codex"),
            "codex --model opus"
        );
        // Descriptor words are only stripped as a leading subcommand — as a
        // later token they may be another flag's value and are kept.
        assert_eq!(
            substitute_cli("claude --model latest", "codex"),
            "codex --model latest"
        );
        assert_eq!(
            substitute_cli("claude --tag continue", "codex"),
            "codex --tag continue"
        );
        // Quoted args are opaque: descriptor-looking words inside them stay.
        assert_eq!(
            substitute_cli("claude -p \"please resume the work\"", "codex"),
            "codex -p \"please resume the work\""
        );
        // Codex `-c k=v` (config) drops with its value, not just the flag.
        assert_eq!(substitute_cli("codex -c model=x", "claude"), "claude");
        // `=`-joined bare descriptors drop too.
        assert_eq!(substitute_cli("claude --continue=x", "codex"), "codex");
        // An inline `=` value does not consume the following token.
        assert_eq!(
            substitute_cli("claude --resume=abc summarize", "codex"),
            "codex summarize"
        );
        // A quoted value after a descriptor flag is consumed, not kept.
        assert_eq!(
            substitute_cli("codex -c 'model=\"gpt-5\"'", "claude"),
            "claude"
        );
        // But a bare Claude `-c` (no k=v) keeps a following quoted prompt.
        assert_eq!(
            substitute_cli("claude -c \"Review my changes\"", "codex"),
            "codex \"Review my changes\""
        );
    }

    #[test]
    fn command_cli_reads_first_token() {
        assert_eq!(command_cli("codex -a x"), "codex");
        assert_eq!(command_cli(""), "");
    }

    #[cfg(unix)]
    #[test]
    fn detection_uses_the_shared_search_dirs_in_provider_preference_order() {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir().unwrap();
        for executable in ["codex", "claude"] {
            let path = directory.path().join(executable);
            std::fs::write(&path, "").unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        std::fs::write(directory.path().join("gemini"), "not executable").unwrap();
        assert_eq!(
            detected_chain_in(&[directory.path().to_path_buf()]),
            ["claude", "codex"]
        );
    }

    #[test]
    fn chain_leads_with_requested_cli_without_duplicates() {
        let configured = vec![
            "claude".to_string(),
            "codex".to_string(),
            "gemini".to_string(),
        ];
        assert_eq!(
            chain_for_spawn(Some(configured), "codex"),
            vec!["codex", "claude", "gemini"]
        );
    }

    #[test]
    fn empty_configured_chain_falls_back_to_auto_detection() {
        // Whatever the host has installed, the requested CLI still leads
        // and no entry repeats.
        for configured in [None, Some(vec![])] {
            let chain = chain_for_spawn(configured, "claude");
            assert_eq!(chain.first().map(String::as_str), Some("claude"));
            let unique: std::collections::HashSet<&String> = chain.iter().collect();
            assert_eq!(unique.len(), chain.len());
        }
    }

    #[test]
    fn non_agent_clis_have_no_fallback() {
        assert_eq!(chain_for_spawn(None, "bash"), vec!["bash"]);
        assert!(chain_for_spawn(None, "").is_empty());
    }
}
