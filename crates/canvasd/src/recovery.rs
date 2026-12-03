//! Reconcile persisted delegations when the local runtime starts again.

use crate::agent::{canvas_result_line_for, dirty_file_count, AgentLease, CliKind};
use crate::protocol::DelegationFailureReason;
use crate::store::Store;
use anyhow::Result;
use std::path::Path;

/// Reconcile only agents for which this runtime can acquire the OS lease.
/// Another live runtime may share this database and must retain its PTYs and
/// pending delegation edges untouched.
pub fn reconcile_after_restart(store: &Store, repo_root: &Path) -> Result<()> {
    let lease_dir = repo_root.join(".canvas").join("agent-leases");
    let agents = store.agents_snapshot()?;
    let mut live = std::collections::HashSet::new();
    let mut stale = std::collections::HashSet::new();
    // Keep successful probes locked for the entire DB reconciliation. This
    // closes the race with a new runtime spawning the same persisted id.
    let mut leases = Vec::new();
    let cli_by_agent: std::collections::HashMap<_, _> = agents
        .iter()
        .map(|row| (row.0.clone(), CliKind::from_command(&row.2)))
        .collect();
    for (id, ..) in agents {
        match AgentLease::try_acquire(&lease_dir, &id)? {
            Some(lease) => {
                stale.insert(id);
                leases.push(lease);
            }
            None => {
                live.insert(id);
            }
        }
    }
    let stale_ids: Vec<_> = stale.iter().cloned().collect();
    store.mark_agents_exited(&stale_ids)?;
    let transcript_dir = repo_root.join(".canvas").join("transcripts");
    for (edge_id, to_node) in store.unresolved_delegations()? {
        if live.contains(&to_node) {
            continue;
        }
        if !stale.contains(&to_node) {
            // Edges can outlive or race their agent row. Probe independently;
            // if another runtime owns it, leave the edge pending.
            match AgentLease::try_acquire(&lease_dir, &to_node)? {
                Some(lease) => {
                    store.mark_agents_exited(std::slice::from_ref(&to_node))?;
                    leases.push(lease);
                }
                None => continue,
            }
        }
        let files = store
            .agent_worktree_abs(&to_node, repo_root)
            .ok()
            .flatten()
            .map(|worktree| dirty_file_count(&worktree))
            .unwrap_or(0);
        let transcript = transcript_dir.join(format!("{to_node}.bin"));
        let summary = std::fs::read(transcript)
            .ok()
            .and_then(|bytes| {
                canvas_result_line_for(
                    cli_by_agent
                        .get(&to_node)
                        .copied()
                        .unwrap_or(CliKind::Unknown),
                    &String::from_utf8_lossy(&bytes),
                )
            })
            .map(|summary| summary.trim().to_string());
        if let Some(summary) = summary {
            store.delegation_resolved_for_child(&edge_id, &to_node, &summary, files)?;
        } else {
            store.delegation_failed_for_child_with_reason(
                &edge_id,
                &to_node,
                files,
                Some(DelegationFailureReason::InputDeliveryUnconfirmed),
            )?;
        }
    }
    drop(leases);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::reconcile_after_restart;
    use crate::agent::AgentLease;
    use crate::store::Store;

    fn fixture() -> (tempfile::TempDir, Store) {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        store
            .agent_spawned(
                "child",
                "Child",
                "claude",
                ".canvas-worktrees/child",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        store
            .delegation_created("edge", "parent", "child", "task", None)
            .unwrap();
        (root, store)
    }

    fn delegation_state(store: &Store) -> (String, Option<String>) {
        let edge = store
            .delegations_snapshot()
            .unwrap()
            .into_iter()
            .find(|edge| edge.0 == "edge")
            .unwrap();
        (edge.5, edge.4)
    }

    #[test]
    fn restart_recovers_result_marker_and_preserves_dirty_file_count() {
        let (root, store) = fixture();
        let transcript_dir = root.path().join(".canvas/transcripts");
        std::fs::create_dir_all(&transcript_dir).unwrap();
        std::fs::write(
            transcript_dir.join("child.bin"),
            b"work\nCANVAS_RESULT: completed\n",
        )
        .unwrap();
        reconcile_after_restart(&store, root.path()).unwrap();
        assert_eq!(
            delegation_state(&store),
            ("returned".into(), Some("completed".into()))
        );
    }

    #[test]
    fn restart_fails_delegation_without_result_marker() {
        let (root, store) = fixture();
        let transcript_dir = root.path().join(".canvas/transcripts");
        std::fs::create_dir_all(&transcript_dir).unwrap();
        std::fs::write(transcript_dir.join("child.bin"), b"work in progress\n").unwrap();
        reconcile_after_restart(&store, root.path()).unwrap();
        assert_eq!(delegation_state(&store), ("failed".into(), None));
        assert_eq!(
            store
                .delegation_reconnect_snapshot_with_failure_reasons()
                .unwrap()
                .2
                .get("edge"),
            Some(&crate::protocol::DelegationFailureReason::InputDeliveryUnconfirmed)
        );
    }

    #[test]
    fn restart_finds_result_marker_before_large_later_output() {
        let (root, store) = fixture();
        let transcript_dir = root.path().join(".canvas/transcripts");
        std::fs::create_dir_all(&transcript_dir).unwrap();
        let mut transcript = b"CANVAS_RESULT: recovered\n".to_vec();
        transcript.extend(vec![b'x'; 9_000]);
        transcript.push(b'\n');
        std::fs::write(transcript_dir.join("child.bin"), transcript).unwrap();

        reconcile_after_restart(&store, root.path()).unwrap();

        assert_eq!(
            delegation_state(&store),
            ("returned".into(), Some("recovered".into()))
        );
    }

    #[test]
    fn restart_preserves_agent_and_delegation_owned_by_live_runtime() {
        let (root, store) = fixture();
        let lease_dir = root.path().join(".canvas/agent-leases");
        let lease = AgentLease::try_acquire(&lease_dir, "child")
            .unwrap()
            .unwrap();

        reconcile_after_restart(&store, root.path()).unwrap();

        let child = store
            .agents_snapshot()
            .unwrap()
            .into_iter()
            .find(|agent| agent.0 == "child")
            .unwrap();
        assert_ne!(child.4, "exited");
        assert_eq!(delegation_state(&store), ("delegated".into(), None));
        drop(lease);
    }

    #[test]
    fn restart_follows_the_replacement_lease_and_transcript() {
        let (root, store) = fixture();
        store
            .agent_spawned(
                "replacement",
                "Replacement",
                "codex",
                ".canvas-worktrees/replacement",
                None,
                "supervised",
                None,
                None,
            )
            .unwrap();
        assert_eq!(
            store
                .reassign_open_delegations("child", "replacement")
                .unwrap(),
            vec!["edge"]
        );

        let transcript_dir = root.path().join(".canvas/transcripts");
        std::fs::create_dir_all(&transcript_dir).unwrap();
        std::fs::write(
            transcript_dir.join("child.bin"),
            b"CANVAS_RESULT: old worker's output\n",
        )
        .unwrap();
        let lease_dir = root.path().join(".canvas/agent-leases");
        let lease = AgentLease::try_acquire(&lease_dir, "replacement")
            .unwrap()
            .unwrap();
        drop(store);

        let reopened = Store::open(root.path()).unwrap();
        reconcile_after_restart(&reopened, root.path()).unwrap();
        assert_eq!(delegation_state(&reopened), ("delegated".into(), None));
        let agent = reopened
            .agents_snapshot()
            .unwrap()
            .into_iter()
            .find(|agent| agent.0 == "replacement")
            .unwrap();
        assert_ne!(agent.4, "exited");

        std::fs::write(
            transcript_dir.join("replacement.bin"),
            b"CANVAS_RESULT: recovered from replacement\n",
        )
        .unwrap();
        drop(lease);
        reconcile_after_restart(&reopened, root.path()).unwrap();
        assert_eq!(
            delegation_state(&reopened),
            ("returned".into(), Some("recovered from replacement".into()))
        );
    }
}
