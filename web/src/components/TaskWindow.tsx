import { uuidV4 } from "../lib/uuid";
import { BotFace } from "./BotIdentity";
import { refreshBotReminders } from "../store/botReminders";
import { TaskBranchPicker } from "./TaskBranchPicker";
import { useEffect, useRef, useState } from "react";
import { PERMISSION_LEVELS, useBoard } from "../store/board";
import { getDaemonClient } from "../store/board-connect";
import { blankTask, modelsFor, readTaskFile, taskAgents, taskCommand, taskError, taskPrompt, taskRunName, botTaskRunName, type CanvasTask } from "../store/canvasTask";
import { ProjectThread } from "./ProjectThread";
import { cliMeta } from "../board/nodes";
import { CliMark } from "./CliMark";
import "./TaskWindow.css";

async function releaseBotRun(board: string, taskId: string, botId: string, run: string, ticket?: string): Promise<{ released: boolean; reminderRestored: boolean }> {
  const client = getDaemonClient();
  if (!client) return { released: false, reminderRestored: false };
  try {
    const result = await client.bots(board, { kind: "release", bot_id: botId, ticket, task_id: taskId, run });
    refreshBotReminders();
    return { released: result.released === true, reminderRestored: result.reminder_restored === true };
  } catch {
    return { released: false, reminderRestored: false };
  }
}

export function TaskWindow({ id }: { id: string }) {
  const board = useBoard(s => s.activeBoard);
  const canvas = useBoard(s => s.canvasId);
  const task = useBoard(s => s.panelNodes[board]?.[id]?.task ?? blankTask);
  const project = useBoard(s => s.boards[board] || "Main");
  const workspaces = useBoard(s => s.workspaces);
  const choices = Object.values(workspaces).filter(w => (w.board_id ?? "main") === board);
  const ready = useBoard(s => s.connected && !s.snapshotPending);
  const atomicBotLaunch = useBoard(s => s.botAtomicLaunchSupported);
  const agent = useBoard(s => {
    if (task.agentId) return s.agents[task.agentId];
    if (!task.run) return undefined;
    const matches = Object.values(s.agents).filter(a => a.name === task.run && (a.board_id ?? "main") === board &&
      (task.bot ? true : a.command === taskCommand(task)));
    // Provider fallbacks keep the unique run name but not necessarily the
    // original CLI command. Prefer the live replacement over the dead first try.
    return matches.find(a => a.status !== "exited") ?? matches[0];
  });
  const input = useRef<HTMLTextAreaElement>(null);
  const [notice, setNotice] = useState("");
  const [expired, setExpired] = useState(false);
  const save = useBoard(s => s.updateCanvasTask);
  const [refresh, setRefresh] = useState(0);
  const [contextOpen, setContextOpen] = useState(false);
  const [reference, setReference] = useState("");
  const [refs, setRefs] = useState<string[]>([]);
  const [branchNotice, setBranchNotice] = useState("");
  const [reading, setReading] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const files = useRef<HTMLInputElement>(null);
  const models = modelsFor(task.cli);
  const error = taskError(task, choices.map(w => w.id)) ||
    (task.baseRef && !refs.includes(task.baseRef) ? "Check the base branch before starting." : "");
  useEffect(() => {
    let active = true;
    setRefs([]);
    setBranchNotice("");
    if (!ready || task.run) return;
    getDaemonClient()?.taskBranches(task.workspace || undefined).then(
      list => { if (active) setRefs(list); },
      () => { if (active) setBranchNotice("Branches unavailable · using HEAD"); },
    );
    return () => { active = false; };
  }, [ready, canvas, task.workspace, task.run, refresh]);
  async function attach(selected: File[]) {
    if (!selected.length) return;
    setReading(true);
    try {
      if (selected.length + (task.attachments?.length ?? 0) > 4) throw new Error("Attach up to four files.");
      const additions = await Promise.all(selected.map(readTaskFile));
      const s = useBoard.getState();
      const panel = s.panelNodes[board]?.[id];
      const current = panel?.task ?? blankTask;
      if (!panel || current.run || s.canvasId !== canvas || s.activeBoard !== board) return;
      const attachments = [...(current.attachments ?? []), ...additions];
      if (new Set(attachments.map(f => f.name)).size !== attachments.length)
        throw new Error("Remove the existing file before replacing it.");
      setNotice(save(id, { ...current, attachments }) ? "" : "Files only in memory.");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Unable to read file.");
    } finally { setReading(false); }
  }
  useEffect(() => {
    if (!task.run) return;
    if (agent && !task.agentId) save(id, { ...task, agentId: agent.id });
    if (agent) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, (task.started ?? 0) + 15000 - Date.now()));
    return () => clearTimeout(timer);
  }, [agent, task, id, save]);
  function edit(patch: Partial<CanvasTask>) {
    setNotice(save(id, { ...task, ...patch }) ? "" : "Draft only in memory. Storage unavailable.");
  }
  async function start() {
    const s = useBoard.getState();
    const current = s.panelNodes[board]?.[id];
    if (reading || !current || current.task?.run || !ready || error || !task.text.trim() || !canvas || canvas !== s.canvasId || board !== s.activeBoard) return;
    const token = uuidV4();
    // Bot runs can contain operator-private instructions/tasks, so their
    // branch/run names stay opaque instead of leaking prompt words into git.
    const run = task.bot ? botTaskRunName(token) : taskRunName(task.text, token);
    if (!save(id, { ...task, run, started: Date.now() })) {
      save(id, task);
      setNotice("Could not save task. Check storage before starting.");
      return;
    }
    const atomicBot = task.bot && atomicBotLaunch
      ? { bot: task.bot, ticket: task.ticket }
      : undefined;
    if (task.bot && !atomicBot) {
      // Compatibility path for older daemons. New daemons reserve inside the
      // spawn worker so a client disconnect cannot strand this pre-launch row.
      try {
        const client = getDaemonClient();
        if (!client) throw new Error("Reconnect before starting.");
        await client.bots(board, { kind: "reserve", bot: task.bot, ticket:task.ticket, task_id: id, run });
        if (task.ticket) refreshBotReminders();
        const live = useBoard.getState();
        if (canvas !== live.canvasId || board !== live.activeBoard || client !== getDaemonClient() ||
          live.panelNodes[board]?.[id]?.task?.run !== run) return;
      } catch (err) {
        const live = useBoard.getState();
        if (canvas === live.canvasId && board === live.activeBoard && live.panelNodes[board]?.[id]?.task?.run === run) save(id, task);
        setNotice(String(err));
        return;
      }
    }
    if (!s.spawn(run, taskCommand(task), task.workspace || undefined, task.permission, task.account_id ?? task.bot?.account_id, taskPrompt(task), task.baseRef || undefined, task.bot ? id : undefined, undefined, atomicBot)) {
      if (task.bot) {
        if (atomicBot) {
          // The atomic frame was never accepted by this transport, so no
          // reservation exists yet; restoring the draft cannot strand work.
          save(id, task);
          setNotice("Could not start. Reconnect and try again.");
          return;
        }
        const release = await releaseBotRun(board, id, task.bot.id, run, task.ticket);
        if (release.released) {
          const live = useBoard.getState();
          if (canvas === live.canvasId && board === live.activeBoard && live.panelNodes[board]?.[id]?.task?.run === run) {
            save(id, task);
            setNotice(release.reminderRestored
              ? "Could not start. The bot reminder is due again."
              : "Could not start. The draft is restored; start it manually when ready.");
          }
        } else setExpired(true);
        return;
      }
      save(id, task);
      setNotice("Could not start. Reconnect and try again.");
    }
  }
  return <section className="cv-task nokey nopan" aria-label="Canvas task" onKeyDown={e => e.stopPropagation()}>
    <header>
      <CliMark cli={task.cli} size={16} color={cliMeta(task.cli).color} />
      {task.bot && <><BotFace bot={task.bot} size={23}/><strong title={task.bot.name}>{task.bot.name}</strong></>}
      <select aria-label="Task agent" disabled={!!task.run || !!task.bot} value={task.cli} onChange={e => edit({ cli: e.target.value, model: "" })}>
        {taskAgents.map(a => <option key={a.cmd} value={a.cmd}>{a.label}</option>)}
      </select>
      <span>{agent?.status ?? (task.run ? "Submitted" : "Draft")}</span>
      {task.run ? agent && <button onClick={() => useBoard.getState().requestFocus(agent.id)}>Show terminal</button>
        : !task.bot && <button onClick={() => {
          const s = useBoard.getState();
          if (!task.text && !task.workspace && !task.model && !task.attachments?.length && !task.baseRef) s.closePanelNode(id);
          s.focusSpawn();
        }}>Advanced spawn</button>}
    </header>
    {task.run && (task.model || task.baseRef || task.attachments?.length) ? <div className="cv-task-context">
      {[task.model, task.baseRef?.replace(/^refs\/(heads|remotes)\//, ""), ...(task.attachments ?? []).map(f => f.name)].filter(Boolean).join(" · ")}
    </div> : null}
    {task.run ? <>
      {!agent && !task.agentId && <p>{task.text}</p>}
      {agent || task.agentId ? <div className="cv-projects cv-canvas-thread">
        <ProjectThread agent={agent ?? { id: task.agentId!, name: task.run }} canvas={canvas}
          taskPrompt={taskPrompt(task)} provider={taskAgents.find(a => a.cmd === task.cli)?.label ?? task.cli} />
      </div>
        : expired ? <div role="status">Session unavailable. Check running agents before retrying.
          {!task.bot ? <button onClick={() => { setExpired(false); edit({ run: undefined, started: undefined, agentId: undefined }); }}>Return to draft</button>
            : task.run && <button disabled={releasing} onClick={() => {
              setReleasing(true);
              void releaseBotRun(board, id, task.bot!.id, task.run!).then(release => {
                setReleasing(false);
                if (release.released) {
                  setExpired(false);
                  edit({ run: undefined, started: undefined, agentId: undefined });
                  setNotice("Reservation released. Start the task manually when ready.");
                } else setNotice("The session may already exist. Check running agents first.");
              });
            }}>{releasing ? "Checking…" : "Release and return to draft"}</button>}
        </div> : <p role="status">Waiting for the session…</p>}
    </> : <div className="cv-task-body">
      <h3>What should we work on in <em>{workspaces[task.workspace]?.name || project}</em>?</h3>
      <div className="cv-task-box">
        <textarea ref={input} aria-label="Task description" placeholder="Describe the task…" value={task.text}
          onChange={e => edit({ text: e.target.value.replace(/[\r\n]+/g, " ") })} />
        <input hidden ref={files} type="file" multiple aria-label="Attach text files"
          onChange={e => { void attach(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
        {!!task.attachments?.length && <div className="cv-task-files">
          {task.attachments.map(f => <button key={f.name} title={"Remove " + f.name} onClick={() =>
            edit({ attachments: task.attachments?.filter(item => item.name !== f.name) })}>{f.name} ×</button>)}
        </div>}
        {contextOpen && <div className="cv-task-attach">
          <button onClick={() => { setContextOpen(false); files.current?.click(); }}>Add file…</button>
          <input aria-label="Project reference" placeholder="src/main.ts:42" value={reference} onChange={e => setReference(e.target.value)} />
          <button disabled={!reference.trim()} onClick={() => {
            const path = reference.trim();
            if (!/^[a-z0-9_./ -]+(:[0-9]+)?$/i.test(path) || path.startsWith("/") || path.split("/").includes("..")) {
              setNotice("Enter a project-relative file path and optional line number.");
              return;
            }
            edit({ text: [task.text, "Reference: " + path].filter(Boolean).join(" ") });
            setReference("");
            setContextOpen(false);
            input.current?.focus();
          }}>Reference</button>
        </div>}
        <footer>
          <button className="cv-task-add" aria-label="Attach files" title="Attach text or code · saved locally and sent with the prompt"
            disabled={reading} aria-expanded={contextOpen} onClick={() => setContextOpen(!contextOpen)}>+</button>
          {models.length > 0 && <>
            <input className="cv-task-model" list={id + "-models"} value={task.model ?? task.bot?.model ?? ""} placeholder="Default model"
              title={task.bot ? "Model fixed by this bot profile — edit it in Bots" : "Choose a suggestion or enter a model ID available on your account"}
              aria-label="Task model" disabled={!!task.bot}
              onChange={e => edit({ model: e.target.value })} />
            <datalist id={id + "-models"}>{models.map(m => <option value={m} key={m} />)}</datalist>
          </>}
          <select disabled={!!task.bot} aria-label="Task permissions" value={task.permission} onChange={e => edit({ permission: e.target.value })}>
            {PERMISSION_LEVELS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
          <button disabled={reading || !ready || !canvas || !!error || !task.text.trim()} onClick={start}>Start</button>
        </footer>
        <div className="cv-task-git">
          <span>New worktree</span>
          <select disabled={!!task.bot} aria-label="Task workspace" value={task.workspace} onChange={e => edit({ workspace: e.target.value, baseRef: "" })}>
            <option value="">Board repo</option>
            {choices.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <TaskBranchPicker refs={refs} value={task.baseRef ?? ""} change={baseRef => edit({ baseRef })}
            refresh={() => setRefresh(n => n + 1)} />
        </div>
      </div>
      {!task.text && <div className="cv-task-starters">
        {["Fix a bug", "Review a change", "Plan a task"].map(label => <button key={label} onClick={() => {
          edit({ text: label + ": " });
          input.current?.focus();
        }}>{label}</button>)}
      </div>}
      <small role="status">{error || notice || (!ready ? "Reconnect to start" : branchNotice)}</small>
    </div>}
  </section>;
}
