import { useCallback, useEffect, useMemo, useState } from "react";
import type { CanvasClient, ConnectorAuditEvent, ConnectorGrant, ConnectorInventory, ConnectorRecord } from "../daemon/client";
import type { Bot } from "../store/bots";
import { getDaemonClient } from "../store/board-connect";
import { useBoard } from "../store/board";

type ConnectorClient = Pick<
  CanvasClient,
  | "slackConnectorsSupported"
  | "connectors"
  | "slackConnect"
  | "slackDisconnect"
  | "slackGrantCreate"
  | "slackGrantSetEnabled"
  | "slackGrantDelete"
  | "slackGrantDeleteSupported"
  | "bots"
>;

function connectorClient(): ConnectorClient | null {
  const client = getDaemonClient() as Partial<ConnectorClient> | null;
  if (!client || typeof client.connectors !== "function" || typeof client.slackConnect !== "function") return null;
  return client as ConnectorClient;
}

function connectorStatus(connector: ConnectorRecord): string {
  if (connector.state !== "active") return connector.state;
  return connector.last_used_at ? `active · used ${connector.last_used_at}` : "active";
}

function grantHolderLabel(grant: ConnectorGrant, agentNames: Map<string, string>, botNames: Map<string, string>): string {
  if (grant.holder_id === "*") return `any ${grant.holder_kind}`;
  const names = grant.holder_kind === "bot" ? botNames : agentNames;
  return `${grant.holder_kind} · ${names.get(grant.holder_id) ?? grant.holder_id}`;
}

function auditLine(event: ConnectorAuditEvent): string {
  const resource = event.resource ? ` · ${event.resource}` : "";
  return `${event.status} · ${event.capability}${resource}`;
}

/** First external-app connector surface. This is deliberately narrow: Slack
 * can only post, credentials never enter agent environments, and usage is
 * limited by explicit daemon-side grants. */
export function ConnectorSettings() {
  const activeBoard = useBoard((s) => s.activeBoard);
  const agents = useBoard((s) => s.agents);
  const daemonConnected = useBoard((s) => s.connected);
  const [inventory, setInventory] = useState<ConnectorInventory | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [label, setLabel] = useState("Slack");
  const [token, setToken] = useState("");
  const [grantChannel, setGrantChannel] = useState("");
  const [grantHolderKind, setGrantHolderKind] = useState<"agent" | "bot">("agent");
  const [grantHolder, setGrantHolder] = useState("");
  const [boardBots, setBoardBots] = useState<Bot[]>([]);
  const [selectedConnectorId, setSelectedConnectorId] = useState<string | null>(null);
  const [confirmDeleteGrantId, setConfirmDeleteGrantId] = useState<string | null>(null);

  const clientSupport = connectorClient();
  const supported = clientSupport?.slackConnectorsSupported === true;
  const boardAgents = useMemo(() => {
    return Object.values(agents)
      .filter((agent) => (agent.board_id ?? "main") === activeBoard)
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [agents, activeBoard]);
  const agentNames = useMemo(() => new Map(boardAgents.map((agent) => [agent.id, agent.name])), [boardAgents]);
  const sortedBots = useMemo(
    () => [...boardBots].sort((a, b) => a.name.localeCompare(b.name)),
    [boardBots],
  );
  const botNames = useMemo(() => {
    const nameCounts = new Map<string, number>();
    for (const bot of sortedBots) nameCounts.set(bot.name, (nameCounts.get(bot.name) ?? 0) + 1);
    return new Map(sortedBots.map((bot) => [
      bot.id,
      (nameCounts.get(bot.name) ?? 0) > 1 ? `${bot.name} · ${bot.id.slice(0, 8)}` : bot.name,
    ]));
  }, [sortedBots]);
  const slackConnectors = useMemo(
    () => (inventory?.connectors ?? []).filter((connector) => connector.service === "slack"),
    [inventory],
  );
  const activeSlack = slackConnectors.find((connector) => connector.id === selectedConnectorId)
    ?? slackConnectors.find((connector) => connector.state === "active")
    ?? slackConnectors[0]
    ?? null;
  const slackGrants = useMemo(
    () => (inventory?.grants ?? []).filter((grant) => !activeSlack || grant.connector_id === activeSlack.id),
    [inventory, activeSlack],
  );
  const slackAudit = useMemo(
    () => (inventory?.audit ?? []).filter((event) => event.capability.startsWith("slack.")).slice(0, 6),
    [inventory],
  );

  const reload = useCallback(async () => {
    const client = connectorClient();
    if (!client) {
      setLoading(false);
      setInventory(null);
      return;
    }
    setBoardBots([]);
    try {
      const [next, botData] = await Promise.all([
        client.connectors(activeBoard),
        client.bots(activeBoard, { kind: "list" }).catch(() => null),
      ]);
      setInventory(next);
      setBoardBots(botData?.bots ?? []);
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [activeBoard]);

  useEffect(() => {
    if (!grantHolder || grantHolder === "*" || loading) return;
    const holders = grantHolderKind === "bot" ? sortedBots : boardAgents;
    if (!holders.some((holder) => holder.id === grantHolder)) setGrantHolder("");
  }, [boardAgents, grantHolder, grantHolderKind, loading, sortedBots]);

  useEffect(() => {
    setLoading(true);
    void reload();
  }, [reload, daemonConnected]);

  const run = useCallback(async (action: () => Promise<unknown>, success: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      await action();
      setFeedback(success);
      await reload();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [reload]);

  if (!supported) {
    return (
      <div className="settings-row-group">
        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Slack post-only connector</div>
            <div className="settings-row-copy">{clientSupport ? "This runtime does not advertise Slack connector support yet; restart or update the app." : "This connector surface is unavailable in the current runtime."}</div>
          </div>
          <div className="settings-row-control"><span className="settings-value">unavailable</span></div>
        </div>
      </div>
    );
  }

  return (
    <div className="connector-settings">
      <div className="settings-row-group">
        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Slack post-only</div>
            <div className="settings-row-copy">Connect a Slack bot token with chat:write. The token is validated by Slack, stored outside the board database, and is never exposed to terminal environments. Incoming Slack events are not part of this slice.</div>
          </div>
          <div className="settings-row-control"><span className="settings-value">{activeSlack ? connectorStatus(activeSlack) : loading ? "loading" : "not connected"}</span></div>
        </div>
        {slackConnectors.length > 1 && activeSlack && (
          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">Workspace</div>
              <div className="settings-row-copy">Choose which Slack connection these grants manage.</div>
            </div>
            <div className="settings-row-control">
              <select className="settings-select" value={activeSlack.id} onChange={(event) => setSelectedConnectorId(event.target.value)} aria-label="Slack workspace">
                {slackConnectors.map((connector) => <option key={connector.id} value={connector.id}>{connector.label}</option>)}
              </select>
            </div>
          </div>
        )}
        {activeSlack && (
          <>
            <div className="settings-row">
              <div className="settings-row-text">
                <div className="settings-row-label">{activeSlack.label}</div>
                <div className="settings-row-copy">{activeSlack.external_account ?? activeSlack.id} · scopes: {activeSlack.scopes.join(", ") || "none"}</div>
              </div>
              <div className="settings-row-control">
                <button className="glass settings-small-button" disabled={busy} onClick={() => void run(async () => {
                  const client = connectorClient();
                  if (!client) throw new Error("Connector transport unavailable.");
                  await client.slackDisconnect(activeSlack.id, activeBoard);
                }, "Slack disconnected and its token was removed.")}>disconnect</button>
              </div>
            </div>
          </>
        )}
      </div>

      <form className="connector-form" onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          const client = connectorClient();
          if (!client) throw new Error("Connector transport unavailable.");
          await client.slackConnect(label, token, activeBoard);
          setToken("");
        }, "Slack workspace connected.");
      }}>
        <label>
          <span>Connection name</span>
          <input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="Slack" autoComplete="off" />
        </label>
        <label>
          <span>Bot token</span>
          <input value={token} onChange={(event) => setToken(event.target.value)} placeholder="xoxb-…" type="password" autoComplete="new-password" required />
        </label>
        <button className="glass settings-small-button" disabled={busy || !token.trim()} type="submit">{activeSlack ? "reconnect" : "connect"}</button>
      </form>

      {activeSlack && (
        <div className="connector-grants">
          <div className="connector-subhead">
            <span>Posting grants</span>
            <span>{slackGrants.length} configured</span>
          </div>
          <div className="connector-grant-copy">Exact bot grants follow every terminal launched from that bot profile; wildcard agent grants also cover unlinked agents. Use Slack channel IDs or *.</div>
          <form className="connector-form connector-grant-form" onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              const client = connectorClient();
              if (!client) throw new Error("Connector transport unavailable.");
              await client.slackGrantCreate({
                connectorId: activeSlack.id,
                channel: grantChannel,
                holderKind: grantHolderKind,
                holderId: grantHolder,
                boardId: activeBoard,
              });
              setGrantChannel("");
            }, "Posting grant added.");
          }}>
            <label>
              <span>Holder</span>
              <select value={grantHolderKind} onChange={(event) => {
                setGrantHolderKind(event.target.value as "agent" | "bot");
                setGrantHolder("");
              }} aria-label="Grant holder type">
                <option value="agent">agent</option>
                <option value="bot">bot</option>
              </select>
            </label>
            <label>
              <span>{grantHolderKind === "bot" ? "Bot" : "Agent"}</span>
              <select value={grantHolder} onChange={(event) => setGrantHolder(event.target.value)} required aria-label="Grant holder target">
                <option value="" disabled>choose {grantHolderKind === "bot" ? "a bot" : "an agent"}</option>
                <option value="*">any {grantHolderKind} on this board</option>
                {grantHolderKind === "bot"
                  ? sortedBots.map((bot) => <option key={bot.id} value={bot.id}>{botNames.get(bot.id) ?? bot.name}</option>)
                  : boardAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </select>
            </label>
            <label>
              <span>Channel ID</span>
              <input value={grantChannel} onChange={(event) => setGrantChannel(event.target.value)} placeholder="C0123456789 or *" autoComplete="off" required />
            </label>
            <button className="glass settings-small-button" disabled={busy || !grantChannel.trim() || !grantHolder} type="submit">allow posts</button>
          </form>
          {slackGrants.length > 0 && (
            <div className="connector-list">
              {slackGrants.map((grant) => (
                <div className="connector-list-row" key={grant.id}>
                  <div>
                    <strong>{grantHolderLabel(grant, agentNames, botNames)}</strong>
                    <span>{grant.resource === "*" ? "any channel" : grant.resource} · always allow</span>
                  </div>
                  <div className="connector-grant-actions">
                    <button
                      className="glass settings-toggle"
                      aria-pressed={grant.enabled}
                      disabled={busy}
                      onClick={() => void run(async () => {
                        const client = connectorClient();
                        if (!client) throw new Error("Connector transport unavailable.");
                        await client.slackGrantSetEnabled(grant.id, !grant.enabled);
                      }, grant.enabled ? "Posting grant disabled." : "Posting grant enabled.")}
                    >{grant.enabled ? "on" : "off"}</button>
                    {clientSupport?.slackGrantDeleteSupported === true && (
                      <button
                        className={`glass settings-small-button connector-danger-button${confirmDeleteGrantId === grant.id ? " is-confirming" : ""}`}
                        disabled={busy}
                        title="Click again within 8 seconds to delete this grant"
                        onKeyDown={(event) => {
                          if ((event.key === "Enter" || event.key === " ") && event.repeat) event.preventDefault();
                        }}
                        onClick={() => {
                          if (confirmDeleteGrantId !== grant.id) {
                            setConfirmDeleteGrantId(grant.id);
                            window.setTimeout(() => setConfirmDeleteGrantId((current) => current === grant.id ? null : current), 8000);
                            return;
                          }
                          setConfirmDeleteGrantId(null);
                          void run(async () => {
                            const client = connectorClient();
                            if (!client) throw new Error("Connector transport unavailable.");
                            await client.slackGrantDelete(grant.id);
                          }, "Posting grant deleted.");
                        }}
                      >{confirmDeleteGrantId === grant.id ? "confirm delete" : "delete"}</button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {slackAudit.length > 0 && (
        <div className="connector-audit">
          <div className="connector-subhead">
            <span>Recent connector activity</span>
            <span>no secrets or message text</span>
          </div>
          {slackAudit.map((event) => (
            <div className="connector-audit-row" key={event.id} title={event.detail ?? undefined}>
              <span>{auditLine(event)}</span>
              <time>{event.created_at}</time>
            </div>
          ))}
        </div>
      )}

      {loading && <div role="status" className="settings-note">Loading connector state…</div>}
      {(feedback ?? loadError) && <div role="status" className={loadError && !feedback ? "settings-error" : "settings-feedback"}>{feedback ?? loadError}</div>}
    </div>
  );
}
