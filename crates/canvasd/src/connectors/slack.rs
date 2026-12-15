//! Slack post-only API client.
//!
//! The first connector slice uses an operator-supplied Slack bot token with
//! `chat:write`. Tokens are passed only in the Authorization header to Slack's
//! API and are never written to connector metadata, audit rows or errors.

use anyhow::{anyhow, bail, Context, Result};
use serde::Deserialize;
use std::time::Duration;

pub const DEFAULT_API_BASE: &str = "https://slack.com/api";
const USER_AGENT: &str = concat!("siurana-connectors/", env!("CARGO_PKG_VERSION"));
const MAX_TEXT_LEN: usize = 4_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlackIdentity {
    pub team: Option<String>,
    pub team_id: Option<String>,
    pub user_id: Option<String>,
    pub bot_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlackPostReceipt {
    pub channel: String,
    pub ts: String,
}

#[derive(Deserialize)]
struct SlackEnvelope {
    ok: bool,
    error: Option<String>,
    team: Option<String>,
    team_id: Option<String>,
    user_id: Option<String>,
    bot_id: Option<String>,
    channel: Option<String>,
    ts: Option<String>,
}

fn client() -> Result<reqwest::blocking::Client> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(10))
        .user_agent(USER_AGENT)
        .build()
        .context("could not create the Slack HTTP client")
}

fn endpoint(api_base: &str, method: &str) -> String {
    format!("{}/{}", api_base.trim_end_matches('/'), method)
}

fn oauth_scopes(response: &reqwest::blocking::Response) -> Vec<String> {
    response
        .headers()
        .get_all("x-oauth-scopes")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|scope| scope.trim().to_ascii_lowercase())
        .filter(|scope| !scope.is_empty())
        .collect()
}

fn scope_permits_posting(scope: &str) -> bool {
    matches!(scope, "chat:write" | "chat:write:bot" | "bot")
}

fn read_envelope(response: reqwest::blocking::Response, method: &str) -> Result<SlackEnvelope> {
    let status = response.status();
    let body = response
        .text()
        .with_context(|| format!("Slack {method} returned an unreadable response"))?;
    if !status.is_success() {
        bail!("Slack {method} failed with HTTP {}", status.as_u16());
    }
    let envelope: SlackEnvelope = serde_json::from_str(&body)
        .with_context(|| format!("Slack {method} returned malformed JSON"))?;
    if !envelope.ok {
        bail!(
            "Slack {method} failed: {}",
            envelope.error.as_deref().unwrap_or("unknown_error")
        );
    }
    Ok(envelope)
}

pub fn validate_token(token: &str) -> Result<()> {
    if token.trim() != token || token.is_empty() || token.len() > 512 {
        bail!("Slack bot token is empty or invalid");
    }
    if token.chars().any(char::is_control) {
        bail!("Slack bot token contains control characters");
    }
    Ok(())
}

/// Slack channel IDs are stable capabilities (`C…` public/private depending
/// on workspace generation, `G…` private/MPIM). Names are deliberately not
/// accepted: they are ambiguous and resolving them would require read scopes
/// this post-only connector does not need.
pub fn normalize_channel_id(channel: &str) -> Result<String> {
    let channel = channel.trim().trim_start_matches('#');
    if channel.len() < 9 || channel.len() > 32 {
        bail!("use a Slack channel ID like C0123456789, not a channel name");
    }
    if !matches!(channel.chars().next(), Some('C' | 'G'))
        || !channel
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    {
        bail!("use a Slack channel ID like C0123456789, not a channel name");
    }
    Ok(channel.to_string())
}

pub fn validate_post_text(text: &str) -> Result<()> {
    if text.trim().is_empty() {
        bail!("Slack message text is empty");
    }
    if text.chars().count() > MAX_TEXT_LEN {
        bail!("Slack message text is over {MAX_TEXT_LEN} characters");
    }
    Ok(())
}

pub fn auth_test(api_base: &str, token: &str) -> Result<SlackIdentity> {
    validate_token(token)?;
    let response = client()?
        .post(endpoint(api_base, "auth.test"))
        .bearer_auth(token)
        .send()
        .context("could not reach Slack auth.test")?;
    let scopes = oauth_scopes(&response);
    let envelope = read_envelope(response, "auth.test")?;
    if !scopes.iter().any(|scope| scope_permits_posting(scope)) {
        bail!("Slack bot token does not include chat:write");
    }
    Ok(SlackIdentity {
        team: envelope.team.filter(|v| !v.is_empty()),
        team_id: envelope.team_id.filter(|v| !v.is_empty()),
        user_id: envelope.user_id.filter(|v| !v.is_empty()),
        bot_id: envelope.bot_id.filter(|v| !v.is_empty()),
    })
}

pub fn post_message(
    api_base: &str,
    token: &str,
    channel: &str,
    text: &str,
) -> Result<SlackPostReceipt> {
    validate_token(token)?;
    let channel = normalize_channel_id(channel)?;
    validate_post_text(text)?;
    let response = client()?
        .post(endpoint(api_base, "chat.postMessage"))
        .bearer_auth(token)
        .json(&serde_json::json!({ "channel": channel, "text": text }))
        .send()
        .context("could not reach Slack chat.postMessage")?;
    let envelope = read_envelope(response, "chat.postMessage")?;
    Ok(SlackPostReceipt {
        channel: envelope.channel.unwrap_or(channel),
        ts: envelope
            .ts
            .ok_or_else(|| anyhow!("Slack chat.postMessage omitted the message timestamp"))?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn mock_server_with_scopes(body: &'static str, scopes: Option<&'static str>) -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                if let Some(header_end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&request[..header_end]).to_lowercase();
                    let len = head
                        .lines()
                        .find_map(|line| {
                            line.strip_prefix("content-length: ")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if request.len() >= header_end + 4 + len {
                        break;
                    }
                }
                let n = socket.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&buf[..n]);
            }
            let scope_header = scopes
                .map(|scopes| format!("x-oauth-scopes: {scopes}\r\n"))
                .unwrap_or_default();
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n{}content-length: {}\r\nconnection: close\r\n\r\n{}",
                scope_header,
                body.len(),
                body
            );
            socket.write_all(response.as_bytes()).unwrap();
        });
        format!("http://127.0.0.1:{port}")
    }

    fn mock_server(body: &'static str) -> String {
        mock_server_with_scopes(body, Some("chat:write"))
    }

    #[test]
    fn channel_ids_are_required() {
        assert_eq!(normalize_channel_id("C0123456789").unwrap(), "C0123456789");
        assert_eq!(normalize_channel_id("#G0123456789").unwrap(), "G0123456789");
        assert!(normalize_channel_id("general").is_err());
        assert!(normalize_channel_id("#general").is_err());
        assert!(normalize_channel_id("D0123456789").is_err());
    }

    #[test]
    fn auth_test_reads_workspace_identity() {
        let base = mock_server(
            r#"{"ok":true,"team":"Orkelya","team_id":"T123","user_id":"U123","bot_id":"B123"}"#,
        );
        let identity = auth_test(&base, "xoxb-test").unwrap();
        assert_eq!(identity.team.as_deref(), Some("Orkelya"));
        assert_eq!(identity.team_id.as_deref(), Some("T123"));
    }

    #[test]
    fn auth_test_rejects_tokens_without_posting_scope() {
        let base = mock_server_with_scopes(
            r#"{"ok":true,"team":"Orkelya","team_id":"T123"}"#,
            Some("files:read"),
        );
        let error = auth_test(&base, "xoxb-test").unwrap_err();
        assert!(error.to_string().contains("chat:write"));
    }

    #[test]
    fn post_message_reads_channel_and_timestamp() {
        let base = mock_server(r#"{"ok":true,"channel":"C0123456789","ts":"123.456"}"#);
        let receipt = post_message(&base, "xoxb-test", "C0123456789", "hello").unwrap();
        assert_eq!(receipt.channel, "C0123456789");
        assert_eq!(receipt.ts, "123.456");
    }

    #[test]
    fn slack_api_errors_do_not_need_http_failure() {
        let base = mock_server(r#"{"ok":false,"error":"channel_not_found"}"#);
        let error = post_message(&base, "xoxb-test", "C0123456789", "hello").unwrap_err();
        assert!(error.to_string().contains("channel_not_found"));
    }
}
