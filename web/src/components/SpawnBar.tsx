import { useEffect, useRef, useState } from "react";
import { AGENT_CARD_GAP, DEFAULT_AGENT_CARD_SIZE, getAgentSpawnPositions, useBoard, PERMISSION_LEVELS } from "../store/board";
import { CliMark } from "./CliMark";
import { cliMeta } from "../board/nodes";
import { PermissionNotice } from "./PermissionNotice";
import { AGENT_CHOICES } from "../agentChoices";

const inputStyle: React.CSSProperties = {
  background: "var(--cv-glass-hi)",
  border: "1px solid var(--cv-glass-edge)",
  borderRadius: 10,
  height: 30,
  padding: "0 10px",
  fontSize: "var(--cv-text-xs)",
  lineHeight: 1,
  color: "var(--cv-ink)",
  outline: "none",
  width: "100%",
};

const sectionLabel: React.CSSProperties = {
  fontSize: "var(--cv-text-xxs)",
  fontWeight: 400,
  letterSpacing: "0.02em",
  color: "var(--cv-ink-faint)",
  padding: "6px 4px 2px",
};

type PendingSpawn = {
  name: string;
  command: string;
  workspaceId?: string;
  permission: string;
  initialInput?: string;
  displayTask?: string;
  boardId: string;
  position: { x: number; y: number };
};

/** One "+" bubble bottom-center → opens an Apple-style popover that asks
 * what to spawn: CLI grid, workspace, permission, account. The canvas
 * stays clean until you ask for an agent. */
export function SpawnBar() {
  const connected = useBoard((s) => s.connected);
  const detectedClis = useBoard((s) => s.detectedClis);
  const fallbackClis = useBoard((s) => s.fallbackClis);
  const gitAvailability = useBoard((s) => s.gitAvailability);
  const connect = useBoard((s) => s.connect);
  const spawn = useBoard((s) => s.spawn);
  const failedSpawns = useBoard((s) => s.failedSpawns);
  const retryFailedSpawn = useBoard((s) => s.retryFailedSpawn);
  const dismissFailedSpawn = useBoard((s) => s.dismissFailedSpawn);
  // The chooser has no permanent button — it opens from the
  // orchestrator's + or the rail's New Task.
  const open = useBoard((s) => s.spawnOpen);
  const setOpen = useBoard((s) => s.setSpawnOpen);
  const [explicitChoice, setExplicitChoice] = useState<string | null>(null);
  const [command, setCommand] = useState("");
  const [task, setTask] = useState("");
  const [retrySpawns, setRetrySpawns] = useState<PendingSpawn[]>([]);
  const [permission, setPermission] = useState("supervised");
  const [count, setCount] = useState(1);
  const workspaces = useBoard((s) => s.workspaces);
  const activeBoard = useBoard((s) => s.activeBoard);
  const boardWs = Object.values(workspaces).filter((w) => (w.board_id ?? "main") === activeBoard);
  const [wsId, setWsId] = useState<string>("");
  const wrap = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const detectedDefault = AGENT_CHOICES.find(({ cmd }) => cmd !== "custom" && detectedClis?.includes(cmd));
  const choice = explicitChoice ?? (detectedClis === null ? "claude" : detectedDefault?.cmd ?? null);
  const missingClis = detectedClis && fallbackClis?.filter((cli) => !detectedClis.includes(cli));
  const chosenCliMissing = choice !== null && (missingClis?.includes(choice) ?? false);
  const gitUnavailable = gitAvailability === "missing" || gitAvailability === "mac_developer_tools_missing";
  const canSpawn = connected && !gitUnavailable && (retrySpawns.length > 0 ||
    (choice !== null && (choice !== "custom" || command.trim().length > 0)));

  return (
    <div
      ref={wrap}
      data-testid="spawn-bar"
      style={{
        position: "absolute",
        left: "50%",
        bottom: "var(--cv-control-clearance, 64px)",
        transform: "translateX(-50%)",
        // The open picker must sit above the mobile shortcuts and Dex pill so
        // its first row remains tappable on short landscape screens.
        zIndex: open ? 40 : 15,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
      }}
    >
      {open && (
        <div
          className="cv-menu cv-menu-scroll cv-spawn-menu"
          style={{
            width: 300,
            // Leave room for the dock and a top margin even in landscape.
            maxHeight: "min(62vh, calc(100dvh - var(--cv-control-clearance, 64px) - 26px))",
            boxSizing: "border-box",
            overflowY: "auto",
            padding: 10,
            marginBottom: 10,
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          {!connected ? (
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: 4 }}>
              <span style={{ flex: 1, fontSize: "var(--cv-text-xs)", color: "var(--cv-ink-dim)" }}>
                daemon offline
              </span>
              <button
                className="glass-pill"
                style={{ ...inputStyle, width: "auto", cursor: "pointer" }}
                onClick={() => connect("")}
              >
                connect
              </button>
            </div>
          ) : (
            <>
              <div style={sectionLabel}>Spawn an agent</div>
              {gitUnavailable && (
                <div role="status" aria-label="Git availability" style={{ color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xxs)", lineHeight: 1.4, padding: "2px 4px" }}>
                  Agents need Git to create their worktrees.{" "}
                  {gitAvailability === "mac_developer_tools_missing"
                    ? <>Install Apple Command Line Tools with <code>xcode-select --install</code> or install Git and add it to the daemon’s PATH.</>
                    : "Install Git and add it to the daemon’s PATH."}
                  {" "}Restart Canvas after installing.
                </div>
              )}
              {detectedClis !== null && (
                <div role="status" aria-label="CLI availability" style={{ color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xxs)", lineHeight: 1.4, padding: "2px 4px" }}>
                  {detectedClis.length
                    ? `Canvas found ${detectedClis.join(", ")}. These CLIs may still need sign-in.`
                    : "Canvas found no supported agent CLI."}
                  {missingClis?.length ? ` Not detected: ${missingClis.join(", ")}.` : ""}
                  {(!detectedClis.length || missingClis?.length)
                    ? " If your CLI is installed elsewhere, choose Custom and enter its full executable path."
                    : ""}
                </div>
              )}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: 4,
                  paddingRight: 2,
                }}
              >
                {AGENT_CHOICES.map((c) => {
                  const on = choice === c.cmd;
                  const color = c.cmd === "custom" ? "var(--cv-ink-dim)" : cliMeta(c.cmd).color;
                  return (
                    <button
                      key={c.cmd}
                      title={`${c.label}${on ? " — selected" : ""}`}
                      aria-pressed={on}
                      onClick={() => setExplicitChoice(c.cmd)}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 7,
                        height: 26,
                        padding: "0 8px",
                        borderRadius: 8,
                        border: `1px solid ${on ? "var(--cv-accent)" : "var(--cv-glass-edge)"}`,
                        background: on ? "color-mix(in srgb, var(--cv-accent) 16%, transparent)" : "var(--cv-glass-hi)",
                        color: on ? "var(--cv-ink)" : "var(--cv-ink-dim)",
                        fontSize: "var(--cv-text-xxs)",
                        fontWeight: on ? 650 : 500,
                        cursor: "pointer",
                        textAlign: "left",
                        fontFamily: "inherit",
                      }}
                    >
                      {c.cmd === "custom" ? (
                        <span style={{ width: 13, textAlign: "center", fontSize: "var(--cv-text-xs)" }}>+</span>
                      ) : (
                        <CliMark cli={c.cmd} color={color} size={13} />
                      )}
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {c.label}
                      </span>
                    </button>
                  );
                })}
              </div>
              {chosenCliMissing && (
                <div role="status" style={{ color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xxs)", lineHeight: 1.4, padding: "0 4px" }}>
                  {choice} was not detected. Launch may fail or use another CLI from your fallback chain.
                </div>
              )}
              {boardWs.length > 0 && (
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", flex: 1 }} title="inside a workspace the agent gets its own git worktree of that repo">
                    workspace
                  </span>
                  <select
                    value={wsId}
                    onChange={(e) => setWsId(e.target.value)}
                    style={{ ...inputStyle, width: 150, cursor: "pointer" }}
                    title="spawn inside this workspace — own git worktree"
                  >
                    <option value="">none — plain shell</option>
                    {boardWs.map((w) => (
                      <option key={w.id} value={w.id}>{w.name}</option>
                    ))}
                  </select>
                </div>
              )}
              {choice === "custom" && (
                <input
                  style={inputStyle}
                  placeholder="Command or full executable path"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  autoFocus
                />
              )}
              <label style={{ display: "flex", flexDirection: "column", gap: 4, color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xxs)" }}>
                task brief <span style={{ color: "var(--cv-ink-faint)" }}>optional · sent to the new agent</span>
                <textarea
                  aria-label="Task brief"
                  placeholder="What should this agent work on?"
                  value={task}
                  disabled={retrySpawns.length > 0}
                  onChange={(e) => setTask(e.target.value)}
                  rows={3}
                  style={{ ...inputStyle, height: "auto", minHeight: 64, padding: "8px 10px", lineHeight: 1.4, resize: "vertical" }}
                />
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: 4 }} title="Canvas input handling level">
                {PERMISSION_LEVELS.map((l, index) => (
                  <button
                    key={l.id}
                    onClick={() => setPermission(l.id)}
                    title={`${l.label} — ${l.hint}`}
                    style={{
                      flex: 1,
                      height: 22,
                      borderRadius: 7,
                      border: `1px solid ${permission === l.id ? "var(--cv-perm)" : "var(--cv-glass-edge)"}`,
                      background: permission === l.id ? "color-mix(in srgb, var(--cv-perm) 16%, transparent)" : "transparent",
                      color: permission === l.id ? "var(--cv-perm)" : "var(--cv-ink-dim)",
                      fontSize: "var(--cv-text-xxs)",
                      fontWeight: 600,
                      cursor: "pointer",
                      fontFamily: "inherit",
                    }}
                  >
                    {index === 0 ? "gate" : `tier ${index}`}
                  </button>
                ))}
              </div>
              <PermissionNotice level={permission} />
              <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", flex: 1 }} title="parallel workers — each runs in its own git worktree">
                  workers · own worktree each
                </span>
                {[1, 2, 3, 4].map((n) => (
                  <button
                    key={n}
                    title={`spawn ${n} worker${n > 1 ? "s" : ""} on the same task`}
                    onClick={() => setCount(n)}
                    style={{
                      width: 22,
                      height: 20,
                      borderRadius: 6,
                      border: `1px solid ${count === n ? "var(--cv-accent)" : "var(--cv-glass-edge)"}`,
                      background: count === n ? "color-mix(in srgb, var(--cv-accent) 18%, transparent)" : "var(--cv-glass-hi)",
                      color: count === n ? "var(--cv-accent)" : "var(--cv-ink-dim)",
                      fontSize: "var(--cv-text-xxs)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    {n}
                  </button>
                ))}
              </div>
              {retrySpawns.length > 0 && (
                <div role="status" style={{ color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xxs)", padding: "4px 2px" }}>
                  {retrySpawns.length} worker{retrySpawns.length === 1 ? "" : "s"} still need to start. Retry sends only those workers.
                </div>
              )}
              {failedSpawns.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 5, padding: "5px 2px", borderTop: "1px solid var(--cv-hairline)" }}>
                  <div role="status" style={{ color: "var(--cv-ink-dim)", fontSize: "var(--cv-text-xxs)" }}>
                    {failedSpawns.length} task{failedSpawns.length === 1 ? "" : "s"} could not start. Their briefs are saved here.
                  </div>
                  {failedSpawns.map((failed) => (
                    <div key={failed.requestId} style={{ display: "grid", gridTemplateColumns: "1fr auto auto", alignItems: "center", gap: 5 }}>
                      <span title={`${failed.name}: ${failed.message}${failed.displayTask ? ` — ${failed.displayTask}` : ""}`} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)" }}>
                        {failed.name} · {failed.message}{failed.displayTask ? ` — ${failed.displayTask}` : ""}
                      </span>
                      <button className="cv-mini-btn" disabled={gitUnavailable || Boolean(failed.retryRequestId)} onClick={() => retryFailedSpawn(failed.requestId)}>
                        {failed.retryRequestId ? "checking…" : "retry"}
                      </button>
                      <button className="cv-mini-btn" aria-label={`Dismiss failed ${failed.name}`} onClick={() => dismissFailedSpawn(failed.requestId)}>×</button>
                    </div>
                  ))}
                </div>
              )}
              <button
                style={{
                  height: 32,
                  borderRadius: 10,
                  border: "none",
                  marginTop: 2,
                  background: "var(--cv-accent)",
                  color: "#14110d",
                  fontWeight: 700,
                  fontSize: "var(--cv-text-xs)",
                  cursor: "pointer",
                  boxShadow: "0 0 0 1px color-mix(in srgb, var(--cv-accent) 30%, transparent)",
                  opacity: canSpawn ? 1 : 0.45,
                }}
                disabled={!canSpawn}
                onClick={() => {
                  if (retrySpawns.length > 0) {
                    const remaining = retrySpawns.filter((pending) => {
                      useBoard.getState().setSpawnPositionForName(pending.name, pending.position);
                      return !spawn(
                        pending.name,
                        pending.command,
                        pending.workspaceId,
                        pending.permission,
                        undefined,
                        pending.initialInput,
                        pending.boardId,
                        pending.displayTask,
                      );
                    });
                    setRetrySpawns(remaining);
                    if (remaining.length === 0) {
                      setTask("");
                      setCount(1);
                      setOpen(false);
                    }
                    return;
                  }
                  const cmd = choice === "custom" ? command.trim() : choice;
                  if (!cmd) return;
                  const st = useBoard.getState();
                  const origin = st.pendingSpawnPos;
                  st.setPendingSpawnPos(null);
                  const existing = Object.values(st.agents).filter((a) => (a.board_id ?? "main") === st.activeBoard);
                  let placements: Array<{ x: number; y: number }>;
                  if (wsId) {
                    const wsAgents = existing.filter((a) => a.workspace_id === wsId);
                    const row = wsAgents.length;
                    const wsSize = st.workspaceSizes[wsId] ?? { w: 900, h: 540 };
                    st.resizeWorkspace(wsId, Math.max(wsSize.w, 520), Math.max(wsSize.h, 100 + (row + count) * (DEFAULT_AGENT_CARD_SIZE.h + AGENT_CARD_GAP)));
                    placements = Array.from({ length: count }, (_, i) => ({ x: 24, y: 64 + (row + i) * (DEFAULT_AGENT_CARD_SIZE.h + AGENT_CARD_GAP) }));
                  } else {
                    const explicit = existing.filter((a) => !a.workspace_id && st.positions[a.id]);
                    const missing = existing.filter((a) => !a.workspace_id && !st.positions[a.id]);
                    const fallback = getAgentSpawnPositions(missing.length, st.viewportRect, explicit.map((a) => ({ ...st.positions[a.id], w: st.agentSizes[a.id]?.w ?? DEFAULT_AGENT_CARD_SIZE.w, h: st.agentSizes[a.id]?.h ?? DEFAULT_AGENT_CARD_SIZE.h })));
                    const occupied = [
                      ...explicit.map((a) => ({ ...st.positions[a.id], w: st.agentSizes[a.id]?.w ?? DEFAULT_AGENT_CARD_SIZE.w, h: st.agentSizes[a.id]?.h ?? DEFAULT_AGENT_CARD_SIZE.h })),
                      ...fallback.map((p) => ({ ...p, ...DEFAULT_AGENT_CARD_SIZE })),
                      ...Object.values(st.panelNodes[st.activeBoard] ?? {}).map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h })),
                      ...Object.values(st.termNodes[st.activeBoard] ?? {}).map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h })),
                    ];
                    placements = getAgentSpawnPositions(count, st.viewportRect, occupied, DEFAULT_AGENT_CARD_SIZE, origin);
                  }
                  const failed: PendingSpawn[] = [];
                  for (let i = 0; i < count; i++) {
                    const name = count > 1 ? `${cmd}-p${i + 1}` : cmd;
                    const brief = task.trim();
                    const initialInput = brief
                      ? count > 1
                        ? `You are worker ${i + 1} of ${count} on the same task. Work independently in your own worktree and report your findings or changes.\n\nTask:\n${brief}`
                        : brief
                      : count > 1
                        ? `You are worker ${i + 1} of ${count} on a parallel task — each worker has its own worktree, work independently.`
                        : undefined;
                    st.setSpawnPositionForName(name, placements[i]);
                    const request: PendingSpawn = {
                      name,
                      command: cmd,
                      workspaceId: wsId || undefined,
                      permission,
                      initialInput,
                      displayTask: brief || undefined,
                      boardId: st.activeBoard,
                      position: placements[i],
                    };
                    if (!spawn(request.name, request.command, request.workspaceId, request.permission, undefined, request.initialInput, request.boardId, request.displayTask)) failed.push(request);
                  }
                  // A partial send must not duplicate workers on retry. Keep
                  // the original request data and retry only rejected items.
                  if (failed.length > 0) {
                    setRetrySpawns(failed);
                    return;
                  }
                  setTask("");
                  setCount(1);
                  setOpen(false);
                }}
              >
                {retrySpawns.length > 0
                  ? `retry ${retrySpawns.length} failed worker${retrySpawns.length === 1 ? "" : "s"}`
                  : count > 1 ? `+ spawn ×${count}` : "+ spawn"}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
