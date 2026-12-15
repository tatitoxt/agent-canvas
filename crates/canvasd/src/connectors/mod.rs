//! External app connectors live behind the daemon, never inside agent
//! terminals. This module starts with credential storage; Slack/Drive
//! implementations build on it without exposing secret material to agents.

pub mod secrets;
pub mod service;
pub mod slack;
