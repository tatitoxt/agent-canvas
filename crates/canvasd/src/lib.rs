//! Shared canvas core: agent PTYs, wire protocol, persistence.
//! Used by both the canvasd daemon (WS, remote access) and the Tauri app
//! (native commands/events).

pub mod acp;
pub mod acp_control;
pub mod acp_conversation;
pub mod acp_projection;
pub mod acp_runtime;
pub mod agent;
pub mod backup_package;
pub mod chain;
pub mod cli_session;
pub mod connectors;
pub mod control;
pub mod conversation_fork;
pub mod ctl;
pub mod detect;
pub mod export;
pub mod fork;
pub mod git;
pub mod github;
pub mod gitship;
pub mod orchestrate;
pub mod paths;
pub mod plan_launch;
pub mod preview_capture;
pub mod protocol;
pub mod repo;
pub mod sandbox;
pub mod share;
pub mod shim_proto;
pub mod store;
pub mod vault;
