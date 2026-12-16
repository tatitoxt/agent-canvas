import { useMemo } from "react";
import { CLI_PROVIDERS, cliProviderLabel } from "../lib/cliProviders";
import { cliBin, useBoard, type LiveWorkspace } from "../store/board";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const FALLBACK_CLIS = ["claude", "codex", "gemini", "aider", "goose", "amp", "opencode", "cursor-agent"];

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function sumUsage(entries: Record<string, number>, cli: string): number {
  const prefix = `${cli}|`;
  return Object.entries(entries).reduce((total, [key, bytes]) => total + (key.startsWith(prefix) ? bytes : 0), 0);
}

function providerSortIndex(cmd: string): number {
  const index = CLI_PROVIDERS.findIndex((provider) => provider.cmd === cmd);
  return index === -1 ? CLI_PROVIDERS.length : index;
}

function FallbackChainControl({ workspace }: { workspace: LiveWorkspace }) {
  const setAgentChain = useBoard((s) => s.setAgentChain);
  const chain = workspace.agent_chain ?? [];
  const available = FALLBACK_CLIS.filter((cli) => !chain.includes(cli));

  const update = (next: string[]) => setAgentChain(workspace.id, [...new Set(next)]);
  const move = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= chain.length) return;
    const next = [...chain];
    [next[index], next[target]] = [next[target], next[index]];
    update(next);
  };

  return (
    <div className="settings-chain-control">
      {chain.length === 0 && <span className="settings-value">automatic detection</span>}
      {chain.map((cli, index) => (
        <span className="settings-chain-chip" key={cli}>
          <span className="settings-chain-name">{index + 1}. {cli}</span>
          <button
            type="button"
            aria-label={`Move ${cli} earlier in ${workspace.name} fallback chain`}
            disabled={index === 0}
            onClick={() => move(index, -1)}
          >
            ↑
          </button>
          <button
            type="button"
            aria-label={`Move ${cli} later in ${workspace.name} fallback chain`}
            disabled={index === chain.length - 1}
            onClick={() => move(index, 1)}
          >
            ↓
          </button>
          <button
            type="button"
            aria-label={`Remove ${cli} from ${workspace.name} fallback chain`}
            onClick={() => update(chain.filter((candidate) => candidate !== cli))}
          >
            ×
          </button>
        </span>
      ))}
      {available.length > 0 && (
        <select
          className="settings-select settings-chain-add"
          aria-label={`Add fallback CLI for ${workspace.name}`}
          value=""
          onChange={(event) => {
            if (event.target.value) update([...chain, event.target.value]);
          }}
        >
          <option value="" disabled>add CLI</option>
          {available.map((cli) => <option key={cli} value={cli}>{cli}</option>)}
        </select>
      )}
      {chain.length > 0 && (
        <button
          type="button"
          className="glass settings-small-button"
          aria-label={`Use automatic fallback chain for ${workspace.name}`}
          onClick={() => update([])}
        >
          auto
        </button>
      )}
    </div>
  );
}

/** Agent CLI diagnostics and launch fallback preferences. Detection remains
 * honest by design: account/model come only from config files the daemon
 * found in its latest snapshot; quota is not exposed locally by these CLIs. */
export function AgentCliSettings() {
  const agents = useBoard((s) => s.agents);
  const accounts = useBoard((s) => s.accounts);
  const cliIdentities = useBoard((s) => s.cliIdentities);
  const sessionUse = useBoard((s) => s.sessionUse);
  const acctLedger = useBoard((s) => s.acctLedger);
  const workspaces = useBoard((s) => s.workspaces);
  const activeBoard = useBoard((s) => s.activeBoard);

  const agentList = useMemo(() => Object.values(agents), [agents]);
  const accountList = useMemo(() => Object.values(accounts), [accounts]);
  const rows = useMemo(() => {
    const commands = new Set<string>(CLI_PROVIDERS.map((provider) => provider.cmd));
    for (const cli of Object.keys(cliIdentities)) commands.add(cli);
    for (const account of accountList) commands.add(account.cli);
    for (const agent of agentList) commands.add(cliBin(agent.command));
    for (const key of [...Object.keys(sessionUse), ...Object.keys(acctLedger.bytes)]) commands.add(key.split("|")[0]);

    return [...commands]
      .map((cli) => {
        const cliAgents = agentList.filter((agent) => cliBin(agent.command) === cli);
        const active = cliAgents.filter((agent) => agent.status !== "exited").length;
        const exited = cliAgents.length - active;
        const namedAccounts = accountList.filter((account) => account.cli === cli).length;
        const sessionBytes = sumUsage(sessionUse, cli);
        const weekBytes = sumUsage(acctLedger.bytes, cli);
        const identity = cliIdentities[cli];
        return {
          cli,
          identity,
          active,
          exited,
          namedAccounts,
          sessionBytes,
          weekBytes,
          hasSignal: Boolean(identity) || cliAgents.length > 0 || namedAccounts > 0 || sessionBytes > 0 || weekBytes > 0,
        };
      })
      .sort((a, b) => providerSortIndex(a.cli) - providerSortIndex(b.cli) || a.cli.localeCompare(b.cli));
  }, [accountList, acctLedger.bytes, agentList, cliIdentities, sessionUse]);

  const visibleRows = rows.filter((row) => row.hasSignal);
  const activeAgents = agentList.filter((agent) => agent.status !== "exited").length;
  const exitedAgents = agentList.length - activeAgents;
  const weeklyBytes = Object.values(acctLedger.bytes).reduce((total, bytes) => total + bytes, 0);
  const workspaceRows = useMemo(
    () => Object.values(workspaces)
      .filter((workspace) => (workspace.board_id ?? "main") === activeBoard)
      .sort((a, b) => a.name.localeCompare(b.name)),
    [activeBoard, workspaces],
  );

  return (
    <>
      <SettingsSection title="CLI diagnostics" copy="Local sign-in and usage signals from the latest daemon snapshot. Account, model and quota are never inferred; unknown values stay unknown.">
        <div className="settings-agent-metrics">
          <div className="settings-agent-metric">
            <strong>{activeAgents}</strong>
            <span>active agents</span>
          </div>
          <div className="settings-agent-metric">
            <strong>{exitedAgents}</strong>
            <span>exited agents</span>
          </div>
          <div className="settings-agent-metric">
            <strong>{accountList.length}</strong>
            <span>named accounts</span>
          </div>
          <div className="settings-agent-metric">
            <strong>{formatBytes(weeklyBytes)}</strong>
            <span>metered this week</span>
          </div>
        </div>
        {visibleRows.length === 0 ? (
          <div className="settings-cli-empty">
            No CLI activity or local sign-in detected yet. Spawn an agent or create a named account and this page will report the concrete provider state here.
          </div>
        ) : (
          <div className="settings-cli-table" role="table" aria-label="CLI diagnostics">
            <div className="settings-cli-row settings-cli-head" role="row">
              <span role="columnheader">CLI</span>
              <span role="columnheader">Detected sign-in</span>
              <span role="columnheader">Agents</span>
              <span role="columnheader">Output</span>
            </div>
            {visibleRows.map((row) => (
              <div
                className="settings-cli-row"
                role="row"
                key={row.cli}
                title={row.identity?.source ? `Detected from ${row.identity.source}` : "No local account or model config detected for this CLI"}
              >
                <div role="cell" className="settings-cli-provider">
                  <strong>{cliProviderLabel(row.cli)}</strong>
                  <span>{row.cli}</span>
                </div>
                <div role="cell" className="settings-cli-identity">
                  <strong>{row.identity?.account ?? "account unknown"}</strong>
                  <span>default model: {row.identity?.model ?? "unknown"} · quota unknown</span>
                </div>
                <div role="cell" className="settings-cli-count">
                  <strong>{row.active} active</strong>
                  <span>{row.exited} exited · {row.namedAccounts} named</span>
                </div>
                <div role="cell" className="settings-cli-usage">
                  <strong>{formatBytes(row.weekBytes)} week</strong>
                  <span>{formatBytes(row.sessionBytes)} session</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </SettingsSection>

      <SettingsSection title="Workspace fallback chains" copy="Order of agent CLIs tried when a launch fails. An empty chain uses automatic detection on this machine; changes save immediately per project workspace.">
        {workspaceRows.length === 0 ? (
          <div className="settings-cli-empty">No project workspace on this board. Open a Git project to configure its fallback chain.</div>
        ) : (
          <div className="settings-row-group">
            {workspaceRows.map((workspace) => (
              <SettingsRow
                key={workspace.id}
                label={workspace.name}
                copy={`${workspace.repo} · empty chain means automatic detection`}
              >
                <FallbackChainControl workspace={workspace} />
              </SettingsRow>
            ))}
          </div>
        )}
      </SettingsSection>
    </>
  );
}
